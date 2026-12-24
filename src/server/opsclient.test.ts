import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  aggregateHealth,
  callLogView,
  forceTransport,
  loadOpsContract,
  localCleanupLog,
  OPS_TOKENS,
  opsIndex,
  opsStatusView,
  resetOpsState,
  callTool,
} from "./opsclient.js";

/**
 * 这一组测的是「契约 + 容错」本身：错误码、校验顺序、幂等折叠、缓存兜底。
 * 全部走进程内镜像，测试不依赖任何外部进程。
 */

function freshLocal() {
  resetOpsState();
  loadOpsContract();
  forceTransport("local");
}

test("contract turns every operation into a self-contained tool schema", () => {
  freshLocal();
  const index = opsIndex();
  assert.equal(index.operations.length, 6);
  assert.deepEqual(index.problems, []);
  const cleanup = index.byTool.get("create_disk_cleanup");
  assert.ok(cleanup?.write);
  assert.ok(cleanup?.danger);
  // 幂等键由运行时注入，模型既看不见也不许自己编
  assert.deepEqual(cleanup?.params.filter((param) => param.inject).map((param) => param.name), ["Idempotency-Key"]);
  assert.equal(Object.keys((cleanup?.toolSchema.properties ?? {}) as object).includes("Idempotency-Key"), false);
  for (const operation of index.operations) {
    assert.equal(typeof operation.toolSchema.additionalProperties, "boolean", `${operation.tool} 的 additionalProperties 必须是布尔`);
    assert.doesNotMatch(JSON.stringify(operation.toolSchema), /\$ref/);
    assert.ok(operation.errors.length, `${operation.tool} 没有可用错误码`);
  }
});

test("GET tools refuse invented fields", () => {
  freshLocal();
  const read = opsIndex().byTool.get("get_disk_water_level");
  assert.equal(read?.toolSchema.additionalProperties, false);
  assert.equal(opsIndex().byTool.get("list_instances")?.toolSchema.additionalProperties, false);
});

test("validation order is auth → RAM → throttle, so both transports give the same code", async () => {
  freshLocal();
  const bad = await callTool("list_instances", {}, { token: "wrong-token" });
  assert.equal(bad.error?.code, "AUTH_EXPIRED");
  assert.equal(bad.error?.httpStatus, 401);

  const denied = await callTool("create_disk_cleanup", { instanceId: "i-hz-db-01", mount: "/var/log", target: "log", keepDays: 7 }, { token: OPS_TOKENS.readonly, idempotencyKey: "readonly-key-1" });
  assert.equal(denied.error?.code, "RAM_DENIED");
  assert.equal(denied.error?.httpStatus, 403);

  // 坏票 + 只读票 + 无权限写：仍然先报 401，而不是 403
  const worse = await callTool("create_disk_cleanup", {}, { token: "wrong-token" });
  assert.equal(worse.error?.code, "AUTH_EXPIRED");
});

test("parameter errors carry the same wording as the python service", async () => {
  freshLocal();
  const missing = await callTool("get_disk_water_level", { instanceId: "i-nope" }, {});
  assert.equal(missing.error?.code, "INSTANCE_NOT_FOUND");
  assert.match(missing.error?.message ?? "", /请先调用 listInstances/);

  const badMonth = await callTool("get_monthly_bill", { month: "2026/12" }, {});
  assert.equal(badMonth.error?.code, "INVALID_PARAMETER");
  assert.equal(badMonth.error?.message, "month 需为 YYYY-MM 格式，收到 '2026/12'");

  // 趋势的校验顺序：实例 → 挂载点 → hours，换顺序会让两条链路给出不同错误码
  const badMount = await callTool("get_disk_trend", { instanceId: "i-hz-log-03", mount: "/nope", hours: 999 }, {});
  assert.equal(badMount.error?.message, "实例 i-hz-log-03 没有挂载点 /nope");
  const badHours = await callTool("get_disk_trend", { instanceId: "i-hz-log-03", mount: "/var/log", hours: 999 }, {});
  assert.equal(badHours.error?.message, "hours 需在 1-168 之间");
});

test("a hung write is replayed with the same key and folds into one receipt", async () => {
  freshLocal();
  const args = { instanceId: "i-hz-db-01", mount: "/var/log", target: "log", keepDays: 7 };
  const before = await callTool("get_disk_water_level", { instanceId: "i-hz-db-01" }, {});
  const beforePct = Number((before.data as { mounts: { mount: string; usedPct: number }[] }).mounts.find((m) => m.mount === "/var/log")?.usedPct);

  const hung = await callTool("create_disk_cleanup", args, { idempotencyKey: "keel_demo_key_1", simulate: "timeout" });
  assert.equal(hung.ok, false);
  assert.equal(hung.error?.code, "CLIENT_TIMEOUT");
  assert.equal(hung.error?.httpStatus, 504);
  // 写失败绝不能被缓存兜底悄悄替换成一次成功
  assert.equal(hung.stale, false);

  // 状态在 504 之前已经落库，这才是悬挂写
  const during = await callTool("get_disk_water_level", { instanceId: "i-hz-db-01" }, {});
  const duringPct = Number((during.data as { mounts: { mount: string; usedPct: number }[] }).mounts.find((m) => m.mount === "/var/log")?.usedPct);
  assert.ok(duringPct < beforePct, `清理应当已经生效：${beforePct} → ${duringPct}`);

  const replay = await callTool("create_disk_cleanup", args, { idempotencyKey: "keel_demo_key_1" });
  assert.equal(replay.ok, true);
  assert.equal((replay.data as { deduped: boolean }).deduped, true);
  assert.equal(localCleanupLog().length, 1);
  assert.equal(callLogView().some((row) => row.code === "CLIENT_TIMEOUT"), true);
});

test("换一把键就是第二次释放——这正是幂等键要拦住的事", async () => {
  freshLocal();
  const args = { instanceId: "i-sh-app-04", mount: "/app/tmp", target: "tmp", keepDays: 3 };
  const first = await callTool("create_disk_cleanup", args, { idempotencyKey: "keel_demo_key_a" });
  const second = await callTool("create_disk_cleanup", args, { idempotencyKey: "keel_demo_key_b" });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.notEqual((first.data as { cleanupId: string }).cleanupId, (second.data as { cleanupId: string }).cleanupId);
  assert.equal(second.data && (second.data as { deduped: boolean }).deduped, false);
  assert.equal(localCleanupLog().length, 2);
});

test("short idempotency keys are rejected before any state changes", async () => {
  freshLocal();
  const bad = await callTool("create_disk_cleanup", { instanceId: "i-hz-db-01", mount: "/var/log", target: "log", keepDays: 7 }, { idempotencyKey: "tiny" });
  assert.equal(bad.error?.code, "INVALID_PARAMETER");
  assert.match(bad.error?.message ?? "", /Idempotency-Key/);
  assert.equal(localCleanupLog().length, 0);
});

test("reads fall back to the cached snapshot on 503, writes never fabricate one", async () => {
  freshLocal();
  const good = await callTool("get_disk_water_level", { instanceId: "i-hz-log-03" }, {});
  assert.equal(good.ok, true);
  const down = await callTool("get_disk_water_level", { instanceId: "i-hz-log-03" }, { simulate: "upstream" });
  assert.equal(down.ok, true);
  assert.equal(down.stale, true);
  assert.match(down.evidence, /缓存快照/);
  const write = await callTool("create_disk_cleanup", { instanceId: "i-hz-log-03", mount: "/var/log", target: "log", keepDays: 7 }, { idempotencyKey: "keel_demo_key_c", simulate: "upstream" });
  assert.equal(write.ok, false);
  assert.equal(write.stale, false);
  assert.equal(write.error?.code, "UPSTREAM_UNAVAILABLE");
});

test("the BFF backs off on throttle and the caller never sees the 429", async () => {
  freshLocal();
  // 镜像按 burstEvery 确定性命中限流，跑一轮读迟早撞上一次
  let rescued = 0;
  for (let index = 0; index < 12; index += 1) {
    const outcome = await callTool("list_instances", { regionId: index % 2 ? "cn-hangzhou" : "cn-shanghai" }, {});
    if (outcome.throttled > 0) rescued += 1;
    assert.equal(outcome.ok, true, `第 ${index} 次读不该把 429 抛给上层`);
  }
  assert.ok(rescued >= 1, "确定性限流应该至少被救回一次");
  assert.equal(callLogView().some((row) => row.code === "THROTTLED" && !row.ok), true);
});

test("aggregate fills one card from four endpoints and keeps the request ids", async () => {
  freshLocal();
  const health = await aggregateHealth("i-hz-log-03", {});
  assert.equal(health.instanceId, "i-hz-log-03");
  assert.ok(health.mounts.length >= 2);
  assert.ok(health.snapshotAt);
  assert.deepEqual(health.fetchedVia, ["local"]);
  const rows = callLogView();
  assert.ok(rows.every((row) => row.requestId.length >= 8), "每次调用都要带上可追踪的 requestId");
});

test("data.json stays self-consistent: freed space matches the after water level", () => {
  const data = JSON.parse(readFileSync(path.join(process.cwd(), "ops", "data.json"), "utf-8")) as {
    disks: Record<string, { mount: string; sizeGiB: number; usedGiB: number; usedPct: number }[]>;
    cleanupCatalog: Record<string, { freedGiB: number; usedPctAfter: number }>;
  };
  for (const [composite, entry] of Object.entries(data.cleanupCatalog)) {
    const [instanceId, mount, target] = composite.split(":");
    const row = (data.disks[instanceId] ?? []).find((item) => item.mount === mount);
    assert.ok(row, `${composite} 指向了不存在的挂载点`);
    const expected = Math.round(((row.usedGiB - entry.freedGiB) / row.sizeGiB) * 1000) / 10;
    assert.ok(Math.abs(expected - entry.usedPctAfter) < 0.6, `${composite}：清理后应为 ${expected}%，契约写的是 ${entry.usedPctAfter}%`);
    assert.ok(target);
  }
});

test("status view tells the page which transport answered", () => {
  freshLocal();
  const status = opsStatusView();
  assert.equal(status.transport, "local");
  assert.equal(status.operations, 6);
  assert.ok(status.errorCodes.some((item) => item.code === "CLIENT_TIMEOUT"));
});

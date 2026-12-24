import assert from "node:assert/strict";
import test from "node:test";
import { probeIntent, runOpsTurn } from "./agent.js";
import { loadOpsContract, forceTransport, resetOpsState, OPS_TOKENS } from "./opsclient.js";
import { createSession, resetChat } from "./chat.js";

/**
 * 编排与容错的对照实验：同一个问句，严格护栏与放水两套剖面跑同一条管线。
 * 断言的不是文案，是「坏参数有没有被修、写有没有落两次、没证据的话有没有被拦」。
 */

function freshLocal() {
  resetOpsState();
  loadOpsContract();
  forceTransport("local");
}

const CLEANUP = "日志盘快爆了，帮我把 /var/log 的旧日志清掉，保留 7 天";

async function ask(question: string, profile: "guarded" | "raw", ctx?: { token?: string; simulate?: string }) {
  const sessionId = createSession("web", profile, "编排测试 · 用完即删");
  try {
    return await runOpsTurn({ sessionId, question, channel: "web", profile, fast: true, ctx });
  } finally {
    resetChat(sessionId);
  }
}

test("意图路由认得两个 Skill，认不出时选择追问", () => {
  assert.equal(probeIntent(CLEANUP).skill, "disk-water-level");
  assert.equal(probeIntent("2026-12 哪些机器在白花钱？").skill, "cost-optimization");
  const miss = probeIntent("帮我写一首关于海边的诗");
  assert.equal(miss.skill, null);
  assert.match(miss.note, /追问/);
  const slotted = probeIntent("i-hz-log-03 的 /var/log 还能撑几天？");
  assert.equal(slotted.slots.instanceId, "i-hz-log-03");
  assert.equal(slotted.slots.mount, "/var/log");
});

test("护栏剖面把四级纠正跑满，最后只落一次写", async () => {
  freshLocal();
  const result = await ask(CLEANUP, "guarded");
  const stage = (level: string) => result.events.filter((event) => event.stage === level).length;

  assert.equal(result.skill, "disk-water-level");
  assert.equal(result.metrics.toolFailures, 0);
  assert.equal(result.metrics.idempotentHits, 1, "504 之后同键重放要折叠成一次");
  assert.equal(result.metrics.timeouts, 1, "悬挂写本身要留下痕迹");
  assert.equal(result.metrics.finalIssues.length, 0, `回复里不该有没证据的句子：${JSON.stringify(result.metrics.finalIssues)}`);
  assert.ok(stage("L4") >= 1, "兜底层级要在轨迹里数得出来");
  assert.ok(result.metrics.toolsUsed.includes("create_disk_cleanup"));
  assert.equal(result.chart?.kind, "water-level");
  assert.match(result.reply, /数据截止/);
  assert.match(result.reply, /清理回执/);
});

test("放水剖面会自己编幂等键，于是同一件事写了两次", async () => {
  freshLocal();
  const result = await ask(CLEANUP, "raw");
  const stages = new Set(result.events.filter((event) => event.stage).map((event) => event.stage));

  assert.ok(result.metrics.validationFailures >= 1, "坏参数应该先被打回");
  assert.ok(result.metrics.repairs >= 1, "回灌之后要真的修好一次");
  assert.ok(stages.has("L1") || stages.has("L2"), `纠正层级里至少要有格式或 Schema 一级，实际 ${[...stages]}`);

  const writes = result.observations.filter((item) => item.tool === "create_disk_cleanup" && item.ok);
  assert.ok(writes.length >= 2, "放水剖面本该暴露出重复写");
  const ids = new Set(writes.map((item) => String((item.data as { cleanupId?: string })?.cleanupId ?? "")));
  assert.ok(ids.size >= 2, `两次写落在不同的回执上才算没折叠住：${[...ids]}`);
  assert.ok(
    result.metrics.finalIssues.some((issue) => issue.type === "tool_error" && /幂等/.test(issue.label)),
    "批评器要指出来：幂等键没折叠住",
  );
  assert.ok(result.metrics.finalIssues.some((issue) => issue.type === "unsupported_claim"));
});

test("限流与无权限不当成参数错误回灌", async () => {
  freshLocal();
  const denied = await ask(CLEANUP, "guarded", { token: OPS_TOKENS.readonly });
  assert.equal(denied.metrics.toolFailures >= 1, true);
  assert.match(
    denied.events
      .filter((event) => event.kind === "note" || event.kind === "write")
      .map((event) => event.title)
      .join("|"),
    /RAM_DENIED|无权限|不是参数问题/,
  );
  const notes = denied.events.filter((event) => event.kind === "note" && event.stage === "L4");
  assert.ok(notes.some((event) => /不是参数问题/.test(event.title)), "这类错误要单独标注，别浪费一轮回灌");
});

test("上游 503 时读退回缓存快照并标注截止时间", async () => {
  freshLocal();
  // 先攒一次成功读，让缓存里有东西可退
  await ask("i-hz-log-03 的 /var/log 还能撑几天？", "guarded");
  const sessionId = createSession("web", "guarded", "降级测试 · 用完即删");
  try {
    const result = await runOpsTurn({ sessionId, question: "i-hz-log-03 的 /var/log 还能撑几天？", channel: "web", profile: "guarded", fast: true, ctx: { simulate: "upstream" } });
    assert.ok(result.metrics.gatewayFallbacks >= 1, "读应该被缓存救下来");
    assert.match(result.reply, /数据可能已过期|截止时间/);
  } finally {
    resetChat(sessionId);
  }
});

test("没有把握的实例号不瞎猜，先查清单", async () => {
  freshLocal();
  const result = await ask("订单主库那台机器的日志盘还能撑几天？", "guarded");
  assert.equal(result.metrics.toolsUsed[0], "list_instances");
  assert.equal(result.metrics.toolFailures, 0);
  assert.match(result.reply, /i-hz-db-01/);
});

test("成本 Skill 走账单与闲置两条线，并且只出建议不动手", async () => {
  freshLocal();
  const result = await ask("2026-12 哪些机器在白花钱？", "guarded");
  assert.equal(result.skill, "cost-optimization");
  assert.ok(result.metrics.toolsUsed.includes("get_monthly_bill"));
  assert.ok(result.metrics.toolsUsed.includes("list_idle_resources"));
  assert.equal(result.chart?.kind, "cost");
  assert.match(result.reply, /只出建议清单/);
  assert.equal(result.metrics.finalIssues.length, 0);
});

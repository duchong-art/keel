import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { OpenApiError, OpsAggregate, OpsStatus, OpsTransport } from "../shared/types.js";
import { indexSpec, type OpenApiIndex, type OpenApiOperation } from "./openapi.js";
import { LocalOpsService, type OpsData, type OpsHttpResult } from "./opslocal.js";
import { setSpecSource, specIndex } from "./skills.js";

/**
 * BFF 层。简历里「补齐 BFF 聚合字段、错误码映射与鉴权透传」这三件事都收在这里：
 * 模型只看见工具名和参数，票怎么带、错误码翻译成人话、多个接口拼成一张卡，全是 BFF 的活。
 */

type Any = Record<string, unknown>;

export const OPS_TOKENS = { sso: "keel-sso-token", readonly: "keel-readonly-token" } as const;

const DEFAULT_BASE = process.env.OPS_BASE_URL ?? "http://127.0.0.1:8799";
const HTTP_TIMEOUT_MS = 2500;

export type OpsError = { code: string; httpStatus: number; message: string; hint: string; requestId: string; retryAfter?: number };

export type OpsOutcome = {
  ok: boolean;
  data: unknown;
  evidence: string;
  error?: OpsError;
  via: OpsTransport;
  stale: boolean;
  latencyMs: number;
  requestId: string;
  /** BFF 自己消化掉的限流次数：页面要能看出「命中过但救回来了」，否则这条链路像没发生过。 */
  throttled: number;
};

export type OpsCallContext = {
  token?: string;
  requestId?: string;
  idempotencyKey?: string;
  simulate?: string;
};

export type CallLogRow = {
  operationId: string;
  ok: boolean;
  code: string;
  via: OpsTransport;
  stale: boolean;
  ms: number;
  requestId: string;
  at: string;
};

let local: LocalOpsService | null = null;
let dataset: OpsData | null = null;
let transport: OpsTransport = "local";
let reachable = false;
let checkedAt = "";
let detail = "还没探测后端";
let lastGood = new Map<string, unknown>();
let log: CallLogRow[] = [];

function readJson(relative: string): unknown {
  return JSON.parse(readFileSync(path.join(process.cwd(), relative), "utf8")) as unknown;
}

/** 装载契约：仓库内的 openapi.json 是基线，联调时会被后端下发的文档覆盖。 */
export function loadOpsContract(raw?: unknown) {
  const source = raw ?? readJson("ops/openapi.json");
  dataset = readJson("ops/data.json") as OpsData;
  const index: OpenApiIndex = setSpecSource(source) as OpenApiIndex;
  local = new LocalOpsService(dataset);
  transport = "local";
  checkedAt = new Date().toISOString();
  detail = `已装载 ${index.operations.length} 个 operation，走进程内镜像`;
  return index;
}

export function opsIndex(): OpenApiIndex {
  if (!local) loadOpsContract();
  return specIndex();
}

function statusView(): OpsStatus {
  const index = specIndex();
  return { transport, baseUrl: DEFAULT_BASE, checkedAt, reachable, detail, operations: index.operations.length, errorCodes: index.errors };
}

export function opsStatusView(): OpsStatus {
  return statusView();
}

export function callLogView(): CallLogRow[] {
  return log.slice(0, 24);
}

export function resetOpsState() {
  local?.reset();
  lastGood = new Map();
  log = [];
  transport = "local";
  reachable = false;
  // 走 HTTP 时写状态与限流计数落在 Python 进程里，这边不跟着清，换条链路同一套问句就对不上数字。
  void fetch(`${DEFAULT_BASE}/admin/reset`, { method: "POST", signal: AbortSignal.timeout(1500) }).catch(() => undefined);
}

/** 探活 + 拉取后端真实契约。失败就退回本地镜像，页面要能看出现在用的是哪条路。 */
export async function probeOps(fetcher: typeof fetch = globalThis.fetch): Promise<OpsStatus> {
  checkedAt = new Date().toISOString();
  try {
    const response = await fetcher(`${DEFAULT_BASE}/openapi.json`, {
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`${response.status}`);
    const raw = (await response.json()) as unknown;
    const index = loadOpsContract(raw);
    transport = "http";
    reachable = true;
    detail = `后端在线，契约 ${index.title} ${index.version}（${index.operations.length} 个 operation）`;
  } catch (error) {
    // 「探活并重读契约」在镜像这条路上也得真的重读，否则改完 openapi.json 要重启进程才生效；
    // 只换契约不重建镜像，不然探活一次就把写状态和限流计数清空了。
    if (local) setSpecSource(readJson("ops/openapi.json"));
    else loadOpsContract();
    transport = "local";
    reachable = false;
    const message = error instanceof Error ? error.message : "不可达";
    detail = `Python 服务 ${DEFAULT_BASE} 未启动（${message.slice(0, 60)}），已切进程内镜像`;
  }
  return statusView();
}

export function forceTransport(next: OpsTransport) {
  transport = next;
  checkedAt = new Date().toISOString();
  detail = next === "http" ? `强制走 HTTP：${DEFAULT_BASE}` : "强制走进程内镜像";
  return statusView();
}

function fillDefaults(op: OpenApiOperation, args: Any): Any {
  const filled: Any = { ...args };
  for (const [key, value] of Object.entries(op.defaults)) {
    if (filled[key] === undefined || filled[key] === "") filled[key] = value;
  }
  for (const param of op.params) {
    if (param.inject) delete filled[param.name];
  }
  return filled;
}

/** 错误码映射：后端给的是 code + requestId，BFF 要翻成「该派谁修」。 */
export function mapError(op: OpenApiOperation | null, status: number, raw: unknown): OpsError {
  const body: Any = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Any) : {};
  const catalog = new Map<string, OpenApiError>();
  for (const error of op?.errors ?? []) catalog.set(error.code, error);
  for (const error of specIndex().errors) if (!catalog.has(error.code)) catalog.set(error.code, error);
  const code = typeof body.code === "string" ? body.code : status === 401 ? "AUTH_EXPIRED" : status === 403 ? "RAM_DENIED" : status === 404 ? "INSTANCE_NOT_FOUND" : status === 429 ? "THROTTLED" : status === 504 ? "CLIENT_TIMEOUT" : status >= 500 ? "UPSTREAM_UNAVAILABLE" : "INVALID_PARAMETER";
  const known = catalog.get(code);
  return {
    code,
    httpStatus: status,
    message: typeof body.message === "string" ? body.message : `接口返回 ${status}`,
    hint: known?.hint ?? "后端没登记这个错误码，先补进 x-error-codes",
    requestId: typeof body.requestId === "string" ? body.requestId : "",
    retryAfter: typeof body.retryAfter === "number" ? body.retryAfter : undefined,
  };
}

async function dispatch(op: OpenApiOperation, args: Any, ctx: OpsCallContext): Promise<OpsHttpResult> {
  const requestId = ctx.requestId ?? randomUUID().slice(0, 8);
  if (transport === "http") {
    const query = new URLSearchParams();
    for (const param of op.params) {
      if (param.in !== "query" && param.in !== "path") continue;
      const value = args[param.name];
      if (value !== undefined && value !== "") query.set(param.name, String(value));
    }
    const url = `${DEFAULT_BASE}${op.path}${query.toString() ? `?${query}` : ""}`;
    const headers: Record<string, string> = { Authorization: `Bearer ${ctx.token ?? OPS_TOKENS.sso}`, "X-Request-Id": requestId };
    if (ctx.simulate) headers["X-Keel-Simulate"] = ctx.simulate;
    if (op.write && ctx.idempotencyKey) headers["Idempotency-Key"] = ctx.idempotencyKey;
    const init: RequestInit = { method: op.method, headers, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) };
    if (op.body) {
      headers["Content-Type"] = "application/json";
      const payload: Any = {};
      for (const name of Object.keys((op.body.properties ?? {}) as Any)) {
        if (args[name] !== undefined) payload[name] = args[name];
      }
      init.body = JSON.stringify(payload);
    }
    try {
      const response = await fetch(url, init);
      const body = await response.json().catch(() => ({}));
      // 契约里成功体是裸 payload（数组或对象），requestId 只在响应头上，BFF 统一收成三元组。
      return { status: response.status, body, requestId: response.headers.get("x-request-id") ?? requestId };
    } catch (error) {
      const message = error instanceof Error ? error.message : "调用失败";
      return { status: 503, body: { code: "UPSTREAM_UNAVAILABLE", message: `HTTP 调用失败：${message}`, requestId }, requestId };
    }
  }
  if (!local) loadOpsContract();
  return local!.call({
    operationId: op.operationId,
    args,
    token: ctx.token ?? OPS_TOKENS.sso,
    idempotencyKey: ctx.idempotencyKey,
    requestId,
    simulate: ctx.simulate,
  });
}

const pct = (value: unknown) => `${value}%`;

const THROTTLE_RETRIES = 2;
const THROTTLE_MAX_WAIT_MS = 600;

/**
 * 限流是这一层唯一能自己消化掉的错误：按 Retry-After 退避，最多两次，每次都在调用日志里留一行。
 * 写也重试——429 发生在状态变更之前，键又没换，所以退避重放不可能造成第二次释放。
 */
async function dispatchWithBackoff(op: OpenApiOperation, args: Any, ctx: OpsCallContext) {
  let result = await dispatch(op, args, ctx);
  let throttled = 0;
  while (result.status === 429 && throttled < THROTTLE_RETRIES) {
    const error = mapError(op, result.status, result.body);
    log = [
      {
        operationId: op.operationId,
        ok: false,
        code: error.code,
        via: transport,
        stale: false,
        ms: error.retryAfter ? Math.min(THROTTLE_MAX_WAIT_MS, error.retryAfter * 1000) : THROTTLE_MAX_WAIT_MS,
        requestId: error.requestId,
        at: new Date().toISOString(),
      },
      ...log,
    ].slice(0, 60);
    throttled += 1;
    await new Promise((resolve) => setTimeout(resolve, error.retryAfter ? Math.min(THROTTLE_MAX_WAIT_MS, error.retryAfter * 1000) : THROTTLE_MAX_WAIT_MS));
    result = await dispatch(op, args, ctx);
  }
  return { result, throttled };
}

/** 证据行：批评器只认这行里出现过的数字和实体，模型想吹也吹不出去。 */
function evidenceOf(op: OpenApiOperation, data: unknown): string {
  if (op.operationId === "listInstances") {
    const rows = (data ?? []) as Any[];
    if (!rows.length) return "实例清单为空";
    return `实例清单：${rows.map((row) => `${row.instanceId}(${row.name},${row.regionId},${row.status},${row.spec},CPU均值${row.cpuAvg}%)`).join("；")}`;
  }
  if (op.operationId === "getDiskWaterLevel") {
    const snapshot = data as { instanceId: string; snapshotAt: string; mounts: Any[] };
    return `实例 ${snapshot.instanceId} 截至 ${snapshot.snapshotAt} 的磁盘水位：${snapshot.mounts
      .map((mount) => `${mount.mount} 使用率 ${pct(mount.usedPct)} 已用 ${mount.usedGiB}GiB/${mount.sizeGiB}GiB inode ${pct(mount.inodePct)} 日均增长 ${mount.growthPctPerDay} 个百分点 预计 ${mount.daysToFull ?? "不会"} 天打满 最大占用 ${mount.topConsumer}`)
      .join("；")}`;
  }
  if (op.operationId === "getDiskTrend") {
    const points = (data ?? []) as Any[];
    if (!points.length) return "趋势序列为空";
    const first = points[0];
    const last = points[points.length - 1];
    return `写入趋势 ${points.length} 个点：从 ${first.hour} 的 ${pct(first.usedPct)} 到 ${last.hour} 的 ${pct(last.usedPct)}，区间内每小时写入约 ${points
      .map((point) => Number(point.writtenGiB ?? 0))
      .reduce((sum, value) => sum + value, 0)
      .toFixed(1)}GiB 累计`;
  }
  if (op.operationId === "getMonthlyBill") {
    const rows = (data ?? []) as Any[];
    const total = rows.reduce((sum, row) => sum + Number(row.amount ?? 0), 0);
    return `账单合计 ${Math.round(total)} 元，明细：${rows
      .map((row) => `${row.key} ${row.product} ${Math.round(Number(row.amount))} 元 环比 ${row.momPct === null ? "无对比" : `${row.momPct}%`}`)
      .join("；")}`;
  }
  if (op.operationId === "listIdleResources") {
    const rows = (data ?? []) as Any[];
    if (!rows.length) return "没有满足阈值的闲置资源";
    const ACTION: Record<string, string> = { release: "释放", downgrade: "降配", toSubscription: "转包年包月" };
    return `闲置资源：${rows
      .map((row) => `${row.instanceId}(${row.name}) CPU均值 ${pct(row.cpuAvg)} 内存 ${pct(row.memAvg)} 已闲置 ${row.idleDays} 天 月费 ${row.monthlyCost} 元 建议${ACTION[String(row.action)] ?? row.action} 可省 ${row.saveCost} 元/月 负责人 ${row.owner}`)
      .join("；")}`;
  }
  if (op.operationId === "createDiskCleanup") {
    const receipt = data as Any;
    return `清理回执 ${receipt.cleanupId}：${receipt.instanceId} ${receipt.mount} 释放 ${receipt.freedGiB}GiB，使用率从 ${pct(receipt.usedPctBefore)} 降到 ${pct(receipt.usedPctAfter)}，保留 ${receipt.keepDays} 天，幂等命中 ${receipt.deduped}`;
  }
  return JSON.stringify(data);
}

export async function callTool(toolName: string, rawArgs: Any, ctx: OpsCallContext = {}): Promise<OpsOutcome> {
  const op = opsIndex().byTool.get(toolName) ?? null;
  if (!op) {
    return {
      ok: false,
      data: null,
      evidence: `契约里没有这个工具：${toolName}`,
      error: { code: "UNKNOWN_TOOL", httpStatus: 0, message: `工具 ${toolName} 不在 OpenAPI 契约里`, hint: "检查 Skill 声明的 operations 是否拼错", requestId: "" },
      via: transport,
      stale: false,
      latencyMs: 0,
      requestId: "",
      throttled: 0,
    };
  }
  const args = fillDefaults(op, rawArgs);
  const cacheKey = `${op.operationId}:${JSON.stringify(args)}`;
  const started = Date.now();
  const { result, throttled } = await dispatchWithBackoff(op, args, ctx);
  const ms = Date.now() - started;
  const requestId = result.requestId;

  if (result.status !== 200) {
    const error = mapError(op, result.status, result.body);
    error.requestId = requestId || error.requestId;
    log = [{ operationId: op.operationId, ok: false, code: error.code, via: transport, stale: false, ms, requestId, at: new Date().toISOString() }, ...log].slice(0, 60);
    const fallback = lastGood.get(cacheKey);
    // 读可以拿缓存兜底；写不行——编一张回执出来比报错更危险，504 悬挂写必须原样抛给编排层去重放。
    if (!op.write && fallback !== undefined && error.httpStatus >= 500 && error.code !== "CLIENT_TIMEOUT") {
      return {
        ok: true,
        data: fallback,
        evidence: `${evidenceOf(op, fallback)}（上游不可用，这是缓存快照，数据可能已过期）`,
        via: transport,
        stale: true,
        latencyMs: ms,
        requestId,
        throttled,
      };
    }
    return { ok: false, data: null, evidence: `${op.title} 失败：${error.code} ${error.message}`, error, via: transport, stale: false, latencyMs: ms, requestId, throttled };
  }

  const data = result.body;
  lastGood.set(cacheKey, data);
  log = [{ operationId: op.operationId, ok: true, code: "", via: transport, stale: false, ms, requestId, at: new Date().toISOString() }, ...log].slice(0, 60);
  return { ok: true, data, evidence: evidenceOf(op, data), via: transport, stale: false, latencyMs: ms, requestId, throttled };
}

/**
 * BFF 聚合字段：前端一张卡要四个接口的数据，不该让浏览器发四次请求，
 * 也不该让模型为了拼一张卡多绕三轮。
 */
export async function aggregateHealth(instanceId: string, ctx: OpsCallContext = {}): Promise<OpsAggregate> {
  const notes: string[] = [];
  const via = new Set<OpsTransport>();
  const [instances, water, bill, idle] = await Promise.all([
    callTool("list_instances", {}, ctx),
    callTool("get_disk_water_level", { instanceId }, ctx),
    callTool("get_monthly_bill", { month: dataset?.snapshotAt.slice(0, 7) ?? "2026-12", groupBy: "instance" }, ctx),
    callTool("list_idle_resources", { maxCpuAvg: 60, minMonthlyCost: 0 }, ctx),
  ]);
  for (const item of [instances, water, bill, idle]) {
    via.add(item.via);
    if (item.stale) notes.push("有字段来自缓存快照");
    if (!item.ok && item.error) notes.push(`${item.error.code}：${item.error.hint}`);
  }
  const row = ((instances.data ?? []) as Any[]).find((item) => item.instanceId === instanceId) ?? null;
  const snapshot = (water.data ?? null) as { mounts?: Any[]; snapshotAt?: string } | null;
  const billRows = ((bill.data ?? []) as Any[]).filter((item) => item.key === instanceId);
  const idleRow = ((idle.data ?? []) as Any[]).find((item) => item.instanceId === instanceId) ?? null;
  return {
    instanceId,
    name: (row?.name as string) ?? "",
    regionId: (row?.regionId as string) ?? "",
    status: (row?.status as string) ?? "",
    spec: (row?.spec as string) ?? "",
    paidType: (row?.paidType as string) ?? "",
    owner: (row?.owner as string) ?? "",
    mounts: snapshot?.mounts ?? [],
    snapshotAt: snapshot?.snapshotAt ?? dataset?.snapshotAt ?? "",
    bill: billRows.length
      ? { month: dataset?.snapshotAt.slice(0, 7) ?? "2026-12", amount: billRows.reduce((sum, item) => sum + Number(item.amount ?? 0), 0), items: billRows }
      : null,
    idle: idleRow,
    fetchedVia: [...via],
    notes,
  };
}

export function localCleanupLog() {
  return local?.cleanupLog ?? [];
}

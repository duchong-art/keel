import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { randomUUID } from "node:crypto";
import type { Profile, Rubric, RunSummary, Ticket } from "../shared/types.js";
import type { ChatChannel, OpsTransport } from "../shared/types.js";
import { CHAT_CHANNELS } from "../shared/types.js";
import { activeCases, ensureCases, importCases, listCases, loadRegistry, removeCase, scriptById, setCaseEnabled } from "./cases.js";
import { backfillCaseIndex, createBatch, db, hasRuns, latestBatch, latestRun, saveEvalResult, saveRun, saveVote, setScoreOverride } from "./db.js";
import { scripts } from "./fixtures.js";
import { executeRun } from "./runtime.js";
import { TokenBucket, rateLimitedPool } from "./queue.js";
import { ensureGold } from "./gold.js";
import { activeRubric, ensureRubrics, listRubrics, rubricById } from "./rubric.js";
import { activePrompt, ensurePrompts, listPrompts, promptById, savePrompt } from "./prompts.js";
import {
  coreStatus,
  dropSuiteGold,
  ingestBatch,
  postSuiteRubric,
  putSuiteGold,
  runCalibration,
  runRescore,
  suiteBatch,
  suiteGold,
  type IngestReq,
} from "./evalcore.js";
import { suiteByKey } from "./suites.js";
import { attribution } from "./attribution.js";
import { searchCases } from "./search.js";
import { scoreRun } from "./score.js";
import { resolveEndpoint, settingsView, updateSettings, type Env } from "./settings.js";
import { listWrites, toolSpecs } from "./tools.js";
import { OPS_PROFILES, probeIntent, type OpsProfile } from "./agent.js";
import { aggregateHealth, callLogView, forceTransport, loadOpsContract, localCleanupLog, OPS_TOKENS, opsIndex, opsStatusView, probeOps, resetOpsState } from "./opsclient.js";
import { skillViews } from "./skills.js";
import { specView } from "./openapi.js";
import { CircuitBreaker, gatewaySummary, ReplyCache, type GatewayConfig } from "./gateway.js";
import { chatSummary, createSession, ensureDemoSession, framesAfter, getSession, listSessions, resetChat, runTurn } from "./chat.js";

const app = new Hono();
app.use("/api/*", cors());

function ticketOf(id: string): Ticket | undefined {
  const script = scriptById(id);
  if (!script) return undefined;
  const { strict: _strict, loose: _loose, ...ticket } = script;
  return ticket;
}

function caseCard(record: ReturnType<typeof listCases>[number]) {
  const { strict: _strict, loose: _loose, ...ticket } = record.script;
  return { ...ticket, source: record.source, enabled: record.enabled, updatedAt: record.updatedAt };
}

/** 页面级路由也能按场景读账本：非法 suite 直接 400，缺省仍是 keel 自己。 */
function suiteOf(raw: string | undefined) {
  return suiteByKey(raw ?? "keel");
}

const suiteError = (raw: string | undefined) => ({ error: `未知评测场景 ${String(raw)}` });

app.get("/api/health", (c) => c.json({ ok: true }));

app.get("/api/tickets", (c) => {
  return c.json(
    activeCases().map((record) => ({
      id: record.script.id,
      title: record.script.title,
      customer: record.script.customer,
      stake: record.script.stake,
    })),
  );
});

app.get("/api/tickets/:id", (c) => {
  const ticket = ticketOf(c.req.param("id"));
  if (!ticket) return c.json({ error: "工单不存在" }, 404);
  const latest = latestRun(ticket.id);
  return c.json({ ticket, run: latest?.run ?? null, events: latest?.events ?? [] });
});

app.get("/api/tools", (c) => c.json({ tools: toolSpecs, writes: listWrites() }));

app.get("/api/settings", (c) => c.json(settingsView()));

app.post("/api/settings", async (c) => {
  const body = await c.req.json<{
    baseUrl?: string;
    model?: string;
    apiKey?: string;
    preBaseUrl?: string;
    preModel?: string;
    preApiKey?: string;
  }>();
  return c.json(updateSettings(body));
});

app.get("/api/prompts", (c) => {
  return c.json({ prompts: listPrompts(db) });
});

app.post("/api/prompts", async (c) => {
  const body = await c.req.json<unknown>();
  const result = savePrompt(db, body);
  if (!result.prompt) return c.json({ error: "prompt 校验失败", errors: result.errors }, 400);
  return c.json({ prompts: listPrompts(db) });
});

app.get("/api/evals", (c) => {
  const suite = suiteOf(c.req.query("suite"));
  if (!suite) return c.json(suiteError(c.req.query("suite")), 400);
  const batch = latestBatch(suite.key);
  // 外部场景的用例在调用方手里，这里只能从批次结果反推清单
  const cases =
    suite.key === "keel"
      ? activeCases().map((record) => ({
          id: record.script.id,
          title: record.script.title,
          customer: record.script.customer,
          stake: record.script.stake,
        }))
      : [...new Map((batch?.results ?? []).map((item) => [
          item.caseId,
          {
            id: item.caseId,
            title: item.title || item.caseId,
            customer: suite.label,
            stake: `${suite.key} 场景：跑测与用例都在调用方，Keel 只存这批指标与分数`,
          },
        ])).values()];
  return c.json({ cases, batch, suite: { key: suite.key, label: suite.label, profiles: suite.profiles } });
});

app.get("/api/cases", (c) => {
  return c.json({ cases: listCases(db).map(caseCard) });
});

app.post("/api/cases/import", async (c) => {
  const body = await c.req.json<{ jsonl?: string }>();
  if (!body.jsonl?.trim()) return c.json({ error: "粘贴 JSONL 用例内容" }, 400);
  return c.json(importCases(db, body.jsonl));
});

app.post("/api/cases/:id/enabled", async (c) => {
  const body = await c.req.json<{ enabled?: boolean }>();
  const ok = setCaseEnabled(db, c.req.param("id"), Boolean(body.enabled));
  if (!ok) return c.json({ error: "用例不存在" }, 404);
  return c.json({ cases: listCases(db).map(caseCard) });
});

app.delete("/api/cases/:id", (c) => {
  const result = removeCase(db, c.req.param("id"));
  if (!result.ok) return c.json({ error: result.error }, 400);
  return c.json({ cases: listCases(db).map(caseCard) });
});

app.get("/api/rubrics", (c) => {
  const suite = suiteOf(c.req.query("suite"));
  if (!suite) return c.json(suiteError(c.req.query("suite")), 400);
  return c.json({ rubrics: listRubrics(db, suite.key) });
});

app.post("/api/rubrics", async (c) => {
  const body = await c.req.json<unknown>();
  const out = postSuiteRubric(body);
  if (out.failure) return c.json(out.failure, 400);
  return c.json({ rubrics: out.rubrics });
});

app.post("/api/rubrics/rescore", async (c) => {
  const body = await c.req.json<{ batchId?: string; rubricId?: string; suite?: string }>();
  const suite = suiteOf(body.suite);
  if (!suite) return c.json(suiteError(body.suite), 400);
  const out = runRescore({ suite: suite.key, batchId: body.batchId, rubricId: body.rubricId });
  if (out.failure) return c.json(out.failure, 400);
  return c.json(out.report);
});

app.post("/api/evals", async (c) => {
  const body = await c.req.json<{ rubricId?: string; suite?: string }>().catch(() => ({} as { rubricId?: string; suite?: string }));
  const suite = suiteOf(body.suite);
  if (!suite) return c.json(suiteError(body.suite), 400);
  if (suite.key !== "keel") {
    return c.json({ error: `${suite.label} 的跑测在调用方自己那边，Keel 只接指标记账` }, 400);
  }
  let rubric: Rubric;
  if (body.rubricId) {
    const picked = rubricById(db, body.rubricId, suite.key);
    if (!picked) return c.json({ error: "rubric 不存在" }, 404);
    rubric = picked;
  } else {
    rubric = activeRubric(db, suite.key);
  }
  const batch = await runEvalBatch(rubric);
  return c.json(batch);
});

app.get("/api/evals/export", (c) => {
  const suite = suiteOf(c.req.query("suite"));
  if (!suite) return c.json(suiteError(c.req.query("suite")), 400);
  const csv = evalCsv(c.req.query("batchId") || undefined, suite.key);
  if (!csv) return c.json({ error: "批次不存在" }, 404);
  c.header("Content-Type", "text/csv; charset=utf-8");
  c.header("Content-Disposition", `attachment; filename="keel-eval-${suite.key}.csv"`);
  return c.body(csv);
});

app.get("/api/gold", (c) => {
  const out = suiteGold(c.req.query("suite") ?? "keel");
  if (out.failure) return c.json(out.failure, 400);
  return c.json({ gold: out.gold });
});

app.put("/api/gold", async (c) => {
  const body = await c.req.json<unknown>();
  const out = putSuiteGold(body);
  if (out.failure) return c.json(out.failure, 400);
  return c.json({ gold: out.gold });
});

app.delete("/api/gold/:caseId/:profile", (c) => {
  const raw = c.req.query("suite") ?? "keel";
  if (!suiteOf(raw)) return c.json(suiteError(raw), 400);
  const out = dropSuiteGold(c.req.param("caseId"), c.req.param("profile"), raw);
  if (out.failure) return c.json(out.failure, 404);
  return c.json({ gold: out.gold });
});

app.post("/api/calibration", async (c) => {
  const body = await c.req.json<{ batchId?: string; suite?: string }>().catch(() => ({} as { batchId?: string; suite?: string }));
  const out = runCalibration({ suite: body.suite ?? "keel", batchId: body.batchId });
  if (out.failure) return c.json(out.failure, out.failure.error === "批次不存在" ? 404 : 400);
  return c.json(out.report);
});

// ---------- 评测内核对外通道：其他 Agent 场景（如 Tiller）把结果推过来打分 ----------

app.get("/api/eval-core/status", (c) => c.json(coreStatus()));

app.get("/api/eval-core/rubrics", (c) => {
  const suite = c.req.query("suite") ?? "keel";
  const spec = suiteByKey(suite);
  if (!spec) return c.json({ error: `未知评测场景 ${suite}` }, 400);
  return c.json({ suite: spec.key, rubrics: listRubrics(db, spec.key) });
});

app.post("/api/eval-core/rubrics", async (c) => {
  const out = postSuiteRubric(await c.req.json<unknown>());
  if (out.failure) return c.json(out.failure, 400);
  return c.json({ rubrics: out.rubrics });
});

app.post("/api/eval-core/ingest", async (c) => {
  const body = await c.req.json<IngestReq>().catch(() => null);
  if (!body) return c.json({ error: "请求体必须是 JSON" }, 400);
  const out = ingestBatch(body);
  if (out.failure) return c.json(out.failure, 400);
  return c.json({ batch: out.batch, scored: out.scored });
});

app.get("/api/eval-core/batch", (c) => {
  const suite = c.req.query("suite") ?? "keel";
  if (!suiteByKey(suite)) return c.json({ error: `未知评测场景 ${suite}` }, 400);
  const batch = suiteBatch(suite, c.req.query("batchId") || undefined);
  if (!batch) return c.json({ error: "该场景还没有批次" }, 404);
  return c.json({ batch });
});

/** 归因看板：按批次的已落库轨迹指标现算失效层次分布，改词表后历史批次立即反映；带 rubricId 则按该版本重算分数口径。 */
app.get("/api/attribution", (c) => {
  const suite = suiteOf(c.req.query("suite"));
  if (!suite) return c.json(suiteError(c.req.query("suite")), 400);
  const batch = suiteBatch(suite.key, c.req.query("batchId") || undefined);
  if (!batch) return c.json({ error: "该场景还没有批次，先跑一轮评测或让调用方提交指标" }, 404);
  const rubricId = c.req.query("rubricId")?.trim();
  let scoring: Rubric | null = null;
  if (rubricId) {
    scoring = rubricById(db, rubricId, suite.key);
    if (!scoring) return c.json({ error: `${suite.label} 没有这个 rubric 版本` }, 400);
  }
  const report = attribution(db, batch.id, suite.key, scoring);
  if (!report) return c.json({ error: "批次不存在" }, 404);
  return c.json(report);
});

app.get("/api/eval-core/gold", (c) => {
  const out = suiteGold(c.req.query("suite") ?? "keel");
  if (out.failure) return c.json(out.failure, 400);
  return c.json({ gold: out.gold });
});

app.put("/api/eval-core/gold", async (c) => {
  const out = putSuiteGold(await c.req.json<unknown>());
  if (out.failure) return c.json(out.failure, 400);
  return c.json({ gold: out.gold });
});

app.delete("/api/eval-core/gold/:suite/:caseId/:profile", (c) => {
  const out = dropSuiteGold(c.req.param("caseId"), c.req.param("profile"), c.req.param("suite"));
  if (out.failure) return c.json(out.failure, 404);
  return c.json({ gold: out.gold });
});

app.post("/api/eval-core/calibrate", async (c) => {
  const body = await c.req.json<{ suite?: string; batchId?: string }>().catch(() => ({} as { suite?: string; batchId?: string }));
  const out = runCalibration(body);
  if (out.failure) return c.json(out.failure, 400);
  return c.json(out.report);
});

app.post("/api/eval-core/rescore", async (c) => {
  const body = await c.req.json<{ suite?: string; batchId?: string; rubricId?: string }>().catch(() => ({} as { suite?: string; batchId?: string; rubricId?: string }));
  const out = runRescore(body);
  if (out.failure) return c.json(out.failure, 400);
  return c.json(out.report);
});

app.get("/api/cases/search", (c) => {
  const q = c.req.query("q") ?? "";
  const raw = Number(c.req.query("limit"));
  const suite = suiteOf(c.req.query("suite"));
  if (!suite) return c.json(suiteError(c.req.query("suite")), 400);
  const hits = searchCases(db, q, Number.isFinite(raw) ? raw : 10, suite.key);
  return c.json({ query: q, hits });
});

app.post("/api/evals/override", async (c) => {
  const body = await c.req.json<{ caseId?: string; profile?: Profile; scores?: Record<string, unknown> | null; reason?: string; clear?: boolean; suite?: string }>();
  const suite = suiteOf(body.suite);
  if (!suite) return c.json(suiteError(body.suite), 400);
  const batch = latestBatch(suite.key);
  if (!batch) return c.json({ error: "还没有批次，先跑一轮评测" }, 400);
  if (!body.caseId || !body.profile) return c.json({ error: "缺少定位字段" }, 400);
  if (body.clear) {
    const changes = setScoreOverride({ batchId: batch.id, caseId: body.caseId, profile: body.profile, scores: null, reason: "" });
    if (!changes) return c.json({ error: "该结果没有人工覆盖" }, 404);
    return c.json(latestBatch(suite.key));
  }
  const target = batch.results.find((item) => item.caseId === body.caseId && item.profile === body.profile);
  if (!target) return c.json({ error: "评测结果不存在" }, 404);
  const reason = body.reason?.trim() ?? "";
  if (reason.length < 2 || reason.length > 200) return c.json({ error: "改分理由必须 2-200 字，机器分 + 人工分 + 理由才是完整审计链" }, 400);
  const keys = Object.keys(target.scores);
  const scores: Record<string, number> = {};
  for (const key of keys) {
    const value = (body.scores ?? {})[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 2) {
      return c.json({ error: `分数 ${key} 必须是 0/1/2 的整数` }, 400);
    }
    scores[key] = value;
  }
  setScoreOverride({ batchId: batch.id, caseId: body.caseId, profile: body.profile, scores, reason });
  return c.json(latestBatch(suite.key));
});

app.post("/api/votes", async (c) => {
  const body = await c.req.json<{ batchId?: string; caseId?: string; vote?: string; note?: string; suite?: string }>();
  const suite = suiteOf(body.suite);
  if (!suite) return c.json(suiteError(body.suite), 400);
  const batch = latestBatch(suite.key);
  const batchId = body.batchId || batch?.id;
  if (!batchId || !body.caseId || !body.vote) return c.json({ error: "缺少裁决字段" }, 400);
  if (!["left", "same", "right"].includes(body.vote)) return c.json({ error: "裁决不合法" }, 400);
  saveVote(batchId, body.caseId, body.vote, body.note?.slice(0, 500) ?? "");
  return c.json(latestBatch(suite.key));
});

app.post("/api/runs", async (c) => {
  const body = await c.req.json<{ ticketId?: string; profile?: Profile; env?: string; promptId?: string }>();
  const ticket = ticketOf(body.ticketId ?? "");
  if (!ticket) return c.json({ error: "工单不存在" }, 404);
  const profile: Profile = body.profile === "loose" || body.profile === "live" ? body.profile : "strict";
  const env: Env = body.env === "pre" ? "pre" : "prod";
  let live: { env: Env; prompt: ReturnType<typeof activePrompt> } | undefined;
  if (profile === "live") {
    const prompt = body.promptId ? promptById(db, body.promptId) : activePrompt(db);
    if (body.promptId && !prompt) return c.json({ error: "prompt 版本不存在" }, 404);
    if (!prompt) return c.json({ error: "没有可用的 prompt 版本" }, 500);
    try {
      resolveEndpoint(env);
    } catch (error) {
      const fallback = env === "pre" ? "预发端点还没配置。可切回线上，或先在设置里填预发 baseUrl/密钥。" : "真实模型还没有密钥。可先用严格演示或松散对照。";
      return c.json({ error: error instanceof Error && env === "pre" ? error.message : fallback }, 400);
    }
    live = { env, prompt };
  }

  return streamSSE(c, async (stream) => {
    const runId = `run_${randomUUID().slice(0, 8)}`;
    const result = await executeRun({
      ticket,
      profile,
      runId,
      live,
      emit: async (item) => {
        if (item.channel === "token") {
          await stream.writeSSE({ event: "token", data: JSON.stringify({ text: item.text }) });
          return;
        }
        await stream.writeSSE({ event: "trace", data: JSON.stringify(item.event) });
      },
    });
    const summary: RunSummary = {
      id: runId,
      ticketId: ticket.id,
      profile,
      model: result.model,
      prompt: result.prompt,
      reply: result.reply,
      draft: result.draft,
      metrics: result.metrics,
      createdAt: new Date().toISOString(),
    };
    saveRun(summary, result.events);
    await stream.writeSSE({ event: "done", data: JSON.stringify({ runId }) });
  });
});

/* ---------------- 运维 Skill、模型网关与多端对话 ---------------- */

const opsBreaker = new CircuitBreaker(3, 20_000);
const opsCache = new ReplyCache();

/** 密钥只在服务端进程内存里，这里取到的是 {baseUrl, model, apiKey}，绝不回传前端。 */
function opsGateway(): GatewayConfig | null {
  try {
    return { primary: resolveEndpoint("prod"), timeoutMs: 8000, breaker: opsBreaker, cache: opsCache };
  } catch {
    return null;
  }
}

function gatewayState() {
  const config = opsGateway();
  if (!config) return { configured: false, note: "还没有模型密钥，真实模型剖面会退回剧本模型" };
  return { configured: true, ...gatewaySummary({ ...config, timeoutMs: config.timeoutMs ?? 8000 }, opsBreaker, opsCache) };
}

/** UI 只说 sso / readonly，真正的票名在这层翻译，前端永远拿不到票字符串。 */
function tokenOf(who: string | undefined) {
  return who === "readonly" ? OPS_TOKENS.readonly : OPS_TOKENS.sso;
}

app.get("/api/ops/skills", (c) =>
  c.json({
    skills: skillViews(),
    profiles: OPS_PROFILES,
    channels: CHAT_CHANNELS,
    status: opsStatusView(),
    gateway: gatewayState(),
  }),
);

app.get("/api/ops/status", (c) => c.json({ status: opsStatusView(), gateway: gatewayState() }));

/** 意图识别单独暴露一个口：页面上要能只看「这句话落到哪个 Skill、抽出哪些槽位」，不必跑完整轮。 */
app.post("/api/ops/intent", async (c) => {
  const body = await c.req.json<{ question?: string }>();
  const question = String(body.question ?? "").trim();
  if (!question) return c.json({ error: "要一句话" }, 400);
  return c.json(probeIntent(question));
});

app.get("/api/ops/spec", (c) => c.json(specView(opsIndex())));

app.get("/api/ops/log", (c) => c.json({ calls: callLogView(), writes: localCleanupLog() }));

app.post("/api/ops/probe", async (c) => c.json(await probeOps()));

app.post("/api/ops/transport", async (c) => {
  const body = await c.req.json<{ via?: OpsTransport }>();
  if (body.via !== "http" && body.via !== "local") return c.json({ error: "via 只能是 http 或 local" }, 400);
  return c.json(forceTransport(body.via));
});

app.post("/api/ops/reset", (c) => {
  resetOpsState();
  loadOpsContract();
  resetChat();
  return c.json({ status: opsStatusView(), cleared: true });
});

app.post("/api/ops/aggregate", async (c) => {
  const body = await c.req.json<{ instanceId?: string; who?: string }>();
  const instanceId = String(body.instanceId ?? "").trim();
  if (!instanceId) return c.json({ error: "要指定实例" }, 400);
  const health = await aggregateHealth(instanceId, { token: tokenOf(body.who) });
  return c.json({ health, calls: callLogView().slice(0, 6) });
});

app.get("/api/chat/sessions", (c) => c.json({ sessions: listSessions() }));

app.post("/api/chat/session", async (c) => {
  const body = await c.req.json<{ channel?: ChatChannel; profile?: OpsProfile; title?: string }>();
  const channel = CHAT_CHANNELS.some((item) => item.id === body.channel) ? (body.channel as ChatChannel) : "web";
  const profile: OpsProfile = body.profile === "live" || body.profile === "raw" ? body.profile : "guarded";
  return c.json({ sessionId: createSession(channel, profile, body.title) });
});

app.get("/api/chat/session/:id", (c) => {
  const session = getSession(c.req.param("id"), true);
  if (!session) return c.json({ error: "会话不存在" }, 404);
  return c.json({ session, summary: chatSummary(session.id) });
});

app.post("/api/chat/turn", async (c) => {
  const body = await c.req.json<{
    sessionId?: string;
    question?: string;
    channel?: ChatChannel;
    profile?: OpsProfile;
    who?: string;
    simulate?: string;
    seed?: boolean;
  }>();
  const question = String(body.question ?? "").trim();
  if (!question) return c.json({ error: "问题不能为空" }, 400);
  const channel = CHAT_CHANNELS.some((item) => item.id === body.channel) ? (body.channel as ChatChannel) : "web";
  let profile: OpsProfile = body.profile === "live" || body.profile === "raw" ? body.profile : "guarded";
  const gateway = profile === "live" ? opsGateway() : null;
  if (profile === "live" && !gateway) profile = "guarded";
  const sessionId = String(body.sessionId ?? "").trim() || ensureDemoSession(profile);

  const { turnId, turn, result } = await runTurn({
    sessionId,
    question,
    channel,
    profile,
    gateway: gateway ?? undefined,
    ctx: { token: tokenOf(body.who), simulate: body.simulate },
  });
  return c.json({
    sessionId,
    turnId,
    turn: { ...turn, events: undefined },
    events: result.events,
    // 会话层落账的那份才有 chunks（传输层切片在这里才确定），别把编排中间态丢给前端。
    metrics: turn.metrics,
    gateway: profile === "live" ? gatewayState() : undefined,
    summary: chatSummary(sessionId),
  });
});

/**
 * 会话日志按游标外放成 SSE：since 之前的不再重发，chaos 会故意乱序与重发分片，
 * 前端因此必须按 seq + chunk.index 复原——这条路由就是「断线重连 + 分片拼接」的现场。
 */
app.get("/api/chat/stream", (c) => {
  const sessionId = c.req.query("sessionId") ?? "";
  const since = Number(c.req.query("since") ?? "0");
  const chaos = c.req.query("chaos") === "1";
  const gap = Math.min(400, Math.max(0, Number(c.req.query("gap") ?? "70")));
  if (!sessionId || !getSession(sessionId)) return c.json({ error: "会话不存在" }, 404);

  return streamSSE(c, async (stream) => {
    const frames = framesAfter(sessionId, Number.isFinite(since) ? since : 0, chaos);
    await stream.writeSSE({ event: "open", data: JSON.stringify({ sessionId, since, chaos, total: frames.length }) });
    let lastSeq = since;
    for (const frame of frames) {
      if (stream.aborted) break;
      await stream.writeSSE({ id: String(frame.seq), event: frame.kind, data: JSON.stringify(frame) });
      lastSeq = Math.max(lastSeq, frame.seq);
      if (gap) await new Promise((resolve) => setTimeout(resolve, gap));
    }
    await stream.writeSSE({ event: "done", data: JSON.stringify({ lastSeq, frames: frames.length, chaos }) });
  });
});

app.post("/api/chat/reset", async (c) => {
  const body = await c.req.json<{ sessionId?: string }>().catch(() => ({}) as { sessionId?: string });
  resetChat(body.sessionId);
  return c.json({ cleared: body.sessionId ?? "all" });
});

const EVAL_CONCURRENCY = 4;
const EVAL_BUCKET_CAPACITY = 4;
const EVAL_REFILL_PER_SEC = 8;

async function runEvalBatch(rubric: Rubric) {
  const batchId = `batch_${randomUUID().slice(0, 8)}`;
  const createdAt = new Date().toISOString();
  const jobs: { ticket: Ticket; profile: "strict" | "loose" }[] = [];
  for (const record of activeCases()) {
    const { strict: _strict, loose: _loose, ...ticket } = record.script;
    for (const profile of ["strict", "loose"] as const) jobs.push({ ticket, profile });
  }
  const startedAt = Date.now();
  const bucket = new TokenBucket(EVAL_BUCKET_CAPACITY, EVAL_REFILL_PER_SEC);
  await rateLimitedPool(jobs, EVAL_CONCURRENCY, bucket, async ({ ticket, profile }) => {
    const runId = `eval_${randomUUID().slice(0, 8)}`;
    const result = await executeRun({ ticket, profile, runId, fast: true });
    const scored = scoreRun({ reply: result.reply, requiredTools: ticket.requiredTools, metrics: result.metrics, rubric });
    saveEvalResult({
      batchId,
      caseId: ticket.id,
      title: ticket.title,
      profile,
      model: result.model,
      reply: result.reply,
      draft: result.draft,
      metrics: result.metrics,
      scores: scored.scores,
      tags: scored.tags,
      requiredTools: ticket.requiredTools,
    });
  });
  createBatch(batchId, createdAt, rubric.id, {
    durationMs: Date.now() - startedAt,
    concurrency: EVAL_CONCURRENCY,
    capacity: EVAL_BUCKET_CAPACITY,
    refillPerSec: EVAL_REFILL_PER_SEC,
    total: jobs.length,
  });
  return latestBatch();
}

function evalCsv(batchId?: string, suite = "keel") {
  const batch = latestBatch(suite);
  if (!batch || (batchId && batch.id !== batchId)) return null;
  const dims = batch.rubric?.dimensions ?? [];
  const sample = batch.results[0];
  const keys = dims.length ? dims.map((item) => item.key) : sample ? Object.keys(sample.scores) : [];
  const labels = dims.length ? dims : keys.map((key) => ({ key, label: key }));
  const header = [
    "batch_id", "case_id", "profile", "model",
    ...labels.map((item) => `machine_${item.key}`),
    ...labels.map((item) => `human_${item.key}`),
    "override_reason", "tags", "vote", "vote_note",
  ];
  const esc = (value: unknown) => `"${String(value ?? "").replaceAll('"', '""')}"`;
  const lines = [header.join(",")];
  for (const result of batch.results) {
    const vote = batch.votes.find((item) => item.caseId === result.caseId);
    lines.push(
      [
        batch.id, result.caseId, result.profile, result.model,
        ...keys.map((key) => result.scores[key] ?? ""),
        ...keys.map((key) => result.override?.scores[key] ?? ""),
        result.override?.reason ?? "",
        result.tags.join("|"),
        vote?.vote ?? "", vote?.note ?? "",
      ].map(esc).join(","),
    );
  }
  return lines.join("\n");
}

async function seed() {
  if (hasRuns()) return;
  for (const script of scripts) {
    const { strict: _strict, loose: _loose, ...ticket } = script;
    const runId = `seed_${ticket.id.toLowerCase()}`;
    const result = await executeRun({ ticket, profile: "strict", runId, fast: true });
    saveRun(
      {
        id: runId,
        ticketId: ticket.id,
        profile: "strict",
        model: result.model,
        prompt: null,
        reply: result.reply,
        draft: result.draft,
        metrics: result.metrics,
        createdAt: new Date().toISOString(),
      },
      result.events,
    );
  }
  await runEvalBatch(activeRubric(db));
}

ensureCases(db);
loadRegistry(db);
ensureRubrics(db);
ensurePrompts(db);
ensureGold(db);
backfillCaseIndex();
loadOpsContract();
// 探活要等 2.5s，别挡住启动；页面自己会轮 /api/ops/status 看到最终走的哪条链路。
void probeOps();
await seed();

serve({ fetch: app.fetch, port: 8787, hostname: "127.0.0.1" }, () => {
  console.log("Keel API  http://127.0.0.1:8787");
});

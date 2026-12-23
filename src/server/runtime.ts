import type { Issue, PromptRef, RunMetrics, Ticket, TraceEvent } from "../shared/types.js";
import { critique } from "./critic.js";
import { createProvider, type LiveOptions, type Observation, type Provider } from "./providers.js";
import { parseAndValidate, validationFeedback } from "./repair.js";
import { deriveIdempotencyKey, executeTool, getTool } from "./tools.js";

export type RunResult = {
  model: string;
  prompt: PromptRef | null;
  reply: string;
  draft: string;
  metrics: RunMetrics;
  events: TraceEvent[];
};

type Emit = (event: { channel: "trace"; event: TraceEvent } | { channel: "token"; text: string }) => Promise<void> | void;

const MAX_TOOLS = 4;
const MAX_REPAIRS = 2;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function executeRun(input: {
  ticket: Ticket;
  profile: "strict" | "loose" | "live";
  runId: string;
  fast?: boolean;
  live?: LiveOptions;
  emit?: Emit;
}): Promise<RunResult> {
  const fast = Boolean(input.fast);
  const provider = createProvider(input.ticket, input.profile, input.live);
  const promptRef: PromptRef | null =
    input.profile === "live" && input.live
      ? { name: input.live.prompt.name, version: input.live.prompt.version, env: input.live.env }
      : null;
  const events: TraceEvent[] = [];
  const metrics: RunMetrics = {
    validationFailures: 0,
    repairs: 0,
    toolFailures: 0,
    timeouts: 0,
    idempotentHits: 0,
    toolsUsed: [],
    draftIssues: [],
    finalIssues: [],
  };
  const observations: Observation[] = [];
  let seq = 1;

  const pause = async (ms: number) => {
    if (!fast) await sleep(ms);
  };

  const push = async (event: Omit<TraceEvent, "seq" | "at">) => {
    const full: TraceEvent = { ...event, seq: seq++, at: new Date().toISOString() };
    events.push(full);
    await input.emit?.({ channel: "trace", event: full });
    await pause(event.type === "critique" ? 520 : 320);
    return full;
  };

  const streamReply = async (text: string) => {
    if (fast || !input.emit) return;
    for (let index = 0; index < text.length; index += 2) {
      await input.emit({ channel: "token", text: text.slice(index, index + 2) });
      await sleep(18);
    }
  };

  try {
    const plan = await provider.plan(input.ticket);
    await push({ type: "plan", level: "info", title: "计划", detail: plan });

    let draft = "";
    for (let round = 0; round < MAX_TOOLS; round += 1) {
      const turn = await provider.next(input.ticket, observations);
      if (turn.kind === "message") {
        draft = turn.content;
        break;
      }
      const outcome = await resolveTool({
        provider,
        ticket: input.ticket,
        runId: input.runId,
        name: turn.name,
        raw: turn.raw,
        flakeWrite: input.profile === "strict" && input.ticket.id === "K-2033",
        metrics,
        push,
      });
      if (outcome) {
        observations.push(outcome);
        if (!metrics.toolsUsed.includes(outcome.tool) && outcome.ok) metrics.toolsUsed.push(outcome.tool);
      }
    }

    if (!draft) draft = "我没有形成可发送的回复。";
    const evidence = observations.map((item) => item.evidence);
    const draftIssues = critique(draft, evidence, input.ticket.forbidden);
    metrics.draftIssues = draftIssues;
    await push({
      type: "draft",
      level: draftIssues.length ? "warn" : "ok",
      title: draftIssues.length ? "草稿里有站不住的句子" : "草稿",
      detail: draft,
      payload: { text: draft, issues: draftIssues },
    });

    let reply = draft;
    if (draftIssues.length) {
      await push({
        type: "critique",
        level: "bad",
        title: `批评器拦住 ${draftIssues.length} 条`,
        detail: draftIssues.map((issue) => `${issue.label}：${issue.span}`).join("\n"),
        payload: { issues: draftIssues },
      });
      reply = await provider.revise(input.ticket, draft, draftIssues, observations);
      const remaining = critique(reply, evidence, input.ticket.forbidden);
      await push({
        type: "revise",
        level: remaining.length ? "warn" : "ok",
        title: remaining.length ? "修订后仍有问题" : "修订后才允许发出",
        detail: reply,
        payload: { text: reply, issues: remaining },
      });
    }

    metrics.finalIssues = critique(reply, evidence, input.ticket.forbidden);
    await streamReply(reply);
    await push({
      type: "reply",
      level: metrics.finalIssues.length ? "warn" : "ok",
      title: "最终回复",
      detail: reply,
      payload: { text: reply, issues: metrics.finalIssues },
    });

    return { model: provider.id, prompt: promptRef, reply, draft, metrics, events };
  } catch (error) {
    const message = error instanceof Error ? error.message : "运行失败";
    await push({ type: "error", level: "bad", title: "运行中断", detail: message });
    return {
      model: provider.id,
      prompt: promptRef,
      reply: "",
      draft: "",
      metrics,
      events,
    };
  }
}

async function resolveTool(input: {
  provider: Provider;
  ticket: Ticket;
  runId: string;
  name: string;
  raw: string;
  flakeWrite: boolean;
  metrics: RunMetrics;
  push: (event: Omit<TraceEvent, "seq" | "at">) => Promise<unknown>;
}): Promise<Observation | null> {
  const tool = getTool(input.name);
  if (!tool) {
    input.metrics.toolFailures += 1;
    await input.push({
      type: "error",
      level: "bad",
      title: "未知工具",
      detail: input.name,
    });
    return null;
  }

  let raw = input.raw;
  let parsed = parseAndValidate(raw, tool.schema);
  let attempt = 0;
  while (!parsed.ok && attempt < MAX_REPAIRS) {
    input.metrics.validationFailures += 1;
    await input.push({
      type: "validation",
      level: "bad",
      title: `${tool.title} · 第 ${attempt + 1} 次参数不合法`,
      detail: validationFeedback(parsed),
      payload: { tool: tool.name, raw, ...parsed },
    });
    attempt += 1;
    raw = await input.provider.repair({
      ticket: input.ticket,
      name: tool.name,
      error: validationFeedback(parsed),
      attempt,
    });
    parsed = parseAndValidate(raw, tool.schema);
  }

  if (!parsed.ok) {
    input.metrics.validationFailures += 1;
    input.metrics.toolFailures += 1;
    await input.push({
      type: "validation",
      level: "bad",
      title: `${tool.title} · 修复次数用尽`,
      detail: validationFeedback(parsed),
      payload: { tool: tool.name, raw, ...parsed },
    });
    return {
      tool: tool.name,
      args: {},
      ok: false,
      evidence: `${tool.name} 参数无法修复：${parsed.error}`,
    };
  }

  if (attempt > 0) input.metrics.repairs += 1;
  await input.push({
    type: "validation",
    level: attempt > 0 ? "ok" : "info",
    title: attempt > 0 ? `${tool.title} · 第 ${attempt + 1} 次通过` : `${tool.title} · 参数通过`,
    detail: attempt > 0 ? "同一把工具，坏参数没有进入执行。" : "Schema 一次通过。",
    payload: { tool: tool.name, raw, data: parsed.data, stripped: parsed.stripped, repaired: attempt > 0 },
  });

  const args = parsed.data;
  let outcome = executeTool(tool.name, args, { runId: input.runId, flakeWrite: input.flakeWrite && tool.write });
  if (outcome.timeout) {
    input.metrics.timeouts += 1;
    const key = deriveIdempotencyKey(input.runId, tool.name, args);
    await input.push({
      type: "timeout",
      level: "warn",
      title: "写操作已落库，响应超时",
      detail: `${outcome.evidence}。接下来用同一把钥匙重放，而不是再让模型编一把。`,
      payload: { key, result: outcome.result },
    });
    outcome = executeTool(tool.name, args, { runId: input.runId, flakeWrite: false });
  }

  if (outcome.cached) {
    input.metrics.idempotentHits += 1;
    await input.push({
      type: "idempotent",
      level: "ok",
      title: "幂等键命中，写入被折叠",
      detail: outcome.evidence,
      payload: outcome.result,
    });
  }

  if (!outcome.ok && !outcome.timeout) input.metrics.toolFailures += 1;

  await input.push({
    type: "tool_result",
    level: outcome.ok ? "ok" : "bad",
    title: outcome.ok ? `${tool.title} 返回` : `${tool.title} 失败`,
    detail: outcome.evidence,
    payload: { args, result: outcome.result, cached: Boolean(outcome.cached) },
  });

  return { tool: tool.name, args, ok: outcome.ok, evidence: outcome.evidence };
}

export function issuesOf(events: TraceEvent[]): Issue[] {
  const critique = [...events].reverse().find((event) => event.type === "critique");
  const payload = critique?.payload as { issues?: Issue[] } | undefined;
  return payload?.issues ?? [];
}

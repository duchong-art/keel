import { randomUUID } from "node:crypto";
import type { ChatChannel, ChatEvent, OpsChart, OpsMetrics, OpsSession, OpsTurn, TraceLevel, RepairLevel } from "../shared/types.js";
import { db } from "./db.js";
import { runOpsTurn, type OpsProfile, type OpsTurnResult } from "./agent.js";
import type { GatewayConfig } from "./gateway.js";
import type { OpsCallContext } from "./opsclient.js";

/**
 * 多端对话的落地层：会话与轨迹只有一份，落在 SQLite 里；三个端各自拿着一个游标读同一份日志。
 * 这么设计是为了让「断线重连」「分片拼接」「弱网上下文一致」这三个说法能被真的演示出来：
 *   - 事件带会话内单调递增的 seq，重连时只说 since=lastSeen 就能补齐漏掉的片段
 *   - 回复正文在传输层切成分片，乱序与重复由前端按 seq + index 复原，拼不出第二种结果
 *   - 上下文不在任何一个端的内存里，换端、刷新、掉线都不影响下一轮提问
 */

db.exec(`
  CREATE TABLE IF NOT EXISTS chat_sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    channel TEXT NOT NULL,
    profile TEXT NOT NULL,
    created_at TEXT NOT NULL,
    seq INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS chat_turns (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    question TEXT NOT NULL,
    reply TEXT NOT NULL,
    draft TEXT NOT NULL,
    skill TEXT,
    chart TEXT,
    metrics TEXT NOT NULL,
    model TEXT NOT NULL,
    degraded INTEGER NOT NULL DEFAULT 0,
    last_seq INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS chat_events (
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    turn_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (session_id, seq)
  );
  CREATE INDEX IF NOT EXISTS chat_turns_session ON chat_turns (session_id, created_at);
`);

const CHUNK_SIZE = 5;

export type StreamChunk = { index: number; count: number; text: string; total: number };

export type StreamFrame = {
  seq: number;
  turnId: string;
  kind: ChatEvent["kind"];
  title?: string;
  detail?: string;
  level?: TraceLevel;
  stage?: RepairLevel;
  payload?: unknown;
  chunk?: StreamChunk;
  at: string;
};

function now() {
  return new Date().toISOString();
}

/** 按码点切，不按 UTF-16 单元切——否则 emoji 与生僻字会被劈成半个。 */
export function splitChunks(text: string, size = CHUNK_SIZE): StreamChunk[] {
  const runes = Array.from(text);
  if (!runes.length) return [];
  const count = Math.ceil(runes.length / size);
  return Array.from({ length: count }, (_, index) => ({
    index,
    count,
    text: runes.slice(index * size, index * size + size).join(""),
    total: runes.length,
  }));
}

function nextSeq(sessionId: string): number {
  const row = db.prepare("SELECT seq FROM chat_sessions WHERE id = ?").get(sessionId) as { seq: number } | undefined;
  return (row?.seq ?? 0) + 1;
}

export function createSession(channel: ChatChannel, profile: OpsProfile, title = "新的运维会话"): string {
  const id = `chat_${randomUUID().slice(0, 8)}`;
  db.prepare("INSERT INTO chat_sessions (id, title, channel, profile, created_at, seq) VALUES (?, ?, ?, ?, ?, 0)").run(id, title, channel, profile, now());
  return id;
}

function ensureSession(sessionId: string, channel: ChatChannel, profile: OpsProfile, question: string) {
  const row = db.prepare("SELECT id FROM chat_sessions WHERE id = ?").get(sessionId);
  if (row) return;
  const title = question.slice(0, 18) || "运维会话";
  db.prepare("INSERT INTO chat_sessions (id, title, channel, profile, created_at, seq) VALUES (?, ?, ?, ?, ?, 0)").run(sessionId, title, channel, profile, now());
}

export function listSessions(limit = 20): { id: string; title: string; channel: ChatChannel; profile: OpsProfile; createdAt: string; seq: number; turns: number }[] {
  const rows = db
    .prepare(
      `SELECT s.id, s.title, s.channel, s.profile, s.created_at, s.seq,
              (SELECT COUNT(*) FROM chat_turns t WHERE t.session_id = s.id) AS turns
       FROM chat_sessions s ORDER BY s.created_at DESC LIMIT ?`,
    )
    .all(limit) as Record<string, unknown>[];
  return rows.map((row) => ({
    id: String(row.id),
    title: String(row.title),
    channel: String(row.channel) as ChatChannel,
    profile: String(row.profile) as OpsProfile,
    createdAt: String(row.created_at),
    seq: Number(row.seq),
    turns: Number(row.turns),
  }));
}

export function getSession(sessionId: string, withEvents = false): OpsSession | null {
  const head = db.prepare("SELECT * FROM chat_sessions WHERE id = ?").get(sessionId) as Record<string, unknown> | undefined;
  if (!head) return null;
  const rows = db.prepare("SELECT * FROM chat_turns WHERE session_id = ? ORDER BY created_at ASC").all(sessionId) as Record<string, unknown>[];
  const turns: OpsTurn[] = rows.map((row) => ({
    messageId: String(row.id),
    sessionId,
    channel: String(row.channel) as ChatChannel,
    question: String(row.question),
    skill: (row.skill as string) ?? null,
    reply: String(row.reply),
    draft: String(row.draft),
    chart: row.chart ? (JSON.parse(String(row.chart)) as OpsChart) : null,
    metrics: JSON.parse(String(row.metrics)) as OpsMetrics,
    model: String(row.model),
    degraded: Boolean(row.degraded),
    createdAt: String(row.created_at),
    lastSeq: Number(row.last_seq),
    ...(withEvents ? { events: eventsOf(sessionId, String(row.id)) } : {}),
  }));
  return {
    id: String(head.id),
    title: String(head.title),
    channel: String(head.channel) as ChatChannel,
    createdAt: String(head.created_at),
    turns,
  };
}

export function eventsOf(sessionId: string, turnId?: string): ChatEvent[] {
  const rows = turnId
    ? (db.prepare("SELECT payload FROM chat_events WHERE session_id = ? AND turn_id = ? ORDER BY seq ASC").all(sessionId, turnId) as { payload: string }[])
    : (db.prepare("SELECT payload FROM chat_events WHERE session_id = ? ORDER BY seq ASC").all(sessionId) as { payload: string }[]);
  return rows.map((row) => JSON.parse(row.payload) as ChatEvent);
}

/** 一轮对话：编排产出的事件按会话级 seq 落账，回复的分片数在这里就定下来，免得前后端两套数法。 */
export async function runTurn(input: {
  sessionId: string;
  question: string;
  channel: ChatChannel;
  profile: OpsProfile;
  fast?: boolean;
  gateway?: GatewayConfig;
  ctx?: OpsCallContext;
}): Promise<{ turnId: string; turn: OpsTurn; result: OpsTurnResult }> {
  ensureSession(input.sessionId, input.channel, input.profile, input.question);
  const turnId = `turn_${randomUUID().slice(0, 8)}`;
  const result = await runOpsTurn({
    question: input.question,
    sessionId: input.sessionId,
    channel: input.channel,
    profile: input.profile,
    fast: input.fast ?? true,
    gateway: input.gateway,
    ctx: input.ctx,
  });
  const chunks = splitChunks(result.reply);
  const metrics: OpsMetrics = { ...result.metrics, chunks: chunks.length };

  let seq = nextSeq(input.sessionId);
  const at = now();
  for (const event of result.events) {
    const stamped: ChatEvent = { ...event, seq };
    db.prepare("INSERT INTO chat_events (session_id, seq, turn_id, kind, payload) VALUES (?, ?, ?, ?, ?)").run(input.sessionId, seq, turnId, event.kind, JSON.stringify(stamped));
    seq += 1;
  }
  const lastSeq = seq - 1;
  db.prepare("UPDATE chat_sessions SET seq = ? WHERE id = ?").run(lastSeq, input.sessionId);

  const turn: OpsTurn = {
    messageId: turnId,
    sessionId: input.sessionId,
    channel: input.channel,
    question: input.question,
    skill: result.skill,
    reply: result.reply,
    draft: result.draft,
    chart: result.chart,
    metrics,
    model: result.model,
    degraded: result.degraded,
    createdAt: at,
    lastSeq,
  };
  db.prepare(
    `INSERT INTO chat_turns (id, session_id, channel, question, reply, draft, skill, chart, metrics, model, degraded, last_seq, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(turnId, input.sessionId, input.channel, input.question, result.reply, result.draft, result.skill, result.chart ? JSON.stringify(result.chart) : null, JSON.stringify(metrics), result.model, result.degraded ? 1 : 0, lastSeq, at);

  return { turnId, turn, result };
}

/**
 * 从 seq 游标开始还原传输帧。乱序与重复只发生在这一层——落账的日志始终是干净的，
 * 所以「断线重连补齐」和「弱网结果一致」可以被反复演示。
 */
export function framesAfter(sessionId: string, since = 0, chaos = false): StreamFrame[] {
  const rows = db
    .prepare("SELECT seq, turn_id, payload FROM chat_events WHERE session_id = ? AND seq > ? ORDER BY seq ASC")
    .all(sessionId, since) as { seq: number; turn_id: string; payload: string }[];

  const frames: StreamFrame[] = [];
  for (const row of rows) {
    const event = JSON.parse(row.payload) as ChatEvent;
    const base = { seq: row.seq, turnId: row.turn_id, at: event.at };
    if (event.kind === "reply") {
      const chunks = splitChunks(event.detail ?? "");
      chunks.forEach((chunk) => frames.push({ ...base, kind: "chunk", chunk, level: event.level }));
    }
    frames.push({ ...base, kind: event.kind, title: event.title, detail: event.detail, level: event.level, stage: event.stage, payload: event.payload });
  }
  return chaos ? scramble(frames) : frames;
}

/** 注入两种真实弱网会出现的畸形：相邻分片换序、随机把某个分片重发一次。 */
function scramble(frames: StreamFrame[]): StreamFrame[] {
  const out = frames.slice();
  for (let index = 0; index + 1 < out.length - 1; index += 1) {
    if (out[index].kind === "chunk" && out[index + 1].kind === "chunk" && index % 7 === 3) {
      [out[index], out[index + 1]] = [out[index + 1], out[index]];
    }
  }
  const target = out.findIndex((frame) => frame.kind === "chunk" && (frame.chunk?.index ?? 0) > 1);
  if (target >= 0) out.splice(target + 1, 0, out[target]);
  return out;
}

/** 会话汇总：页面顶部那排数字全部从这里来，前端不再自己算一遍。 */
export function chatSummary(sessionId: string) {
  const session = getSession(sessionId);
  if (!session) return null;
  const totals: Record<string, number> = {
    repairs: 0,
    validationFailures: 0,
    timeouts: 0,
    idempotentHits: 0,
    apiErrors: 0,
    gatewayFallbacks: 0,
    throttled: 0,
    chunks: 0,
    finalIssues: 0,
  };
  for (const turn of session.turns) {
    totals.repairs += turn.metrics.repairs;
    totals.validationFailures += turn.metrics.validationFailures;
    totals.timeouts += turn.metrics.timeouts;
    totals.idempotentHits += turn.metrics.idempotentHits;
    totals.apiErrors += turn.metrics.apiErrors;
    totals.gatewayFallbacks += turn.metrics.gatewayFallbacks;
    totals.throttled += turn.metrics.throttled;
    totals.chunks += turn.metrics.chunks;
    totals.finalIssues += turn.metrics.finalIssues.length;
  }
  return {
    sessionId,
    title: session.title,
    turns: session.turns.length,
    seq: session.turns.at(-1)?.lastSeq ?? 0,
    channels: [...new Set(session.turns.map((turn) => turn.channel))],
    totals,
  };
}

export function resetChat(sessionId?: string) {
  if (sessionId) {
    db.prepare("DELETE FROM chat_events WHERE session_id = ?").run(sessionId);
    db.prepare("DELETE FROM chat_turns WHERE session_id = ?").run(sessionId);
    db.prepare("DELETE FROM chat_sessions WHERE id = ?").run(sessionId);
    return;
  }
  db.exec("DELETE FROM chat_events; DELETE FROM chat_turns; DELETE FROM chat_sessions;");
}

/** 首轮演示用的默认会话：三端共用，页面一打开就有东西可看。 */
export function ensureDemoSession(profile: OpsProfile) {
  const existing = listSessions(50).find((item) => item.profile === profile);
  if (existing) return existing.id;
  return createSession("web", profile, "值班会话 · 磁盘水位");
}

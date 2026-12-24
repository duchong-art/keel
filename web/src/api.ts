import type { AttributionReport, CalibrationReport, CaseHit, EvalBatch, GoldLabel, Profile, ProfileId, PromptVersion, RescoreReport, Rubric, Scores, SettingsView, TicketDetail, ToolSpec, TraceEvent } from "../../src/shared/types";

export type TicketCard = {
  id: string;
  title: string;
  customer: string;
  stake: string;
};

export type CaseAdminCard = {
  id: string;
  title: string;
  customer: string;
  body: string;
  stake: string;
  forbidden: string[];
  requiredTools: string[];
  source: "fixture" | "jsonl";
  enabled: boolean;
  updatedAt: string;
};

export type ImportResult = { accepted: string[]; rejected: { line: number; error: string }[] };

async function readError(response: Response) {
  try {
    const body = (await response.json()) as { error?: string };
    return body.error || response.statusText;
  } catch {
    return response.statusText;
  }
}

export async function getTickets() {
  const response = await fetch("/api/tickets");
  if (!response.ok) throw new Error(await readError(response));
  return response.json() as Promise<TicketCard[]>;
}

export async function getTicket(id: string) {
  const response = await fetch(`/api/tickets/${id}`);
  if (!response.ok) throw new Error(await readError(response));
  return response.json() as Promise<TicketDetail>;
}

export async function getTools() {
  const response = await fetch("/api/tools");
  if (!response.ok) throw new Error(await readError(response));
  return response.json() as Promise<{ tools: ToolSpec[]; writes: { key: string; result: Record<string, unknown> }[] }>;
}

export async function getEvals(suite = "keel") {
  const response = await fetch(`/api/evals?suite=${encodeURIComponent(suite)}`);
  if (!response.ok) throw new Error(await readError(response));
  return response.json() as Promise<{ cases: TicketCard[]; batch: EvalBatch | null; suite: SuiteView }>;
}

export type SuiteView = { key: string; label: string; profiles: string[] };

export async function getSuites() {
  const response = await fetch("/api/eval-core/status");
  if (!response.ok) throw new Error(await readError(response));
  const body = (await response.json()) as {
    suites: { key: string; label: string; inRepo?: boolean; profiles: string[]; metrics: string[]; issueTypes: string[]; rubrics: number }[];
  };
  return body.suites;
}

export async function getCases() {
  const response = await fetch("/api/cases");
  if (!response.ok) throw new Error(await readError(response));
  return response.json() as Promise<{ cases: CaseAdminCard[] }>;
}

export async function getRubrics(suite = "keel") {
  const response = await fetch(`/api/rubrics?suite=${encodeURIComponent(suite)}`);
  if (!response.ok) throw new Error(await readError(response));
  return response.json() as Promise<{ rubrics: Rubric[] }>;
}

export async function createRubric(draft: unknown) {
  const response = await fetch("/api/rubrics", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(draft),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string; errors?: string[] } | null;
    throw new Error(body?.errors?.join("；") || body?.error || response.statusText);
  }
  return response.json() as Promise<{ rubrics: Rubric[] }>;
}

export async function rescore(input: { rubricId: string; suite?: string }) {
  const response = await fetch("/api/rubrics/rescore", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error(await readError(response));
  return response.json() as Promise<RescoreReport>;
}

export async function importCases(jsonl: string) {
  const response = await fetch("/api/cases/import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonl }),
  });
  if (!response.ok) throw new Error(await readError(response));
  return response.json() as Promise<ImportResult>;
}

export async function setCaseEnabled(id: string, enabled: boolean) {
  const response = await fetch(`/api/cases/${id}/enabled`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  if (!response.ok) throw new Error(await readError(response));
  return response.json() as Promise<{ cases: CaseAdminCard[] }>;
}

export async function deleteCase(id: string) {
  const response = await fetch(`/api/cases/${id}`, { method: "DELETE" });
  if (!response.ok) throw new Error(await readError(response));
  return response.json() as Promise<{ cases: CaseAdminCard[] }>;
}

export async function runEvals(rubricId?: string, suite = "keel") {
  const response = await fetch("/api/evals", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ rubricId, suite }),
  });
  if (!response.ok) throw new Error(await readError(response));
  return response.json() as Promise<EvalBatch>;
}

export async function searchCases(query: string, suite = "keel") {
  const response = await fetch(`/api/cases/search?q=${encodeURIComponent(query)}&suite=${encodeURIComponent(suite)}`);
  if (!response.ok) throw new Error(await readError(response));
  const body = (await response.json()) as { hits: CaseHit[] };
  return body.hits;
}

export async function saveVote(input: { batchId: string; caseId: string; vote: "left" | "same" | "right"; note: string; suite?: string }) {
  const response = await fetch("/api/votes", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error(await readError(response));
  return response.json() as Promise<EvalBatch>;
}

export async function saveOverride(input: { caseId: string; profile: string; scores?: Record<string, number> | null; reason?: string; clear?: boolean; suite?: string }) {
  const response = await fetch("/api/evals/override", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error(await readError(response));
  return response.json() as Promise<EvalBatch>;
}

export async function getGold(suite = "keel") {
  const response = await fetch(`/api/gold?suite=${encodeURIComponent(suite)}`);
  if (!response.ok) throw new Error(await readError(response));
  return response.json() as Promise<{ gold: GoldLabel[] }>;
}

export async function saveGold(input: { caseId: string; profile: ProfileId; scores: Scores; note: string; suite?: string }) {
  const response = await fetch("/api/gold", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error(await readError(response));
  return response.json() as Promise<{ gold: GoldLabel[] }>;
}

export async function deleteGold(caseId: string, profile: ProfileId, suite = "keel") {
  const response = await fetch(`/api/gold/${caseId}/${profile}?suite=${encodeURIComponent(suite)}`, { method: "DELETE" });
  if (!response.ok) throw new Error(await readError(response));
  return response.json() as Promise<{ gold: GoldLabel[] }>;
}

export async function runCalibration(suite = "keel") {
  const response = await fetch("/api/calibration", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ suite }),
  });
  if (!response.ok) throw new Error(await readError(response));
  return response.json() as Promise<CalibrationReport>;
}

export async function getAttribution(suite = "keel", rubricId?: string) {
  const params = new URLSearchParams({ suite });
  if (rubricId) params.set("rubricId", rubricId);
  const response = await fetch(`/api/attribution?${params.toString()}`);
  if (!response.ok) throw new Error(await readError(response));
  return response.json() as Promise<AttributionReport>;
}

export function exportCsvUrl(suite = "keel") {
  return `/api/evals/export?suite=${encodeURIComponent(suite)}`;
}

export async function getPrompts() {
  const response = await fetch("/api/prompts");
  if (!response.ok) throw new Error(await readError(response));
  return response.json() as Promise<{ prompts: PromptVersion[] }>;
}

export async function createPrompt(draft: { name: string; text: string }) {
  const response = await fetch("/api/prompts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(draft),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string; errors?: string[] } | null;
    throw new Error(body?.errors?.join("；") || body?.error || response.statusText);
  }
  return response.json() as Promise<{ prompts: PromptVersion[] }>;
}

export async function getSettings() {
  const response = await fetch("/api/settings");
  if (!response.ok) throw new Error(await readError(response));
  return response.json() as Promise<SettingsView>;
}

export async function saveSettings(input: { baseUrl: string; model: string; apiKey: string; preBaseUrl: string; preModel: string; preApiKey: string }) {
  const response = await fetch("/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error(await readError(response));
  return response.json() as Promise<SettingsView>;
}

export async function streamRun(
  ticketId: string,
  profile: Profile,
  onEvent: (event: string, data: unknown) => void,
  signal: AbortSignal,
  live?: { env: "prod" | "pre"; promptId?: string },
) {
  const response = await fetch("/api/runs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ticketId, profile, env: live?.env, promptId: live?.promptId }),
    signal,
  });
  if (!response.ok || !response.body) throw new Error(await readError(response));
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const chunks = buffer.split("\n\n");
    buffer = chunks.pop() ?? "";
    for (const chunk of chunks) {
      let event = "message";
      let data = "";
      for (const line of chunk.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        if (line.startsWith("data:")) data += line.slice(5).trim();
      }
      if (!data) continue;
      onEvent(event, JSON.parse(data) as unknown);
    }
  }
}

export function issuesFrom(events: TraceEvent[], type: "draft" | "reply" | "revise" | "critique") {
  const event = [...events].reverse().find((item) => item.type === type);
  const payload = event?.payload as { issues?: { span: string; label: string; type: string }[]; text?: string } | undefined;
  return { event, issues: payload?.issues ?? [], text: payload?.text ?? event?.detail ?? "" };
}

/* ---------- 运维对话场景 ---------- */

import type {
  ChatChannel,
  ChatEventKind,
  OpsAggregate,
  OpsChart,
  OpsMetrics,
  OpsSession,
  OpsSpecView,
  OpsStatus,
  OpsTransport,
  OpsTurn,
  RepairLevel,
  SkillView,
  TraceLevel,
} from "../../src/shared/types";

export type OpsProfileId = "guarded" | "raw" | "live";

export type OpsSkillsView = {
  skills: SkillView[];
  profiles: { id: OpsProfileId; label: string; hint: string }[];
  channels: { id: ChatChannel; label: string; note: string }[];
  status: OpsStatus;
  gateway: { configured: boolean; note?: string; state?: string; hits?: number; misses?: number };
};

export type OpsCallRow = {
  operationId: string;
  ok: boolean;
  code: string;
  via: OpsTransport;
  stale: boolean;
  ms: number;
  requestId: string;
  at: string;
};

export type StreamFrame = {
  seq: number;
  turnId: string;
  kind: ChatEventKind;
  title?: string;
  detail?: string;
  level?: TraceLevel;
  stage?: RepairLevel;
  payload?: unknown;
  chunk?: { index: number; count: number; text: string; total: number };
  at: string;
};

export type ChatTurnResponse = {
  sessionId: string;
  turnId: string;
  turn: OpsTurn;
  events: OpsTurn["events"];
  metrics: OpsMetrics;
  summary: { sessionId: string; title: string; turns: number; seq: number; channels: ChatChannel[]; totals: Record<string, number> } | null;
};

async function post<T>(url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  if (!response.ok) throw new Error(await readError(response));
  return response.json() as Promise<T>;
}

async function get<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(await readError(response));
  return response.json() as Promise<T>;
}

export const opsApi = {
  skills: () => get<OpsSkillsView>("/api/ops/skills"),
  status: () => get<{ status: OpsStatus; gateway: OpsSkillsView["gateway"] }>("/api/ops/status"),
  spec: () => get<OpsSpecView>("/api/ops/spec"),
  log: () => get<{ calls: OpsCallRow[]; writes: { key: string; receipt: Record<string, unknown> }[] }>("/api/ops/log"),
  probeBackend: () => post<OpsStatus>("/api/ops/probe"),
  setTransport: (via: OpsTransport) => post<OpsStatus>("/api/ops/transport", { via }),
  reset: () => post<{ status: OpsStatus; cleared: boolean }>("/api/ops/reset"),
  aggregate: (instanceId: string, who = "sso") => post<{ health: OpsAggregate; calls: OpsCallRow[] }>("/api/ops/aggregate", { instanceId, who }),
  intent: (question: string) => post<{ skill: string | null; slots: Record<string, string>; confidence: number; note: string }>("/api/ops/intent", { question }),
};

export const chatApi = {
  sessions: () => get<{ sessions: { id: string; title: string; channel: ChatChannel; profile: OpsProfileId; createdAt: string; seq: number; turns: number }[] }>("/api/chat/sessions"),
  create: (channel: ChatChannel, profile: OpsProfileId, title?: string) => post<{ sessionId: string }>("/api/chat/session", { channel, profile, title }),
  load: (id: string) => get<{ session: OpsSession; summary: ChatTurnResponse["summary"] }>(`/api/chat/session/${id}`),
  turn: (input: { sessionId?: string; question: string; channel: ChatChannel; profile: OpsProfileId; who?: string; simulate?: string }) =>
    post<ChatTurnResponse>("/api/chat/turn", input),
  reset: (sessionId?: string) => post<{ cleared: string }>("/api/chat/reset", { sessionId }),
  /** EventSource 只吃 GET，参数全进 query；since 就是这一端的游标。 */
  streamUrl: (sessionId: string, since: number, chaos: boolean, gap = 70) =>
    `/api/chat/stream?sessionId=${encodeURIComponent(sessionId)}&since=${since}&chaos=${chaos ? 1 : 0}&gap=${gap}`,
};

export type { OpsChart };

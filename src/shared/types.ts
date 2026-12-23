export type Profile = "strict" | "loose" | "live";

export type TraceLevel = "info" | "ok" | "warn" | "bad";

export type Issue = {
  type: "unsupported_claim" | "instruction_violation";
  span: string;
  label: string;
};

export type TraceEvent = {
  seq: number;
  type:
    | "plan"
    | "validation"
    | "tool_result"
    | "timeout"
    | "idempotent"
    | "draft"
    | "critique"
    | "revise"
    | "reply"
    | "error"
    | "note";
  title: string;
  detail?: string;
  level: TraceLevel;
  payload?: unknown;
  at: string;
};

export type RunMetrics = {
  validationFailures: number;
  repairs: number;
  toolFailures: number;
  timeouts: number;
  idempotentHits: number;
  toolsUsed: string[];
  draftIssues: Issue[];
  finalIssues: Issue[];
};

export type Scores = {
  primary: 0 | 1 | 2;
  factuality: 0 | 1 | 2;
  instruction: 0 | 1 | 2;
};

export type Ticket = {
  id: string;
  title: string;
  customer: string;
  body: string;
  stake: string;
  forbidden: string[];
  requiredTools: string[];
};

export type RunSummary = {
  id: string;
  ticketId: string;
  profile: Profile;
  model: string;
  reply: string;
  draft: string;
  metrics: RunMetrics;
  createdAt: string;
};

export type TicketDetail = {
  ticket: Ticket;
  run: RunSummary | null;
  events: TraceEvent[];
};

export type ToolSpec = {
  name: string;
  title: string;
  description: string;
  write: boolean;
  schema: Record<string, unknown>;
};

export type EvalResult = {
  id: number;
  evalRunId: string;
  caseId: string;
  profile: Profile;
  model: string;
  reply: string;
  draft: string;
  metrics: RunMetrics;
  scores: Scores;
  tags: string[];
};

export type CaseHit = {
  batchId: string;
  caseId: string;
  profile: Profile;
  title: string;
  tags: string[];
  snippet: string;
  score: number;
};

export type EvalBatch = {
  id: string;
  createdAt: string;
  results: EvalResult[];
  votes: { caseId: string; vote: "left" | "same" | "right"; note: string }[];
};

export type SettingsView = {
  baseUrl: string;
  model: string;
  hasKey: boolean;
};

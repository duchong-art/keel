export type Profile = "strict" | "loose" | "live";

/** 评测内核可服务多个 Agent 场景，每个场景有自己的 profile 名与指标词表，故此处放宽为字符串。 */
export type ProfileId = string;
export type SuiteKey = string;

export type TagRule =
  | { kind: "issue"; issueType: string; label: string; l1Prefix?: boolean }
  | { kind: "metric"; metric: string; label: string }
  | { kind: "missingTools"; label: string };

export type SuiteSpec = {
  key: SuiteKey;
  label: string;
  profiles: string[];
  metrics: string[];
  issueTypes: string[];
  hasRequiredTools: boolean;
  tagRules: TagRule[];
};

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

/** 打分时可跨场景求值的指标包：Keel 用 RunMetrics，外部 suite 传自己的键。 */
export type RubricMetrics = Partial<RunMetrics> & Record<string, unknown>;

export type Scores = Record<string, number>;

export type Severity = "L1" | "L2";

export type KeelMetric = "toolFailures" | "validationFailures" | "timeouts" | "idempotentHits" | "repairs";
/** 指标名与失效类型由 suite 声明（见 server/suites.ts），运行时按场景词表校验，类型层保留 Keel 自动补全。 */
export type RubricMetricId = KeelMetric | (string & {});
export type RubricIssueTypeId = Issue["type"] | "any" | (string & {});

export type RubricPredicate =
  | { type: "always" }
  | { type: "replyNonEmpty" }
  | { type: "noMissingRequiredTools" }
  | {
      type: "metric";
      metric: RubricMetricId;
      op: "eq" | "lte" | "gte";
      value: number;
    }
  | {
      type: "issueCount";
      issueType: RubricIssueTypeId;
      severity?: Severity;
      op: "eq" | "lte" | "gte";
      value: number;
    }
  | { type: "all"; of: RubricPredicate[] };

export type RubricLevel = { score: number; when: RubricPredicate; note: string };

export type RubricDimension = { key: string; label: string; levels: RubricLevel[] };

export type Rubric = {
  id: string;
  suite: SuiteKey;
  name: string;
  version: number;
  severity: Record<string, Severity>;
  dimensions: RubricDimension[];
  createdAt: string;
};

export type RubricSummary = { id: string; suite: SuiteKey; name: string; version: number; dimensions: { key: string; label: string }[] };

export type ScoreOverride = { scores: Scores; reason: string; at: string };

export type RescoreRow = {
  caseId: string;
  profile: ProfileId;
  oldScores: Scores;
  newScores: Scores;
  oldTags: string[];
  newTags: string[];
  delta: number;
  changed: boolean;
  overridden?: boolean;
  overrideReason?: string;
};

export type RescoreReport = {
  rubric: { id: string; suite: SuiteKey; name: string; version: number };
  rows: RescoreRow[];
  summary: { total: number; changed: number; improved: number; degraded: number };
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
  prompt: PromptRef | null;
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
  title: string;
  profile: ProfileId;
  model: string;
  reply: string;
  draft: string;
  metrics: RunMetrics;
  scores: Scores;
  tags: string[];
  override: ScoreOverride | null;
};

export type CaseHit = {
  batchId: string;
  caseId: string;
  profile: ProfileId;
  title: string;
  tags: string[];
  snippet: string;
  score: number;
};

export type BatchStats = {
  durationMs: number;
  concurrency: number;
  capacity: number;
  refillPerSec: number;
  total: number;
};

export type EvalBatch = {
  id: string;
  suite: SuiteKey;
  label: string;
  createdAt: string;
  rubric: RubricSummary | null;
  stats: BatchStats | null;
  results: EvalResult[];
  votes: { caseId: string; vote: "left" | "same" | "right"; note: string }[];
};

export type GoldLabel = {
  suite: SuiteKey;
  caseId: string;
  title?: string;
  profile: ProfileId;
  scores: Scores;
  note: string;
  updatedAt: string;
};

export type CalibrationRow = {
  caseId: string;
  profile: ProfileId;
  dimension: string;
  label: string;
  machine: number;
  gold: number;
};

export type CalibrationReport = {
  batchId: string;
  suite: SuiteKey;
  rubric: { name: string; version: number } | null;
  pairs: number;
  agreement: number;
  kappa: number;
  dimensions: { key: string; label: string; pairs: number; agreement: number; kappa: number }[];
  disagreements: CalibrationRow[];
};

export type AttributionTone = "fail" | "guard";

export type AttributionRow = {
  caseId: string;
  title: string;
  profile: ProfileId;
  model: string;
  score: number;
  reasons: string[];
  snippet: string;
  overridden: boolean;
};

export type AttributionItem = {
  key: string;
  label: string;
  layer: string;
  tone: AttributionTone;
  action: string;
  threshold?: number;
  count: number;
  share: number;
  avgScore: number | null;
  lift: number | null;
  byProfile: Record<string, number>;
  rows: AttributionRow[];
};

export type AttributionReport = {
  batchId: string;
  suite: SuiteKey;
  createdAt: string;
  /** 这批分数实际按哪个版本算的：批次记账口径，或看板里选中的历史版本。 */
  rubric: { name: string; version: number } | null;
  /** 批次当初记账用的版本，用来区分"重算"与"原口径"。 */
  batchRubric: { name: string; version: number } | null;
  scoreSource: "batch" | "recomputed";
  /** 按选中版本重算后机器分发生变化的条数；未重算时为 null。为 0 就说明看板不动是正常的。 */
  scoreChanges: number | null;
  total: number;
  profiles: ProfileId[];
  average: number;
  clean: number;
  /** 零归因那条用例的生效均分：和层次卡的命中均分对照，才看得出归因命中到底拖了多少分。 */
  cleanScore: number | null;
  /** 该层命中的用例（去重）生效均分，随打分口径变；条数不随口径变。 */
  layers: { layer: string; fail: number; guard: number; avgScore: number | null }[];
  vocabulary: { key: string; label: string; layer: string; tone: AttributionTone }[];
  items: AttributionItem[];
};

export type PromptVersion = {
  id: string;
  name: string;
  version: number;
  text: string;
  createdAt: string;
};

export type PromptRef = { name: string; version: number; env: "prod" | "pre" };

export type SettingsView = {
  baseUrl: string;
  model: string;
  hasKey: boolean;
  preBaseUrl: string;
  preModel: string;
  hasPreKey: boolean;
};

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
  /** 跑测发生在哪里：true = 本仓库自己的页面（keel 工单、运维对话），false/缺省 = 外部调用方推轨迹过来。 */
  inRepo?: boolean;
  profiles: string[];
  metrics: string[];
  issueTypes: string[];
  hasRequiredTools: boolean;
  tagRules: TagRule[];
};

export type TraceLevel = "info" | "ok" | "warn" | "bad";

/** 失效类型由场景词表决定（见 server/suites.ts）：keel 只产前两类，运维对话场景会产到后面几类。 */
export type KnownIssueType =
  | "unsupported_claim"
  | "instruction_violation"
  | "entity_mismatch"
  | "intent_drift"
  | "sycophancy"
  | "rag_missing"
  | "tool_error"
  | "api_error"
  | "render_issue";

export type Issue = {
  type: KnownIssueType | (string & {});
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

export type OpenApiError = { code: string; httpStatus: number; meaning: string; hint: string };

export type ToolSpec = {
  name: string;
  title: string;
  description: string;
  write: boolean;
  schema: Record<string, unknown>;
  /** builtin = 仓库里手写的契约；openapi = 从后端接口文档生成的契约。 */
  source?: "builtin" | "openapi";
  operationId?: string;
  method?: string;
  path?: string;
  errors?: OpenApiError[];
  /** 运行时注入、模型看不见的字段（幂等键、鉴权票）。 */
  injected?: string[];
  danger?: string;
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

/* ---------- 运维对话域：Skill / 多端 / 流式 ---------- */

export type ChatChannel = "web" | "h5" | "plugin";

export const CHAT_CHANNELS: { id: ChatChannel; label: string; note: string }[] = [
  { id: "web", label: "Web 主站", note: "控制台内嵌的对话侧栏" },
  { id: "h5", label: "移动 H5", note: "值班同学手机上的窄屏入口" },
  { id: "plugin", label: "浏览器插件", note: "任意页面划词唤起的面板" },
];

/** 对话轨迹事件：与工单运行的 TraceEvent 分开，两套账互不污染。 */
export type ChatEventKind =
  | "intent"
  | "plan"
  | "slot"
  | "validation"
  | "tool_result"
  | "write"
  | "idempotent"
  | "chart"
  | "draft"
  | "critique"
  | "revise"
  | "reply"
  | "chunk"
  | "fallback"
  | "error"
  | "note";

/** 纠正级别：L1 格式 L2 Schema L3 语义 L4 兜底，页面上要能数出来。 */
export type RepairLevel = "L1" | "L2" | "L3" | "L4";

export type ChatEvent = {
  seq: number;
  kind: ChatEventKind;
  title: string;
  detail?: string;
  level: TraceLevel;
  stage?: RepairLevel;
  payload?: unknown;
  at: string;
};

export type OpsChartPoint = {
  label: string;
  value: number;
  pct?: number;
  tone?: "ok" | "warn" | "bad";
  hint?: string;
};

export type OpsChart = {
  kind: "water-level" | "trend" | "cost";
  title: string;
  unit: string;
  note?: string;
  series: OpsChartPoint[];
};

export type OpsMetrics = RunMetrics & {
  intentErrors: number;
  gatewayFallbacks: number;
  apiErrors: number;
  throttled: number;
  chunks: number;
};

export type OpsTurn = {
  messageId: string;
  sessionId: string;
  channel: ChatChannel;
  question: string;
  skill: string | null;
  reply: string;
  draft: string;
  chart: OpsChart | null;
  metrics: OpsMetrics;
  model: string;
  degraded: boolean;
  createdAt: string;
  lastSeq: number;
  events?: ChatEvent[];
};

export type OpsSession = {
  id: string;
  title: string;
  channel: ChatChannel;
  createdAt: string;
  turns: OpsTurn[];
};

export type OpsOperationView = {
  operationId: string;
  tool: string;
  title: string;
  summary: string;
  method: string;
  path: string;
  write: boolean;
  danger?: string;
  params: { name: string; in: string; required: boolean; type: string; description?: string }[];
  injected: string[];
  errors: string[];
  responses: string[];
};

export type OpsSpecView = {
  title: string;
  version: string;
  operations: OpsOperationView[];
  tools: ToolSpec[];
  errors: OpenApiError[];
  problems: string[];
};

export type OpsTransport = "http" | "local";

export type OpsStatus = {
  transport: OpsTransport;
  baseUrl: string;
  checkedAt: string;
  reachable: boolean;
  detail: string;
  operations: number;
  errorCodes: OpenApiError[];
};

export type OpsAggregate = {
  instanceId: string;
  name?: string;
  regionId?: string;
  status?: string;
  spec?: string;
  paidType?: string;
  owner?: string;
  mounts: Record<string, unknown>[];
  snapshotAt: string;
  bill: { month: string; amount: number; items: Record<string, unknown>[] } | null;
  idle: Record<string, unknown> | null;
  fetchedVia: OpsTransport[];
  notes: string[];
};

export type SkillView = {
  id: string;
  title: string;
  summary: string;
  steps: string[];
  slots: { name: string; ask: string; required: boolean; from: string }[];
  examples: string[];
  danger: string;
  operations: string[];
  tools: ToolSpec[];
};

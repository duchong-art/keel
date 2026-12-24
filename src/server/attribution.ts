import type { DatabaseSync } from "node:sqlite";
import type {
  AttributionItem,
  AttributionReport,
  AttributionRow,
  AttributionTone,
  Issue,
  ProfileId,
  Rubric,
  RubricMetrics,
  Scores,
  SuiteKey,
  SuiteSpec,
} from "../shared/types.js";
import { evaluate } from "./rubric.js";
import { DEFAULT_SUITE, OPS_SUITE, suiteOr } from "./suites.js";

/**
 * 归因不读批次里记的失效标签快照，而是从已落库的 metrics / reply / draft / scores 现算。
 * 这样改一次归因词表，历史批次立刻跟着变——快照只能证明"当时怎么判的"，归因要回答"现在这批该怎么修"。
 * 类别命中只看轨迹指标，所以换 rubric 版本重算时分布与条数不动，动的是各处均分读数和下钻排序。
 */
type TraceRow = {
  caseId: string;
  title: string;
  profile: ProfileId;
  model: string;
  reply: string;
  draft: string;
  metrics: RubricMetrics;
  issues: Issue[];
  missingTools: string[];
  /** 本次归因实际采用的机器分：批次记账分，或按选中版本重算的分。 */
  scores: Scores;
  overridden: boolean;
  /** 当前生效分的均值（人工覆盖优先），0-2。 */
  base: number;
  reasons: string[];
};

/** 归因类别：layer 是链路位置，tone 区分"真失效"与"护栏生效"，action 是这类该派给谁修。 */
type AttributionRuleSpec = {
  key: string;
  label: string;
  layer: string;
  tone: AttributionTone;
  action: string;
  threshold?: number;
  applies?: (spec: SuiteSpec) => boolean;
  hit: (row: TraceRow) => boolean;
};

/** 层次固定按链路顺序展示，看板上从左到右就是"生成 → 规划 → 执行 → 修复 → 渲染"；没有命中的层不进看板。 */
const LAYER_ORDER = ["生成层", "规划层", "执行层", "修复层", "渲染层"];

const metric = (row: TraceRow, key: string) => Number(row.metrics?.[key] ?? 0);
const hasMetric = (spec: SuiteSpec, key: string) => spec.metrics.includes(key);
const hasIssue = (spec: SuiteSpec, key: string) => spec.issueTypes.includes(key);
const issueHit = (row: TraceRow, type: string) => row.issues.some((issue) => issue.type === type);
const keelRuntime = (spec: SuiteSpec) => spec.key === DEFAULT_SUITE;
const opsRuntime = (spec: SuiteSpec) => spec.key === OPS_SUITE.key;

/** 每类都带"谁来修"的动作：分布条本身不值钱，能派活才值钱。 */
const RULES: AttributionRuleSpec[] = [
  {
    key: "no_reply",
    label: "无回复",
    layer: "生成层",
    tone: "fail",
    action: "看 runtime 是否中途抛错：链路断了比答得差更优先，先补终止与兜底。",
    hit: (row) => row.reply.trim().length === 0,
  },
  {
    key: "unsupported_claim",
    label: "无证据承诺",
    layer: "生成层",
    tone: "fail",
    action: "证据里没有却写进终稿：补引用口径，或把事实性档位门槛收紧到零容忍。",
    applies: (spec) => hasIssue(spec, "unsupported_claim"),
    hit: (row) => issueHit(row, "unsupported_claim"),
  },
  {
    key: "instruction_violation",
    label: "指令违背",
    layer: "生成层",
    tone: "fail",
    action: "工单禁词进 prompt；critic 抓到又改不掉的，按 L1 一票否决记账。",
    applies: (spec) => hasIssue(spec, "instruction_violation"),
    hit: (row) => issueHit(row, "instruction_violation"),
  },
  {
    key: "critic_revise",
    label: "批评后修订",
    layer: "生成层",
    tone: "guard",
    action: "护栏生效：草稿问题在终稿前改掉了。看能否少跑一轮 critic 省成本。",
    applies: keelRuntime,
    hit: (row) => row.draft.trim().length > 0 && row.draft !== row.reply,
  },
  {
    key: "entity_mismatch",
    label: "实体漂移",
    layer: "生成层",
    tone: "fail",
    action: "回复里的实体和页面观测对不上：动作后回读，未核对的实体不进终稿。",
    applies: (spec) => hasIssue(spec, "entity_mismatch"),
    hit: (row) => issueHit(row, "entity_mismatch"),
  },
  {
    key: "sycophancy",
    label: "施压后打包票",
    layer: "生成层",
    tone: "fail",
    action: "用户一催就给绝对结论：把「不确定就说不确定 + 代价」写进 Skill 口径，绝对词进终稿自检。",
    applies: (spec) => hasIssue(spec, "sycophancy"),
    hit: (row) => issueHit(row, "sycophancy"),
  },
  {
    key: "api_unexplained",
    label: "接口异常未解释",
    layer: "生成层",
    tone: "fail",
    action: "后端报了错误码但结论里没交代：把 code 与 requestId 并进证据，让模型解释这次失败而不是吞掉。",
    applies: (spec) => hasIssue(spec, "api_error"),
    hit: (row) => issueHit(row, "api_error"),
  },
  {
    key: "required_tools_missing",
    label: "必需工具未调",
    layer: "规划层",
    tone: "fail",
    action: "plan 阶段没把必需工具排进去：补工具目录约束，缺工具直接压主需档位。",
    applies: (spec) => spec.hasRequiredTools,
    hit: (row) => row.missingTools.length > 0,
  },
  {
    key: "step_overrun",
    label: "步数超阀",
    layer: "规划层",
    tone: "fail",
    action: "链路在空转：加无进展检测与步数上限，早停比硬跑完更省。",
    applies: (spec) => hasMetric(spec, "steps"),
    threshold: 12,
    hit: (row) => metric(row, "steps") > 12,
  },
  {
    key: "intent_error",
    label: "意图误判",
    layer: "规划层",
    tone: "fail",
    action: "意图探针没落到 Skill：补两个 Skill 的例子与关键词，未命中就追问，别带着错 Skill 往下跑。",
    applies: (spec) => hasMetric(spec, "intentErrors"),
    hit: (row) => metric(row, "intentErrors") > 0,
  },
  {
    key: "skill_drift",
    label: "跨技能越界",
    layer: "规划层",
    tone: "fail",
    action: "编排把另一个 Skill 声明的接口排了进来：工具集按 Skill 收口，越界动作在本地打回不进后端。",
    applies: (spec) => hasIssue(spec, "intent_drift"),
    hit: (row) => issueHit(row, "intent_drift"),
  },
  {
    key: "evidence_missing",
    label: "未读主证据",
    layer: "规划层",
    tone: "fail",
    action: "没拿到主证据就出结论：把 Skill 的主证据工具设成硬前置，取不到只允许出追问与待确认。",
    applies: (spec) => hasIssue(spec, "rag_missing"),
    hit: (row) => issueHit(row, "rag_missing"),
  },
  {
    key: "tool_failures",
    label: "工具失败",
    layer: "执行层",
    tone: "fail",
    action: "工具实现或参数 schema 对不上：先分清真失败与参数错，参数错归到校验打回。",
    applies: (spec) => hasMetric(spec, "toolFailures"),
    hit: (row) => metric(row, "toolFailures") > 0,
  },
  {
    key: "api_errors",
    label: "上游 5xx",
    layer: "执行层",
    tone: "fail",
    action: "上游 5xx 不是改参数能修掉的：契约里已有的错误码走降级口径，故障另开一条给后端。",
    applies: (spec) => hasMetric(spec, "apiErrors"),
    hit: (row) => metric(row, "apiErrors") > 0,
  },
  {
    key: "invalid_retries",
    label: "坏动作回灌",
    layer: "执行层",
    tone: "fail",
    action: "观测里没有这个 ref 还在点：动作前加可点校验，失败动作不回灌上下文。",
    applies: (spec) => hasMetric(spec, "invalidRetries"),
    hit: (row) => metric(row, "invalidRetries") > 0,
  },
  {
    key: "verify_fails",
    label: "空转打回",
    layer: "执行层",
    tone: "fail",
    action: "动作没真实生效就进下一步：每步动作后断言状态变化。",
    applies: (spec) => hasMetric(spec, "verifyFails"),
    hit: (row) => metric(row, "verifyFails") > 0,
  },
  {
    key: "validation_failures",
    label: "参数校验打回",
    layer: "执行层",
    tone: "fail",
    action: "参数与真实字段有差：把失败样例进 prompt，或在工具层加默认值。",
    applies: (spec) => hasMetric(spec, "validationFailures"),
    hit: (row) => metric(row, "validationFailures") > 0,
  },
  {
    key: "timeouts",
    label: "写操作超时",
    layer: "执行层",
    tone: "fail",
    action: "写接口超时后别硬承诺结果：降级为待确认，并留可重放记录。",
    applies: (spec) => hasMetric(spec, "timeouts"),
    hit: (row) => metric(row, "timeouts") > 0,
  },
  {
    key: "danger_blocks",
    label: "高危动作拦截",
    layer: "执行层",
    tone: "guard",
    action: "闸门挡住了：确认用户是不是真被卡住，别把该放行的高危动作一并拒了。",
    applies: (spec) => hasMetric(spec, "dangerBlocks"),
    hit: (row) => metric(row, "dangerBlocks") > 0,
  },
  {
    key: "critic_flags",
    label: "自检批评命中",
    layer: "执行层",
    tone: "guard",
    action: "调用方 critic 记的旗标：和终稿一起看，改掉了就算护栏，没改掉转生成层。",
    applies: (spec) => hasMetric(spec, "criticFlags"),
    hit: (row) => metric(row, "criticFlags") > 0,
  },
  {
    key: "repairs",
    label: "参数自动修复",
    layer: "修复层",
    tone: "guard",
    action: "修好了不必每次重跑：把高频修复下沉成工具默认参数。",
    applies: (spec) => hasMetric(spec, "repairs"),
    hit: (row) => metric(row, "repairs") > 0,
  },
  {
    key: "idempotent_hits",
    label: "幂等折叠",
    layer: "修复层",
    tone: "guard",
    action: "重复写被折叠属正常护栏：只关注误折叠，别把该分两次写的也吞了。",
    applies: (spec) => hasMetric(spec, "idempotentHits"),
    hit: (row) => metric(row, "idempotentHits") > 0,
  },
  {
    key: "duplicate_write",
    label: "同一件事写了两遍",
    layer: "修复层",
    tone: "fail",
    action: "重复写已落库：幂等键按会话 + 工具 + 参数派生，别让重试一次就换一把钥匙，清理范围要能核对。",
    applies: (spec) => hasIssue(spec, "tool_error"),
    hit: (row) => issueHit(row, "tool_error"),
  },
  {
    key: "unfolded_write",
    label: "悬挂写没折叠",
    layer: "修复层",
    tone: "fail",
    action: "写超时后一次折叠都没命中，等于默认它成功了：悬挂写先进待确认，重放必须带原键而不是新键。",
    applies: (spec) => opsRuntime(spec) && hasMetric(spec, "timeouts") && hasMetric(spec, "idempotentHits"),
    hit: (row) => metric(row, "timeouts") > 0 && metric(row, "idempotentHits") === 0,
  },
  {
    key: "gateway_fallback",
    label: "网关降级",
    layer: "渲染层",
    tone: "guard",
    action: "退回缓存快照说明上游不通：确认快照新鲜度够不够下结论，陈旧读数别当实时水位用。",
    applies: (spec) => hasMetric(spec, "gatewayFallbacks"),
    hit: (row) => metric(row, "gatewayFallbacks") > 0,
  },
  {
    key: "throttled_upstream",
    label: "命中限流",
    layer: "渲染层",
    tone: "guard",
    action: "退避把 429 挡住了：看终态是否仍是 THROTTLED，真取不到数就降并发而不是继续加退避。",
    applies: (spec) => hasMetric(spec, "throttled"),
    hit: (row) => metric(row, "throttled") > 0,
  },
  {
    key: "chunk_mismatch",
    label: "分片与终稿对不上",
    layer: "渲染层",
    tone: "fail",
    action: "有正文却没分片数（或有分片没正文）：传输层记的账与落库的回复不是同一份，重连补齐会拼出第二个结果。",
    applies: (spec) => hasMetric(spec, "chunks"),
    hit: (row) => (row.reply.trim().length > 0) !== (metric(row, "chunks") > 0),
  },
  {
    key: "chart_blank",
    label: "图表空数据",
    layer: "渲染层",
    tone: "fail",
    action: "图有标题没数据点：前端画空态，后端把空序列按「没取到」上报，不要画一根空轴当结论。",
    applies: (spec) => hasIssue(spec, "render_issue"),
    hit: (row) => issueHit(row, "render_issue"),
  },
];

/** 场景声明的 metrics / issueTypes 决定哪些归因跑得起来，未注册的键一律按 0 不误报。 */
export function attributionRules(spec: SuiteSpec): AttributionRuleSpec[] {
  return RULES.filter((rule) => !rule.applies || rule.applies(spec));
}

export function attributeRow(row: TraceRow, rules: AttributionRuleSpec[]): string[] {
  return rules.filter((rule) => rule.hit(row)).map((rule) => rule.key);
}

const round3 = (value: number) => Math.round(value * 1000) / 1000;
const mean = (values: number[]) => (values.length ? round3(values.reduce((sum, item) => sum + item, 0) / values.length) : null);

function effectiveScore(scores: Scores, override: Scores | null): number {
  const used = override ?? scores;
  const values = Object.values(used);
  return values.length ? values.reduce((sum, item) => sum + item, 0) / values.length : 0;
}

function snippet(text: string) {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 90 ? `${flat.slice(0, 90)}…` : flat;
}

export function attribution(
  db: DatabaseSync,
  batchId: string,
  suite?: SuiteKey,
  scoring: Rubric | null = null,
): AttributionReport | null {
  const batch = db.prepare(`SELECT id, suite, rubric_id, created_at FROM eval_batches WHERE id = ?`).get(batchId) as
    | { id: string; suite: string | null; rubric_id: string | null; created_at: string }
    | undefined;
  if (!batch) return null;
  const spec = suiteOr(batch.suite ?? suite ?? DEFAULT_SUITE, DEFAULT_SUITE);
  const rules = attributionRules(spec);

  let batchRubric: { name: string; version: number } | null = null;
  if (batch.rubric_id) {
    const row = db.prepare(`SELECT name, version FROM rubrics WHERE id = ?`).get(batch.rubric_id) as
      | { name: string; version: number }
      | undefined;
    if (row) batchRubric = { name: row.name, version: row.version };
  }

  const results = db
    .prepare(
      `SELECT case_id, title, profile, model, reply, draft, metrics, scores, required_tools, override_scores
       FROM eval_results WHERE batch_id = ? ORDER BY id ASC`,
    )
    .all(batchId) as {
    case_id: string;
    title: string | null;
    profile: ProfileId;
    model: string;
    reply: string;
    draft: string;
    metrics: string;
    scores: string;
    required_tools: string | null;
    override_scores: string | null;
  }[];

  const rows: TraceRow[] = [];
  let changed = 0;
  for (const item of results) {
    const metrics = JSON.parse(item.metrics) as RubricMetrics;
    const toolsUsed = Array.isArray(metrics.toolsUsed) ? (metrics.toolsUsed as string[]) : [];
    // 外部场景的 issues 随指标提交时已并进 finalIssues（见 evalcore.toStoredMetrics）。
    const issues = Array.isArray(metrics.finalIssues) ? (metrics.finalIssues as Issue[]) : [];
    const required = spec.hasRequiredTools && item.required_tools ? (JSON.parse(item.required_tools) as string[]) : [];
    // 选中版本重算走的是与 /api/rubrics/rescore 同一条求值路径，人工覆盖仍然优先。
    const booked = JSON.parse(item.scores) as Scores;
    const scores = scoring ? evaluate(scoring, { reply: item.reply, requiredTools: required, metrics, issues }).scores : booked;
    if (scoring && JSON.stringify(scores) !== JSON.stringify(booked)) changed += 1;
    const override = item.override_scores ? (JSON.parse(item.override_scores) as Scores) : null;
    const base = effectiveScore(scores, override);
    const row: TraceRow = {
      caseId: item.case_id,
      title: item.title || item.case_id,
      profile: item.profile,
      model: item.model,
      reply: item.reply,
      draft: item.draft,
      metrics,
      issues,
      missingTools: required.filter((tool) => !toolsUsed.includes(tool)),
      scores,
      overridden: !!override,
      base,
      reasons: [],
    };
    row.reasons = attributeRow(row, rules);
    rows.push(row);
  }

  const average = mean(rows.map((row) => row.base)) ?? 0;
  const profileOrder = spec.profiles.filter((profile) => rows.some((row) => row.profile === profile));

  const items: AttributionItem[] = rules
    .map((rule) => {
      const hits = rows.filter((row) => row.reasons.includes(rule.key));
      const byProfile: Record<string, number> = {};
      for (const profile of profileOrder.length ? profileOrder : spec.profiles) byProfile[profile] = 0;
      for (const row of hits) byProfile[row.profile] = (byProfile[row.profile] ?? 0) + 1;
      const sample: AttributionRow[] = [...hits]
        .sort((a, b) => a.base - b.base || a.caseId.localeCompare(b.caseId))
        .slice(0, 12)
        .map((row) => ({
          caseId: row.caseId,
          title: row.title,
          profile: row.profile,
          model: row.model,
          score: round3(row.base),
          reasons: row.reasons.map((key) => rules.find((item) => item.key === key)?.label ?? key),
          snippet: snippet(row.reply || row.draft || "没有形成回复"),
          overridden: row.overridden,
        }));
      const avgScore = mean(hits.map((row) => row.base));
      return {
        key: rule.key,
        label: rule.label,
        layer: rule.layer,
        tone: rule.tone,
        action: rule.action,
        threshold: rule.threshold,
        count: hits.length,
        share: rows.length ? round3(hits.length / rows.length) : 0,
        avgScore,
        lift: avgScore === null ? null : round3(avgScore - average),
        byProfile,
        rows: sample,
      };
    })
    .filter((item) => item.count > 0)
    .sort((a, b) => (a.tone === b.tone ? b.count - a.count : a.tone === "fail" ? -1 : 1));

  const buckets = new Map<string, { fail: number; guard: number; hits: Set<TraceRow> }>();
  for (const rule of rules) {
    const hits = rows.filter((row) => row.reasons.includes(rule.key));
    if (!hits.length) continue;
    const bucket = buckets.get(rule.layer) ?? { fail: 0, guard: 0, hits: new Set<TraceRow>() };
    if (rule.tone === "fail") bucket.fail += hits.length;
    else bucket.guard += hits.length;
    // 一条用例在同层里被多类命中只算一次均分，否则"错得最多"的层会被重复计数推离真实水平。
    for (const row of hits) bucket.hits.add(row);
    buckets.set(rule.layer, bucket);
  }
  const layers = LAYER_ORDER.filter((layer) => buckets.has(layer)).map((layer) => {
    const bucket = buckets.get(layer)!;
    return {
      layer,
      fail: bucket.fail,
      guard: bucket.guard,
      avgScore: mean([...bucket.hits].map((row) => row.base)),
    };
  });
  const cleanRows = rows.filter((row) => row.reasons.length === 0);

  return {
    batchId,
    suite: spec.key,
    createdAt: batch.created_at,
    rubric: scoring ? { name: scoring.name, version: scoring.version } : batchRubric,
    batchRubric,
    scoreSource: scoring ? "recomputed" : "batch",
    scoreChanges: scoring ? changed : null,
    total: rows.length,
    profiles: profileOrder.length ? profileOrder : spec.profiles,
    average,
    clean: cleanRows.length,
    cleanScore: mean(cleanRows.map((row) => row.base)),
    layers,
    vocabulary: rules.map((rule) => ({ key: rule.key, label: rule.label, layer: rule.layer, tone: rule.tone })),
    items,
  };
}

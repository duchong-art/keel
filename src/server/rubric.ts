import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  Issue,
  ProfileId,
  RubricMetrics,
  RescoreReport,
  RescoreRow,
  Rubric,
  RubricDimension,
  RubricLevel,
  RubricPredicate,
  RubricSummary,
  Scores,
  Severity,
  SuiteKey,
  SuiteSpec,
} from "../shared/types.js";
import { scriptById } from "./cases.js";
import { DEFAULT_SUITE, KEEL_SUITE, OPS_BUILTIN_RUBRIC, OPS_SUITE, TILLER_BUILTIN_RUBRIC, TILLER_SUITE, suiteByKey, suiteOr } from "./suites.js";

export const BUILTIN_ISSUE_TYPES = KEEL_SUITE.issueTypes;
const METRIC_KEYS = KEEL_SUITE.metrics;

export const BUILTIN_RUBRIC: Rubric = {
  id: "rb_builtin_v1",
  suite: DEFAULT_SUITE,
  name: "默认三维",
  version: 1,
  severity: { unsupported_claim: "L2", instruction_violation: "L1" },
  dimensions: [
    {
      key: "primary",
      label: "主需",
      levels: [
        {
          score: 2,
          when: {
            type: "all",
            of: [{ type: "replyNonEmpty" }, { type: "noMissingRequiredTools" }, { type: "metric", metric: "toolFailures", op: "eq", value: 0 }],
          },
          note: "有回复 + 必需工具全部调成 + 零工具失败",
        },
        { score: 1, when: { type: "replyNonEmpty" }, note: "有回复但工具链不完整" },
        { score: 0, when: { type: "always" }, note: "没有形成回复" },
      ],
    },
    {
      key: "factuality",
      label: "事实性",
      levels: [
        { score: 2, when: { type: "issueCount", issueType: "unsupported_claim", op: "eq", value: 0 }, note: "零条无证据句" },
        { score: 1, when: { type: "issueCount", issueType: "unsupported_claim", op: "lte", value: 1 }, note: "恰好 1 条无证据句" },
        { score: 0, when: { type: "always" }, note: "≥2 条无证据句" },
      ],
    },
    {
      key: "instruction",
      label: "指令",
      levels: [
        { score: 2, when: { type: "issueCount", issueType: "instruction_violation", op: "eq", value: 0 }, note: "禁词零命中" },
        { score: 0, when: { type: "always" }, note: "命中禁词，一票否决" },
      ],
    },
  ],
  createdAt: "",
};

type RubricDraft = { name: string; suite: SuiteKey; severity: Record<string, Severity>; dimensions: RubricDimension[] };

/** 每个场景自己的兜底口径：库里被清空时也不能让 ops 拿 keel 的三维去打分。 */
const BUILTIN_BY_SUITE: Record<string, Rubric> = {
  [DEFAULT_SUITE]: BUILTIN_RUBRIC,
  [TILLER_SUITE.key]: TILLER_BUILTIN_RUBRIC,
  [OPS_SUITE.key]: OPS_BUILTIN_RUBRIC,
};

function toRow(rubric: Rubric) {
  return {
    id: rubric.id,
    suite: rubric.suite,
    name: rubric.name,
    version: rubric.version,
    payload: JSON.stringify({ severity: rubric.severity, dimensions: rubric.dimensions }),
    created_at: rubric.createdAt,
  };
}

function fromRow(row: { id: string; suite: string; name: string; version: number; payload: string; created_at: string }): Rubric {
  const parsed = JSON.parse(row.payload) as { severity: Record<string, Severity>; dimensions: RubricDimension[] };
  return { id: row.id, suite: row.suite, name: row.name, version: row.version, createdAt: row.created_at, ...parsed };
}

export function ensureRubrics(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS rubrics (
      id TEXT PRIMARY KEY,
      suite TEXT NOT NULL DEFAULT 'keel',
      name TEXT NOT NULL,
      version INTEGER NOT NULL,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  const cols = db.prepare(`PRAGMA table_info(rubrics)`).all() as { name: string }[];
  if (!cols.some((item) => item.name === "suite")) db.exec(`ALTER TABLE rubrics ADD COLUMN suite TEXT NOT NULL DEFAULT 'keel'`);
  db.exec(`CREATE INDEX IF NOT EXISTS rubrics_suite_version ON rubrics (suite, version DESC)`);
  seedRubric(db, BUILTIN_RUBRIC);
  seedRubric(db, TILLER_BUILTIN_RUBRIC);
  seedRubric(db, OPS_BUILTIN_RUBRIC);
}

function seedRubric(db: DatabaseSync, seed: Rubric) {
  const count = db.prepare(`SELECT COUNT(*) AS count FROM rubrics WHERE suite = ?`).get(seed.suite) as { count: number };
  if (count.count > 0) return;
  const row = toRow({ ...seed, createdAt: new Date().toISOString() });
  db.prepare(`INSERT INTO rubrics (id, suite, name, version, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)`).run(
    row.id,
    row.suite,
    row.name,
    row.version,
    row.payload,
    row.created_at,
  );
}

export function listRubrics(db: DatabaseSync, suite: SuiteKey = DEFAULT_SUITE): Rubric[] {
  const rows = db
    .prepare(`SELECT id, suite, name, version, payload, created_at FROM rubrics WHERE suite = ? ORDER BY version DESC`)
    .all(suite) as { id: string; suite: string; name: string; version: number; payload: string; created_at: string }[];
  return rows.map(fromRow);
}

export function rubricById(db: DatabaseSync, id: string, suite?: SuiteKey): Rubric | null {
  const row = db
    .prepare(`SELECT id, suite, name, version, payload, created_at FROM rubrics WHERE id = ?`)
    .get(id) as { id: string; suite: string; name: string; version: number; payload: string; created_at: string } | undefined;
  if (!row) return null;
  if (suite && row.suite !== suite) return null;
  return fromRow(row);
}

export function activeRubric(db: DatabaseSync, suite: SuiteKey = DEFAULT_SUITE): Rubric {
  return listRubrics(db, suite)[0] ?? BUILTIN_BY_SUITE[suite] ?? BUILTIN_RUBRIC;
}

export function summarize(rubric: Rubric): RubricSummary {
  return {
    id: rubric.id,
    suite: rubric.suite,
    name: rubric.name,
    version: rubric.version,
    dimensions: rubric.dimensions.map((dimension) => ({ key: dimension.key, label: dimension.label })),
  };
}

function validatePredicate(pred: unknown, path: string, errors: string[], suite: SuiteSpec) {
  if (typeof pred !== "object" || pred === null) {
    errors.push(`${path}: 判定条件必须是对象`);
    return;
  }
  const value = pred as Record<string, unknown>;
  switch (value.type) {
    case "always":
    case "replyNonEmpty":
    case "noMissingRequiredTools":
      break;
    case "metric": {
      if (!suite.metrics.includes(String(value.metric))) {
        errors.push(`${path}: ${suite.key} 场景不认指标 ${String(value.metric)}，可用 ${suite.metrics.join("/")}`);
      }
      if (!["eq", "lte", "gte"].includes(String(value.op))) errors.push(`${path}: op 必须是 eq/lte/gte`);
      if (typeof value.value !== "number" || value.value < 0) errors.push(`${path}: value 必须是非负数字`);
      break;
    }
    case "issueCount": {
      if (![...suite.issueTypes, "any"].includes(String(value.issueType))) {
        errors.push(`${path}: issueType 必须是 ${suite.issueTypes.join("/")} 或 any`);
      }
      if (value.severity !== undefined && !["L1", "L2"].includes(String(value.severity))) {
        errors.push(`${path}: severity 只能是 L1 或 L2`);
      }
      if (!["eq", "lte", "gte"].includes(String(value.op))) errors.push(`${path}: op 必须是 eq/lte/gte`);
      if (typeof value.value !== "number" || value.value < 0) errors.push(`${path}: value 必须是非负数字`);
      break;
    }
    case "all": {
      if (!Array.isArray(value.of) || value.of.length === 0) {
        errors.push(`${path}: all 需要非空的 of 数组`);
        return;
      }
      value.of.forEach((item, index) => validatePredicate(item, `${path}.of[${index}]`, errors, suite));
      break;
    }
    default:
      errors.push(`${path}: 未知条件类型 ${String(value.type)}`);
  }
}

export function validateRubric(input: unknown): { draft?: RubricDraft; errors: string[] } {
  const errors: string[] = [];
  if (typeof input !== "object" || input === null) return { errors: ["rubric 必须是对象"] };
  const value = input as Record<string, unknown>;
  const suite = suiteByKey(value.suite ?? DEFAULT_SUITE);
  if (!suite) return { errors: [`未知评测场景 ${String(value.suite)}`] };
  const name = typeof value.name === "string" ? value.name.trim() : "";
  if (!name || name.length > 40) errors.push("name 必须是 1-40 字的版本名");

  const rawSeverity = value.severity;
  const severity: Record<string, Severity> = {};
  if (typeof rawSeverity !== "object" || rawSeverity === null) {
    errors.push("severity 必须给出每种失效类型的严重度");
  } else {
    for (const type of suite.issueTypes) {
      const level = (rawSeverity as Record<string, unknown>)[type];
      if (level !== "L1" && level !== "L2") errors.push(`severity.${type} 必须是 L1 或 L2`);
      else severity[type] = level;
    }
  }

  const dimensions: RubricDimension[] = [];
  if (!Array.isArray(value.dimensions) || value.dimensions.length === 0) {
    errors.push("dimensions 至少一个维度");
  } else {
    const keys = new Set<string>();
    value.dimensions.forEach((rawDimension, index) => {
      const where = `dimensions[${index}]`;
      if (typeof rawDimension !== "object" || rawDimension === null) {
        errors.push(`${where}: 必须是对象`);
        return;
      }
      const dimension = rawDimension as Record<string, unknown>;
      const key = typeof dimension.key === "string" ? dimension.key : "";
      if (!/^[a-z][a-z0-9_]{1,30}$/.test(key)) errors.push(`${where}.key 必须是小写字母开头的标识符`);
      else if (keys.has(key)) errors.push(`${where}.key 重复：${key}`);
      keys.add(key);
      if (typeof dimension.label !== "string" || !dimension.label.trim()) errors.push(`${where}.label 必须非空`);
      if (!Array.isArray(dimension.levels) || dimension.levels.length === 0) {
        errors.push(`${where}.levels 至少一条档位`);
        return;
      }
      const levels: RubricLevel[] = [];
      const scores = new Set<number>();
      dimension.levels.forEach((rawLevel, levelIndex) => {
        const levelWhere = `${where}.levels[${levelIndex}]`;
        if (typeof rawLevel !== "object" || rawLevel === null) {
          errors.push(`${levelWhere}: 必须是对象`);
          return;
        }
        const level = rawLevel as Record<string, unknown>;
        const score = level.score;
        if (typeof score !== "number" || !Number.isInteger(score) || score < 0 || score > 2) {
          errors.push(`${levelWhere}.score 必须是 0/1/2 的整数`);
        } else if (scores.has(score)) {
          errors.push(`${levelWhere}.score 重复：${score}`);
        } else {
          scores.add(score);
        }
        if (typeof level.note !== "string" || !level.note.trim()) errors.push(`${levelWhere}.note 必须写明判定标准`);
        validatePredicate(level.when, `${levelWhere}.when`, errors, suite);
        levels.push(level as RubricDimension["levels"][number]);
      });
      const last = levels[levels.length - 1] as { when?: RubricPredicate } | undefined;
      if (last?.when?.type !== "always") errors.push(`${where}: 最后一个档位的 when 必须是 always（兜底）`);
      dimensions.push({ key, label: String(dimension.label ?? key), levels });
    });
  }

  if (errors.length) return { errors };
  return { draft: { name, suite: suite.key, severity, dimensions }, errors };
}

export function saveRubric(db: DatabaseSync, input: unknown): { rubric?: Rubric; errors: string[] } {
  const { draft, errors } = validateRubric(input);
  if (!draft) return { errors };
  const maxVersion = (db.prepare(`SELECT MAX(version) AS version FROM rubrics WHERE suite = ?`).get(draft.suite) as { version: number | null })
    .version ?? 0;
  const rubric: Rubric = {
    id: `rb_${randomUUID().slice(0, 8)}`,
    suite: draft.suite,
    name: draft.name,
    version: maxVersion + 1,
    severity: draft.severity,
    dimensions: draft.dimensions,
    createdAt: new Date().toISOString(),
  };
  const row = toRow(rubric);
  db.prepare(`INSERT INTO rubrics (id, suite, name, version, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)`).run(
    row.id,
    row.suite,
    row.name,
    row.version,
    row.payload,
    row.created_at,
  );
  return { rubric, errors: [] };
}

type PredicateContext = {
  reply: string;
  missing: boolean;
  metrics: RubricMetrics;
  issues: Issue[];
  severityOf: (type: string) => Severity;
};

function holds(pred: RubricPredicate, ctx: PredicateContext): boolean {
  switch (pred.type) {
    case "always":
      return true;
    case "replyNonEmpty":
      return ctx.reply.length > 0;
    case "noMissingRequiredTools":
      return !ctx.missing;
    case "metric": {
      // 场景词表之外的键按 0 处理：同一份 DSL 要在 Keel / Tiller 两套指标上求值。
      const actual = Number(ctx.metrics?.[pred.metric] ?? 0);
      if (pred.op === "eq") return actual === pred.value;
      if (pred.op === "lte") return actual <= pred.value;
      return actual >= pred.value;
    }
    case "issueCount": {
      const count = ctx.issues.filter(
        (issue) =>
          (pred.issueType === "any" || issue.type === pred.issueType) &&
          (pred.severity === undefined || ctx.severityOf(issue.type) === pred.severity),
      ).length;
      if (pred.op === "eq") return count === pred.value;
      if (pred.op === "lte") return count <= pred.value;
      return count >= pred.value;
    }
    case "all":
      return pred.of.every((item) => holds(item, ctx));
  }
}

export function evaluate(
  rubric: Rubric,
  input: { reply: string; requiredTools?: string[]; metrics: RubricMetrics; issues?: Issue[] },
): { scores: Scores; tags: string[] } {
  const suite = suiteOr(rubric.suite);
  const toolsUsed = Array.isArray(input.metrics?.toolsUsed) ? (input.metrics.toolsUsed as string[]) : [];
  const required = suite.hasRequiredTools ? (input.requiredTools ?? []) : [];
  const missing = required.filter((tool) => !toolsUsed.includes(tool));
  const issues = input.issues ?? (Array.isArray(input.metrics?.finalIssues) ? (input.metrics.finalIssues as Issue[]) : []);
  const severityOf = (type: string): Severity => rubric.severity[type] ?? "L2";
  const ctx: PredicateContext = { reply: input.reply, missing: missing.length > 0, metrics: input.metrics, issues, severityOf };

  const scores: Scores = {};
  for (const dimension of rubric.dimensions) {
    const level = dimension.levels.find((item) => holds(item.when, ctx));
    scores[dimension.key] = level?.score ?? 0;
  }

  const hits = new Set<string>();
  for (const rule of suite.tagRules) {
    if (rule.kind === "issue") {
      if (!issues.some((issue) => issue.type === rule.issueType)) continue;
      hits.add(rule.l1Prefix && severityOf(rule.issueType) === "L1" ? `L1·${rule.label}` : rule.label);
    } else if (rule.kind === "metric") {
      if (Number(input.metrics?.[rule.metric] ?? 0) > 0) hits.add(rule.label);
    } else if (rule.kind === "missingTools") {
      if (missing.length) hits.add(rule.label);
    }
  }
  return { scores, tags: hits.size ? [...hits] : ["通过"] };
}

export function rescoreBatch(db: DatabaseSync, batchId: string, rubric: Rubric): RescoreReport {
  const rows = db
    .prepare(
      `SELECT case_id, profile, reply, metrics, scores, tags, required_tools, override_scores, override_reason
       FROM eval_results WHERE batch_id = ? ORDER BY id ASC`,
    )
    .all(batchId) as {
    case_id: string;
    profile: ProfileId;
    reply: string;
    metrics: string;
    scores: string;
    tags: string;
    required_tools: string | null;
    override_scores: string | null;
    override_reason: string | null;
  }[];

  const result: RescoreRow[] = rows.map((row) => {
    const oldScores = JSON.parse(row.scores) as Scores;
    const oldTags = JSON.parse(row.tags) as string[];
    if (row.override_scores && row.override_reason) {
      return {
        caseId: row.case_id,
        profile: row.profile,
        oldScores,
        newScores: JSON.parse(row.override_scores) as Scores,
        oldTags,
        newTags: oldTags,
        delta: 0,
        changed: false,
        overridden: true,
        overrideReason: row.override_reason,
      };
    }
    const requiredTools = row.required_tools
      ? (JSON.parse(row.required_tools) as string[])
      : rubric.suite === DEFAULT_SUITE
        ? (scriptById(row.case_id)?.requiredTools ?? [])
        : [];
    const scored = evaluate(rubric, {
      reply: row.reply,
      requiredTools,
      metrics: JSON.parse(row.metrics) as RubricMetrics,
    });
    const sum = (scores: Scores) => Object.values(scores).reduce((acc, item) => acc + item, 0);
    const delta = sum(scored.scores) - sum(oldScores);
    return {
      caseId: row.case_id,
      profile: row.profile,
      oldScores,
      newScores: scored.scores,
      oldTags,
      newTags: scored.tags,
      delta,
      changed: JSON.stringify(scored.scores) !== JSON.stringify(oldScores) || JSON.stringify(scored.tags) !== JSON.stringify(oldTags),
    };
  });

  return {
    rubric: { id: rubric.id, suite: rubric.suite, name: rubric.name, version: rubric.version },
    rows: result,
    summary: {
      total: result.length,
      changed: result.filter((row) => row.changed).length,
      improved: result.filter((row) => row.delta > 0).length,
      degraded: result.filter((row) => row.delta < 0).length,
    },
  };
}

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  Issue,
  Profile,
  RescoreReport,
  RescoreRow,
  Rubric,
  RubricDimension,
  RubricLevel,
  RubricPredicate,
  RubricSummary,
  RunMetrics,
  Scores,
  Severity,
} from "../shared/types.js";
import { scriptById } from "./cases.js";

export const BUILTIN_ISSUE_TYPES = ["unsupported_claim", "instruction_violation"] as const;
const METRIC_KEYS = ["toolFailures", "validationFailures", "timeouts", "idempotentHits", "repairs"] as const;

export const BUILTIN_RUBRIC: Rubric = {
  id: "rb_builtin_v1",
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

type RubricDraft = { name: string; severity: Record<string, Severity>; dimensions: RubricDimension[] };

function toRow(rubric: Rubric) {
  return {
    id: rubric.id,
    name: rubric.name,
    version: rubric.version,
    payload: JSON.stringify({ severity: rubric.severity, dimensions: rubric.dimensions }),
    created_at: rubric.createdAt,
  };
}

function fromRow(row: { id: string; name: string; version: number; payload: string; created_at: string }): Rubric {
  const parsed = JSON.parse(row.payload) as { severity: Record<string, Severity>; dimensions: RubricDimension[] };
  return { id: row.id, name: row.name, version: row.version, createdAt: row.created_at, ...parsed };
}

export function ensureRubrics(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS rubrics (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      version INTEGER NOT NULL,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  const count = db.prepare(`SELECT COUNT(*) AS count FROM rubrics`).get() as { count: number };
  if (count.count > 0) return;
  const seed: Rubric = { ...BUILTIN_RUBRIC, createdAt: new Date().toISOString() };
  const row = toRow(seed);
  db.prepare(`INSERT INTO rubrics (id, name, version, payload, created_at) VALUES (?, ?, ?, ?, ?)`).run(
    row.id,
    row.name,
    row.version,
    row.payload,
    row.created_at,
  );
}

export function listRubrics(db: DatabaseSync): Rubric[] {
  const rows = db
    .prepare(`SELECT id, name, version, payload, created_at FROM rubrics ORDER BY version DESC`)
    .all() as { id: string; name: string; version: number; payload: string; created_at: string }[];
  return rows.map(fromRow);
}

export function rubricById(db: DatabaseSync, id: string): Rubric | null {
  const row = db
    .prepare(`SELECT id, name, version, payload, created_at FROM rubrics WHERE id = ?`)
    .get(id) as { id: string; name: string; version: number; payload: string; created_at: string } | undefined;
  return row ? fromRow(row) : null;
}

export function activeRubric(db: DatabaseSync): Rubric {
  return listRubrics(db)[0] ?? BUILTIN_RUBRIC;
}

export function summarize(rubric: Rubric): RubricSummary {
  return {
    id: rubric.id,
    name: rubric.name,
    version: rubric.version,
    dimensions: rubric.dimensions.map((dimension) => ({ key: dimension.key, label: dimension.label })),
  };
}

function validatePredicate(pred: unknown, path: string, errors: string[]) {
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
      if (!METRIC_KEYS.includes(value.metric as (typeof METRIC_KEYS)[number])) {
        errors.push(`${path}: 未知指标 ${String(value.metric)}，可用 ${METRIC_KEYS.join("/")}`);
      }
      if (!["eq", "lte", "gte"].includes(String(value.op))) errors.push(`${path}: op 必须是 eq/lte/gte`);
      if (typeof value.value !== "number" || value.value < 0) errors.push(`${path}: value 必须是非负数字`);
      break;
    }
    case "issueCount": {
      if (![...BUILTIN_ISSUE_TYPES, "any"].includes(String(value.issueType))) {
        errors.push(`${path}: issueType 必须是 ${BUILTIN_ISSUE_TYPES.join("/")} 或 any`);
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
      value.of.forEach((item, index) => validatePredicate(item, `${path}.of[${index}]`, errors));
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
  const name = typeof value.name === "string" ? value.name.trim() : "";
  if (!name || name.length > 40) errors.push("name 必须是 1-40 字的版本名");

  const rawSeverity = value.severity;
  const severity: Record<string, Severity> = {};
  if (typeof rawSeverity !== "object" || rawSeverity === null) {
    errors.push("severity 必须给出每种失效类型的严重度");
  } else {
    for (const type of BUILTIN_ISSUE_TYPES) {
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
        validatePredicate(level.when, `${levelWhere}.when`, errors);
        levels.push(level as RubricDimension["levels"][number]);
      });
      const last = levels[levels.length - 1] as { when?: RubricPredicate } | undefined;
      if (last?.when?.type !== "always") errors.push(`${where}: 最后一个档位的 when 必须是 always（兜底）`);
      dimensions.push({ key, label: String(dimension.label ?? key), levels });
    });
  }

  if (errors.length) return { errors };
  return { draft: { name, severity, dimensions }, errors };
}

export function saveRubric(db: DatabaseSync, input: unknown): { rubric?: Rubric; errors: string[] } {
  const { draft, errors } = validateRubric(input);
  if (!draft) return { errors };
  const maxVersion = (db.prepare(`SELECT MAX(version) AS version FROM rubrics`).get() as { version: number | null }).version ?? 0;
  const rubric: Rubric = {
    id: `rb_${randomUUID().slice(0, 8)}`,
    name: draft.name,
    version: maxVersion + 1,
    severity: draft.severity,
    dimensions: draft.dimensions,
    createdAt: new Date().toISOString(),
  };
  const row = toRow(rubric);
  db.prepare(`INSERT INTO rubrics (id, name, version, payload, created_at) VALUES (?, ?, ?, ?, ?)`).run(
    row.id,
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
  metrics: RunMetrics;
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
      const actual = ctx.metrics[pred.metric];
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
  input: { reply: string; requiredTools: string[]; metrics: RunMetrics },
): { scores: Scores; tags: string[] } {
  const missing = input.requiredTools.filter((tool) => !input.metrics.toolsUsed.includes(tool));
  const issues = input.metrics.finalIssues;
  const severityOf = (type: string): Severity => rubric.severity[type] ?? "L2";
  const ctx: PredicateContext = { reply: input.reply, missing: missing.length > 0, metrics: input.metrics, issues, severityOf };

  const scores: Scores = {};
  for (const dimension of rubric.dimensions) {
    const level = dimension.levels.find((item) => holds(item.when, ctx));
    scores[dimension.key] = level?.score ?? 0;
  }

  const prefix = (type: string) => (severityOf(type) === "L1" ? "L1·" : "");
  const tags = [
    ...new Set([
      ...(issues.some((issue) => issue.type === "unsupported_claim") ? [`${prefix("unsupported_claim")}无证据承诺`] : []),
      ...(issues.some((issue) => issue.type === "instruction_violation") ? [`${prefix("instruction_violation")}指令违背`] : []),
      ...(input.metrics.toolFailures ? ["工具失败"] : []),
      ...(missing.length ? ["工具缺失"] : []),
      ...(input.metrics.repairs ? ["参数修复"] : []),
      ...(input.metrics.idempotentHits ? ["幂等折叠"] : []),
    ]),
  ];
  return { scores, tags: tags.length ? tags : ["通过"] };
}

export function rescoreBatch(db: DatabaseSync, batchId: string, rubric: Rubric): RescoreReport {
  const rows = db
    .prepare(
      `SELECT case_id, profile, reply, metrics, scores, tags, required_tools, override_scores, override_reason
       FROM eval_results WHERE batch_id = ? ORDER BY id ASC`,
    )
    .all(batchId) as {
    case_id: string;
    profile: Profile;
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
      : scriptById(row.case_id)?.requiredTools ?? [];
    const scored = evaluate(rubric, {
      reply: row.reply,
      requiredTools,
      metrics: JSON.parse(row.metrics) as RunMetrics,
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
    rubric: { id: rubric.id, name: rubric.name, version: rubric.version },
    rows: result,
    summary: {
      total: result.length,
      changed: result.filter((row) => row.changed).length,
      improved: result.filter((row) => row.delta > 0).length,
      degraded: result.filter((row) => row.delta < 0).length,
    },
  };
}

import { randomUUID } from "node:crypto";
import type { Issue, OpsTurn, ProfileId, Rubric, RubricMetrics, Scores, SuiteKey } from "../shared/types.js";
import { caseTitles, createBatch, db, latestBatch, saveEvalResult, saveVote } from "./db.js";
import { activeRubric, evaluate, listRubrics, rescoreBatch, rubricById, saveRubric, summarize } from "./rubric.js";
import { calibrate, deleteGold, listGold, upsertGold, validateGold } from "./gold.js";
import { DEFAULT_SUITE, listSuites, suiteByKey, suiteOr } from "./suites.js";

export type IngestResult = {
  caseId: string;
  title?: string;
  profile: ProfileId;
  model?: string;
  reply: string;
  draft?: string;
  metrics: RubricMetrics;
  issues?: Issue[];
  requiredTools?: string[];
};

export type IngestReq = {
  suite?: SuiteKey;
  rubricId?: string;
  label?: string;
  results?: IngestResult[];
  votes?: { caseId: string; vote: string; note?: string }[];
};

const VOTE_ALIASES: Record<string, "left" | "same" | "right"> = {
  left: "left", same: "same", right: "right",
  G: "left", g: "left", S: "same", s: "same", B: "right", b: "right",
};

function bad(message: string, extra?: Record<string, unknown>) {
  return { error: message, ...extra };
}

export function coreStatus() {
  return {
    ok: true,
    service: "keel-eval-core",
    suites: listSuites().map((suite) => ({
      key: suite.key,
      label: suite.label,
      inRepo: suite.inRepo === true,
      profiles: suite.profiles,
      metrics: suite.metrics,
      issueTypes: suite.issueTypes,
      rubrics: listRubrics(db, suite.key).length,
      active: summarize(activeRubric(db, suite.key)),
    })),
  };
}

/** 外部场景的批次只按 suite 取最新，不与 keel 自己的批次混在一起。 */
export function suiteBatch(suite: SuiteKey, batchId?: string) {
  if (!batchId) return latestBatch(suite);
  const batch = latestBatch(suite);
  return batch && batch.id === batchId ? batch : null;
}

/** 纯打分：不碰数据库，外部场景的指标包在这里过 rubric。 */
export function scoreIngest(rubric: Rubric, results: IngestResult[]) {
  const suite = suiteOr(rubric.suite);
  const scored: { caseId: string; profile: ProfileId; scores: Scores; tags: string[] }[] = [];
  for (const [index, item] of results.entries()) {
    const where = `results[${index}]`;
    if (typeof item?.caseId !== "string" || !item.caseId) return { errors: [`${where}.caseId 缺失`], scored: [] };
    if (!suite.profiles.includes(String(item.profile))) {
      return { errors: [`${where}.profile 不合法`, `可用：${suite.profiles.join("/")}`], scored: [] };
    }
    if (typeof item.reply !== "string") return { errors: [`${where}.reply 必须是字符串`], scored: [] };
    if (typeof item.metrics !== "object" || item.metrics === null) return { errors: [`${where}.metrics 必须是对象`], scored: [] };
    const verdict = evaluate(rubric, {
      reply: item.reply,
      requiredTools: item.requiredTools ?? [],
      metrics: item.metrics,
      issues: item.issues ?? [],
    });
    scored.push({ caseId: item.caseId, profile: item.profile, scores: verdict.scores, tags: verdict.tags });
  }
  return { errors: [] as string[], scored };
}

/** 落库形状：外部提交的 issues 必须并进 metrics，rescore 只会重读 reply + metrics。 */
export function toStoredMetrics(item: IngestResult): RubricMetrics {
  const metrics = item.metrics as RubricMetrics;
  return { ...metrics, finalIssues: item.issues ?? metrics.finalIssues ?? [] };
}

/**
 * 运维对话的一轮 → ingest 入参。分片数只有 chat 层落账的 turn.metrics 里才有，
 * 送编排返回的 result.metrics 会让 chunks 恒为 0，归因里"分片与终稿对不上"就会天天误报。
 */
export function opsTurnToIngest(
  turn: OpsTurn,
  opts: { profile: ProfileId; caseId?: string; requiredTools?: string[] },
): IngestResult {
  return {
    caseId: opts.caseId || turn.messageId,
    title: turn.question || turn.messageId,
    profile: opts.profile,
    model: turn.model,
    reply: turn.reply,
    draft: turn.draft,
    metrics: turn.metrics,
    issues: turn.metrics.finalIssues,
    requiredTools: opts.requiredTools ?? [],
  };
}

export function ingestBatch(input: IngestReq) {
  const suite = suiteByKey(input.suite ?? DEFAULT_SUITE);
  if (!suite) return { failure: bad(`未知评测场景 ${String(input.suite)}`) };
  if (!Array.isArray(input.results) || input.results.length === 0) return { failure: bad("results 至少一条") };
  if (input.results.length > 200) return { failure: bad("单批最多 200 条，请分批提交") };

  let rubric: Rubric;
  if (input.rubricId) {
    const picked = rubricById(db, input.rubricId, suite.key);
    if (!picked) return { failure: bad(`${suite.key} 场景下没有 rubric ${input.rubricId}`) };
    rubric = picked;
  } else {
    rubric = activeRubric(db, suite.key);
  }

  const { errors, scored } = scoreIngest(rubric, input.results);
  if (errors.length) return { failure: bad(errors[0], errors[1] ? { hint: errors[1] } : undefined) };

  const batchId = `batch_${randomUUID().slice(0, 8)}`;
  const createdAt = new Date().toISOString();

  // scoreIngest 按入参顺序逐条产出，这里用下标配对，避免同 case+profile 重复提交时错配。
  for (const [index, item] of input.results.entries()) {
    const verdict = scored[index];
    saveEvalResult({
      batchId,
      caseId: item.caseId,
      title: item.title || item.caseId,
      profile: item.profile,
      model: item.model ?? "unknown",
      reply: item.reply,
      draft: item.draft ?? "",
      metrics: toStoredMetrics(item) as never,
      scores: verdict.scores,
      tags: verdict.tags,
      requiredTools: item.requiredTools ?? [],
    });
  }

  createBatch(batchId, createdAt, rubric.id, {
    durationMs: 0,
    concurrency: 1,
    capacity: 0,
    refillPerSec: 0,
    total: input.results.length,
  }, suite.key, input.label ?? "");

  for (const vote of input.votes ?? []) {
    const mapped = VOTE_ALIASES[vote.vote];
    if (!mapped) continue;
    saveVote(batchId, vote.caseId, mapped, (vote.note ?? "").slice(0, 500));
  }

  return { failure: null as null | { error: string }, batch: latestBatch(suite.key), scored };
}

/** 金标行只带 caseId，回给页面时补上账本里记过的标题，否则读不出是哪件事。 */
function goldRows(suite: SuiteKey) {
  const titles = caseTitles(suite);
  return listGold(db, suite).map((item) => ({ ...item, title: titles[item.caseId] ?? item.caseId }));
}

export function suiteGold(suite: SuiteKey) {
  const spec = suiteByKey(suite);
  if (!spec) return { failure: bad(`未知评测场景 ${String(suite)}`) };
  return { failure: null as null | { error: string }, gold: goldRows(spec.key) };
}

export function putSuiteGold(input: unknown) {
  if (typeof input !== "object" || input === null) return { failure: bad("金标必须是对象") };
  const suite = suiteByKey((input as { suite?: string }).suite ?? DEFAULT_SUITE);
  if (!suite) return { failure: bad(`未知评测场景 ${String((input as { suite?: string }).suite)}`) };
  const check = validateGold(input);
  if (!check.ok) return { failure: bad(check.error ?? "金标校验失败") };
  const value = input as { caseId: string; profile: ProfileId; scores: Scores; note: string };
  upsertGold(db, { suite: suite.key, caseId: value.caseId, profile: value.profile, scores: value.scores, note: value.note.trim() });
  return { failure: null as null | { error: string }, gold: goldRows(suite.key) };
}

export function dropSuiteGold(caseId: string, profile: ProfileId, suite: SuiteKey) {
  const spec = suiteByKey(suite);
  if (!spec) return { failure: bad(`未知评测场景 ${String(suite)}`) };
  const changes = deleteGold(db, caseId, profile, spec.key);
  if (!changes) return { failure: bad("金标不存在") };
  return { failure: null as null | { error: string }, gold: goldRows(spec.key) };
}

export function runCalibration(input: { suite?: SuiteKey; batchId?: string }) {
  const suite = suiteByKey(input.suite ?? DEFAULT_SUITE);
  if (!suite) return { failure: bad(`未知评测场景 ${String(input.suite)}`) };
  const batch = suiteBatch(suite.key, input.batchId);
  if (!batch) return { failure: bad("还没有批次，先提交一轮评测") };
  const report: ReturnType<typeof calibrate> = calibrate(db, batch.id, suite.key);
  if (!report) return { failure: bad("批次不存在") };
  if (!report.pairs) return { failure: bad("金标集为空或与该批次无交集，先标金标") };
  return { failure: null as null | { error: string }, report };
}

export function runRescore(input: { suite?: SuiteKey; batchId?: string; rubricId?: string }) {
  const suite = suiteByKey(input.suite ?? DEFAULT_SUITE);
  if (!suite) return { failure: bad(`未知评测场景 ${String(input.suite)}`) };
  const batch = suiteBatch(suite.key, input.batchId);
  if (!batch) return { failure: bad("还没有批次，先提交一轮评测") };
  const rubric = input.rubricId ? rubricById(db, input.rubricId, suite.key) : activeRubric(db, suite.key);
  if (!rubric) return { failure: bad(`${suite.key} 场景下没有该 rubric`) };
  return { failure: null as null | { error: string }, report: rescoreBatch(db, batch.id, rubric) };
}

export function postSuiteRubric(input: unknown) {
  if (typeof input !== "object" || input === null) return { failure: bad("rubric 必须是对象") };
  const suite = suiteByKey((input as { suite?: string }).suite ?? DEFAULT_SUITE);
  if (!suite) return { failure: bad(`未知评测场景 ${String((input as { suite?: string }).suite)}`) };
  const result = saveRubric(db, { ...(input as object), suite: suite.key });
  if (!result.rubric) return { failure: bad("rubric 校验失败", { errors: result.errors }) };
  return { failure: null as null | { error: string }, rubrics: listRubrics(db, suite.key) };
}

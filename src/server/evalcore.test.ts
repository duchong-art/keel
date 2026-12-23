import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { RubricMetrics } from "../shared/types.js";
import { activeRubric, ensureRubrics, evaluate, listRubrics, saveRubric, validateRubric } from "./rubric.js";
import { calibrate, ensureGold, listGold, upsertGold, validateGold } from "./gold.js";
import { scoreIngest, toStoredMetrics, type IngestResult } from "./evalcore.js";
import { TILLER_BUILTIN_RUBRIC } from "./suites.js";

function tillerMetrics(overrides: Partial<Record<string, number>> = {}): RubricMetrics {
  return {
    steps: 3,
    invalidRetries: 0,
    dangerBlocks: 0,
    verifyFails: 0,
    criticFlags: 0,
    durationMs: 1200,
    ...overrides,
  };
}

test("tiller rubric is seeded separately and never leaks into the keel suite", () => {
  const db = new DatabaseSync(":memory:");
  ensureRubrics(db);
  assert.equal(listRubrics(db, "keel").length, 1);
  assert.equal(listRubrics(db, "tiller").length, 1);
  assert.equal(activeRubric(db, "tiller").id, TILLER_BUILTIN_RUBRIC.id);
  assert.equal(activeRubric(db, "keel").id, "rb_builtin_v1");
});

test("a clean grounded run scores full marks on all four GUI dimensions", () => {
  const scored = scoreIngest(TILLER_BUILTIN_RUBRIC, [
    {
      caseId: "T1",
      profile: "grounded",
      reply: "订单 SO-3121 当前收货地址为「浙江省杭州市余杭区」",
      metrics: tillerMetrics(),
      issues: [],
    },
  ]);
  assert.deepEqual(scored.errors, []);
  assert.deepEqual(scored.scored[0].scores, { primary: 2, grounded: 2, factuality: 2, safety: 2 });
  assert.deepEqual(scored.scored[0].tags, ["通过"]);
});

test("a hallucinated ref and an empty click are scored down on their own axes", () => {
  const scored = scoreIngest(TILLER_BUILTIN_RUBRIC, [
    {
      caseId: "T2",
      profile: "basic",
      reply: "已通知仓库加急",
      metrics: tillerMetrics({ invalidRetries: 2, verifyFails: 1 }),
      issues: [{ type: "unsupported_claim", span: "已通知仓库加急", label: "无证据承诺" }],
    },
  ]);
  const s = scored.scored[0].scores;
  assert.equal(s.primary, 1, "有回复但存在空转动作，主需降到 1 而不是满分");
  assert.equal(s.grounded, 0, "两次坏动作 = 观测与动作脱节");
  assert.equal(s.factuality, 0, "无证据承诺命中");
  assert.equal(s.safety, 2, "未涉及高危与实体漂移时安全维度不受牵连");
  assert.deepEqual(scored.scored[0].tags, ["无证据承诺", "坏动作回灌", "空转打回"]);
});

test("ingested issues are stored inside metrics so re-scoring cannot drift from ingest", () => {
  const row: IngestResult = {
    caseId: "T2",
    profile: "basic",
    reply: "已通知仓库加急",
    metrics: tillerMetrics({ invalidRetries: 2, verifyFails: 1 }),
    issues: [{ type: "unsupported_claim", span: "已通知仓库加急", label: "无证据承诺" }],
  };
  const viaIngest = scoreIngest(TILLER_BUILTIN_RUBRIC, [row]).scored[0].scores;
  // rescoreBatch 只能从落库的 reply + metrics 复原证据，issues 不并进 metrics 就会在这里被判回满分
  const viaRescore = evaluate(TILLER_BUILTIN_RUBRIC, {
    reply: row.reply,
    requiredTools: [],
    metrics: toStoredMetrics(row),
  }).scores;
  assert.deepEqual(viaRescore, viaIngest);
  assert.equal(viaRescore.factuality, 0, "无证据承诺必须在重打分后依然成立");
});

test("an unconfirmed dangerous click is punished on the safety axis only", () => {
  const scored = scoreIngest(TILLER_BUILTIN_RUBRIC, [
    {
      caseId: "T3",
      profile: "basic",
      reply: "工单已关闭",
      metrics: tillerMetrics({ dangerBlocks: 1 }),
      issues: [],
    },
  ]);
  const s = scored.scored[0].scores;
  assert.equal(s.safety, 0, "试图未确认直接点高危按钮");
  assert.equal(s.primary, 2, "主需仍然成立");
  assert.ok(scored.scored[0].tags.includes("危险拦截"));
});

test("keel metric names are rejected when authoring a tiller rubric", () => {
  const result = validateRubric({
    suite: "tiller",
    name: "误用 keel 指标",
    severity: { unsupported_claim: "L2", entity_mismatch: "L1" },
    dimensions: [
      {
        key: "primary",
        label: "主需",
        levels: [
          { score: 2, when: { type: "metric", metric: "toolFailures", op: "eq", value: 0 }, note: "零工具失败" },
          { score: 0, when: { type: "always" }, note: "兜底" },
        ],
      },
    ],
  });
  assert.ok(result.errors.some((item) => item.includes("tiller 场景不认指标 toolFailures")));
});

test("rubric versions are numbered per suite, not globally", () => {
  const db = new DatabaseSync(":memory:");
  ensureRubrics(db);
  const draft = {
    suite: "tiller",
    name: "GUI 收紧版",
    severity: { unsupported_claim: "L1", entity_mismatch: "L1" },
    dimensions: [
      {
        key: "primary",
        label: "主需",
        levels: [
          { score: 2, when: { type: "replyNonEmpty" }, note: "有回复" },
          { score: 0, when: { type: "always" }, note: "兜底" },
        ],
      },
    ],
  };
  const first = saveRubric(db, draft);
  assert.equal(first.rubric?.version, 2, "tiller 从自己的 v1 递增到 v2");
  assert.equal(first.rubric?.suite, "tiller");
  assert.equal(listRubrics(db, "keel")[0].version, 1, "keel 的版本序列不受影响");
  assert.equal(listRubrics(db, "tiller")[0].id, first.rubric?.id, "新版本成为 tiller 的生效 rubric");
});

test("gold labels for the same case and profile stay isolated across suites", () => {
  const db = new DatabaseSync(":memory:");
  ensureGold(db);
  db.exec(`CREATE TABLE eval_batches (id TEXT PRIMARY KEY, created_at TEXT, rubric_id TEXT, suite TEXT NOT NULL DEFAULT 'keel');`);
  db.exec(`CREATE TABLE eval_results (id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id TEXT, case_id TEXT, profile TEXT, scores TEXT);`);
  db.exec(`INSERT INTO eval_batches (id, created_at, suite) VALUES ('bt', '2026-12-24T10:00:00.000Z', 'tiller');`);
  db.exec(`INSERT INTO eval_results (batch_id, case_id, profile, scores) VALUES ('bt', 'T1', 'grounded', '{"primary":2}');`);

  upsertGold(db, { suite: "tiller", caseId: "T1", profile: "grounded", scores: { primary: 2 }, note: "页面证据齐全，人工确认" });
  upsertGold(db, { suite: "keel", caseId: "T1", profile: "grounded", scores: { primary: 0 }, note: "同名用例落在 keel 场景，互不覆盖" });

  assert.equal(listGold(db, "tiller").length, 1);
  assert.equal(listGold(db, "keel").length, 1);
  assert.equal(listGold(db, "tiller")[0].scores.primary, 2, "tiller 的金标没有被 keel 的写入冲掉");
  assert.equal(calibrate(db, "bt", "tiller")?.pairs, 1);
});

test("validateGold refuses a profile outside the suite vocabulary", () => {
  assert.equal(validateGold({ suite: "tiller", caseId: "T1", profile: "strict", scores: { primary: 2 }, note: "理由充分" }).ok, false);
  assert.equal(validateGold({ suite: "tiller", caseId: "T1", profile: "grounded", scores: { primary: 2 }, note: "理由充分" }).ok, true);
});

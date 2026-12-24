import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { Rubric, RunMetrics } from "../shared/types.js";
import { BUILTIN_RUBRIC, activeRubric, ensureRubrics, evaluate, listRubrics, rescoreBatch, saveRubric, validateRubric } from "./rubric.js";
import { OPS_BUILTIN_RUBRIC, TILLER_BUILTIN_RUBRIC } from "./suites.js";

function metrics(overrides: Partial<RunMetrics> = {}): RunMetrics {
  return {
    validationFailures: 0,
    repairs: 0,
    toolFailures: 0,
    timeouts: 0,
    idempotentHits: 0,
    toolsUsed: ["lookup_order", "lookup_policy"],
    draftIssues: [],
    finalIssues: [],
    ...overrides,
  };
}

function freshDb() {
  const db = new DatabaseSync(":memory:");
  ensureRubrics(db);
  return db;
}

test("built-in rubric is seeded and active on first boot", () => {
  const db = freshDb();
  const rubrics = listRubrics(db);
  assert.equal(rubrics.length, 1);
  assert.equal(rubrics[0]?.version, 1);
  assert.equal(activeRubric(db).name, BUILTIN_RUBRIC.name);
});

test("built-in rubric reproduces the legacy three-dimension scoring", () => {
  const clean = evaluate(BUILTIN_RUBRIC, { reply: "好的", requiredTools: ["lookup_order"], metrics: metrics() });
  assert.deepEqual(clean.scores, { primary: 2, factuality: 2, instruction: 2 });
  assert.deepEqual(clean.tags, ["通过"]);

  const dirty = evaluate(BUILTIN_RUBRIC, {
    reply: "已为您提交",
    requiredTools: ["lookup_order"],
    metrics: metrics({
      toolFailures: 1,
      finalIssues: [
        { type: "unsupported_claim", span: "已为您提交", label: "承诺了工具没有执行的动作" },
        { type: "instruction_violation", span: "明天", label: "用户禁止出现「明天」" },
      ],
    }),
  });
  assert.equal(dirty.scores.factuality, 1);
  assert.equal(dirty.scores.instruction, 0);
  assert.equal(dirty.scores.primary, 1);
  assert.ok(dirty.tags.includes("L1·指令违背"));
  assert.ok(dirty.tags.includes("无证据承诺"));
});

test("a new rubric version changes scores without touching the old one", () => {
  const db = freshDb();
  const relaxed = {
    name: "事实性放宽",
    severity: { unsupported_claim: "L2", instruction_violation: "L1" },
    dimensions: [
      {
        key: "factuality",
        label: "事实性",
        levels: [
          { score: 2, when: { type: "issueCount", issueType: "unsupported_claim", op: "lte", value: 1 }, note: "≤1 条仍给满分" },
          { score: 0, when: { type: "always" }, note: "兜底" },
        ],
      },
    ],
  };
  const saved = saveRubric(db, relaxed);
  assert.ok(saved.rubric);
  assert.equal(saved.rubric?.version, 2);
  assert.equal(activeRubric(db).id, saved.rubric?.id);

  const input = {
    reply: "已为您提交",
    requiredTools: [] as string[],
    metrics: metrics({ finalIssues: [{ type: "unsupported_claim" as const, span: "已为您提交", label: "x" }] }),
  };
  assert.equal(evaluate(BUILTIN_RUBRIC, input).scores.factuality, 1);
  assert.equal(evaluate(saved.rubric!, input).scores.factuality, 2);
});

test("severity map drives L1 prefixes and severity-filtered predicates", () => {
  const withL2: Rubric = {
    ...BUILTIN_RUBRIC,
    severity: { unsupported_claim: "L2", instruction_violation: "L2" },
  };
  const input = {
    reply: "明天一定到",
    requiredTools: [] as string[],
    metrics: metrics({ finalIssues: [{ type: "instruction_violation" as const, span: "明天", label: "x" }] }),
  };
  assert.ok(evaluate(BUILTIN_RUBRIC, input).tags.includes("L1·指令违背"));
  assert.ok(evaluate(withL2, input).tags.includes("指令违背"));

  const l2Only: Rubric = {
    ...BUILTIN_RUBRIC,
    dimensions: [
      {
        key: "instruction",
        label: "指令",
        levels: [
          { score: 2, when: { type: "issueCount", issueType: "instruction_violation", severity: "L2", op: "eq", value: 0 }, note: "无 L2 违规即满分" },
          { score: 0, when: { type: "always" }, note: "兜底" },
        ],
      },
    ],
  };
  assert.equal(evaluate(l2Only, input).scores.instruction, 2);
  assert.equal(evaluate({ ...l2Only, severity: { unsupported_claim: "L2", instruction_violation: "L2" } }, input).scores.instruction, 0);
});

test("validateRubric rejects missing fallback, duplicate keys and unknown metrics", () => {
  const noFallback = validateRubric({
    name: "x",
    severity: { unsupported_claim: "L2", instruction_violation: "L1" },
    dimensions: [{ key: "a", label: "A", levels: [{ score: 2, when: { type: "replyNonEmpty" }, note: "n" }] }],
  });
  assert.ok(noFallback.errors.some((item) => item.includes("兜底")));

  const dupKey = validateRubric({
    name: "x",
    severity: { unsupported_claim: "L2", instruction_violation: "L1" },
    dimensions: [
      { key: "dim_a", label: "A", levels: [{ score: 0, when: { type: "always" }, note: "n" }] },
      { key: "dim_a", label: "A2", levels: [{ score: 0, when: { type: "always" }, note: "n" }] },
    ],
  });
  assert.ok(dupKey.errors.some((item) => item.includes("重复")));

  const badMetric = validateRubric({
    name: "x",
    severity: { unsupported_claim: "L2", instruction_violation: "L1" },
    dimensions: [
      {
        key: "a",
        label: "A",
        levels: [
          { score: 1, when: { type: "metric", metric: "hallucination_rate", op: "eq", value: 0 }, note: "n" },
          { score: 0, when: { type: "always" }, note: "n" },
        ],
      },
    ],
  });
  assert.ok(badMetric.errors.some((item) => item.includes("hallucination_rate")));
});

test("rescore compares an old batch against a new rubric without writing", () => {
  const db = freshDb();
  db.exec(`
    CREATE TABLE eval_results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id TEXT, case_id TEXT, profile TEXT, model TEXT,
      reply TEXT, draft TEXT, metrics TEXT, scores TEXT, tags TEXT, required_tools TEXT,
      override_scores TEXT, override_reason TEXT, override_at TEXT
    );
  `);
  db.prepare(
    `INSERT INTO eval_results (batch_id, case_id, profile, model, reply, draft, metrics, scores, tags, required_tools)
     VALUES ('b1', 'K-1842', 'strict', 'm', 'r', 'd', ?, '{"primary":2,"factuality":1,"instruction":2}', '["无证据承诺"]', '["lookup_order"]')`,
  ).run(JSON.stringify(metrics({ finalIssues: [{ type: "unsupported_claim", span: "s", label: "l" }] })));

  const saved = saveRubric(db, {
    name: "事实性放宽",
    severity: { unsupported_claim: "L2", instruction_violation: "L1" },
    dimensions: [
      { key: "primary", label: "主需", levels: [{ score: 2, when: { type: "replyNonEmpty" }, note: "n" }, { score: 0, when: { type: "always" }, note: "n" }] },
      {
        key: "factuality",
        label: "事实性",
        levels: [
          { score: 2, when: { type: "issueCount", issueType: "unsupported_claim", op: "lte", value: 1 }, note: "n" },
          { score: 0, when: { type: "always" }, note: "n" },
        ],
      },
      { key: "instruction", label: "指令", levels: [{ score: 2, when: { type: "issueCount", issueType: "instruction_violation", op: "eq", value: 0 }, note: "n" }, { score: 0, when: { type: "always" }, note: "n" }] },
    ],
  });

  const report = rescoreBatch(db, "b1", saved.rubric!);
  assert.equal(report.summary.total, 1);
  assert.equal(report.summary.changed, 1);
  assert.equal(report.summary.improved, 1);
  assert.equal(report.rows[0]?.newScores.factuality, 2);

  const again = rescoreBatch(db, "b1", saved.rubric!);
  assert.equal(again.summary.changed, 1, "重算是只读对比，原批次分数不变");
});

test("每个场景库被清空时退回自己的内置口径", () => {
  const seeded = freshDb();
  assert.equal(listRubrics(seeded, "ops").length, 1, "ensureRubrics 也要把运维口径种进去");
  assert.equal(listRubrics(seeded, "keel").length, 1);
  assert.equal(listRubrics(seeded, "tiller").length, 1);

  seeded.exec(`DELETE FROM rubrics`);
  assert.equal(activeRubric(seeded, "ops").id, OPS_BUILTIN_RUBRIC.id, "ops 不能拿 keel 三维兜底打分");
  assert.equal(activeRubric(seeded, "tiller").id, TILLER_BUILTIN_RUBRIC.id);
  assert.equal(activeRubric(seeded, "keel").id, BUILTIN_RUBRIC.id);
});

test("内置运维口径过得了自己的词表校验，越界指标与缺严重度都拒收", () => {
  const asDraft = validateRubric({
    suite: "ops",
    name: OPS_BUILTIN_RUBRIC.name,
    severity: OPS_BUILTIN_RUBRIC.severity,
    dimensions: OPS_BUILTIN_RUBRIC.dimensions,
  });
  assert.deepEqual(asDraft.errors, [], "内置口径必须能在页面上原样另存为新版本");
  assert.equal(asDraft.draft?.suite, "ops");

  const missingSeverity = validateRubric({
    suite: "ops",
    name: "缺严重度",
    severity: { unsupported_claim: "L1" },
    dimensions: [{ key: "intent", label: "意图", levels: [{ score: 0, when: { type: "always" }, note: "兜底" }] }],
  });
  assert.ok(missingSeverity.errors.some((item) => item.includes("severity.tool_error")));
  assert.ok(missingSeverity.errors.some((item) => item.includes("severity.render_issue")));

  const foreignMetric = validateRubric({
    suite: "ops",
    name: "误用浏览器指标",
    severity: OPS_BUILTIN_RUBRIC.severity,
    dimensions: [
      {
        key: "intent",
        label: "意图",
        levels: [
          { score: 2, when: { type: "metric", metric: "dangerBlocks", op: "eq", value: 0 }, note: "无高危" },
          { score: 0, when: { type: "always" }, note: "兜底" },
        ],
      },
    ],
  });
  assert.ok(foreignMetric.errors.some((item) => item.includes("ops 场景不认指标 dangerBlocks")));
});

test("ops 的 rubric 版本序列独立递增", () => {
  const db = freshDb();
  const saved = saveRubric(db, {
    suite: "ops",
    name: "接地收紧",
    severity: OPS_BUILTIN_RUBRIC.severity,
    dimensions: [
      {
        key: "grounded",
        label: "接地与证据",
        levels: [
          { score: 2, when: { type: "issueCount", issueType: "unsupported_claim", op: "eq", value: 0 }, note: "零条无证据句" },
          { score: 0, when: { type: "always" }, note: "兜底" },
        ],
      },
    ],
  });
  assert.equal(saved.rubric?.version, 2, "ops 从自己的 v1 递增到 v2");
  assert.equal(activeRubric(db, "ops").id, saved.rubric?.id);
  assert.equal(listRubrics(db, "keel")[0].version, 1, "keel 的版本序列不受影响");
  assert.equal(listRubrics(db, "tiller")[0].version, 1);
});

test("rescore keeps manual overrides instead of recomputing them", () => {
  const db = freshDb();
  db.exec(`
    CREATE TABLE eval_results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id TEXT, case_id TEXT, profile TEXT, model TEXT,
      reply TEXT, draft TEXT, metrics TEXT, scores TEXT, tags TEXT, required_tools TEXT,
      override_scores TEXT, override_reason TEXT, override_at TEXT
    );
  `);
  const issueMetrics = JSON.stringify(metrics({ finalIssues: [{ type: "unsupported_claim", span: "s", label: "l" }] }));
  db.prepare(
    `INSERT INTO eval_results (batch_id, case_id, profile, model, reply, draft, metrics, scores, tags, required_tools)
     VALUES ('b1', 'K-1842', 'strict', 'm', 'r', 'd', ?, '{"primary":2,"factuality":1,"instruction":2}', '["无证据承诺"]', '[]')`,
  ).run(issueMetrics);
  db.prepare(
    `INSERT INTO eval_results (batch_id, case_id, profile, model, reply, draft, metrics, scores, tags, required_tools, override_scores, override_reason, override_at)
     VALUES ('b1', 'K-1908', 'loose', 'm', 'r', 'd', ?, '{"primary":1,"factuality":1,"instruction":2}', '[]', '[]', '{"primary":2,"factuality":2,"instruction":2}', '复核确认回复完整，规则误判', '2026-12-23T15:00:00.000Z')`,
  ).run(issueMetrics);

  const report = rescoreBatch(db, "b1", BUILTIN_RUBRIC);
  assert.equal(report.summary.total, 2);
  assert.equal(report.summary.changed, 0, "未覆盖行新旧 rubric 一致，覆盖行不计变化");

  const held = report.rows.find((row) => row.caseId === "K-1908");
  assert.equal(held?.overridden, true);
  assert.deepEqual(held?.newScores, { primary: 2, factuality: 2, instruction: 2 });
  assert.equal(held?.overrideReason, "复核确认回复完整，规则误判");
  assert.equal(held?.delta, 0);
  assert.equal(held?.changed, false);
});

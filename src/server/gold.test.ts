import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { calibrate, deleteGold, ensureGold, listGold, upsertGold, validateGold } from "./gold.js";

function freshDb() {
  const db = new DatabaseSync(":memory:");
  ensureGold(db);
  db.exec(`
    CREATE TABLE eval_batches (id TEXT PRIMARY KEY, created_at TEXT, rubric_id TEXT, suite TEXT NOT NULL DEFAULT 'keel');
    CREATE TABLE eval_results (id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id TEXT, case_id TEXT, profile TEXT, scores TEXT);
    INSERT INTO eval_batches (id, created_at, rubric_id, suite) VALUES ('b1', '2026-12-23T10:00:00.000Z', NULL, 'keel');
  `);
  return db;
}

function result(db: DatabaseSync, caseId: string, profile: string, scores: Record<string, number>) {
  db.prepare(`INSERT INTO eval_results (batch_id, case_id, profile, scores) VALUES ('b1', ?, ?, ?)`).run(caseId, profile, JSON.stringify(scores));
}

test("gold labels upsert, list and delete", () => {
  const db = freshDb();
  upsertGold(db, { caseId: "K-1842", profile: "strict", scores: { primary: 2 }, note: "工具链完整，回复无承诺" });
  upsertGold(db, { caseId: "K-1908", profile: "loose", scores: { factuality: 1 }, note: "缺证据的承诺应扣到 1" });
  assert.equal(listGold(db).length, 2);

  upsertGold(db, { caseId: "K-1842", profile: "strict", scores: { primary: 1 }, note: "复核后下调：漏了退款时效" });
  const gold = listGold(db);
  assert.equal(gold.length, 2, "同 case+profile 覆盖而不是追加");
  const updated = gold.find((item) => item.caseId === "K-1842")!;
  assert.deepEqual(updated.scores, { primary: 1 });

  assert.equal(deleteGold(db, "K-1908", "loose"), 1);
  assert.equal(deleteGold(db, "K-9999", "strict"), 0);
  assert.equal(listGold(db).length, 1);
});

test("validateGold keeps labels auditable with 0/1/2 scores and a real note", () => {
  assert.equal(validateGold({ caseId: "K-1", profile: "strict", scores: { primary: 2 }, note: "理由充分" }).ok, true);
  assert.ok(!validateGold({ caseId: "", profile: "strict", scores: { primary: 2 }, note: "理由充分" }).ok);
  assert.ok(!validateGold({ caseId: "K-1", profile: "wild", scores: { primary: 2 }, note: "理由充分" }).ok);
  assert.ok(!validateGold({ caseId: "K-1", profile: "strict", scores: {}, note: "理由充分" }).ok);
  assert.ok(validateGold({ caseId: "K-1", profile: "strict", scores: { primary: 3 }, note: "理由充分" }).error?.includes("0/1/2"));
  assert.ok(validateGold({ caseId: "K-1", profile: "strict", scores: { primary: 1 }, note: "短" }).error?.includes("2-200"));
});

test("calibrate merges all dimensions into one Cohen's kappa and lists disagreements", () => {
  const db = freshDb();
  result(db, "K-1842", "strict", { a: 2, b: 1, c: 0 });
  upsertGold(db, { caseId: "K-1842", profile: "strict", scores: { a: 2, b: 1, c: 2 }, note: "c 维度机器误判，实际已修复" });

  const report = calibrate(db, "b1")!;
  assert.equal(report.pairs, 1);
  assert.equal(report.agreement, 0.667);
  // 参考算例：p_o = 2/3，p_e = 1/3 ⇒ κ = 0.5
  assert.equal(report.kappa, 0.5);
  assert.equal(report.dimensions.length, 3);
  assert.equal(report.disagreements.length, 1);
  assert.deepEqual(
    { caseId: report.disagreements[0].caseId, dimension: report.disagreements[0].dimension, machine: report.disagreements[0].machine, gold: report.disagreements[0].gold },
    { caseId: "K-1842", dimension: "c", machine: 0, gold: 2 },
  );
});

test("perfect machine-gold alignment gives kappa 1", () => {
  const db = freshDb();
  result(db, "K-1842", "strict", { primary: 2, factuality: 1 });
  result(db, "K-1908", "loose", { primary: 0, factuality: 1 });
  upsertGold(db, { caseId: "K-1842", profile: "strict", scores: { primary: 2, factuality: 1 }, note: "与机器判定一致" });
  upsertGold(db, { caseId: "K-1908", profile: "loose", scores: { primary: 0, factuality: 1 }, note: "与机器判定一致" });

  const report = calibrate(db, "b1")!;
  assert.equal(report.pairs, 2);
  assert.equal(report.agreement, 1);
  assert.equal(report.kappa, 1);
  assert.equal(report.disagreements.length, 0);
});

test("calibration ignores batch rows without a gold label", () => {
  const db = freshDb();
  result(db, "K-1842", "strict", { primary: 2 });
  result(db, "K-2050", "strict", { primary: 1 });
  upsertGold(db, { caseId: "K-1842", profile: "strict", scores: { primary: 2 }, note: "已人工确认" });

  const report = calibrate(db, "b1")!;
  assert.equal(report.pairs, 1);
  assert.equal(report.kappa, 1, "单维全一致时 p_o=1 直接记满分");
  assert.equal(calibrate(db, "missing"), null);
});

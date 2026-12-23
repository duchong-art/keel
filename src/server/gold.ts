import type { DatabaseSync } from "node:sqlite";
import type { CalibrationReport, CalibrationRow, GoldLabel, Profile, Scores } from "../shared/types.js";

export function ensureGold(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gold_labels (
      case_id TEXT NOT NULL,
      profile TEXT NOT NULL,
      scores TEXT NOT NULL,
      note TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (case_id, profile)
    );
  `);
}

export function upsertGold(db: DatabaseSync, input: { caseId: string; profile: Profile; scores: Scores; note: string }) {
  db.prepare(
    `INSERT INTO gold_labels (case_id, profile, scores, note, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(case_id, profile) DO UPDATE SET scores = excluded.scores, note = excluded.note, updated_at = excluded.updated_at`,
  ).run(input.caseId, input.profile, JSON.stringify(input.scores), input.note, new Date().toISOString());
}

export function deleteGold(db: DatabaseSync, caseId: string, profile: Profile): number {
  return Number(db.prepare(`DELETE FROM gold_labels WHERE case_id = ? AND profile = ?`).run(caseId, profile).changes);
}

export function listGold(db: DatabaseSync): GoldLabel[] {
  const rows = db
    .prepare(`SELECT case_id, profile, scores, note, updated_at FROM gold_labels ORDER BY updated_at DESC`)
    .all() as { case_id: string; profile: Profile; scores: string; note: string; updated_at: string }[];
  return rows.map((row) => ({
    caseId: row.case_id,
    profile: row.profile,
    scores: JSON.parse(row.scores) as Scores,
    note: row.note,
    updatedAt: row.updated_at,
  }));
}

export function validateGold(input: unknown): { ok: boolean; error?: string } {
  if (typeof input !== "object" || input === null) return { ok: false, error: "金标必须是对象" };
  const value = input as Record<string, unknown>;
  if (typeof value.caseId !== "string" || !value.caseId) return { ok: false, error: "缺少 caseId" };
  if (!["strict", "loose", "live"].includes(String(value.profile))) return { ok: false, error: "profile 不合法" };
  const scores = value.scores;
  if (typeof scores !== "object" || scores === null || Object.keys(scores).length === 0) return { ok: false, error: "scores 至少一个维度" };
  for (const [key, score] of Object.entries(scores as Record<string, unknown>)) {
    if (typeof score !== "number" || !Number.isInteger(score) || score < 0 || score > 2) {
      return { ok: false, error: `金标分数 ${key} 必须是 0/1/2 的整数` };
    }
  }
  const note = typeof value.note === "string" ? value.note.trim() : "";
  if (note.length < 2 || note.length > 200) return { ok: false, error: "金标依据必须 2-200 字，金标也要可审计" };
  return { ok: true };
}

function cohenKappa(pairs: { machine: number; gold: number }[]): { agreement: number; kappa: number } {
  if (!pairs.length) return { agreement: 0, kappa: 0 };
  const n = pairs.length;
  const agree = pairs.filter((pair) => pair.machine === pair.gold).length;
  const pObserved = agree / n;
  const machineShare = new Map<number, number>();
  const goldShare = new Map<number, number>();
  for (const pair of pairs) {
    machineShare.set(pair.machine, (machineShare.get(pair.machine) ?? 0) + 1);
    goldShare.set(pair.gold, (goldShare.get(pair.gold) ?? 0) + 1);
  }
  let pExpected = 0;
  for (const [level, machineCount] of machineShare) {
    pExpected += (machineCount / n) * ((goldShare.get(level) ?? 0) / n);
  }
  if (pObserved === 1) return { agreement: 1, kappa: 1 };
  if (pExpected >= 1) return { agreement: pObserved, kappa: 0 };
  return { agreement: pObserved, kappa: (pObserved - pExpected) / (1 - pExpected) };
}

export function calibrate(db: DatabaseSync, batchId: string): CalibrationReport | null {
  const batch = db.prepare(`SELECT id, rubric_id FROM eval_batches WHERE id = ?`).get(batchId) as
    | { id: string; rubric_id: string | null }
    | undefined;
  if (!batch) return null;

  let rubric: { name: string; version: number; dimensions: { key: string; label: string }[] } | null = null;
  if (batch.rubric_id) {
    const row = db.prepare(`SELECT name, version, payload FROM rubrics WHERE id = ?`).get(batch.rubric_id) as
      | { name: string; version: number; payload: string }
      | undefined;
    if (row) rubric = { name: row.name, version: row.version, dimensions: (JSON.parse(row.payload) as { dimensions: { key: string; label: string }[] }).dimensions };
  }

  const golds = new Map(listGold(db).map((label) => [`${label.caseId}|${label.profile}`, label]));
  const results = db
    .prepare(`SELECT case_id, profile, scores FROM eval_results WHERE batch_id = ? ORDER BY id ASC`)
    .all(batchId) as { case_id: string; profile: Profile; scores: string }[];

  const allPairs: { machine: number; gold: number }[] = [];
  const byDimension = new Map<string, { label: string; pairs: { machine: number; gold: number }[] }>();
  const disagreements: CalibrationRow[] = [];
  let matched = 0;

  for (const row of results) {
    const gold = golds.get(`${row.case_id}|${row.profile}`);
    if (!gold) continue;
    matched += 1;
    const machine = JSON.parse(row.scores) as Scores;
    for (const [key, goldScore] of Object.entries(gold.scores)) {
      const machineScore = machine[key];
      if (typeof machineScore !== "number") continue;
      const label = rubric?.dimensions.find((dimension) => dimension.key === key)?.label ?? key;
      if (!byDimension.has(key)) byDimension.set(key, { label, pairs: [] });
      byDimension.get(key)!.pairs.push({ machine: machineScore, gold: goldScore });
      allPairs.push({ machine: machineScore, gold: goldScore });
      if (machineScore !== goldScore) {
        disagreements.push({ caseId: row.case_id, profile: row.profile, dimension: key, label, machine: machineScore, gold: goldScore });
      }
    }
  }

  const overall = cohenKappa(allPairs);
  const dimensions = [...byDimension.entries()].map(([key, item]) => ({
    key,
    label: item.label,
    pairs: item.pairs.length,
    ...cohenKappa(item.pairs),
  }));

  return {
    batchId,
    rubric: rubric ? { name: rubric.name, version: rubric.version } : null,
    pairs: matched,
    agreement: round3(overall.agreement),
    kappa: round3(overall.kappa),
    dimensions: dimensions.map((item) => ({ ...item, agreement: round3(item.agreement), kappa: round3(item.kappa) })),
    disagreements,
  };
}

const round3 = (value: number) => Math.round(value * 1000) / 1000;

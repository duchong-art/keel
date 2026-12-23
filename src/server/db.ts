import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import type { BatchStats, EvalResult, Profile, ProfileId, PromptRef, RubricSummary, RunMetrics, RunSummary, ScoreOverride, Scores, Ticket, TraceEvent } from "../shared/types.js";
import { scripts } from "./fixtures.js";
import { countCases, ensureCaseIndex, indexCase } from "./search.js";

const file = path.join(process.cwd(), "data", "keel.sqlite");
mkdirSync(path.dirname(file), { recursive: true });

export const db = new DatabaseSync(file);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    ticket_id TEXT NOT NULL,
    profile TEXT NOT NULL,
    model TEXT NOT NULL,
    reply TEXT NOT NULL,
    draft TEXT NOT NULL,
    metrics TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    payload TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS eval_batches (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS eval_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id TEXT NOT NULL,
    case_id TEXT NOT NULL,
    profile TEXT NOT NULL,
    model TEXT NOT NULL,
    reply TEXT NOT NULL,
    draft TEXT NOT NULL,
    metrics TEXT NOT NULL,
    scores TEXT NOT NULL,
    tags TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS votes (
    batch_id TEXT NOT NULL,
    case_id TEXT NOT NULL,
    vote TEXT NOT NULL,
    note TEXT NOT NULL,
    PRIMARY KEY (batch_id, case_id)
  );
`);
ensureCaseIndex(db);

function addColumn(table: string, column: string, ddl: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((item) => item.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}
addColumn("eval_batches", "rubric_id", "TEXT");
addColumn("eval_results", "required_tools", "TEXT");
addColumn("eval_results", "override_scores", "TEXT");
addColumn("eval_results", "override_reason", "TEXT");
addColumn("eval_results", "override_at", "TEXT");
addColumn("eval_batches", "stats", "TEXT");
addColumn("runs", "prompt", "TEXT");
addColumn("eval_batches", "suite", "TEXT NOT NULL DEFAULT 'keel'");
addColumn("eval_batches", "label", "TEXT");
// 外部场景的用例不在 Keel 库里，标题得随指标一起落账，否则页面上只剩 caseId
addColumn("eval_results", "title", "TEXT");

export function saveRun(run: RunSummary, events: TraceEvent[]) {
  db.prepare(
    `INSERT INTO runs (id, ticket_id, profile, model, reply, draft, metrics, created_at, prompt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    run.id,
    run.ticketId,
    run.profile,
    run.model,
    run.reply,
    run.draft,
    JSON.stringify(run.metrics),
    run.createdAt,
    run.prompt ? JSON.stringify(run.prompt) : null,
  );
  const insert = db.prepare(`INSERT INTO events (run_id, seq, payload) VALUES (?, ?, ?)`);
  for (const event of events) insert.run(run.id, event.seq, JSON.stringify(event));
}

export function latestRun(ticketId: string): { run: RunSummary; events: TraceEvent[] } | null {
  const row = db
    .prepare(
      `SELECT id, ticket_id, profile, model, reply, draft, metrics, created_at, prompt
       FROM runs WHERE ticket_id = ? ORDER BY created_at DESC LIMIT 1`,
    )
    .get(ticketId) as
    | {
        id: string;
        ticket_id: string;
        profile: Profile;
        model: string;
        reply: string;
        draft: string;
        metrics: string;
        created_at: string;
        prompt: string | null;
      }
    | undefined;
  if (!row) return null;
  const events = db
    .prepare(`SELECT payload FROM events WHERE run_id = ? ORDER BY seq ASC`)
    .all(row.id) as { payload: string }[];
  return {
    run: {
      id: row.id,
      ticketId: row.ticket_id,
      profile: row.profile,
      model: row.model,
      prompt: row.prompt ? (JSON.parse(row.prompt) as PromptRef) : null,
      reply: row.reply,
      draft: row.draft,
      metrics: JSON.parse(row.metrics) as RunMetrics,
      createdAt: row.created_at,
    },
    events: events.map((event) => JSON.parse(event.payload) as TraceEvent),
  };
}

export function saveEvalResult(input: {
  batchId: string;
  caseId: string;
  title: string;
  profile: ProfileId;
  model: string;
  reply: string;
  draft: string;
  metrics: RunMetrics;
  scores: Scores;
  tags: string[];
  requiredTools: string[];
}) {
  db.prepare(
    `INSERT INTO eval_results (batch_id, case_id, profile, model, reply, draft, metrics, scores, tags, required_tools, title)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.batchId,
    input.caseId,
    input.profile,
    input.model,
    input.reply,
    input.draft,
    JSON.stringify(input.metrics),
    JSON.stringify(input.scores),
    JSON.stringify(input.tags),
    JSON.stringify(input.requiredTools),
    input.title,
  );
  indexCase(db, {
    batchId: input.batchId,
    caseId: input.caseId,
    profile: input.profile,
    title: input.title,
    tags: input.tags,
    reply: input.reply,
    draft: input.draft,
  });
}

/** 金标行只带 caseId，页面要读得懂是哪件事：从本场景最近的账本里取标题。 */
export function caseTitles(suite: string): Record<string, string> {
  const rows = db
    .prepare(
      `SELECT er.case_id, er.title FROM eval_results er
       JOIN eval_batches eb ON eb.id = er.batch_id
       WHERE eb.suite = ? AND er.title IS NOT NULL ORDER BY er.id ASC`,
    )
    .all(suite) as { case_id: string; title: string }[];
  const titles: Record<string, string> = {};
  for (const row of rows) titles[row.case_id] = row.title;
  return titles;
}

export function backfillCaseIndex() {
  if (countCases(db) > 0) return;
  const rows = db
    .prepare(`SELECT batch_id, case_id, profile, reply, draft, tags FROM eval_results ORDER BY id ASC`)
    .all() as { batch_id: string; case_id: string; profile: ProfileId; reply: string; draft: string; tags: string }[];
  for (const row of rows) {
    indexCase(db, {
      batchId: row.batch_id,
      caseId: row.case_id,
      profile: row.profile,
      title: scripts.find((script) => script.id === row.case_id)?.title ?? row.case_id,
      tags: JSON.parse(row.tags) as string[],
      reply: row.reply,
      draft: row.draft,
    });
  }
}

export function createBatch(id: string, createdAt: string, rubricId: string, stats: BatchStats, suite = "keel", label = "") {
  db.prepare(`INSERT INTO eval_batches (id, created_at, rubric_id, stats, suite, label) VALUES (?, ?, ?, ?, ?, ?)`).run(
    id,
    createdAt,
    rubricId,
    JSON.stringify(stats),
    suite,
    label,
  );
}

export function latestBatch(suite = "keel") {
  const batch = db
    .prepare(`SELECT id, created_at, rubric_id, stats, suite, label FROM eval_batches WHERE suite = ? ORDER BY created_at DESC LIMIT 1`)
    .get(suite) as { id: string; created_at: string; rubric_id: string | null; stats: string | null; suite: string; label: string | null } | undefined;
  if (!batch) return null;
  let rubric: RubricSummary | null = null;
  if (batch.rubric_id) {
    const row = db.prepare(`SELECT id, suite, name, version, payload FROM rubrics WHERE id = ?`).get(batch.rubric_id) as
      | { id: string; suite: string; name: string; version: number; payload: string }
      | undefined;
    if (row) {
      const parsed = JSON.parse(row.payload) as { dimensions: { key: string; label: string }[] };
      rubric = { id: row.id, suite: row.suite, name: row.name, version: row.version, dimensions: parsed.dimensions };
    }
  }
  const results = db
    .prepare(
      `SELECT id, batch_id, case_id, profile, model, reply, draft, metrics, scores, tags, override_scores, override_reason, override_at, title
       FROM eval_results WHERE batch_id = ? ORDER BY id ASC`,
    )
    .all(batch.id) as {
    id: number;
    case_id: string;
    title: string | null;
    profile: ProfileId;
    model: string;
    reply: string;
    draft: string;
    metrics: string;
    scores: string;
    tags: string;
    override_scores: string | null;
    override_reason: string | null;
    override_at: string | null;
  }[];
  const votes = db
    .prepare(`SELECT case_id, vote, note FROM votes WHERE batch_id = ?`)
    .all(batch.id) as { case_id: string; vote: "left" | "same" | "right"; note: string }[];
  return {
    id: batch.id,
    suite: batch.suite,
    label: batch.label ?? "",
    createdAt: batch.created_at,
    rubric,
    stats: batch.stats ? (JSON.parse(batch.stats) as BatchStats) : null,
    results: results.map(
      (row): EvalResult => ({
        id: row.id,
        evalRunId: batch.id,
        caseId: row.case_id,
        title: row.title || row.case_id,
        profile: row.profile,
        model: row.model,
        reply: row.reply,
        draft: row.draft,
        metrics: JSON.parse(row.metrics) as RunMetrics,
        scores: JSON.parse(row.scores) as Scores,
        tags: JSON.parse(row.tags) as string[],
        override:
          row.override_scores && row.override_reason && row.override_at
            ? ({ scores: JSON.parse(row.override_scores) as Scores, reason: row.override_reason, at: row.override_at } satisfies ScoreOverride)
            : null,
      }),
    ),
    votes: votes.map((vote) => ({ caseId: vote.case_id, vote: vote.vote, note: vote.note })),
  };
}

export function setScoreOverride(input: { batchId: string; caseId: string; profile: ProfileId; scores: Scores | null; reason: string }): number {
  const result = db
    .prepare(
      `UPDATE eval_results
       SET override_scores = ?, override_reason = ?, override_at = ?
       WHERE batch_id = ? AND case_id = ? AND profile = ?`,
    )
    .run(
      input.scores ? JSON.stringify(input.scores) : null,
      input.scores ? input.reason : null,
      input.scores ? new Date().toISOString() : null,
      input.batchId,
      input.caseId,
      input.profile,
    );
  return Number(result.changes);
}

export function saveVote(batchId: string, caseId: string, vote: string, note: string) {
  db.prepare(
    `INSERT INTO votes (batch_id, case_id, vote, note) VALUES (?, ?, ?, ?)
     ON CONFLICT(batch_id, case_id) DO UPDATE SET vote = excluded.vote, note = excluded.note`,
  ).run(batchId, caseId, vote, note);
}

export function hasRuns() {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM runs`).get() as { count: number };
  return row.count > 0;
}

export type { Ticket };

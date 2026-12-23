import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import type { EvalResult, Profile, RunMetrics, RunSummary, Scores, Ticket, TraceEvent } from "../shared/types.js";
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

export function saveRun(run: RunSummary, events: TraceEvent[]) {
  db.prepare(
    `INSERT INTO runs (id, ticket_id, profile, model, reply, draft, metrics, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(run.id, run.ticketId, run.profile, run.model, run.reply, run.draft, JSON.stringify(run.metrics), run.createdAt);
  const insert = db.prepare(`INSERT INTO events (run_id, seq, payload) VALUES (?, ?, ?)`);
  for (const event of events) insert.run(run.id, event.seq, JSON.stringify(event));
}

export function latestRun(ticketId: string): { run: RunSummary; events: TraceEvent[] } | null {
  const row = db
    .prepare(
      `SELECT id, ticket_id, profile, model, reply, draft, metrics, created_at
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
  profile: Profile;
  model: string;
  reply: string;
  draft: string;
  metrics: RunMetrics;
  scores: Scores;
  tags: string[];
}) {
  db.prepare(
    `INSERT INTO eval_results (batch_id, case_id, profile, model, reply, draft, metrics, scores, tags)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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

export function backfillCaseIndex() {
  if (countCases(db) > 0) return;
  const rows = db
    .prepare(`SELECT batch_id, case_id, profile, reply, draft, tags FROM eval_results ORDER BY id ASC`)
    .all() as { batch_id: string; case_id: string; profile: Profile; reply: string; draft: string; tags: string }[];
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

export function createBatch(id: string, createdAt: string) {
  db.prepare(`INSERT INTO eval_batches (id, created_at) VALUES (?, ?)`).run(id, createdAt);
}

export function latestBatch() {
  const batch = db
    .prepare(`SELECT id, created_at FROM eval_batches ORDER BY created_at DESC LIMIT 1`)
    .get() as { id: string; created_at: string } | undefined;
  if (!batch) return null;
  const results = db
    .prepare(
      `SELECT id, batch_id, case_id, profile, model, reply, draft, metrics, scores, tags
       FROM eval_results WHERE batch_id = ? ORDER BY id ASC`,
    )
    .all(batch.id) as {
    id: number;
    case_id: string;
    profile: Profile;
    model: string;
    reply: string;
    draft: string;
    metrics: string;
    scores: string;
    tags: string;
  }[];
  const votes = db
    .prepare(`SELECT case_id, vote, note FROM votes WHERE batch_id = ?`)
    .all(batch.id) as { case_id: string; vote: "left" | "same" | "right"; note: string }[];
  return {
    id: batch.id,
    createdAt: batch.created_at,
    results: results.map(
      (row): EvalResult => ({
        id: row.id,
        evalRunId: batch.id,
        caseId: row.case_id,
        profile: row.profile,
        model: row.model,
        reply: row.reply,
        draft: row.draft,
        metrics: JSON.parse(row.metrics) as RunMetrics,
        scores: JSON.parse(row.scores) as Scores,
        tags: JSON.parse(row.tags) as string[],
      }),
    ),
    votes: votes.map((vote) => ({ caseId: vote.case_id, vote: vote.vote, note: vote.note })),
  };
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

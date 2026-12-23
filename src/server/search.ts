import type { DatabaseSync } from "node:sqlite";
import type { CaseHit, ProfileId } from "../shared/types.js";

export type CaseDoc = {
  batchId: string;
  caseId: string;
  profile: ProfileId;
  title: string;
  tags: string[];
  reply: string;
  draft: string;
};

type RawRow = {
  batch_id: string;
  case_id: string;
  profile: ProfileId;
  title: string;
  tags: string;
  snippet?: string;
  reply?: string;
  rank: number;
};

// trigram 分词要求查询至少 3 个字符，短查询走 LIKE 兜底
const MIN_TRIGRAM = 3;

export function ensureCaseIndex(db: DatabaseSync) {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS case_fts USING fts5(
      batch_id UNINDEXED,
      case_id UNINDEXED,
      profile UNINDEXED,
      title,
      tags,
      reply,
      draft,
      tokenize = 'trigram'
    );
  `);
}

export function indexCase(db: DatabaseSync, doc: CaseDoc) {
  db.prepare(
    `INSERT INTO case_fts (batch_id, case_id, profile, title, tags, reply, draft)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(doc.batchId, doc.caseId, doc.profile, doc.title, doc.tags.join(" "), doc.reply, doc.draft);
}

export function countCases(db: DatabaseSync) {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM case_fts`).get() as { count: number };
  return row.count;
}

function toHit(row: RawRow): CaseHit {
  return {
    batchId: row.batch_id,
    caseId: row.case_id,
    profile: row.profile,
    title: row.title,
    tags: row.tags.split(" ").filter(Boolean),
    snippet: row.snippet ?? around(row.reply ?? "", ""),
    score: -row.rank,
  };
}

function around(text: string, needle: string) {
  const idx = needle ? text.indexOf(needle) : -1;
  if (idx < 0) return text.slice(0, 60);
  const start = Math.max(0, idx - 16);
  return `${start > 0 ? "…" : ""}${text.slice(start, idx)}[${needle}]${text.slice(idx + needle.length, idx + needle.length + 44)}`;
}

export function searchCases(db: DatabaseSync, query: string, limit = 10, suite = "keel"): CaseHit[] {
  const q = query.trim();
  if (!q) return [];
  const size = Math.min(Math.max(Math.trunc(limit) || 1, 1), 50);
  // case_fts 没有 suite 列，场景靠 batch 反查：外部场景的批次不该混进本页的检索结果
  const scope = `JOIN eval_batches b ON b.id = case_fts.batch_id AND b.suite = ?`;
  if (q.length >= MIN_TRIGRAM) {
    const phrase = `"${q.replaceAll('"', '""')}"`;
    const rows = db
      .prepare(
        `SELECT case_fts.batch_id, case_fts.case_id, case_fts.profile, case_fts.title, case_fts.tags,
                snippet(case_fts, 5, '[', ']', '…', 12) AS snippet,
                bm25(case_fts) AS rank
         FROM case_fts ${scope} WHERE case_fts MATCH ? ORDER BY rank LIMIT ?`,
      )
      .all(suite, phrase, size) as RawRow[];
    return rows.map(toHit);
  }
  const like = `%${q.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
  const rows = db
    .prepare(
      `SELECT case_fts.batch_id, case_fts.case_id, case_fts.profile, case_fts.title, case_fts.tags, case_fts.reply, 0 AS rank
       FROM case_fts ${scope}
       WHERE case_fts.title LIKE ? ESCAPE '\\' OR case_fts.tags LIKE ? ESCAPE '\\' OR case_fts.reply LIKE ? ESCAPE '\\' OR case_fts.draft LIKE ? ESCAPE '\\'
       LIMIT ?`,
    )
    .all(suite, like, like, like, like, size) as RawRow[];
  return rows.map((row) => ({ ...toHit(row), snippet: around(row.reply ?? "", q) }));
}

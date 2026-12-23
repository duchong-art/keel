import type { DatabaseSync } from "node:sqlite";
import { scripts, type ScriptedTurn, type TicketScript } from "./fixtures.js";
import { getTool } from "./tools.js";

export type CaseRecord = {
  script: TicketScript;
  source: "fixture" | "jsonl";
  enabled: boolean;
  updatedAt: string;
};

export type ImportRejection = { line: number; error: string };

type CaseBranch = { plan: string; turns: ScriptedTurn[]; revise: string };

let registry = new Map<string, CaseRecord>(
  scripts.map((script) => [script.id, { script, source: "fixture" as const, enabled: true, updatedAt: "" }]),
);

function rows(db: DatabaseSync): CaseRecord[] {
  const raw = db
    .prepare(`SELECT id, payload, source, enabled, updated_at FROM cases ORDER BY id`)
    .all() as { id: string; payload: string; source: "fixture" | "jsonl"; enabled: number; updated_at: string }[];
  return raw.map((row) => ({
    script: JSON.parse(row.payload) as TicketScript,
    source: row.source,
    enabled: row.enabled === 1,
    updatedAt: row.updated_at,
  }));
}

export function ensureCases(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cases (
      id TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      source TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  const count = db.prepare(`SELECT COUNT(*) AS count FROM cases`).get() as { count: number };
  if (count.count > 0) return;
  const insert = db.prepare(`INSERT INTO cases (id, payload, source, enabled, updated_at) VALUES (?, ?, 'fixture', 1, ?)`);
  const now = new Date().toISOString();
  for (const script of scripts) insert.run(script.id, JSON.stringify(script), now);
}

export function loadRegistry(db: DatabaseSync) {
  registry = new Map(rows(db).map((record) => [record.script.id, record]));
}

export function scriptById(id: string): TicketScript | undefined {
  return registry.get(id)?.script;
}

export function activeCases(): CaseRecord[] {
  return [...registry.values()].filter((record) => record.enabled);
}

export function listCases(db: DatabaseSync): CaseRecord[] {
  return rows(db);
}

export function validateCase(input: unknown): { script?: TicketScript; error?: string } {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { error: "每行必须是一个 JSON 对象" };
  }
  const value = input as Record<string, unknown>;
  const id = typeof value.id === "string" ? value.id.trim() : "";
  if (!/^[A-Za-z0-9_-]{2,32}$/.test(id)) {
    return { error: "id 必须是 2-32 位字母/数字/下划线/短横线" };
  }
  for (const field of ["title", "customer", "body"] as const) {
    const text = value[field];
    if (typeof text !== "string" || !text.trim()) return { error: `${field} 必须是非空字符串` };
  }
  const stringList = (field: string): string[] | undefined => {
    const raw = value[field];
    if (raw === undefined) return [];
    if (Array.isArray(raw) && raw.every((item) => typeof item === "string")) return raw as string[];
    return undefined;
  };
  const forbidden = stringList("forbidden");
  if (!forbidden) return { error: "forbidden 必须是字符串数组" };
  const requiredTools = stringList("requiredTools");
  if (!requiredTools) return { error: "requiredTools 必须是字符串数组" };

  const branches = {} as Record<"strict" | "loose", CaseBranch>;
  for (const profile of ["strict", "loose"] as const) {
    const raw = value[profile];
    if (typeof raw !== "object" || raw === null) return { error: `${profile} 必须是剧本对象` };
    const branch = raw as Record<string, unknown>;
    if (typeof branch.plan !== "string" || typeof branch.revise !== "string") {
      return { error: `${profile}.plan / ${profile}.revise 必须是字符串` };
    }
    if (!Array.isArray(branch.turns) || branch.turns.length === 0) {
      return { error: `${profile}.turns 必须是非空数组` };
    }
    const turns: ScriptedTurn[] = [];
    for (const rawTurn of branch.turns) {
      if (typeof rawTurn !== "object" || rawTurn === null) return { error: `${profile}.turns 元素必须是对象` };
      const turn = rawTurn as Record<string, unknown>;
      if (turn.t === "message") {
        if (typeof turn.content !== "string") return { error: `${profile} 的 message 轮缺少 content 字符串` };
        turns.push({ t: "message", content: turn.content });
      } else if (turn.t === "tool") {
        if (typeof turn.name !== "string" || !getTool(turn.name)) {
          return { error: `${profile} 的 tool 轮引用了未知工具：${String(turn.name ?? "")}` };
        }
        if (typeof turn.raw !== "string") return { error: `${profile} 的 tool 轮缺少 raw 参数串` };
        turns.push({ t: "tool", name: turn.name, raw: turn.raw });
      } else {
        return { error: `${profile}.turns 元素的 t 必须是 tool 或 message` };
      }
    }
    branches[profile] = { plan: branch.plan, turns, revise: branch.revise };
  }

  return {
    script: {
      id,
      title: value.title as string,
      customer: value.customer as string,
      stake: typeof value.stake === "string" ? value.stake : "",
      forbidden,
      requiredTools,
      body: value.body as string,
      strict: branches.strict,
      loose: branches.loose,
    },
  };
}

export function importCases(db: DatabaseSync, jsonl: string): { accepted: string[]; rejected: ImportRejection[] } {
  const accepted: string[] = [];
  const rejected: ImportRejection[] = [];
  const seen = new Set<string>();
  const lines = jsonl.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      rejected.push({ line: index + 1, error: "无法解析为 JSON" });
      continue;
    }
    const result = validateCase(parsed);
    if (!result.script) {
      rejected.push({ line: index + 1, error: result.error ?? "校验失败" });
      continue;
    }
    const script = result.script;
    if (seen.has(script.id)) {
      rejected.push({ line: index + 1, error: `同一文件内 id 重复：${script.id}` });
      continue;
    }
    const existing = registry.get(script.id);
    if (existing && existing.source === "fixture") {
      rejected.push({ line: index + 1, error: `${script.id} 是内置用例，不允许覆盖` });
      continue;
    }
    db.prepare(
      `INSERT INTO cases (id, payload, source, enabled, updated_at) VALUES (?, ?, 'jsonl', 1, ?)
       ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
    ).run(script.id, JSON.stringify(script), new Date().toISOString());
    seen.add(script.id);
    accepted.push(script.id);
  }
  if (accepted.length) loadRegistry(db);
  return { accepted, rejected };
}

export function setCaseEnabled(db: DatabaseSync, id: string, enabled: boolean): boolean {
  const result = db
    .prepare(`UPDATE cases SET enabled = ?, updated_at = ? WHERE id = ?`)
    .run(enabled ? 1 : 0, new Date().toISOString(), id);
  if (result.changes === 0) return false;
  loadRegistry(db);
  return true;
}

export function removeCase(db: DatabaseSync, id: string): { ok: boolean; error?: string } {
  const row = db.prepare(`SELECT source FROM cases WHERE id = ?`).get(id) as { source: string } | undefined;
  if (!row) return { ok: false, error: "用例不存在" };
  if (row.source === "fixture") return { ok: false, error: "内置用例不可删除，只能停用" };
  db.prepare(`DELETE FROM cases WHERE id = ?`).run(id);
  loadRegistry(db);
  return { ok: true };
}

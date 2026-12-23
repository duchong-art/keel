import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { PromptVersion, Ticket } from "../shared/types.js";

export const BUILTIN_PROMPT_TEXT = [
  "你是 Keel 里的客服模型。订单、政策、改地址的事实只能来自工具返回。",
  "不要承诺工具没有执行的动作，禁止出现“已为您提交”“已为您开好”“明天一定”。",
  "如果用户禁止出现某些字，最终回复里就不能有。",
  "需要数据时调用工具。参数必须是符合 schema 的 JSON。",
  "{forbidden}",
].join("\n");

export function ensurePrompts(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS prompts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      version INTEGER NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  const count = db.prepare(`SELECT COUNT(*) AS c FROM prompts`).get() as { c: number };
  if (!count.c) {
    db.prepare(`INSERT INTO prompts (id, name, version, text, created_at) VALUES (?, ?, ?, ?, ?)`).run(
      "pp_builtin_v1",
      "内置客服约束",
      1,
      BUILTIN_PROMPT_TEXT,
      new Date().toISOString(),
    );
  }
}

function fromRow(row: { id: string; name: string; version: number; text: string; created_at: string }): PromptVersion {
  return { id: row.id, name: row.name, version: row.version, text: row.text, createdAt: row.created_at };
}

export function listPrompts(db: DatabaseSync): PromptVersion[] {
  const rows = db
    .prepare(`SELECT id, name, version, text, created_at FROM prompts ORDER BY version DESC`)
    .all() as { id: string; name: string; version: number; text: string; created_at: string }[];
  return rows.map(fromRow);
}

export function promptById(db: DatabaseSync, id: string): PromptVersion | null {
  const row = db.prepare(`SELECT id, name, version, text, created_at FROM prompts WHERE id = ?`).get(id) as
    | { id: string; name: string; version: number; text: string; created_at: string }
    | undefined;
  return row ? fromRow(row) : null;
}

export function activePrompt(db: DatabaseSync): PromptVersion {
  return listPrompts(db)[0] ?? { id: "pp_builtin_v1", name: "内置客服约束", version: 1, text: BUILTIN_PROMPT_TEXT, createdAt: "" };
}

export function savePrompt(db: DatabaseSync, input: unknown): { prompt: PromptVersion | null; errors: string[] } {
  const errors: string[] = [];
  const value = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  const name = typeof value.name === "string" ? value.name.trim() : "";
  const text = typeof value.text === "string" ? value.text.trim() : "";
  if (!name || name.length > 60) errors.push("名称必须 1-60 字");
  if (text.length < 10 || text.length > 4000) errors.push("prompt 正文必须 10-4000 字");
  if (!text.includes("{forbidden}")) errors.push("模板必须包含 {forbidden} 占位符，否则工单禁词会丢");
  if (errors.length) return { prompt: null, errors };
  const top = db.prepare(`SELECT MAX(version) AS v FROM prompts`).get() as { v: number | null };
  const prompt = { id: `pp_${randomUUID().slice(0, 8)}`, name, version: (top.v ?? 0) + 1, text, createdAt: new Date().toISOString() };
  db.prepare(`INSERT INTO prompts (id, name, version, text, created_at) VALUES (?, ?, ?, ?, ?)`).run(
    prompt.id,
    prompt.name,
    prompt.version,
    prompt.text,
    prompt.createdAt,
  );
  return { prompt, errors: [] };
}

export function renderPrompt(prompt: PromptVersion, ticket: Ticket): string {
  return prompt.text.replaceAll("{forbidden}", ticket.forbidden.length ? `本单禁止出现：${ticket.forbidden.join("、")}` : "");
}

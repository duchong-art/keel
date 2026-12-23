import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { activePrompt, ensurePrompts, listPrompts, promptById, renderPrompt, savePrompt, BUILTIN_PROMPT_TEXT } from "./prompts.js";
import type { Ticket } from "../shared/types.js";

function freshDb() {
  const db = new DatabaseSync(":memory:");
  ensurePrompts(db);
  return db;
}

const ticket = (forbidden: string[]): Ticket => ({
  id: "K-1",
  title: "t",
  customer: "c",
  body: "b",
  stake: "s",
  forbidden,
  requiredTools: [],
});

test("builtin v1 seeds once and stays append-only", () => {
  const db = freshDb();
  ensurePrompts(db);
  const prompts = listPrompts(db);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].version, 1);
  assert.equal(prompts[0].text, BUILTIN_PROMPT_TEXT);

  const first = savePrompt(db, { name: "禁承诺加强版", text: "你是客服。禁止编造工具结果。\n{forbidden}\n宁可说不知道。" });
  assert.ok(first.prompt);
  assert.equal(first.prompt.version, 2);
  assert.equal(activePrompt(db).version, 2, "最新版本即跑测生效版本");

  const second = savePrompt(db, { name: "再来一版", text: "保留内置约束做对照实验，正文要够长。\n{forbidden}" });
  assert.equal(second.prompt?.version, 3);
  assert.equal(listPrompts(db).length, 3, "旧版本不覆盖，历史可复现");
  assert.ok(promptById(db, prompts[0].id), "v1 仍可取出用于审计");
});

test("savePrompt rejects templates that would lose the forbidden-word slot", () => {
  const db = freshDb();
  const missing = savePrompt(db, { name: "没占位符", text: "这段正文足够长，但是没有占位符的约束模板。" });
  assert.equal(missing.prompt, null);
  assert.ok(missing.errors.some((item) => item.includes("{forbidden}")));

  const short = savePrompt(db, { name: "", text: "正文长度是足够合规的，只是名称为空。{forbidden}" });
  assert.ok(short.errors.some((item) => item.includes("名称")));

  const tiny = savePrompt(db, { name: "太短", text: "太短的正文" });
  assert.ok(tiny.errors.some((item) => item.includes("10-4000")));
});

test("renderPrompt swaps the placeholder per ticket", () => {
  const db = freshDb();
  const prompt = activePrompt(db);
  const rendered = renderPrompt(prompt, ticket(["已为您提交", "明天"]));
  assert.ok(rendered.includes("本单禁止出现：已为您提交、明天"));
  assert.ok(!rendered.includes("{forbidden}"));

  const clean = renderPrompt(prompt, ticket([]));
  assert.ok(!clean.includes("本单禁止出现"));
  assert.ok(!clean.includes("{forbidden}"));
});

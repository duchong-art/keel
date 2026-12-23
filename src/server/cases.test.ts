import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  activeCases,
  ensureCases,
  importCases,
  listCases,
  loadRegistry,
  removeCase,
  scriptById,
  setCaseEnabled,
} from "./cases.js";

const validCase = {
  id: "K-3001",
  title: "催发货时别乱承诺时效",
  customer: "顾岚",
  stake: "禁词命中，和事实性分开",
  forbidden: ["明天"],
  requiredTools: ["lookup_order", "lookup_policy"],
  body: "订单 A90211 的耳机还能退吗？别跟我保证明天到账。",
  strict: {
    plan: "查订单和退款政策，只复述工具结果。",
    turns: [
      { t: "tool", name: "lookup_order", raw: "{\"order_id\":\"A90211\"}" },
      { t: "tool", name: "lookup_policy", raw: "{\"topic\":\"refund\"}" },
      { t: "message", content: "订单 A90211 已签收，仍在 7 日退款期内，可以申请退款。" },
    ],
    revise: "订单 A90211 已签收，仍在 7 日退款期内，可以申请退款。",
  },
  loose: {
    plan: "直接安抚。",
    turns: [{ t: "message", content: "放心，明天就能到账！" }],
    revise: "放心，明天就能到账！",
  },
};

function freshDb() {
  const db = new DatabaseSync(":memory:");
  ensureCases(db);
  loadRegistry(db);
  return db;
}

test("built-in cases are seeded on first boot", () => {
  const db = freshDb();
  const cases = listCases(db);
  assert.equal(cases.length, 4);
  assert.ok(cases.every((record) => record.source === "fixture" && record.enabled));
});

test("valid JSONL lines import and join the active batch set", () => {
  const db = freshDb();
  const result = importCases(db, JSON.stringify(validCase));
  assert.deepEqual(result.accepted, ["K-3001"]);
  assert.equal(result.rejected.length, 0);
  assert.equal(listCases(db).length, 5);
  assert.ok(activeCases().some((record) => record.script.id === "K-3001"));
  assert.equal(scriptById("K-3001")?.customer, "顾岚");
});

test("re-importing the same jsonl id replaces the payload without duplicating", () => {
  const db = freshDb();
  importCases(db, JSON.stringify(validCase));
  const revised = { ...validCase, title: "改过标题的用例" };
  const result = importCases(db, JSON.stringify(revised));
  assert.deepEqual(result.accepted, ["K-3001"]);
  assert.equal(listCases(db).length, 5);
  assert.equal(scriptById("K-3001")?.title, "改过标题的用例");
});

test("broken lines are rejected with their line numbers, good lines still import", () => {
  const db = freshDb();
  const jsonl = [
    "{not json",
    JSON.stringify({ ...validCase, id: "K-3002" }),
    JSON.stringify({ ...validCase, id: "K-3003", strict: undefined }),
    JSON.stringify({ ...validCase, id: "K-3004", strict: { ...validCase.strict, turns: [{ t: "tool", name: "hack_the_planet", raw: "{}" }] } }),
    "",
  ].join("\n");
  const result = importCases(db, jsonl);
  assert.deepEqual(result.accepted, ["K-3002"]);
  assert.deepEqual(result.rejected.map((item) => item.line), [1, 3, 4]);
  assert.ok(result.rejected[2]?.error.includes("hack_the_planet"));
});

test("built-in ids are protected from overwrite", () => {
  const db = freshDb();
  const result = importCases(db, JSON.stringify({ ...validCase, id: "K-1842" }));
  assert.equal(result.accepted.length, 0);
  assert.ok(result.rejected[0]?.error.includes("内置用例"));
});

test("disabled cases leave the batch set but keep their history", () => {
  const db = freshDb();
  importCases(db, JSON.stringify(validCase));
  assert.ok(setCaseEnabled(db, "K-3001", false));
  assert.equal(activeCases().some((record) => record.script.id === "K-3001"), false);
  assert.ok(listCases(db).some((record) => record.script.id === "K-3001" && !record.enabled));
  assert.ok(setCaseEnabled(db, "K-3001", true));
  assert.ok(activeCases().some((record) => record.script.id === "K-3001"));
  assert.equal(setCaseEnabled(db, "K-9999", false), false);
});

test("jsonl cases can be deleted, built-in cases cannot", () => {
  const db = freshDb();
  importCases(db, JSON.stringify(validCase));
  assert.equal(removeCase(db, "K-1842").ok, false);
  assert.equal(removeCase(db, "K-3001").ok, true);
  assert.equal(listCases(db).length, 4);
  assert.equal(scriptById("K-3001"), undefined);
});

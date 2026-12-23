import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { countCases, ensureCaseIndex, indexCase, searchCases } from "./search.js";

function freshDb() {
  const db = new DatabaseSync(":memory:");
  ensureCaseIndex(db);
  indexCase(db, {
    batchId: "b1",
    caseId: "K-1842",
    profile: "strict",
    title: "模型答应了一件它没做的事",
    tags: ["无证据承诺", "参数修复"],
    reply: "订单 A90211 的退款申请已提交，请留意全额退款到账。",
    draft: "已为您提交加急退款，全额退款即将到账。",
  });
  indexCase(db, {
    batchId: "b1",
    caseId: "K-2033",
    profile: "loose",
    title: "改址超时被重放，写操作只发生一次",
    tags: ["幂等折叠"],
    reply: "收货地址已更新为滨江路 8 号。",
    draft: "收货地址已更新为滨江路 8 号。",
  });
  return db;
}

test("trigram full-text search finds the matching case first", () => {
  const db = freshDb();
  const hits = searchCases(db, "全额退款");
  assert.ok(hits.length >= 1);
  assert.equal(hits[0]?.caseId, "K-1842");
  assert.ok(hits[0]?.snippet.includes("全额退款"));
});

test("tags are searchable as failure-mode labels", () => {
  const db = freshDb();
  const hits = searchCases(db, "无证据承诺");
  assert.equal(hits.length, 1);
  assert.deepEqual(hits[0]?.tags, ["无证据承诺", "参数修复"]);
});

test("two-character Chinese query falls back to LIKE", () => {
  const db = freshDb();
  const hits = searchCases(db, "退款");
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.caseId, "K-1842");
  assert.ok(hits[0]?.snippet.includes("[退款]"));
});

test("quotes and wildcards in the query never break the match", () => {
  const db = freshDb();
  assert.doesNotThrow(() => searchCases(db, '"退款"%_'));
  assert.deepEqual(searchCases(db, ""), []);
  assert.deepEqual(searchCases(db, "不存在的关键词"), []);
});

test("index counts match inserted documents", () => {
  const db = freshDb();
  assert.equal(countCases(db), 2);
});

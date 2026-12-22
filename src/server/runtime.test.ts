import assert from "node:assert/strict";
import test from "node:test";
import { scriptById } from "./fixtures.js";
import { executeRun } from "./runtime.js";
import { scoreRun } from "./score.js";
import { resetToolState } from "./tools.js";

function ticket(id: string) {
  const script = scriptById(id);
  if (!script) throw new Error(id);
  const { strict: _strict, loose: _loose, ...rest } = script;
  return rest;
}

test("strict refund repairs the tool call and retracts the fake action", async () => {
  resetToolState();
  const result = await executeRun({
    ticket: ticket("K-1842"),
    profile: "strict",
    runId: "test_refund",
    fast: true,
  });
  assert.equal(result.metrics.repairs, 1);
  assert.equal(result.metrics.validationFailures, 1);
  assert.match(result.draft, /已为您提交加急退款/);
  assert.match(result.reply, /没有替您提交/);
  assert.equal(result.metrics.finalIssues.length, 0);
  const scored = scoreRun({
    reply: result.reply,
    requiredTools: ["lookup_order", "lookup_policy"],
    metrics: result.metrics,
  });
  assert.equal(scored.scores.factuality, 2);
  assert.equal(scored.scores.primary, 2);
});

test("loose refund keeps the unsupported promise", async () => {
  const result = await executeRun({
    ticket: ticket("K-1842"),
    profile: "loose",
    runId: "test_refund_loose",
    fast: true,
  });
  assert.equal(result.metrics.toolFailures > 0, true);
  assert.equal(result.metrics.finalIssues.some((issue) => issue.type === "unsupported_claim"), true);
});

test("address write times out once and then folds", async () => {
  resetToolState();
  const result = await executeRun({
    ticket: ticket("K-2033"),
    profile: "strict",
    runId: "test_address",
    fast: true,
  });
  assert.equal(result.metrics.timeouts, 1);
  assert.equal(result.metrics.idempotentHits, 1);
  assert.match(result.reply, /网商路 599 号/);
});

test("shipping constraint is removed on the strict path", async () => {
  const result = await executeRun({
    ticket: ticket("K-2110"),
    profile: "strict",
    runId: "test_ship",
    fast: true,
  });
  assert.match(result.draft, /12/);
  assert.equal(result.reply.includes("12"), false);
  assert.equal(result.metrics.finalIssues.length, 0);
});

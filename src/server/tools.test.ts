import assert from "node:assert/strict";
import test from "node:test";
import { executeTool, resetToolState } from "./tools.js";

test("a timed-out write is folded by the same idempotency key", () => {
  resetToolState();
  const args = { order_id: "C33018", address: "杭州市滨江区网商路 599 号" };
  const first = executeTool("update_address", args, { runId: "run_a", flakeWrite: true });
  assert.equal(first.timeout, true);
  const second = executeTool("update_address", args, { runId: "run_a", flakeWrite: true });
  assert.equal(second.cached, true);
  assert.equal(second.timeout, undefined);
});

test("a new run does not reuse the previous key", () => {
  resetToolState();
  const args = { order_id: "C33018", address: "杭州市滨江区网商路 599 号" };
  executeTool("update_address", args, { runId: "run_a", flakeWrite: true });
  const next = executeTool("update_address", args, { runId: "run_b", flakeWrite: true });
  assert.equal(next.cached, undefined);
  assert.equal(next.timeout, true);
});

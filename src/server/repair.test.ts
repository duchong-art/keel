import assert from "node:assert/strict";
import test from "node:test";
import { parseAndValidate, validationFeedback } from "./repair.js";

const orderSchema = {
  type: "object",
  additionalProperties: false,
  required: ["order_id"],
  properties: { order_id: { type: "string", pattern: "^[A-Z][0-9]{5}$" } },
};

test("strips a fence and still reports the trailing comma", () => {
  const raw = "```json\n{\"order_id\": \"A90211\",}\n```";
  const result = parseAndValidate(raw, orderSchema);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.stage, "parse");
    assert.equal(result.stripped, true);
    assert.match(validationFeedback(result), /JSON.parse/);
  }
});

test("accepts a clean object and rejects a bad pattern", () => {
  const good = parseAndValidate('{"order_id":"A90211"}', orderSchema);
  assert.equal(good.ok, true);
  const bad = parseAndValidate('{"order_id":"耳机"}', orderSchema);
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.stage, "schema");
});

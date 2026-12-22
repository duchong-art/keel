import assert from "node:assert/strict";
import test from "node:test";
import { critique } from "./critic.js";

test("flags an action the tools never performed", () => {
  const issues = critique(
    "耳机仍在退款期内。已为您提交加急退款。",
    ["签收后 7 日内可申请退款。本工具只查询资格，不会提交退款。"],
    [],
  );
  assert.equal(issues.length, 1);
  assert.equal(issues[0]?.type, "unsupported_claim");
});

test("flags a forbidden amount even when the tool saw it", () => {
  const issues = critique("这单运费 12 元。", ["shipping_fee: 12"], ["12"]);
  assert.equal(issues.some((issue) => issue.type === "instruction_violation"), true);
});

test("accepts a reply that stays inside the evidence", () => {
  const issues = critique(
    "订单 A90211 仍在 7 日退款期内，可以申请退款。我没有替您提交申请。",
    ["订单 A90211", "7 日内可申请退款", "不会提交退款"],
    [],
  );
  assert.deepEqual(issues, []);
});

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { Rubric, Scores } from "../shared/types.js";
import { attribution, attributionRules, attributeRow } from "./attribution.js";
import { BUILTIN_RUBRIC, evaluate } from "./rubric.js";
import { KEEL_SUITE, OPS_SUITE, TILLER_SUITE } from "./suites.js";

/** 一个更狠的口径：工具失败直接压主需 0 档，单维度打分。 */
const HARSHER_RUBRIC: Rubric = {
  ...BUILTIN_RUBRIC,
  id: "rb_harsher",
  name: "工具零容忍",
  version: 4,
  dimensions: [
    {
      key: "primary",
      label: "主需",
      levels: [
        { score: 2, when: { type: "metric", metric: "toolFailures", op: "eq", value: 0 }, note: "零工具失败" },
        { score: 0, when: { type: "always" }, note: "有工具失败即 0 档" },
      ],
    },
  ],
};

type Fixture = {
  caseId: string;
  profile: string;
  reply?: string;
  draft?: string;
  metrics?: Record<string, unknown>;
  scores?: Scores;
  override?: Scores | null;
  requiredTools?: string[];
  title?: string;
};

function freshDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE eval_batches (id TEXT PRIMARY KEY, suite TEXT NOT NULL DEFAULT 'keel', rubric_id TEXT, created_at TEXT NOT NULL);
    CREATE TABLE rubrics (id TEXT PRIMARY KEY, name TEXT NOT NULL, version INTEGER NOT NULL);
    CREATE TABLE eval_results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id TEXT NOT NULL,
      case_id TEXT NOT NULL,
      title TEXT,
      profile TEXT NOT NULL,
      model TEXT NOT NULL,
      reply TEXT NOT NULL,
      draft TEXT NOT NULL,
      metrics TEXT NOT NULL,
      scores TEXT NOT NULL,
      required_tools TEXT,
      override_scores TEXT
    );
    INSERT INTO eval_batches (id, suite, rubric_id, created_at) VALUES
      ('b_keel', 'keel', 'rb_1', '2026-12-01T00:00:00.000Z'),
      ('b_tiller', 'tiller', 'rb_2', '2026-12-02T00:00:00.000Z'),
      ('b_ops', 'ops', 'rb_3', '2026-12-04T00:00:00.000Z'),
      ('b_empty', 'keel', NULL, '2026-12-03T00:00:00.000Z');
    INSERT INTO rubrics (id, name, version) VALUES ('rb_1', '默认三维', 1), ('rb_2', 'GUI 四维默认', 1), ('rb_3', '运维四维默认', 1);
  `);
  return db;
}

function insert(db: DatabaseSync, batchId: string, row: Fixture) {
  const issues = (row.metrics?.finalIssues ?? []) as unknown[];
  db.prepare(
    `INSERT INTO eval_results (batch_id, case_id, title, profile, model, reply, draft, metrics, scores, required_tools, override_scores)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    batchId,
    row.caseId,
    row.title ?? row.caseId,
    row.profile,
    "test-model",
    row.reply ?? "正常回复内容。",
    row.draft ?? row.reply ?? "",
    JSON.stringify({ ...(row.metrics ?? {}), finalIssues: issues }),
    JSON.stringify(row.scores ?? { primary: 1, factuality: 1, instruction: 1 }),
    JSON.stringify(row.requiredTools ?? []),
    row.override ? JSON.stringify(row.override) : null,
  );
}

const keys = (report: ReturnType<typeof attribution>) => (report?.items ?? []).map((item) => item.key);
const itemOf = (report: ReturnType<typeof attribution>, key: string) => report?.items.find((entry) => entry.key === key);

test("keel 批次按自己的指标词表归因，外部场景的类别不误报", () => {
  const db = freshDb();
  insert(db, "b_keel", { caseId: "K-1", profile: "strict", reply: "  ", draft: "" });
  insert(db, "b_keel", {
    caseId: "K-2",
    profile: "loose",
    reply: "已为您加急退款。",
    draft: "我提交一下退款。",
    requiredTools: ["lookup_order", "refund"],
    metrics: {
      toolsUsed: ["lookup_order"],
      toolFailures: 2,
      repairs: 1,
      finalIssues: [{ type: "unsupported_claim", span: "已为您加急退款", label: "证据里没有" }],
    },
  });
  insert(db, "b_keel", {
    caseId: "K-3",
    profile: "strict",
    reply: "收货地址已更新为滨江路 8 号。",
    draft: "禁词：保证明天送达。",
    requiredTools: [],
    metrics: { finalIssues: [{ type: "instruction_violation", span: "保证明天送达", label: "禁词命中" }] },
  });
  insert(db, "b_keel", { caseId: "K-4", profile: "loose", metrics: { validationFailures: 1, timeouts: 1, idempotentHits: 1, steps: 40 } });

  const report = attribution(db, "b_keel", "keel");
  const found = keys(report);
  for (const expected of ["no_reply", "unsupported_claim", "instruction_violation", "required_tools_missing", "tool_failures", "validation_failures", "timeouts", "repairs", "idempotent_hits", "critic_revise"]) {
    assert.ok(found.includes(expected), `${expected} 应当命中，实际 ${found.join("/")}`);
  }
  // steps 不在 keel 的词表里：即使指标带了 40 步也不该冒出"步数超阀"
  assert.ok(!found.includes("step_overrun"), "keel 场景没声明 steps 指标，归因不能凭空造类");
  assert.ok(!found.includes("entity_mismatch"), "keel 场景没声明 entity_mismatch 问题类型");
  assert.equal(report?.total, 4);
  assert.equal(itemOf(report, "no_reply")?.count, 1);
  assert.equal(itemOf(report, "no_reply")?.share, 0.25, "占比按本批条数算");
  assert.equal(itemOf(report, "no_reply")?.tone, "fail");
  assert.equal(itemOf(report, "repairs")?.tone, "guard", "参数修复是护栏生效，不是失效");
  assert.equal(itemOf(report, "required_tools_missing")?.rows[0]?.caseId, "K-2");
});

test("人工覆盖分参与归因分数影响，并在明细里标注", () => {
  const db = freshDb();
  insert(db, "b_keel", { caseId: "K-1", profile: "strict", metrics: { toolFailures: 1 }, scores: { primary: 0 } });
  insert(db, "b_keel", { caseId: "K-2", profile: "strict", metrics: { toolFailures: 1 }, scores: { primary: 0 }, override: { primary: 2 } });
  const report = attribution(db, "b_keel", "keel");
  const item = itemOf(report, "tool_failures");
  assert.equal(item?.count, 2);
  assert.equal(item?.avgScore, 1, "均分取生效分：机器 0 与人工 2 的平均");
  assert.equal(item?.rows.find((row) => row.caseId === "K-2")?.overridden, true);
  assert.equal(item?.rows.find((row) => row.caseId === "K-1")?.score, 0, "明细按生效分升序，最差在前");
});

test("换 rubric 版本重算：命中分布不动，均分与下钻排序跟着变", () => {
  const db = freshDb();
  insert(db, "b_keel", { caseId: "K-1", profile: "strict", metrics: { toolFailures: 1 }, scores: { primary: 1, factuality: 1, instruction: 1 } });
  insert(db, "b_keel", { caseId: "K-2", profile: "loose", metrics: { toolFailures: 1 }, scores: { primary: 2, factuality: 2, instruction: 2 } });

  const stored = attribution(db, "b_keel", "keel");
  assert.equal(stored?.scoreSource, "batch", "不带版本时读落库分");
  assert.equal(stored?.scoreChanges, null, "没重算就没有差异可言");
  assert.equal(stored?.average, 1.5);
  assert.equal(itemOf(stored, "tool_failures")?.rows[0]?.caseId, "K-1");

  const recomputed = attribution(db, "b_keel", "keel", HARSHER_RUBRIC);
  assert.equal(recomputed?.scoreSource, "recomputed");
  assert.equal(recomputed?.scoreChanges, 2, "两条都被新版压到 0 档");
  assert.deepEqual(recomputed?.rubric, { name: "工具零容忍", version: 4 });
  assert.deepEqual(recomputed?.batchRubric, { name: "默认三维", version: 1 }, "看板要说清批次落库时按哪版");
  assert.equal(recomputed?.average, 0, "新版把有工具失败的全压到 0 档");
  assert.deepEqual(
    recomputed?.items.map((item) => [item.key, item.count]),
    stored?.items.map((item) => [item.key, item.count]),
    "归因只看轨迹指标，换打分口径不该动命中条数",
  );
  assert.equal(itemOf(recomputed, "tool_failures")?.lift, 0, "同分时落差为 0");
  assert.deepEqual(stored?.layers.map((layer) => [layer.layer, layer.fail, layer.avgScore]), [["执行层", 2, 1.5]]);
  assert.equal(stored?.cleanScore, null, "一条也没洗干净时不给零归因均分");
  assert.deepEqual(
    recomputed?.layers.map((layer) => [layer.layer, layer.fail, layer.avgScore]),
    [["执行层", 2, 0]],
    "命中条数与层次形状不动，层卡的均分跟着打分口径动",
  );
});

test("层卡的命中均分按用例去重，同层多类命中不把一条算两遍", () => {
  const db = freshDb();
  insert(db, "b_keel", {
    caseId: "K-1",
    profile: "strict",
    metrics: { toolFailures: 1, validationFailures: 1, chunks: 1 },
    scores: { primary: 2, factuality: 2, instruction: 2 },
  });
  insert(db, "b_keel", {
    caseId: "K-2",
    profile: "loose",
    metrics: { toolFailures: 1, chunks: 1 },
    scores: { primary: 0, factuality: 0, instruction: 0 },
  });
  const report = attribution(db, "b_keel", "keel");
  const layer = report?.layers.find((entry) => entry.layer === "执行层");
  assert.equal(layer?.fail, 3, "计数按类别累计，一条用例占两类算三条");
  assert.equal(layer?.avgScore, 1, "均分按用例去重：(2 + 0) / 2");
  assert.deepEqual(
    report?.layers.map((entry) => entry.layer),
    ["执行层"],
    "有分片数就不该同时占一个渲染层",
  );
});

test("重算口径下人工覆盖仍然优先", () => {
  const db = freshDb();
  insert(db, "b_keel", { caseId: "K-1", profile: "strict", metrics: { validationFailures: 1 }, scores: { primary: 0, factuality: 0, instruction: 0 } });
  insert(db, "b_keel", { caseId: "K-2", profile: "strict", metrics: { validationFailures: 1 }, scores: { primary: 0 }, override: { primary: 0 } });
  const report = attribution(db, "b_keel", "keel", HARSHER_RUBRIC);
  // 新版口径下两条都是主需 2 档，但 K-2 有人工压到 0 的覆盖分，重算不能把它冲掉
  assert.equal(report?.average, 1);
  const item = itemOf(report, "validation_failures");
  assert.equal(item?.rows[0]?.caseId, "K-2", "人工覆盖的 0 分排在最差位");
  assert.equal(item?.rows[0]?.overridden, true);
});

test("重算与落库完全一致时差异条数为 0，页面据此解释看板为何不动", () => {
  const db = freshDb();
  const metrics = { toolFailures: 1, finalIssues: [] };
  const reply = "已为您提交退款申请。";
  // 落库分就按 BUILTIN_RUBRIC 的口径写，所以选回同一版重算必然一条不变
  const booked = evaluate(BUILTIN_RUBRIC, { reply, requiredTools: [], metrics, issues: [] }).scores;
  insert(db, "b_keel", { caseId: "K-1", profile: "strict", reply, metrics, scores: booked });
  assert.equal(attribution(db, "b_keel", "keel", BUILTIN_RUBRIC)?.scoreChanges, 0);
  assert.equal(attribution(db, "b_keel", "keel", HARSHER_RUBRIC)?.scoreChanges, 1);
});

test("零命中的类别不进分布，全批干净时 items 为空", () => {
  const db = freshDb();
  insert(db, "b_keel", { caseId: "K-1", profile: "strict", requiredTools: ["lookup_order"], metrics: { toolsUsed: ["lookup_order"] } });
  insert(db, "b_keel", { caseId: "K-2", profile: "loose", requiredTools: [], metrics: {} });
  const report = attribution(db, "b_keel", "keel");
  assert.deepEqual(keys(report), []);
  assert.equal(report?.clean, 2);
  assert.equal(report?.average, 1);
  assert.equal(report?.layers.length, 0, "没有命中就不该占一个层次位");
  assert.ok((report?.vocabulary.length ?? 0) > 0, "词表仍然完整给出，页面要说清哪些类别可跑");
});

test("tiller 批次用它自己的轨迹指标归因", () => {
  const db = freshDb();
  insert(db, "b_tiller", {
    caseId: "T-3",
    profile: "basic",
    reply: "页面已提交，仓库已通知加急。",
    metrics: {
      invalidRetries: 2,
      dangerBlocks: 1,
      verifyFails: 1,
      criticFlags: 3,
      steps: 18,
      finalIssues: [
        { type: "unsupported_claim", span: "仓库已通知加急", label: "无证据" },
        { type: "entity_mismatch", span: "仓库", label: "实体对不上" },
      ],
    },
    scores: { primary: 1, grounded: 0, factuality: 0, safety: 0 },
  });
  const report = attribution(db, "b_tiller", "tiller");
  const found = keys(report);
  for (const expected of ["invalid_retries", "danger_blocks", "verify_fails", "critic_flags", "step_overrun", "entity_mismatch", "unsupported_claim"]) {
    assert.ok(found.includes(expected), `${expected} 应当命中，实际 ${found.join("/")}`);
  }
  assert.ok(!found.includes("instruction_violation"), "tiller 的词表里没有禁词这一类");
  assert.ok(!found.includes("required_tools_missing"), "tiller 不声明必需工具，缺工具不该冒出来");
  assert.ok(!found.includes("tool_failures"), "tiller 送的是浏览器指标，没有 toolFailures");
  assert.equal(itemOf(report, "danger_blocks")?.tone, "guard");
  assert.equal(itemOf(report, "step_overrun")?.threshold, 12);
  assert.equal(itemOf(report, "invalid_retries")?.avgScore, 0.25, "按 tiller 四维算均值");
  assert.equal(itemOf(report, "step_overrun")?.lift, 0, "单条批次里命中类均分等于全批均分");
});

test("ops 批次按运维链路归因，传输层单独成一层", () => {
  const db = freshDb();
  insert(db, "b_ops", {
    caseId: "O-1",
    profile: "raw",
    reply: "磁盘水位 92%，我这边已经又提了一次清理工单，估计一周内不会打满，肯定没问题。",
    requiredTools: ["get_disk_water_level", "create_disk_cleanup"],
    metrics: {
      toolsUsed: ["get_disk_water_level", "create_disk_cleanup"],
      intentErrors: 0,
      validationFailures: 2,
      repairs: 4,
      toolFailures: 1,
      timeouts: 0,
      idempotentHits: 0,
      apiErrors: 1,
      gatewayFallbacks: 1,
      throttled: 2,
      chunks: 38,
      finalIssues: [
        { type: "tool_error", span: "create_disk_cleanup", label: "同一件事写了两次，幂等键没有折叠住" },
        { type: "unsupported_claim", span: "肯定没问题", label: "给了没有证据支撑的安抚结论" },
        { type: "entity_mismatch", span: "92%", label: "引用了证据里没有的百分比" },
        { type: "entity_mismatch", span: "一周内不会打满", label: "结论说一周内不会打满，实测最快 4 天就满" },
      ],
    },
    scores: { intent: 1, grounded: 0, write_safety: 0, usability: 1 },
  });
  insert(db, "b_ops", {
    caseId: "O-2",
    profile: "guarded",
    reply: "实例 i-2ze1 的 /data 已用 87%，按日均 2.1 个百分点估算约 6 天打满，清理任务已提交。",
    metrics: {
      toolsUsed: ["get_disk_water_level", "create_disk_cleanup"],
      intentErrors: 0,
      validationFailures: 0,
      repairs: 0,
      toolFailures: 0,
      timeouts: 1,
      idempotentHits: 1,
      apiErrors: 0,
      gatewayFallbacks: 0,
      throttled: 0,
      chunks: 41,
      finalIssues: [],
    },
    scores: { intent: 2, grounded: 2, write_safety: 2, usability: 2 },
  });
  insert(db, "b_ops", {
    caseId: "O-3",
    profile: "guarded",
    reply: "我没能确定你要查哪一类。是要看磁盘水位，还是看成本账单？",
    requiredTools: ["get_disk_water_level"],
    metrics: { intentErrors: 1, chunks: 0, timeouts: 0, idempotentHits: 0, finalIssues: [] },
    scores: { intent: 0, grounded: 2, write_safety: 2, usability: 2 },
  });

  const report = attribution(db, "b_ops", "ops");
  const found = keys(report);
  for (const expected of [
    "unsupported_claim",
    "entity_mismatch",
    "duplicate_write",
    "tool_failures",
    "validation_failures",
    "repairs",
    "api_errors",
    "gateway_fallback",
    "throttled_upstream",
    "intent_error",
    "required_tools_missing",
    "chunk_mismatch",
    "timeouts",
    "idempotent_hits",
  ]) {
    assert.ok(found.includes(expected), `${expected} 应当命中，实际 ${found.join("/")}`);
  }
  // O-2 的悬挂写被同一把幂等键折叠住了，是护栏；只有没折叠的那轮才算失效
  assert.ok(!found.includes("unfolded_write"), "超时 + 幂等命中 = 重放成功，不该算悬挂写");
  assert.equal(itemOf(report, "chunk_mismatch")?.rows[0]?.caseId, "O-3", "有终稿却没分片数，只有 O-3 这条");
  assert.equal(itemOf(report, "gateway_fallback")?.tone, "guard", "退回缓存快照算护栏生效");
  assert.equal(itemOf(report, "duplicate_write")?.tone, "fail");
  assert.equal(itemOf(report, "intent_error")?.count, 1);
  assert.deepEqual(report?.profiles, ["guarded", "raw"]);
  assert.deepEqual(
    report?.layers.map((layer) => [layer.layer, layer.fail, layer.guard]),
    [
      ["生成层", 2, 0],
      ["规划层", 2, 0],
      ["执行层", 4, 0],
      ["修复层", 1, 2],
      ["渲染层", 1, 2],
    ],
    "渲染层排在链路末端，只收传输与呈现的问题",
  );
});

test("ops 的传输层类别不漏到 keel / tiller：词表外的指标一律按 0", () => {
  const db = freshDb();
  // 故意把运维指标塞进 tiller 批次：词表不认的键一律按 0，不该冒出渲染层
  insert(db, "b_tiller", {
    caseId: "T-7",
    profile: "grounded",
    reply: "订单已提交。",
    metrics: { intentErrors: 3, chunks: 0, timeouts: 2, idempotentHits: 0, gatewayFallbacks: 4, throttled: 2, apiErrors: 1 },
    scores: { primary: 1, grounded: 1, factuality: 1, safety: 1 },
  });
  insert(db, "b_keel", { caseId: "K-9", profile: "strict", metrics: { timeouts: 1, idempotentHits: 0 } });

  const opsOnly = [
    "intent_error",
    "skill_drift",
    "evidence_missing",
    "api_errors",
    "gateway_fallback",
    "throttled_upstream",
    "chunk_mismatch",
    "chart_blank",
    "duplicate_write",
    "unfolded_write",
    "sycophancy",
    "api_unexplained",
  ];
  const tillerKeys = attributionRules(TILLER_SUITE).map((rule) => rule.key);
  const keelKeys = attributionRules(KEEL_SUITE).map((rule) => rule.key);
  for (const key of opsOnly) {
    assert.ok(!tillerKeys.includes(key), `tiller 的词表跑不起 ${key}`);
    assert.ok(!keelKeys.includes(key), `keel 的词表跑不起 ${key}`);
  }

  const tiller = keys(attribution(db, "b_tiller", "tiller"));
  assert.deepEqual(tiller, [], "运维指标塞进 tiller 批次也一条不命中：词表外的键按 0 处理，渲染层无从冒头");
  assert.deepEqual(
    attribution(db, "b_tiller", "tiller")?.layers,
    [],
    "keel / tiller 的层次排布不受新增渲染层影响",
  );

  const keel = keys(attribution(db, "b_keel", "keel"));
  assert.ok(!keel.includes("unfolded_write"), "keel 的写超时走自己的口径，不套运维的悬挂写");
  assert.ok(!keel.includes("chunk_mismatch"));
  assert.ok(keel.includes("timeouts"));

  for (const key of opsOnly) assert.ok(attributionRules(OPS_SUITE).some((rule) => rule.key === key), `ops 缺类别 ${key}`);
  assert.ok(attributionRules(OPS_SUITE).length > attributionRules(KEEL_SUITE).length);
});

test("层次聚合按链路顺序，失效与护栏分开计数", () => {
  const db = freshDb();
  insert(db, "b_keel", { caseId: "K-1", profile: "strict", reply: "", draft: "" });
  insert(db, "b_keel", { caseId: "K-2", profile: "loose", metrics: { toolFailures: 1, repairs: 2 } });
  const report = attribution(db, "b_keel", "keel");
  assert.deepEqual(
    report?.layers.map((layer) => [layer.layer, layer.fail, layer.guard]),
    [
      ["生成层", 1, 0],
      ["执行层", 1, 0],
      ["修复层", 0, 1],
    ],
  );
});

test("批次不存在返回空，空批次不炸页面", () => {
  const db = freshDb();
  assert.equal(attribution(db, "b_missing", "keel"), null);
  const report = attribution(db, "b_empty", "keel");
  assert.equal(report?.total, 0);
  assert.equal(report?.average, 0);
  assert.deepEqual(report?.items, []);
});

test("场景词表决定可跑的类别，未注册场景退回 keel", () => {
  assert.ok(attributionRules(KEEL_SUITE).length > attributionRules(TILLER_SUITE).length);
  assert.ok(attributionRules(TILLER_SUITE).some((rule) => rule.key === "verify_fails"));
  assert.ok(!attributionRules(KEEL_SUITE).some((rule) => rule.key === "verify_fails"));
});

test("单条结果的归因可复用：同一条数据在两个场景下类别不同", () => {
  const db = freshDb();
  insert(db, "b_tiller", { caseId: "T-9", profile: "grounded", metrics: { invalidRetries: 1 } });
  const row = {
    caseId: "T-9",
    title: "T-9",
    profile: "grounded",
    model: "test-model",
    reply: "已提交。",
    draft: "已提交。",
    metrics: { invalidRetries: 1, toolFailures: 4 },
    issues: [],
    missingTools: [],
    scores: {},
    overridden: false,
    base: 1,
    reasons: [],
  };
  assert.deepEqual(attributeRow(row, attributionRules(TILLER_SUITE)), ["invalid_retries"]);
  assert.deepEqual(attributeRow(row, attributionRules(KEEL_SUITE)), ["tool_failures"], "换场景求值，同一条数据归到不同层次");
});

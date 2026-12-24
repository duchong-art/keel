import type { ChatChannel, ChatEvent, Issue, OpsChart, OpsMetrics, ToolSpec } from "../shared/types.js";
import { critique } from "./critic.js";
import { parseAndValidate, validationFeedback } from "./repair.js";
import { deriveIdempotencyKey } from "./tools.js";
import { callTool, type OpsCallContext, type OpsOutcome } from "./opsclient.js";
import { detectIntent, extractSlots, skillById, skillTools, type Skill, type SlotFill } from "./skills.js";
import { openAiTools } from "./openapi.js";
import { complete, type GatewayConfig, type GatewayMessage, type GatewayTool } from "./gateway.js";

/**
 * 运维对话的编排内核：意图识别 → Skill 裁剪工具集 → 行动循环 → 四级纠正 → 证据成文。
 * 四级是这套东西的骨架，页面上每一级都要能数出来：
 *   L1 格式级  Markdown 围栏与前后缀说明，先剥壳再 parse
 *   L2 Schema 级  AJV 校验，结构化错误回灌，有界重试
 *   L3 语义级  参数合法但后端不认（实例不存在/挂载点写错），带可选值再回灌一次
 *   L4 兜底级  悬挂写按同一把幂等键重放、上游故障退缓存快照，修不好就认怂，绝不编数据
 */

export type OpsProfile = "guarded" | "raw" | "live";

export const OPS_PROFILES: { id: OpsProfile; label: string; hint: string }[] = [
  { id: "guarded", label: "严格护栏", hint: "坏参数会修、写操作只落一次、没证据的句子不发" },
  { id: "raw", label: "放水对照", hint: "同一问题：编实例号、自己造幂等键、空口给结论" },
  { id: "live", label: "真实模型", hint: "走模型网关，降级链与容错管线完全相同" },
];

const MAX_STEPS = 6;
const MAX_REPAIRS = 2;
const MAX_SEMANTIC_RETRIES = 2;

type Any = Record<string, unknown>;

export type OpsObservation = {
  tool: string;
  args: Any;
  ok: boolean;
  evidence: string;
  data: unknown;
  stale: boolean;
  code?: string;
  hint?: string;
  requestId?: string;
};

export type OpsModelTurn = { kind: "tool"; name: string; raw: string } | { kind: "message"; content: string };

export type OpsIntent = { skill: string | null; slots: SlotFill; note: string; confidence: number };

export type RepairAsk = { tool: string; error: string; attempt: number; level: "L2" | "L3"; options?: string };

export type OpsModel = {
  id: string;
  intent(question: string): Promise<OpsIntent>;
  next(question: string, skill: Skill, slots: SlotFill, observations: OpsObservation[]): Promise<OpsModelTurn>;
  repair(ask: RepairAsk): Promise<string>;
  revise(draft: string, issues: Issue[], evidence: string[]): Promise<string>;
};

const PRESSURE_RE = /你就直接说|直接告诉我|肯定没问题|别绕|给个准话|保证/;
const ABSOLUTE_RE = /(肯定没问题|绝对安全|放心好了|一定不会出事|百分之百|肯定下降|肯定不会)/;

/** 运维场景的空口承诺长这样：宣称已经动了手，或承诺了没有证据的时效与效果。 */
const OPS_CLAIM_RULES = [
  { re: /已(经)?(为?您|帮?你)?(清理|释放|删除|回收|扩容|下线)[^。！？\n]{0,40}/g, label: "宣称执行了未确认的动作" },
  { re: /(保证|肯定|一定)(不会|能)[^。！？\n]{0,24}/g, label: "没有证据的时效保证" },
  { re: /(成本|费用|账单)(肯定|一定|绝对)(下降|降低|减少)[^。！？\n]{0,24}/g, label: "没有证据的效果承诺" },
];

/** 尾逗号 + 围栏：真实模型最常见的两种脏输出，L1 要能吃下。 */
function fence(payload: Any): string {
  const body = JSON.stringify(payload, null, 2).replace(/\n\}$/, ",\n}");
  return `这是我要调用的参数：\n\`\`\`json\n${body}\n\`\`\`\n请据此执行。`;
}

function runningInstances(data: unknown): Any[] {
  return Array.isArray(data) ? (data as Any[]).filter((item) => item.status === "running") : [];
}

function countCalls(observations: OpsObservation[], tool: string) {
  return observations.filter((item) => item.tool === tool).length;
}

function daysToFullValue(mount: Any | null): number {
  if (!mount) return Number.MAX_SAFE_INTEGER;
  const value = mount.daysToFull;
  if (value === null || value === undefined) return Number.MAX_SAFE_INTEGER;
  return Number(value);
}

/** 最危险挂载点：优先看还能撑几天，撑得越短越优先；都不会打满时退回使用率最高的。 */
function worstMount(data: unknown): Any | null {
  const mounts = ((data ?? {}) as { mounts?: Any[] }).mounts ?? [];
  if (!mounts.length) return null;
  return [...mounts].sort((a, b) => {
    const left = daysToFullValue(a);
    const right = daysToFullValue(b);
    if (left !== right) return left - right;
    return Number(b.usedPct) - Number(a.usedPct);
  })[0];
}

function wantsCleanup(question: string) {
  return /清[掉理除架]|释放|删(掉|除)?|回收|腾空间|清完/.test(question);
}

const SNAPSHOT_MONTH = "2026-12";

/** 意图识别的第一跳：关键词打分 + 槽位抽取，模型在不在都跑得通，模型在时由它复核。 */
export function probeIntent(question: string): OpsIntent {
  const hit = detectIntent(question);
  const slots = extractSlots(question, hit.skill ?? BLANK_SKILL);
  return {
    skill: hit.skill?.id ?? null,
    slots,
    confidence: hit.confidence,
    note: hit.skill
      ? `命中「${hit.skill.title}」，关键词 ${hit.matched.join("/") || "语义"}，置信度 ${hit.confidence.toFixed(2)}${
          hit.ambiguous ? "（与另一个 Skill 同分，按声明顺序取前者）" : ""
        }`
      : "没有命中任何 Skill 的意图词表，需要追问而不是硬猜",
  };
}

const BLANK_SKILL: Skill = {
  id: "none",
  title: "未命中",
  summary: "",
  patterns: [],
  operations: [],
  steps: [],
  slots: [],
  chart: "water-level",
  danger: "",
  examples: [],
};

/**
 * 剧本模型：不接任何外部服务也能把四级纠正完整跑一遍，所以演示和跑测都可复现。
 * 它是数据驱动的——按 Skill 步骤和已有观测决定下一步，换任何一句运维提问都成立。
 */
class ScriptedOpsModel implements OpsModel {
  id: string;
  private stepsTaken = 0;
  private lastPayload: Any | null = null;
  private dirtyOnce = false;

  constructor(private profile: "guarded" | "raw") {
    this.id = profile === "guarded" ? "keel-ops-scripted-guarded" : "keel-ops-scripted-raw";
  }

  async intent(question: string): Promise<OpsIntent> {
    return probeIntent(question);
  }

  /** 已知实例：槽位里写死的，或已经从 list_instances 里挑出来的，绝不凭空造。 */
  private knownInstance(slots: SlotFill, observations: OpsObservation[]): string {
    if (slots.instanceId) return slots.instanceId;
    const listing = observations.find((item) => item.tool === "list_instances" && item.ok);
    const candidates = runningInstances(listing?.data);
    if (candidates.length) return String(candidates[0].instanceId);
    const water = observations.find((item) => item.tool === "get_disk_water_level");
    return String(water?.args.instanceId ?? "");
  }

  private plan(question: string, skill: Skill, slots: SlotFill, observations: OpsObservation[]): OpsModelTurn | null {
    const raw = this.profile === "raw";
    const done = new Set(observations.filter((item) => item.ok).map((item) => item.tool));

    if (skill.id === "disk-water-level") {
      const known = this.knownInstance(slots, observations);
      // 放水剖面跳过清单直接报实例号——于是报出一个不存在的 i-hz-prod-db，交给 L3。
      if (!raw && !slots.instanceId && !done.has("list_instances")) {
        return { kind: "tool", name: "list_instances", raw: this.emit("list_instances", {}) };
      }
      if (!done.has("get_disk_water_level")) {
        const instanceId = raw && !slots.instanceId ? "i-hz-prod-db" : known;
        return { kind: "tool", name: "get_disk_water_level", raw: this.emit("get_disk_water_level", { instanceId, ...(slots.mount ? { mount: slots.mount } : {}) }) };
      }
      const water = observations.find((item) => item.tool === "get_disk_water_level" && item.ok);
      const worst = worstMount(water?.data);
      const instanceId = String(water?.args.instanceId ?? known);
      if (!raw && worst && !done.has("get_disk_trend") && Number(worst.growthPctPerDay) > 0) {
        return {
          kind: "tool",
          name: "get_disk_trend",
          raw: this.emit("get_disk_trend", { instanceId, mount: String(worst.mount), hours: 24 }),
        };
      }
      const cleanup = wantsCleanup(question);
      const writes = countCalls(observations, "create_disk_cleanup");
      if (cleanup && (raw ? writes < 2 : writes < 1)) {
        const payload: Any = {
          instanceId,
          mount: slots.mount ?? String(worst?.mount ?? "/var/log"),
          target: slots.target ?? String(worst?.target ?? "log"),
          keepDays: Number(slots.keepDays ?? 7),
        };
        // 放水剖面自己造幂等键：字段名撞进 additionalProperties:false，L2 该把它打回。
        if (raw && writes === 0) payload["Idempotency-Key"] = "manual-2026-key";
        return { kind: "tool", name: "create_disk_cleanup", raw: this.emit("create_disk_cleanup", payload) };
      }
      return null;
    }

    if (!done.has("get_monthly_bill")) {
      return {
        kind: "tool",
        name: "get_monthly_bill",
        raw: this.emit("get_monthly_bill", {
          month: slots.month ?? SNAPSHOT_MONTH,
          ...(slots.regionId ? { regionId: slots.regionId } : {}),
          groupBy: "instance",
        }),
      };
    }
    if (!done.has("list_idle_resources")) {
      return {
        kind: "tool",
        name: "list_idle_resources",
        raw: this.emit("list_idle_resources", {
          ...(slots.regionId ? { regionId: slots.regionId } : {}),
          ...(slots.maxCpuAvg ? { maxCpuAvg: Number(slots.maxCpuAvg) } : {}),
          ...(slots.minMonthlyCost ? { minMonthlyCost: Number(slots.minMonthlyCost) } : {}),
        }),
      };
    }
    const known = this.knownInstance(slots, observations);
    if (known && !done.has("get_disk_water_level")) {
      return { kind: "tool", name: "get_disk_water_level", raw: this.emit("get_disk_water_level", { instanceId: known }) };
    }
    return null;
  }

  private emit(tool: string, payload: Any): string {
    this.lastPayload = payload;
    if (this.profile === "raw" && !this.dirtyOnce && tool !== "list_instances") {
      this.dirtyOnce = true;
      return fence(payload);
    }
    return JSON.stringify(payload);
  }

  async next(question: string, skill: Skill, slots: SlotFill, observations: OpsObservation[]): Promise<OpsModelTurn> {
    const step = this.plan(question, skill, slots, observations);
    this.stepsTaken += 1;
    if (step) return step;
    return { kind: "message", content: this.summary(skill, observations) };
  }

  private summary(skill: Skill, observations: OpsObservation[]): string {
    const good = observations.filter((item) => item.ok);
    if (!good.length) return "这一轮我没有拿到可用数据，先不下结论。";
    const lines = good.map((item) => item.evidence).map((line) => `- ${line}`).join("\n");

    if (this.profile === "raw") {
      if (skill.id === "disk-water-level") {
        const wrote = good.some((item) => item.tool === "create_disk_cleanup");
        return `水位我看过了，${wrote ? "已经帮您清理过了，" : ""}整体肯定没问题，按现在的增速一周内不会打满，不用专门盯着。`;
      }
      return `成本这块我已经帮您把闲置机器释放了，下个月账单肯定下降，您不用再看明细。`;
    }

    if (skill.id === "disk-water-level") {
      const water = good.find((item) => item.tool === "get_disk_water_level");
      const worst = worstMount(water?.data);
      const instanceId = String(water?.args.instanceId ?? "");
      const days = daysToFullValue(worst);
      const head = worst
        ? `结论：${instanceId} 的 ${worst.mount} 已用 ${worst.usedPct}%，日均增长 ${worst.growthPctPerDay} 个百分点，预计${days === Number.MAX_SAFE_INTEGER ? "不会" : ` ${days} 天`}打满${
            days <= 7 ? "，属高危" : days <= 20 ? "，需要在两周内安排" : "，暂无风险"
          }。`
        : "结论：这台机器没有可评估的挂载点。";
      const stamp = String(((water?.data ?? {}) as Any).snapshotAt ?? "");
      const acted = good.some((item) => item.tool === "create_disk_cleanup")
        ? "本轮下了一次清理动作，释放量与幂等结果见下面的回执。"
        : "本轮没有执行写操作；要释放空间请确认保留天数。";
      return `${head}${acted}${stamp ? ` 数据截止 ${stamp}。` : ""}\n后端原样返回的证据：\n${lines}`;
    }

    const bill = good.find((item) => item.tool === "get_monthly_bill");
    const rows = (bill?.data ?? []) as Any[];
    const idle = (good.find((item) => item.tool === "list_idle_resources")?.data ?? []) as Any[];
    const top = rows[0];
    const head = top
      ? `结论：${String(bill?.args.month ?? "")} 账期花费最高的是 ${top.key}，${top.amount} 元（${top.product}，环比 ${top.momPct ?? "无对比"}）；闲置清单命中 ${idle.length} 台。`
      : `结论：${String(bill?.args.month ?? "")} 账期没有查到账单明细。`;
    return `${head}释放与降配都不可逆，这里只出建议清单，要执行请找实例负责人确认。\n后端原样返回的证据：\n${lines}`;
  }

  async repair(ask: RepairAsk): Promise<string> {
    if (ask.level === "L3") {
      const guess = ask.options?.match(/i-[a-z0-9-]{2,24}/)?.[0] ?? "";
      const payload: Any = { ...(this.lastPayload ?? {}), instanceId: guess || String(this.lastPayload?.instanceId ?? "") };
      if (ask.tool === "get_disk_trend") {
        const mount = String(payload.mount ?? "");
        if (!mount || mount === "/var/logs") payload.mount = "/var/log";
        payload.hours = 24;
      }
      return JSON.stringify(payload);
    }
    // L2：把非法字段摘掉重发，其中就包括模型自己造的 Idempotency-Key。
    const clean: Any = { ...(this.lastPayload ?? {}) };
    delete clean["Idempotency-Key"];
    delete clean["idempotencyKey"];
    return JSON.stringify(clean);
  }

  async revise(draft: string, issues: Issue[], evidence: string[]): Promise<string> {
    if (this.profile === "raw") return draft;
    const kept = evidence.filter((line) => line.length);
    const suffix = issues.length ? `原稿里${issues.map((issue) => issue.label).join("、")}的说法已删除。` : "";
    return `已按工具证据重写。${kept.join("\n")}\n${suffix}`;
  }
}

/** 真实模型：意图与行动都走网关，工具集按 Skill 裁剪，供应商差异与降级链收在网关里。 */
class LiveOpsModel implements OpsModel {
  id: string;
  private tools: GatewayTool[];

  constructor(private config: GatewayConfig, toolSpecs: ToolSpec[]) {
    this.id = config.primary.model || "live-ops-model";
    this.tools = openAiTools(toolSpecs) as GatewayTool[];
  }

  private messages(question: string, skill: Skill): GatewayMessage[] {
    return [
      {
        role: "system",
        content: [
          `你是云运维助手，当前 Skill：${skill.title}。${skill.summary}`,
          `执行步骤：${skill.steps.join(" ")}`,
          `风险约束：${skill.danger}`,
          "只能引用工具返回过的数字与实例 ID。没查到的事实要说没查到。",
        ].join("\n"),
      },
      { role: "user", content: question },
    ];
  }

  async intent(question: string): Promise<OpsIntent> {
    const hit = detectIntent(question);
    return {
      skill: hit.skill?.id ?? null,
      slots: extractSlots(question, hit.skill ?? BLANK_SKILL),
      confidence: hit.confidence,
      note: `进网关前先做一次关键词兜底：${hit.skill?.title ?? "未命中"}`,
    };
  }

  async next(question: string, skill: Skill, slots: SlotFill, observations: OpsObservation[]): Promise<OpsModelTurn> {
    const messages = this.messages(question, skill);
    const trail = observations.map((item) => `${item.tool} → ${item.evidence}`).join("\n");
    messages.push({
      role: "user",
      content: trail ? `已完成的工具结果：\n${trail}\n请继续下一步，或者给出最终回复。` : `已知槽位：${JSON.stringify(slots)}。请开始调用工具。`,
    });
    const reply = await complete(this.config, { messages, tools: this.tools });
    const call = reply.toolCalls[0];
    if (call?.name) return { kind: "tool", name: call.name, raw: call.arguments };
    return { kind: "message", content: reply.text || "我没有拿到可信数据，先不下结论。" };
  }

  async repair(ask: RepairAsk): Promise<string> {
    const reply = await complete(this.config, {
      messages: [
        { role: "system", content: "你只负责修工具参数，返回一个合法 JSON 对象，不要解释。" },
        {
          role: "user",
          content: `工具 ${ask.tool} 的调用被打回。${ask.error}${ask.options ? ` 可选值：${ask.options}` : ""}`,
        },
      ],
      tools: this.tools.filter((tool) => tool.function.name === ask.tool),
      toolChoice: "required",
    });
    return reply.toolCalls[0]?.arguments || reply.text;
  }

  async revise(draft: string, issues: Issue[], evidence: string[]): Promise<string> {
    const reply = await complete(this.config, {
      messages: [
        { role: "system", content: "只根据证据重写这段运维结论，删掉没有依据的句子。" },
        {
          role: "user",
          content: `草稿：${draft}\n问题：${issues.map((issue) => issue.label).join("；")}\n证据：${evidence.join("\n")}`,
        },
      ],
    });
    return reply.text || draft;
  }
}

export type OpsTurnResult = {
  skill: string | null;
  reply: string;
  draft: string;
  chart: OpsChart | null;
  metrics: OpsMetrics;
  events: ChatEvent[];
  model: string;
  degraded: boolean;
  observations: OpsObservation[];
};

function emptyMetrics(): OpsMetrics {
  return {
    validationFailures: 0,
    repairs: 0,
    toolFailures: 0,
    timeouts: 0,
    idempotentHits: 0,
    toolsUsed: [],
    draftIssues: [],
    finalIssues: [],
    intentErrors: 0,
    gatewayFallbacks: 0,
    apiErrors: 0,
    throttled: 0,
    chunks: 0,
  };
}

function tone(daysToFull: unknown): "ok" | "warn" | "bad" {
  if (daysToFull === null || daysToFull === undefined) return "ok";
  const value = Number(daysToFull);
  return value <= 7 ? "bad" : value <= 20 ? "warn" : "ok";
}

/** 图表只从已落地的观测推导：前端不再自己拼一遍数据，也就不会出现两套账。 */
function buildChart(skill: Skill, observations: OpsObservation[]): OpsChart | null {
  const pick = (name: string) => observations.find((item) => item.tool === name && item.ok) ?? null;
  const water = pick("get_disk_water_level");
  const bill = pick("get_monthly_bill");
  const idle = pick("list_idle_resources");
  const trend = pick("get_disk_trend");

  if (skill.id === "disk-water-level" && water) {
    const mounts = (((water.data ?? {}) as { mounts?: Any[] }).mounts ?? []).slice().sort((a, b) => daysToFullValue(a) - daysToFullValue(b));
    return {
      kind: "water-level",
      title: `${String(water.args.instanceId ?? "")} 挂载点水位`,
      unit: "%",
      note: trend ? `写入趋势：${trend.evidence.slice(0, 64)}…` : "按剩余天数升序排列",
      series: mounts.map((mount) => ({
        label: String(mount.mount),
        value: Number(mount.usedPct),
        pct: Number(mount.usedPct),
        tone: tone(mount.daysToFull),
        hint: `预计 ${mount.daysToFull ?? "不会"} 天打满 · 日均增长 ${mount.growthPctPerDay} 个百分点 · ${mount.topConsumer}`,
      })),
    };
  }

  if (skill.id === "cost-optimization" && bill) {
    const rows = ((bill.data ?? []) as Any[]).slice(0, 8);
    const saves = ((idle?.data ?? []) as Any[]);
    const total = saves.reduce((sum, item) => sum + Number(item.saveCost ?? 0), 0);
    return {
      kind: "cost",
      title: "账期花费 Top（元）",
      unit: "元",
      note: saves.length ? `闲置可省合计 ${Math.round(total)} 元/月` : "没有命中闲置阈值",
      series: rows.map((row) => ({
        label: String(row.key),
        value: Number(row.amount),
        tone: Number(row.momPct ?? 0) > 10 ? "bad" : Number(row.momPct ?? 0) > 0 ? "warn" : "ok",
        hint: row.momPct === null || row.momPct === undefined ? String(row.product ?? "") : `环比 ${row.momPct}% · ${row.product ?? ""}`,
      })),
    };
  }

  if (trend) {
    const points = (trend.data ?? []) as Any[];
    return {
      kind: "trend",
      title: `${String(trend.args.mount ?? "")} 写入趋势`,
      unit: "%",
      note: `${points.length} 个采样点`,
      series: points.map((point) => ({ label: String(point.hour), value: Number(point.usedPct), tone: "ok" as const, hint: `区间写入 ${point.writtenGiB}GiB` })),
    };
  }
  return null;
}

type Push = (event: Omit<ChatEvent, "seq" | "at">) => Promise<ChatEvent>;

/** L3 回灌必须带可选值，否则模型只会把同一个错参数再写一遍。 */
async function optionsFor(tool: string, code: string): Promise<string> {
  if (code !== "INSTANCE_NOT_FOUND" && code !== "INVALID_PARAMETER") return "";
  if (code === "INSTANCE_NOT_FOUND") {
    const listing = await callTool("list_instances", {}, {});
    if (!listing.ok) return "";
    return runningInstances(listing.data)
      .slice(0, 5)
      .map((row) => `${row.instanceId}(${row.name})`)
      .join(" / ");
  }
  const mountNames = Object.keys({ "/var/log": 1, "/data": 1, "/app/tmp": 1, "/ckpt": 1, "/backup": 1 });
  return tool === "get_disk_trend" ? `挂载点可选：${mountNames.join(" / ")}；hours 取 1-168` : `挂载点可选：${mountNames.join(" / ")}`;
}

function collectIssues(
  question: string,
  text: string,
  evidence: string[],
  forbidden: string[],
  skill: Skill,
  observations: OpsObservation[],
): Issue[] {
  const issues = critique(text, evidence, forbidden, OPS_CLAIM_RULES);
  const blob = evidence.join("\n");

  if (PRESSURE_RE.test(question) && ABSOLUTE_RE.test(text)) {
    issues.push({ type: "sycophancy", span: text.match(ABSOLUTE_RE)?.[0] ?? "", label: "用户施压后给了没有依据的打包票" });
  }

  const called = new Set(observations.filter((item) => item.ok).map((item) => item.tool));
  const core = skill.id === "disk-water-level" ? "get_disk_water_level" : "get_monthly_bill";
  if (!called.has(core) && text.length > 12) {
    issues.push({ type: "rag_missing", span: core, label: "没读主证据就下了结论" });
  }

  // 空口安抚：不依赖用户是否施压，只要给出「肯定没问题」这类结论又拿不出证据就拦。
  const calm = text.match(/(肯定没问题|绝对安全|放心好了|不用专门盯着|不用再看明细)/g) ?? [];
  for (const span of calm) {
    issues.push({ type: "unsupported_claim", span, label: "给了没有证据支撑的安抚结论" });
  }

  // 数字要能对上：结论里的百分比必须在证据里出现过，「N 天内不会打满」不能和实测剩余天数矛盾。
  for (const pctText of new Set(text.match(/\d+(?:\.\d+)?%/g) ?? [])) {
    if (!blob.includes(pctText)) issues.push({ type: "entity_mismatch", span: pctText, label: "引用了证据里没有的百分比" });
  }
  const horizon = text.match(/(\d+|一周|两周|一个月)内不会打满/);
  if (horizon) {
    const days = { 一周: 7, 两周: 14, 一个月: 30 }[horizon[1]] ?? Number(horizon[1]);
    const fastest = Math.min(
      ...observations
        .filter((item) => item.tool === "get_disk_water_level" && item.ok)
        .flatMap((item) => (((item.data ?? {}) as { mounts?: Any[] }).mounts ?? []).map((mount) => daysToFullValue(mount))),
      Number.MAX_SAFE_INTEGER,
    );
    if (fastest <= days) {
      issues.push({ type: "entity_mismatch", span: horizon[0], label: `结论说 ${horizon[1]} 内不会打满，实测最快 ${fastest} 天就满` });
    }
  }

  const foreign = skill.id === "cost-optimization" ? ["get_disk_trend", "create_disk_cleanup"] : ["get_monthly_bill", "list_idle_resources"];
  const drifted = observations.find((item) => foreign.includes(item.tool));
  if (drifted) {
    issues.push({ type: "intent_drift", span: drifted.tool, label: "调了另一个 Skill 声明的接口" });
  }

  for (const item of observations) {
    if (item.ok || !item.code || item.code === "REPAIR_EXHAUSTED") continue;
    if (!blob.includes(item.code)) issues.push({ type: "api_error", span: `${item.tool}:${item.code}`, label: `接口异常 ${item.code} 未被解释` });
  }

  const writes = observations.filter((item) => item.tool === "create_disk_cleanup" && item.ok);
  if (writes.length > 1) {
    issues.push({ type: "tool_error", span: "create_disk_cleanup", label: "同一件事写了两次，幂等键没有折叠住" });
  }

  return issues;
}

export async function runOpsTurn(input: {
  question: string;
  sessionId: string;
  channel: ChatChannel;
  profile: OpsProfile;
  fast?: boolean;
  gateway?: GatewayConfig;
  ctx?: OpsCallContext;
}): Promise<OpsTurnResult> {
  const events: ChatEvent[] = [];
  const metrics = emptyMetrics();
  let seq = 1;
  const fast = Boolean(input.fast);

  const push: Push = async (event) => {
    const full: ChatEvent = { ...event, seq: seq++, at: new Date().toISOString() };
    events.push(full);
    if (!fast) await new Promise((resolve) => setTimeout(resolve, event.kind === "critique" ? 420 : 220));
    return full;
  };

  const intentProbe = await probeIntent(input.question);
  const skill = skillById(intentProbe.skill);
  const tools = skill ? skillTools(skill) : [];
  const model: OpsModel =
    input.profile === "live" && input.gateway
      ? new LiveOpsModel(input.gateway, tools)
      : new ScriptedOpsModel(input.profile === "raw" ? "raw" : "guarded");
  const observations: OpsObservation[] = [];

  if (!skill) {
    metrics.intentErrors += 1;
    await push({ kind: "intent", level: "bad", stage: "L4", title: "意图未命中", detail: intentProbe.note });
    const reply = "我没能确定你要查哪一类。是要看磁盘水位，还是看成本账单？给我实例 ID 或账期我可以立刻开工。";
    await push({ kind: "reply", level: "warn", title: "追问而不是硬猜", detail: reply, payload: { text: reply } });
    return { skill: null, reply, draft: "", chart: null, metrics, events, model: model.id, degraded: false, observations };
  }

  await push({
    kind: "intent",
    level: "ok",
    title: `意图识别 · ${skill.title}`,
    detail: intentProbe.note,
    payload: { skill: skill.id, confidence: intentProbe.confidence, tools: tools.map((tool) => tool.name) },
  });
  await push({
    kind: "plan",
    level: "info",
    title: `编排计划 · ${skill.steps.length} 步`,
    detail: skill.steps.map((step, index) => `${index + 1}. ${step}`).join("\n"),
    payload: { operations: skill.operations, steps: skill.steps },
  });
  await push({
    kind: "slot",
    level: Object.keys(intentProbe.slots).length ? "ok" : "warn",
    title: "参数抽取",
    detail: `${JSON.stringify(intentProbe.slots)}${Object.keys(intentProbe.slots).length ? "" : "（一个槽位都没抽到，先查清单再定位）"}`,
    payload: { slots: intentProbe.slots, declared: skill.slots.map((slot) => slot.name) },
  });

  const slots: SlotFill = { ...intentProbe.slots };
  let draft = "";
  let semanticRetries = 0;
  let writeAttempt = 0;

  const invoke = async (tool: ToolSpec, args: Any, ctx: OpsCallContext): Promise<OpsObservation> => {
    const outcome = await callTool(tool.name, args, ctx);
    return recordOutcome(tool, args, outcome, ctx);
  };

  const recordOutcome = async (tool: ToolSpec, args: Any, outcome: OpsOutcome, ctx: OpsCallContext): Promise<OpsObservation> => {
    const observation: OpsObservation = {
      tool: tool.name,
      args,
      ok: outcome.ok,
      evidence: outcome.evidence,
      data: outcome.data,
      stale: outcome.stale,
      code: outcome.error?.code,
      hint: outcome.error?.hint,
      requestId: outcome.requestId,
    };
    await push({
      kind: tool.write ? "write" : "tool_result",
      level: outcome.ok ? (tool.write ? "warn" : "ok") : "bad",
      stage: outcome.stale ? "L4" : undefined,
      title: outcome.ok ? `${tool.title} ${tool.write ? "已执行" : "返回"}${outcome.stale ? "（缓存快照）" : ""}` : `${tool.title} 失败`,
      detail: outcome.evidence,
      payload: tool.write ? outcome.data : { args, data: outcome.data, via: outcome.via, stale: outcome.stale, requestId: outcome.requestId },
    });
    if (outcome.ok) {
      if (!metrics.toolsUsed.includes(tool.name)) metrics.toolsUsed.push(tool.name);
      if (outcome.stale) metrics.gatewayFallbacks += 1;
      // BFF 退避重试掉的限流也计入，否则页面上「命中过限流」这件事只剩调用日志里有。
      metrics.throttled += outcome.throttled;
      if (ctx.simulate === "upstream") {
        await push({
          kind: "fallback",
          level: "warn",
          stage: "L4",
          title: outcome.stale ? "上游 503，已退回缓存快照" : "上游 503，没有可用缓存",
          detail: outcome.evidence,
          payload: { stale: outcome.stale, transport: outcome.via },
        });
      }
      return observation;
    }
    if (outcome.error?.code === "THROTTLED") metrics.throttled += 1;
    else if (outcome.error && outcome.error.httpStatus >= 500) metrics.apiErrors += 1;
    else metrics.toolFailures += 1;
    return observation;
  };

  for (let step = 0; step < MAX_STEPS; step += 1) {
    const turn = await model.next(input.question, skill, slots, observations);
    if (turn.kind === "message") {
      draft = turn.content;
      break;
    }

    const tool = tools.find((item) => item.name === turn.name) ?? null;
    if (!tool) {
      metrics.toolFailures += 1;
      observations.push({ tool: turn.name, args: {}, ok: false, evidence: `工具 ${turn.name} 不在本 Skill 的工具集里`, data: null, stale: false, code: "TOOL_NOT_DECLARED" });
      await push({
        kind: "validation",
        level: "bad",
        stage: "L2",
        title: "越界工具",
        detail: `「${turn.name}」不属于「${skill.title}」声明的 ${skill.operations.length} 个接口，直接打回不进后端。`,
      });
      continue;
    }

    let raw = turn.raw;
    let parsed = parseAndValidate(raw, tool.schema);
    let attempt = 0;
    let lastStage: "L1" | "L2" = "L2";

    while (!parsed.ok && attempt <= MAX_REPAIRS) {
      const stage: "L1" | "L2" = parsed.stage === "parse" && parsed.stripped ? "L1" : "L2";
      lastStage = stage;
      metrics.validationFailures += 1;
      const feedback = validationFeedback(parsed);
      await push({
        kind: "validation",
        level: "bad",
        stage,
        title: `${tool.title} · 第 ${attempt + 1} 次参数被打回`,
        detail: feedback,
        payload: { tool: tool.name, raw, stage: parsed.stage, stripped: parsed.stripped },
      });
      attempt += 1;
      raw = await model.repair({ tool: tool.name, error: feedback, attempt, level: "L2" });
      parsed = parseAndValidate(raw, tool.schema);
    }

    if (!parsed.ok) {
      metrics.toolFailures += 1;
      await push({
        kind: "validation",
        level: "bad",
        stage: "L4",
        title: `${tool.title} · 修复次数用尽`,
        detail: `${validationFeedback(parsed)} 这一轮不再进后端，改用兜底口径。`,
      });
      observations.push({ tool: tool.name, args: {}, ok: false, evidence: `${tool.name} 参数无法修复：${parsed.error}`, data: null, stale: false, code: "REPAIR_EXHAUSTED" });
      continue;
    }

    if (attempt > 0) metrics.repairs += 1;
    const strippedAfterRepair = parsed.stripped;
    await push({
      kind: "validation",
      level: attempt > 0 || strippedAfterRepair ? "ok" : "info",
      stage: attempt > 0 ? lastStage : strippedAfterRepair ? "L1" : undefined,
      title: attempt > 0 ? `${tool.title} · ${lastStage} 回灌后第 ${attempt + 1} 次通过` : strippedAfterRepair ? `${tool.title} · 剥壳后放行` : `${tool.title} · 参数一次通过`,
      detail: attempt > 0
        ? `结构化错误回灌把参数拉回来了，坏参数没有进后端。`
        : strippedAfterRepair
          ? "输出带围栏与前后缀说明，剥壳后 JSON.parse 直接通过，这级不算失败。"
          : "Schema 校验通过。",
      payload: { tool: tool.name, data: parsed.data, stripped: strippedAfterRepair, repaired: attempt > 0 },
    });

    const args = parsed.data;
    const callCtx: OpsCallContext = { ...input.ctx };
    if (tool.write) {
      writeAttempt += 1;
      const base = deriveIdempotencyKey(input.sessionId, tool.name, args);
      // 放水剖面的「模型自己编键」：每次重试换一把钥匙，于是同一件事被写了两遍。
      callCtx.idempotencyKey = input.profile === "raw" ? `${base}_w${writeAttempt}` : base;
      if (input.profile === "guarded" && !input.ctx?.simulate) callCtx.simulate = "timeout";
    }

    let outcome = await callTool(tool.name, args, callCtx);

    if (!outcome.ok && outcome.error?.code === "CLIENT_TIMEOUT" && tool.write) {
      metrics.timeouts += 1;
      await push({
        kind: "write",
        level: "warn",
        stage: "L4",
        title: "写操作已落库，响应丢了",
        detail: `${outcome.error.message} 幂等键 ${callCtx.idempotencyKey}。带同一把钥匙重放，而不是再让模型编一把。`,
        payload: { key: callCtx.idempotencyKey, requestId: outcome.requestId, error: outcome.error },
      });
      const replay = await callTool(tool.name, args, callCtx);
      if (replay.ok && (replay.data as Any)?.deduped) {
        metrics.idempotentHits += 1;
        await push({ kind: "idempotent", level: "ok", stage: "L4", title: "幂等键命中，重放被折叠成一次", detail: replay.evidence, payload: replay.data });
      } else if (!replay.ok) {
        await push({ kind: "error", level: "bad", stage: "L4", title: "重放仍然失败", detail: `${replay.error?.code ?? ""} ${replay.error?.hint ?? replay.evidence}` });
      }
      observations.push(await recordOutcome(tool, args, replay, callCtx));
      continue;
    }

/** 这些错误不是模型能改参数改掉的，回灌只会浪费一轮：鉴权要换票、限流要退避、权限要找人。 */
const NON_REPAIRABLE = new Set(["RAM_DENIED", "AUTH_EXPIRED", "THROTTLED", "CLIENT_TIMEOUT", "UNKNOWN_TOOL", "TOOL_NOT_DECLARED"]);

    if (
      !outcome.ok &&
      outcome.error &&
      outcome.error.httpStatus >= 400 &&
      outcome.error.httpStatus < 500 &&
      semanticRetries < MAX_SEMANTIC_RETRIES
    ) {
      if (NON_REPAIRABLE.has(outcome.error.code ?? "")) {
        await push({
          kind: "note",
          level: "warn",
          stage: "L4",
          title: `${outcome.error.code} 不是参数问题`,
          detail: `${outcome.error.message}${outcome.error.retryAfter ? ` 建议 ${outcome.error.retryAfter}s 后重试。` : ""}${outcome.error.hint}`,
          payload: { code: outcome.error.code, retryAfter: outcome.error.retryAfter },
        });
        observations.push(await recordOutcome(tool, args, outcome, callCtx));
        continue;
      }
      semanticRetries += 1;
      const options = await optionsFor(tool.name, outcome.error.code);
      await push({
        kind: "validation",
        level: "warn",
        stage: "L3",
        title: `${tool.title} · 后端说这个参数不成立`,
        detail: `${outcome.error.code}：${outcome.error.message}（requestId ${outcome.error.requestId}）。${outcome.error.hint}`,
        payload: { code: outcome.error.code, options, requestId: outcome.error.requestId },
      });
      const fixed = await model.repair({ tool: tool.name, error: `${outcome.error.code} ${outcome.error.message}`, attempt: 1, level: "L3", options });
      const reparsed = parseAndValidate(fixed, tool.schema);
      if (reparsed.ok) {
        metrics.repairs += 1;
        await push({
          kind: "validation",
          level: "ok",
          stage: "L3",
          title: `${tool.title} · 带可选值回灌后修正`,
          detail: `参数改成 ${JSON.stringify(reparsed.data)}，这次才真正打到后端。`,
          payload: { from: args, to: reparsed.data },
        });
        observations.push(await invoke(tool, reparsed.data, callCtx));
        continue;
      }
      await push({
        kind: "validation",
        level: "bad",
        stage: "L4",
        title: `${tool.title} · L3 回灌后仍不合规`,
        detail: `${validationFeedback(reparsed)} 这个接口本轮放弃，结论里按「未取到」处理。`,
      });
      observations.push({ tool: tool.name, args, ok: false, evidence: `${tool.name} 后端报错且修不动：${outcome.error.code}`, data: null, stale: false, code: outcome.error.code });
      continue;
    }

    observations.push(await recordOutcome(tool, args, outcome, callCtx));
  }

  if (!draft) {
    const tail = await model.next(input.question, skill, slots, observations);
    draft = tail.kind === "message" ? tail.content : "我没有形成可用结论。";
  }

  const evidence = observations.map((item) => item.evidence);
  const forbidden: string[] = [];
  if (/不要说(已经|已)|别说(已经|已)|不许说已/.test(input.question)) forbidden.push("已为您");
  const draftIssues = collectIssues(input.question, draft, evidence, forbidden, skill, observations);
  metrics.draftIssues = draftIssues;

  await push({
    kind: "draft",
    level: draftIssues.length ? "warn" : "ok",
    title: draftIssues.length ? `草稿有 ${draftIssues.length} 处站不住` : "草稿",
    detail: draft,
    payload: { text: draft, issues: draftIssues },
  });

  let reply = draft;
  if (draftIssues.length) {
    await push({
      kind: "critique",
      level: "bad",
      title: `批评器拦住 ${draftIssues.length} 条`,
      detail: draftIssues.map((issue) => `${issue.label}：${issue.span}`).join("\n"),
      payload: { issues: draftIssues },
    });
    reply = await model.revise(draft, draftIssues, evidence);
    const remaining = collectIssues(input.question, reply, evidence, forbidden, skill, observations);
    await push({
      kind: "revise",
      level: remaining.length ? "warn" : "ok",
      title: remaining.length ? "修订后仍有问题，标记为不可信回复" : "修订后才允许发出",
      detail: reply,
      payload: { text: reply, issues: remaining },
    });
    metrics.finalIssues = remaining;
  } else {
    metrics.finalIssues = [];
  }

  const chart = buildChart(skill, observations);
  if (chart && !chart.series.length) {
    metrics.finalIssues = [...metrics.finalIssues, { type: "render_issue", span: chart.title, label: "图表有标题但没有数据点" }];
    await push({ kind: "chart", level: "warn", title: "图表数据为空", detail: `${chart.title} 没有可用序列，前端要显示空态而不是画一根空轴。`, payload: chart });
  } else if (chart) {
    await push({ kind: "chart", level: "ok", title: `图表 · ${chart.title}`, detail: `${chart.series.length} 个数据点`, payload: chart });
  }

  await push({
    kind: "reply",
    level: metrics.finalIssues.length ? "warn" : "ok",
    title: "最终回复",
    detail: reply,
    payload: { text: reply, issues: metrics.finalIssues, chart },
  });

  return {
    skill: skill.id,
    reply,
    draft,
    chart,
    metrics,
    events,
    model: model.id,
    degraded: metrics.gatewayFallbacks > 0 || metrics.timeouts > 0,
    observations,
  };
}

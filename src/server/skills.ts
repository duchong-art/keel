import type { OpsChart, SkillView, ToolSpec } from "../shared/types.js";
import { indexSpec, toolsFromIndex, type OpenApiIndex } from "./openapi.js";

/**
 * Skill = 一段运维经验 + 它需要的接口子集。
 * 简历里「面向云运维场景独立开发磁盘水位分析、成本优化等核心 Skill」落在这里：
 * 模型每轮只看见该 Skill 声明的 operation，而不是全量 API。
 */

export type SkillSlot = {
  name: string;
  ask: string;
  required: boolean;
  from: string;
};

export type Skill = {
  id: string;
  title: string;
  summary: string;
  patterns: { re: RegExp; label: string }[];
  operations: string[];
  steps: string[];
  slots: SkillSlot[];
  chart: OpsChart["kind"];
  danger: string;
  examples: string[];
};

export const SKILLS: Skill[] = [
  {
    id: "disk-water-level",
    title: "磁盘水位分析",
    summary: "把「哪台机器快满了」拆成实例定位 → 挂载点水位 → 写入趋势 → 清理动作四步，结论必须带数据截止时间。",
    patterns: [
      { re: /水位|打满|磁盘满|快满|空间不足|爆盘/, label: "水位" },
      { re: /磁盘|disk|\/var\/log|\/data|\/ckpt|\/backup|inode/i, label: "磁盘" },
      { re: /清理|释放|删日志|回收空间/, label: "清理" },
      { re: /剩余天数|还能撑|几天后/, label: "剩余天数" },
    ],
    operations: ["listInstances", "getDiskWaterLevel", "getDiskTrend", "createDiskCleanup"],
    steps: [
      "先按用户描述定位实例，拿不到确定 instanceId 就查清单，不凭印象编",
      "读挂载点水位，按剩余天数排序，7 天内打满的算高危",
      "对高危挂载点补一段写入趋势，区分突发写入与长期增长",
      "给出处置建议；只有用户明确要求释放空间时才走清理写操作",
    ],
    slots: [
      { name: "instanceId", ask: "要看哪台机器？给我实例 ID 或者业务名", required: false, from: "i-xxx / 业务名" },
      { name: "mount", ask: "看哪个挂载点？", required: false, from: "日志/数据/临时/权重/备份" },
      { name: "target", ask: "清理哪一类占用？", required: false, from: "日志/快照/临时文件" },
      { name: "keepDays", ask: "保留最近几天？", required: false, from: "数字 + 天" },
    ],
    chart: "water-level",
    danger: "清理磁盘会真实释放空间且不可回滚，未确认保留天数前不能执行。",
    examples: [
      "i-hz-log-03 的 /var/log 还能撑几天？",
      "杭州这边哪台机器磁盘最危险？",
      "日志盘快爆了，帮我把 /var/log 的旧日志清掉，保留 7 天",
    ],
  },
  {
    id: "cost-optimization",
    title: "成本优化",
    summary: "账期花费 + 闲置资源两条证据并排看，只报能落到具体实例和可省金额的建议。",
    patterns: [
      { re: /成本|费用|账单|花了多少|降本|省钱|预算|超支/, label: "成本" },
      { re: /闲置|空转|没人用|利用率低|该关|该释放|降配|包年包月/, label: "闲置" },
      { re: /20\d{2}-\d{2}|上个月|这个月|本月|上月/, label: "账期" },
    ],
    operations: ["listInstances", "getMonthlyBill", "listIdleResources"],
    steps: [
      "确定账期，缺省取数据快照所在月份",
      "拉该账期账单明细，按实例聚合并算环比",
      "拉闲置资源清单，只保留有建议动作且月费过线的",
      "把「花得多」和「用得少」交叉，输出可执行清单与可省金额合计",
    ],
    slots: [
      { name: "month", ask: "看哪个账期？例如 2026-12", required: false, from: "YYYY-MM / 本月 / 上月" },
      { name: "regionId", ask: "看哪个地域？", required: false, from: "杭州/上海/北京" },
      { name: "maxCpuAvg", ask: "CPU 均值低于多少算闲置？", required: false, from: "数字" },
      { name: "minMonthlyCost", ask: "月费高于多少才值得动？", required: false, from: "数字" },
    ],
    chart: "cost",
    danger: "释放与降配都是不可逆动作，这里只出建议清单，不代客户执行。",
    examples: ["2026-12 哪些机器在白花钱？", "上海地域上个月成本超了多少", "帮我看看有没有闲置实例可以释放"],
  },
];

const REGION_WORDS: { re: RegExp; id: string }[] = [
  { re: /杭州|华东 ?1|hangzhou/i, id: "cn-hangzhou" },
  { re: /上海|华东 ?2|shanghai/i, id: "cn-shanghai" },
  { re: /北京|华北 ?2|beijing/i, id: "cn-beijing" },
];

const MOUNT_WORDS: { re: RegExp; mount: string; target: string }[] = [
  { re: /日志|log|collectd|nginx/i, mount: "/var/log", target: "log" },
  { re: /临时|tmp|导出|export/i, mount: "/app/tmp", target: "tmp" },
  { re: /权重|ckpt|checkpoint|训练/i, mount: "/ckpt", target: "snapshot" },
  { re: /备份|backup/i, mount: "/backup", target: "snapshot" },
  { re: /数据盘|\/data|binlog|数据库/i, mount: "/data", target: "snapshot" },
];

const SNAPSHOT_MONTH = "2026-12";

function previousMonth(month: string) {
  const [year, raw] = month.split("-").map(Number);
  if (!year || !raw) return month;
  return raw === 1 ? `${year - 1}-12` : `${year}-${String(raw - 1).padStart(2, "0")}`;
}

export type IntentHit = {
  skill: Skill | null;
  confidence: number;
  matched: string[];
  /** 两个 Skill 同时命中时要先跟用户确认，而不是硬猜一个。 */
  ambiguous: boolean;
};

/** 第一级意图识别：关键词打分。真实模型走 forced tool call，两条路都落到同一个 skill 词表。 */
export function detectIntent(text: string): IntentHit {
  const scored = SKILLS.map((skill) => {
    const matched = skill.patterns.filter((pattern) => pattern.re.test(text)).map((pattern) => pattern.label);
    return { skill, score: matched.length, matched };
  }).filter((item) => item.score > 0);
  scored.sort((a, b) => b.score - a.score);
  const top = scored[0];
  if (!top) return { skill: null, confidence: 0, matched: [], ambiguous: false };
  const runnerUp = scored[1];
  const ambiguous = Boolean(runnerUp && runnerUp.score === top.score);
  return {
    skill: top.skill,
    confidence: Math.min(0.95, 0.45 + top.score * 0.2),
    matched: top.matched,
    ambiguous,
  };
}

export type SlotFill = Record<string, string>;

/** 参数抽取：从自然语言里抠出接口要的槽位，抽不到的留给追问或模型补全。 */
export function extractSlots(text: string, skill: Skill): SlotFill {
  const slots: SlotFill = {};
  const instance = text.match(/i-[a-z0-9-]{2,24}/i);
  if (instance) slots.instanceId = instance[0].toLowerCase();

  const explicitMonth = text.match(/(20\d{2})[-年.](\d{1,2})/);
  if (explicitMonth) slots.month = `${explicitMonth[1]}-${explicitMonth[2].padStart(2, "0")}`;
  else if (/本月|这个月|当前月/.test(text)) slots.month = SNAPSHOT_MONTH;
  else if (/上月|上个月|上一账期/.test(text)) slots.month = previousMonth(SNAPSHOT_MONTH);

  for (const region of REGION_WORDS) {
    if (region.re.test(text)) {
      slots.regionId = region.id;
      break;
    }
  }

  for (const item of MOUNT_WORDS) {
    if (item.re.test(text)) {
      if (!slots.mount) slots.mount = item.mount;
      if (!slots.target) slots.target = item.target;
      break;
    }
  }

  const keep = text.match(/保留\s*(\d{1,3})\s*天/);
  if (keep) slots.keepDays = keep[1];

  const cpu = text.match(/CPU[^\d]{0,6}(\d{1,3})\s*(%|个点|以下|低于)?/i);
  if (cpu) slots.maxCpuAvg = cpu[1];

  const cost = text.match(/月费[^\d]{0,4}(\d{2,6})/);
  if (cost) slots.minMonthlyCost = cost[1];

  return Object.fromEntries(Object.entries(slots).filter(([, value]) => value !== undefined && value !== ""));
}

export function missingSlots(skill: Skill, slots: SlotFill): SkillSlot[] {
  return skill.slots.filter((slot) => slot.required && !slots[slot.name]);
}

export function skillById(id: string | null | undefined): Skill | null {
  if (!id) return null;
  return SKILLS.find((skill) => skill.id === id) ?? null;
}

/* ---------- 契约装载：仓库里的 openapi.json 是唯一来源 ---------- */

let cached: OpenApiIndex | null = null;

/** 默认用仓库内的契约文件；联调时 setSpecSource 换成 Python 服务下发的文档。 */
export function setSpecSource(raw: unknown): OpenApiIndex {
  cached = indexSpec(raw);
  return cached;
}

export function specIndex(): OpenApiIndex {
  if (!cached) throw new Error("接口契约还没装载");
  return cached;
}

export function skillTools(skill: Skill): ToolSpec[] {
  return toolsFromIndex(specIndex(), skill.operations);
}

export function skillViews(): SkillView[] {
  return SKILLS.map((skill) => ({
    id: skill.id,
    title: skill.title,
    summary: skill.summary,
    steps: skill.steps,
    slots: skill.slots,
    examples: skill.examples,
    danger: skill.danger,
    operations: skill.operations,
    tools: skillTools(skill),
  }));
}

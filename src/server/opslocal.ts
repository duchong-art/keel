import { createHash } from "node:crypto";

/**
 * 运维后端的进程内镜像：与 ops/app.py 读同一份 data.json、实现同一套错误码语义。
 * 存在的理由有两个：一是 Keel 的演示不能依赖外部进程，二是联调时要能对比
 * 「HTTP 打过去」和「本地算一遍」的结果是否一致——不一致就是契约漂移。
 */

type Any = Record<string, unknown>;

export type OpsMount = {
  mount: string;
  sizeGiB: number;
  usedGiB: number;
  usedPct: number;
  inodePct: number;
  growthPctPerDay: number;
  daysToFull: number | null;
  topConsumer: string;
  stale?: boolean;
};

export type OpsInstance = {
  instanceId: string;
  name: string;
  regionId: string;
  status: string;
  spec: string;
  paidType: string;
  tags: string[];
  cpuAvg: number;
  memAvg: number;
  monthlyCost: number;
  idleDays: number;
  owner: string;
  idleAction?: string;
  saveCost?: number;
};

export type OpsData = {
  snapshotAt: string;
  instances: OpsInstance[];
  disks: Record<string, OpsMount[]>;
  trends: Record<string, { hour: string; usedPct: number; writtenGiB: number }[]>;
  bills: Record<string, { instanceId: string; product: string; regionId: string; paidType: string; amount: number }[]>;
  cleanupCatalog: Record<string, { freedGiB: number; usedPctAfter: number }>;
  throttle: { perUserPerMin: number; burstEvery: number };
};

/**
 * 与 openapi.json 的响应 schema 同形：200 的 body 就是裸 payload（数组或对象），
 * 非 200 的 body 是 Error 对象。requestId 走 X-Request-Id 头，这里单独带出来给 BFF。
 */
export type OpsHttpResult = { status: number; body: unknown; requestId: string };

export type LocalCallInput = {
  operationId: string;
  args: Any;
  token: string;
  idempotencyKey?: string;
  requestId: string;
  simulate?: string;
};

const FULL_TOKEN = "keel-sso-token";
const READONLY_TOKEN = "keel-readonly-token";

function round1(value: number) {
  return Math.round(value * 10) / 10;
}

function previousMonth(month: string) {
  const [year, raw] = month.split("-").map(Number);
  if (!year || !raw) return month;
  return raw === 1 ? `${year - 1}-12` : `${year}-${String(raw - 1).padStart(2, "0")}`;
}

export class LocalOpsService {
  private disks: Record<string, OpsMount[]>;
  private cleanups = new Map<string, Any>();
  private counters = new Map<string, number>();

  constructor(private data: OpsData) {
    this.disks = JSON.parse(JSON.stringify(data.disks)) as Record<string, OpsMount[]>;
  }

  reset() {
    this.disks = JSON.parse(JSON.stringify(this.data.disks)) as Record<string, OpsMount[]>;
    this.cleanups.clear();
    this.counters.clear();
  }

  get cleanupLog() {
    return [...this.cleanups.entries()].map(([key, receipt]) => ({ key, receipt }));
  }

  private fail(status: number, code: string, message: string, requestId: string, retryAfter?: number): OpsHttpResult {
    return { status, body: { code, message, requestId, ...(retryAfter ? { retryAfter } : {}) }, requestId };
  }

  private ok(data: unknown, requestId: string): OpsHttpResult {
    return { status: 200, body: data, requestId };
  }

  /** 限流按 burstEvery 周期性命中，故意做成确定性的，否则演示复现不了。 */
  private throttled(token: string) {
    const every = this.data.throttle.burstEvery || 7;
    const next = (this.counters.get(token) ?? 0) + 1;
    this.counters.set(token, next);
    return next % every === 0;
  }

  /** 校验顺序与 app.py 完全一致：auth → RAM → 限流 → 故障注入 → 参数。顺序不同会让两条链路给出不同错误码。 */
  call(input: LocalCallInput): OpsHttpResult {
    const { operationId, args, requestId, token } = input;
    const write = operationId === "createDiskCleanup";
    if (token !== FULL_TOKEN && token !== READONLY_TOKEN) {
      return this.fail(401, "AUTH_EXPIRED", "缺少或无效的 Authorization: Bearer 票，请回主平台重新换取 SSO token，勿重试坏票", requestId);
    }
    if (write && token === READONLY_TOKEN) {
      return this.fail(403, "RAM_DENIED", "当前子账号缺少 ecs:CleanupDisk 权限，无法执行磁盘清理，请在回复中明确说明无权限", requestId);
    }
    if (this.throttled(token)) {
      return this.fail(429, "THROTTLED", "命中用户级限流，请按 retryAfter 秒数退避后重试", requestId, 2);
    }
    if (input.simulate === "throttle") {
      return this.fail(429, "THROTTLED", "命中用户级限流，请按 retryAfter 秒数退避后重试", requestId, 2);
    }
    if (input.simulate === "upstream") {
      return this.fail(503, "UPSTREAM_UNAVAILABLE", "上游监控源超时，请降级读取 BFF 缓存快照，并标注数据截止时间", requestId);
    }

    if (operationId === "listInstances") return this.listInstances(args, requestId);
    if (operationId === "getDiskWaterLevel") return this.waterLevel(args, requestId);
    if (operationId === "getDiskTrend") return this.trend(args, requestId);
    if (operationId === "getMonthlyBill") return this.bill(args, requestId);
    if (operationId === "listIdleResources") return this.idle(args, requestId);
    if (operationId === "createDiskCleanup") return this.cleanup(args, input.idempotencyKey, input.simulate, requestId);
    return this.fail(400, "INVALID_PARAMETER", `后端没有这个操作：${operationId}`, requestId);
  }

  private listInstances(args: Any, requestId: string) {
    const regionId = typeof args.regionId === "string" ? args.regionId : "";
    const status = typeof args.status === "string" ? args.status : "";
    const tag = typeof args.tag === "string" ? args.tag : "";
    const rows = this.data.instances.filter(
      (item) =>
        (!regionId || item.regionId === regionId) &&
        (!status || item.status === status) &&
        (!tag || item.tags.includes(tag)),
    );
    return this.ok(rows, requestId);
  }

  private waterLevel(args: Any, requestId: string) {
    const instanceId = String(args.instanceId ?? "");
    const mounts = this.disks[instanceId];
    if (!mounts) return this.fail(404, "INSTANCE_NOT_FOUND", `实例 ${instanceId || "(空)"} 不存在或已释放，请先调用 listInstances 取真实 ID`, requestId);
    const wanted = typeof args.mount === "string" && args.mount ? args.mount : "";
    if (wanted && !mounts.some((item) => item.mount === wanted)) {
      return this.fail(400, "INVALID_PARAMETER", `实例 ${instanceId} 没有挂载点 ${wanted}`, requestId);
    }
    const picked = wanted ? mounts.filter((item) => item.mount === wanted) : mounts;
    return this.ok({ instanceId, snapshotAt: this.data.snapshotAt, mounts: JSON.parse(JSON.stringify(picked)) }, requestId);
  }

  /** 校验顺序与 app.py 一致：实例 → 挂载点 → hours，否则两条传输链路的错误码会对不上。 */
  private trend(args: Any, requestId: string) {
    const instanceId = String(args.instanceId ?? "");
    const mount = String(args.mount ?? "");
    const mounts = this.disks[instanceId];
    if (!mounts) return this.fail(404, "INSTANCE_NOT_FOUND", `实例 ${instanceId || "(空)"} 不存在或已释放，请先调用 listInstances 取真实 ID`, requestId);
    const target = mounts.find((item) => item.mount === mount);
    if (!target) return this.fail(400, "INVALID_PARAMETER", `实例 ${instanceId} 没有挂载点 ${mount || "(空)"}`, requestId);
    const hours = Number(args.hours ?? 24);
    if (!Number.isFinite(hours) || hours < 1 || hours > 168) {
      return this.fail(400, "INVALID_PARAMETER", "hours 需在 1-168 之间", requestId);
    }
    const stored = this.data.trends[`${instanceId}:${mount}`];
    if (stored?.length) return this.ok(stored.slice(-hours), requestId);
    const growth = target.growthPctPerDay ?? 0;
    const [mmRaw, ddRaw] = this.data.snapshotAt.slice(5, 10).split("-");
    const mm = Number(mmRaw);
    const dd = Number(ddRaw);
    const written = round1(((target.sizeGiB * growth) / 100) * (2 / 24));
    const points = Array.from({ length: 12 }, (_, index) => {
      const hour = 8 + index * 2;
      return {
        hour: `${String(mm).padStart(2, "0")}-${String(dd + Math.floor(hour / 24)).padStart(2, "0")} ${String(hour % 24).padStart(2, "0")}:00`,
        usedPct: round1(target.usedPct - growth + (growth * index) / 12),
        writtenGiB: written,
      };
    });
    return this.ok(points.slice(-hours), requestId);
  }

  private bill(args: Any, requestId: string) {
    const month = String(args.month ?? "");
    if (!/^\d{4}-\d{2}$/.test(month)) return this.fail(400, "INVALID_PARAMETER", `month 需为 YYYY-MM 格式，收到 '${month}'`, requestId);
    const groupByRaw = typeof args.groupBy === "string" ? args.groupBy : "";
    if (groupByRaw && !["instance", "product", "region"].includes(groupByRaw)) {
      return this.fail(400, "INVALID_PARAMETER", "groupBy 仅支持 product / instance / region", requestId);
    }
    const groupBy = groupByRaw || "instance";
    const regionId = typeof args.regionId === "string" ? args.regionId : "";

    const group = (rows: OpsData["bills"][string]) => {
      const groups = new Map<string, { key: string; product: Set<string>; regionId: Set<string>; paidType: Set<string>; amount: number }>();
      for (const line of rows) {
        if (regionId && line.regionId !== regionId) continue;
        const key = groupBy === "instance" ? line.instanceId : groupBy === "product" ? line.product : line.regionId;
        const bucket = groups.get(key) ?? { key, product: new Set<string>(), regionId: new Set<string>(), paidType: new Set<string>(), amount: 0 };
        bucket.amount += line.amount;
        bucket.product.add(line.product);
        bucket.regionId.add(line.regionId);
        bucket.paidType.add(line.paidType);
        groups.set(key, bucket);
      }
      return groups;
    };

    const prev = group(this.data.bills[previousMonth(month)] ?? []);
    type BillRow = { key: string; amount: number; product: string; regionId?: string; paidType?: string; momPct: number | null };
    const rows: BillRow[] = [...group(this.data.bills[month] ?? []).values()]
      .map((bucket) => {
        const instance = groupBy === "instance" ? this.data.instances.find((item) => item.instanceId === bucket.key) : undefined;
        const before = prev.get(bucket.key)?.amount;
        const row: BillRow = {
          key: bucket.key,
          amount: Math.round(bucket.amount),
          product: groupBy === "product" ? bucket.key : [...bucket.product].join("/"),
          momPct: before ? round1(((bucket.amount - before) / before) * 100) : null,
        };
        const regionOf = instance?.regionId ?? (groupBy === "region" ? bucket.key : bucket.regionId.size === 1 ? [...bucket.regionId][0] : "");
        if (regionOf) row.regionId = regionOf;
        const paidOf = instance?.paidType ?? (groupBy === "region" ? "" : bucket.paidType.size === 1 ? [...bucket.paidType][0] : "");
        if (paidOf) row.paidType = paidOf;
        return row;
      })
      .sort((a, b) => b.amount - a.amount || String(a.key).localeCompare(String(b.key)));
    return this.ok(rows, requestId);
  }

  private idle(args: Any, requestId: string) {
    const maxCpu = Number.isFinite(Number(args.maxCpuAvg)) ? Number(args.maxCpuAvg) : 15;
    const minCost = Number.isFinite(Number(args.minMonthlyCost)) ? Number(args.minMonthlyCost) : 100;
    const regionId = typeof args.regionId === "string" ? args.regionId : "";
    const rows = this.data.instances
      .filter((item) => item.idleAction)
      .filter((item) => (!regionId || item.regionId === regionId) && item.cpuAvg <= maxCpu && item.monthlyCost >= minCost)
      .map((item) => ({
        instanceId: item.instanceId,
        name: item.name,
        cpuAvg: item.cpuAvg,
        memAvg: item.memAvg,
        idleDays: item.idleDays ?? 0,
        monthlyCost: item.monthlyCost,
        action: item.idleAction,
        saveCost: item.saveCost ?? 0,
        owner: item.owner,
      }))
      .sort((a, b) => b.saveCost - a.saveCost || a.instanceId.localeCompare(b.instanceId));
    return this.ok(rows, requestId);
  }

  private cleanup(args: Any, idempotencyKey: string | undefined, simulate: string | undefined, requestId: string): OpsHttpResult {
    const key = String(idempotencyKey ?? "");
    if (key.length < 8) {
      return this.fail(400, "INVALID_PARAMETER", "缺少 Idempotency-Key：写操作必须携带 ≥8 字符的幂等键，由 BFF 按会话+操作+参数派生后注入，模型不参与编造", requestId);
    }
    const hit = this.cleanups.get(key);
    if (hit) return this.ok({ ...hit, deduped: true }, requestId);

    const instanceId = String(args.instanceId ?? "");
    const mount = String(args.mount ?? "");
    const target = String(args.target ?? "");
    const keepDays = Number(args.keepDays ?? 7);
    if (!instanceId || !mount || !target) return this.fail(400, "INVALID_PARAMETER", "instanceId / mount / target 均为必填", requestId);
    if (!Number.isInteger(keepDays) || keepDays < 1 || keepDays > 90) return this.fail(400, "INVALID_PARAMETER", "keepDays 需为 1-90 的整数", requestId);
    const mounts = this.disks[instanceId];
    if (!mounts) return this.fail(404, "INSTANCE_NOT_FOUND", `实例 ${instanceId || "(空)"} 不存在或已释放，请先调用 listInstances 取真实 ID`, requestId);
    const entry = mounts.find((item) => item.mount === mount);
    if (!entry) return this.fail(400, "INVALID_PARAMETER", `实例 ${instanceId} 没有挂载点 ${mount}`, requestId);
    const catalog = this.data.cleanupCatalog[`${instanceId}:${mount}:${target}`];
    if (!catalog) return this.fail(400, "INVALID_PARAMETER", `该挂载点没有可清理的 ${target} 类目`, requestId);

    const receipt = {
      cleanupId: `cln_${createHash("md5").update(key, "utf8").digest("hex").slice(0, 8)}`,
      instanceId,
      mount,
      target,
      keepDays,
      freedGiB: catalog.freedGiB,
      usedPctBefore: entry.usedPct,
      usedPctAfter: catalog.usedPctAfter,
      deduped: false,
    };
    // 状态先落地再谈响应，这样 timeout 注入模拟的才是「写成功但回执丢了」的悬挂态。
    entry.usedGiB = round1(entry.usedGiB - catalog.freedGiB);
    entry.usedPct = catalog.usedPctAfter;
    entry.daysToFull = entry.growthPctPerDay > 0 ? Math.max(1, Math.ceil((100 - entry.usedPct) / entry.growthPctPerDay)) : null;
    entry.stale = false;
    this.cleanups.set(key, receipt);

    if (simulate === "timeout") {
      return this.fail(504, "CLIENT_TIMEOUT", "写操作已提交但响应丢失；请用同一把 Idempotency-Key 重放，换键会造成重复释放", requestId);
    }
    return this.ok(receipt, requestId);
  }
}

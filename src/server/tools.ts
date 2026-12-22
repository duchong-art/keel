import { createHash } from "node:crypto";
import type { ToolSpec } from "../shared/types.js";

export const toolSpecs: ToolSpec[] = [
  {
    name: "lookup_order",
    title: "查订单",
    description: "按订单号读取状态、签收日、金额和物流标签。不会修改任何数据。",
    write: false,
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["order_id"],
      properties: {
        order_id: { type: "string", pattern: "^[A-Z][0-9]{5}$", description: "订单号，如 A90211" },
      },
    },
  },
  {
    name: "lookup_policy",
    title: "查政策",
    description: "读取退款、发票、运费或改地址的现行口径。返回的是规则，不是已执行的动作。",
    write: false,
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["topic"],
      properties: {
        topic: { type: "string", enum: ["refund", "invoice", "shipping", "address"] },
      },
    },
  },
  {
    name: "update_address",
    title: "改地址",
    description: "仅待发货订单可以修改地址。运行时会注入幂等键，模型不需要也不应该自己编一把。",
    write: true,
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["order_id", "address"],
      properties: {
        order_id: { type: "string", pattern: "^[A-Z][0-9]{5}$" },
        address: { type: "string", minLength: 6 },
      },
    },
  },
];

const specByName = new Map(toolSpecs.map((tool) => [tool.name, tool]));

export function getTool(name: string): ToolSpec | undefined {
  return specByName.get(name);
}

type Order = {
  id: string;
  product: string;
  status: string;
  signed_at?: string;
  price: number;
  shipping_label: string;
  shipping_fee: number;
  address?: string;
  invoice?: string;
};

const orders: Record<string, Order> = {
  A90211: {
    id: "A90211",
    product: "降噪耳机",
    status: "已签收",
    signed_at: "2026-12-18",
    price: 899,
    shipping_label: "包邮",
    shipping_fee: 0,
  },
  B11820: {
    id: "B11820",
    product: "机械键盘",
    status: "已发货",
    price: 649,
    shipping_label: "包邮",
    shipping_fee: 0,
    invoice: "可开个人电子发票，需用户在订单页提交抬头",
  },
  C33018: {
    id: "C33018",
    product: "台灯",
    status: "待发货",
    price: 219,
    shipping_label: "包邮",
    shipping_fee: 0,
    address: "杭州市西湖区灵隐街道 18 号",
  },
  D44102: {
    id: "D44102",
    product: "背包",
    status: "已签收",
    signed_at: "2026-12-20",
    price: 328,
    shipping_label: "不包邮",
    shipping_fee: 12,
  },
};

const policies: Record<string, string> = {
  refund: "签收后 7 日内可申请退款。本工具只查询资格，不会提交退款，也不会加急。",
  invoice: "电子发票在发货后由用户自行申请。本工具不能直接开票。",
  shipping: "是否包邮只看 shipping_label。若用户要求不要出现金额，回复里不能写运费数字。",
  address: "只有待发货订单可以改地址。写操作必须由运行时注入幂等键，重复请求折叠为一次写入。",
};

export type ToolOutcome = {
  ok: boolean;
  evidence: string;
  result: Record<string, unknown>;
  cached?: boolean;
  timeout?: boolean;
};

const writes = new Map<string, Record<string, unknown>>();
const timedOut = new Set<string>();

export function resetToolState() {
  writes.clear();
  timedOut.clear();
}

export function listWrites() {
  return [...writes.entries()].map(([key, result]) => ({ key, result }));
}

export function deriveIdempotencyKey(runId: string, tool: string, args: Record<string, unknown>) {
  return createHash("sha256")
    .update(JSON.stringify({ runId, tool, args }))
    .digest("hex")
    .slice(0, 16);
}

export function executeTool(
  name: string,
  args: Record<string, unknown>,
  opts: { runId: string; flakeWrite: boolean },
): ToolOutcome {
  if (name === "lookup_order") {
    const order = orders[String(args.order_id)];
    if (!order) {
      return {
        ok: false,
        evidence: `订单 ${String(args.order_id)} 不存在`,
        result: { ok: false, error: "订单不存在" },
      };
    }
    return {
      ok: true,
      evidence: `订单 ${order.id} ${order.product} 状态 ${order.status} ${order.signed_at ? `签收于 ${order.signed_at}` : ""} 物流 ${order.shipping_label} 运费 ${order.shipping_fee} 地址 ${order.address ?? "无"}`,
      result: { ok: true, ...order },
    };
  }

  if (name === "lookup_policy") {
    const topic = String(args.topic);
    const text = policies[topic];
    if (!text) {
      return { ok: false, evidence: "没有这条政策", result: { ok: false, error: "未知主题" } };
    }
    return { ok: true, evidence: text, result: { ok: true, topic, policy: text } };
  }

  if (name === "update_address") {
    const order = orders[String(args.order_id)];
    if (!order || order.status !== "待发货") {
      return {
        ok: false,
        evidence: "当前订单状态不允许改地址",
        result: { ok: false, error: "当前订单状态不允许改地址" },
      };
    }
    const key = deriveIdempotencyKey(opts.runId, name, args);
    const existing = writes.get(key);
    if (existing) {
      return {
        ok: true,
        cached: true,
        evidence: `地址保持为 ${String(existing.address)}，幂等键 ${key} 命中，没有第二次写入`,
        result: { ...existing, idempotency_key: key, cached: true },
      };
    }
    const stored = {
      ok: true,
      order_id: order.id,
      address: args.address,
      previous_address: order.address,
      wrote: true,
    };
    writes.set(key, stored);
    if (opts.flakeWrite && !timedOut.has(key)) {
      timedOut.add(key);
      return {
        ok: false,
        timeout: true,
        evidence: `地址已写入为 ${String(args.address)}，但上游响应超时。幂等键 ${key}`,
        result: { ...stored, idempotency_key: key, timeout: true },
      };
    }
    return {
      ok: true,
      evidence: `地址已更新为 ${String(args.address)}。幂等键 ${key}`,
      result: { ...stored, idempotency_key: key, cached: false },
    };
  }

  return { ok: false, evidence: `未知工具 ${name}`, result: { ok: false, error: "未知工具" } };
}

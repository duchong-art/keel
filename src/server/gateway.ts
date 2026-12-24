import { createHash } from "node:crypto";

/**
 * BFF 层的模型网关：厂商协议适配 + 超时 + 熔断 + 降级链。
 * 降级顺序固定为 主模型 → 备用模型 → 结果缓存 → 明确认怂，
 * 任何一级命中都要把 via 带回去，页面上要能看出这条回复是怎么来的。
 */

type Any = Record<string, unknown>;

export type GatewayMessage = { role: "system" | "user" | "assistant" | "tool"; content: string };

export type GatewayToolCall = { id: string; name: string; arguments: string };

export type GatewayVia = "primary" | "fallback" | "cache" | "refuse";

export type GatewayReply = {
  text: string;
  toolCalls: GatewayToolCall[];
  model: string;
  via: GatewayVia;
  latencyMs: number;
  degraded: boolean;
  note: string;
  attempts: { model: string; outcome: string; ms: number }[];
};

export type GatewayTool = { type: "function"; function: { name: string; description: string; parameters: Any } };

export type VendorAdapter = {
  id: "openai" | "anthropic";
  endpoint(baseUrl: string): string;
  headers(apiKey: string): Record<string, string>;
  payload(input: { model: string; messages: GatewayMessage[]; tools?: GatewayTool[]; toolChoice?: string; maxTokens: number }): Any;
  parse(body: Any): { text: string; toolCalls: GatewayToolCall[] };
};

export const openaiAdapter: VendorAdapter = {
  id: "openai",
  endpoint: (baseUrl) => `${baseUrl.replace(/\/$/, "")}/chat/completions`,
  headers: (apiKey) => ({ "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` }),
  payload: ({ model, messages, tools, toolChoice, maxTokens }) => ({
    model,
    temperature: 0.2,
    max_tokens: maxTokens,
    messages,
    ...(tools?.length ? { tools, tool_choice: toolChoice === "required" ? "required" : toolChoice ?? "auto" } : {}),
  }),
  parse: (body) => {
    const message = ((body.choices as Any[] | undefined)?.[0]?.message ?? {}) as Any;
    const calls = (message.tool_calls as Any[] | undefined) ?? [];
    return {
      text: typeof message.content === "string" ? message.content : "",
      toolCalls: calls
        .map((call) => {
          const fn = (call.function ?? {}) as Any;
          return { id: String(call.id ?? ""), name: String(fn.name ?? ""), arguments: String(fn.arguments ?? "") };
        })
        .filter((call) => call.name),
    };
  },
};

export const anthropicAdapter: VendorAdapter = {
  id: "anthropic",
  endpoint: (baseUrl) => `${baseUrl.replace(/\/$/, "")}/messages`,
  headers: (apiKey) => ({ "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" }),
  payload: ({ model, messages, tools, toolChoice, maxTokens }) => {
    const system = messages.filter((item) => item.role === "system").map((item) => item.content).join("\n");
    return {
      model,
      max_tokens: maxTokens,
      ...(system ? { system } : {}),
      messages: messages
        .filter((item) => item.role !== "system")
        .map((item) => ({ role: item.role === "assistant" ? "assistant" : "user", content: item.content })),
      ...(tools?.length
        ? {
            tools: tools.map((tool) => ({
              name: tool.function.name,
              description: tool.function.description,
              input_schema: tool.function.parameters,
            })),
            ...(toolChoice === "required" ? { tool_choice: { type: "any" } } : {}),
          }
        : {}),
    };
  },
  parse: (body) => {
    const blocks = (body.content as Any[] | undefined) ?? [];
    const text = blocks.filter((block) => block.type === "text").map((block) => String(block.text ?? "")).join("");
    const toolCalls = blocks
      .filter((block) => block.type === "tool_use")
      .map((block) => ({
        id: String(block.id ?? ""),
        name: String(block.name ?? ""),
        arguments: JSON.stringify(block.input ?? {}),
      }));
    return { text, toolCalls };
  },
};

export function adapterFor(baseUrl: string): VendorAdapter {
  return /anthropic/i.test(baseUrl) ? anthropicAdapter : openaiAdapter;
}

export class CircuitBreaker {
  private failures = 0;
  private openedAt = 0;
  private probing = false;

  constructor(
    private readonly threshold = 3,
    private readonly cooldownMs = 20_000,
  ) {}

  state(now = Date.now()): "closed" | "open" | "half-open" {
    if (this.openedAt === 0) return "closed";
    if (now - this.openedAt >= this.cooldownMs) return "half-open";
    return "open";
  }

  allow(now = Date.now()) {
    const state = this.state(now);
    if (state === "open") return false;
    if (state === "half-open") {
      if (this.probing) return false;
      this.probing = true;
    }
    return true;
  }

  record(ok: boolean, now = Date.now()) {
    if (ok) {
      this.failures = 0;
      this.openedAt = 0;
      this.probing = false;
      return;
    }
    this.failures += 1;
    if (this.failures >= this.threshold) {
      this.openedAt = now;
      this.probing = false;
    }
  }

  snapshot() {
    return { state: this.state(), failures: this.failures, threshold: this.threshold, cooldownMs: this.cooldownMs };
  }
}

export type CachedReply = { text: string; toolCalls: GatewayToolCall[]; model: string; at: string };

export class ReplyCache {
  private store = new Map<string, { value: CachedReply; expires: number }>();
  hits = 0;
  misses = 0;

  constructor(private readonly ttlMs = 10 * 60_000) {}

  key(input: { model?: string; messages: GatewayMessage[]; tools?: string[] }) {
    const last = [...input.messages].reverse().find((item) => item.role === "user")?.content ?? "";
    return createHash("sha1")
      .update(`${input.model ?? ""}|${input.tools?.slice().sort().join(",") ?? ""}|${last}`)
      .digest("hex")
      .slice(0, 16);
  }

  get(key: string, now = Date.now()): CachedReply | null {
    const hit = this.store.get(key);
    if (!hit) {
      this.misses += 1;
      return null;
    }
    if (hit.expires <= now) {
      this.store.delete(key);
      this.misses += 1;
      return null;
    }
    this.hits += 1;
    return hit.value;
  }

  set(key: string, value: CachedReply, now = Date.now()) {
    this.store.set(key, { value, expires: now + this.ttlMs });
  }

  get size() {
    return this.store.size;
  }
}

export type GatewayEndpoint = { baseUrl: string; model: string; apiKey: string };

export type GatewayRequest = {
  messages: GatewayMessage[];
  tools?: GatewayTool[];
  toolChoice?: "auto" | "required" | "none";
  maxTokens?: number;
  /** 命中缓存用的键素材；不传则不写缓存。 */
  cacheable?: boolean;
};

export type GatewayConfig = {
  primary: GatewayEndpoint;
  fallback?: GatewayEndpoint;
  timeoutMs?: number;
  fetcher?: typeof fetch;
  breaker?: CircuitBreaker;
  cache?: ReplyCache;
  now?: () => number;
};

const REFUSAL = "模型网关此刻不可用，我没有拿到可信的数据，先不编结论。";

async function callOnce(
  endpoint: GatewayEndpoint,
  request: GatewayRequest,
  timeoutMs: number,
  fetcher: typeof fetch,
): Promise<{ ok: true; reply: { text: string; toolCalls: GatewayToolCall[] }; ms: number } | { ok: false; error: string; timedOut: boolean; ms: number }> {
  const adapter = adapterFor(endpoint.baseUrl);
  const started = Date.now();
  const signal = typeof AbortSignal !== "undefined" && "timeout" in AbortSignal ? AbortSignal.timeout(timeoutMs) : undefined;
  try {
    const response = await fetcher(adapter.endpoint(endpoint.baseUrl), {
      method: "POST",
      headers: adapter.headers(endpoint.apiKey),
      body: JSON.stringify(
        adapter.payload({
          model: endpoint.model,
          messages: request.messages,
          tools: request.tools,
          toolChoice: request.toolChoice,
          maxTokens: request.maxTokens ?? 900,
        }),
      ),
      ...(signal ? { signal } : {}),
    });
    const raw = await response.text();
    if (!response.ok) return { ok: false, error: `${response.status} ${raw.slice(0, 160)}`, timedOut: false, ms: Date.now() - started };
    return { ok: true, reply: adapter.parse(JSON.parse(raw) as Any), ms: Date.now() - started };
  } catch (error) {
    const message = error instanceof Error ? error.message : "网关调用失败";
    const timedOut = /timeout|abort|AbortSignal/i.test(message);
    return { ok: false, error: timedOut ? `响应超过 ${timeoutMs}ms` : message, timedOut, ms: Date.now() - started };
  }
}

/** 主模型 → 备用模型 → 缓存兜底 → 认怂。每一跳都记进 attempts，轨迹里能复盘降级过程。 */
export async function complete(config: GatewayConfig, request: GatewayRequest): Promise<GatewayReply> {
  const timeoutMs = config.timeoutMs ?? 6000;
  const fetcher = config.fetcher ?? (globalThis.fetch as typeof fetch);
  const breaker = config.breaker ?? new CircuitBreaker();
  const cache = config.cache ?? new ReplyCache();
  const attempts: GatewayReply["attempts"] = [];
  const started = Date.now();
  const cacheKey = cache.key({ model: config.primary.model, messages: request.messages, tools: request.tools?.map((tool) => tool.function.name) });

  if (breaker.allow()) {
    const first = await callOnce(config.primary, request, timeoutMs, fetcher);
    if (first.ok) {
      breaker.record(true);
      if (request.cacheable !== false) cache.set(cacheKey, { ...first.reply, model: config.primary.model, at: new Date().toISOString() });
      return {
        text: first.reply.text,
        toolCalls: first.reply.toolCalls,
        model: config.primary.model,
        via: "primary",
        latencyMs: Date.now() - started,
        degraded: false,
        note: "",
        attempts: [{ model: config.primary.model, outcome: "ok", ms: first.ms }],
      };
    }
    breaker.record(false);
    attempts.push({ model: config.primary.model, outcome: first.timedOut ? `超时：${first.error}` : `失败：${first.error}`, ms: first.ms });
  } else {
    attempts.push({ model: config.primary.model, outcome: `熔断打开（${breaker.state()}），跳过主模型`, ms: 0 });
  }

  if (config.fallback?.baseUrl) {
    const second = await callOnce(config.fallback, request, timeoutMs, fetcher);
    if (second.ok) {
      attempts.push({ model: config.fallback.model, outcome: "ok（降级）", ms: second.ms });
      if (request.cacheable !== false) cache.set(cacheKey, { ...second.reply, model: config.fallback.model, at: new Date().toISOString() });
      return {
        text: second.reply.text,
        toolCalls: second.reply.toolCalls,
        model: config.fallback.model,
        via: "fallback",
        latencyMs: Date.now() - started,
        degraded: true,
        note: `主模型不可用，已切 ${config.fallback.model}`,
        attempts,
      };
    }
    attempts.push({ model: config.fallback.model, outcome: `失败：${second.error}`, ms: second.ms });
  }

  const cached = cache.get(cacheKey);
  if (cached) {
    attempts.push({ model: cached.model, outcome: "命中结果缓存", ms: 0 });
    return {
      text: cached.text,
      toolCalls: cached.toolCalls,
      model: cached.model,
      via: "cache",
      latencyMs: Date.now() - started,
      degraded: true,
      note: `模型不可用，返回 ${cached.at} 的同问结果`,
      attempts,
    };
  }

  attempts.push({ model: config.primary.model, outcome: "无兜底可用", ms: 0 });
  return {
    text: REFUSAL,
    toolCalls: [],
    model: config.primary.model,
    via: "refuse",
    latencyMs: Date.now() - started,
    degraded: true,
    note: "主模型与备用模型都不可用，且没有可复用的缓存结果",
    attempts,
  };
}

export function gatewaySummary(config: Required<Pick<GatewayConfig, "primary">> & { fallback?: GatewayEndpoint; timeoutMs: number }, breaker: CircuitBreaker, cache: ReplyCache) {
  return {
    adapter: adapterFor(config.primary.baseUrl).id,
    primary: config.primary.model,
    fallback: config.fallback?.model ?? "未配置",
    timeoutMs: config.timeoutMs,
    breaker: breaker.snapshot(),
    cache: { size: cache.size, hits: cache.hits, misses: cache.misses, ttlMs: 10 * 60_000 },
  };
}

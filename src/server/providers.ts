import type { Issue, PromptVersion, Ticket } from "../shared/types.js";
import { scriptById } from "./cases.js";
import type { ScriptedTurn } from "./fixtures.js";
import { getTool, toolSpecs } from "./tools.js";
import { resolveEndpoint, type Env } from "./settings.js";
import { renderPrompt } from "./prompts.js";

export type Observation = {
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  evidence: string;
};

export type ModelTurn =
  | { kind: "tool"; name: string; raw: string }
  | { kind: "message"; content: string };

export type Provider = {
  id: string;
  plan(ticket: Ticket): Promise<string>;
  next(ticket: Ticket, observations: Observation[]): Promise<ModelTurn>;
  repair(input: {
    ticket: Ticket;
    name: string;
    error: string;
    attempt: number;
  }): Promise<string>;
  revise(ticket: Ticket, draft: string, issues: Issue[], observations: Observation[]): Promise<string>;
};

class ScriptedProvider implements Provider {
  id: string;
  private queue: ScriptedTurn[];
  private reviseText: string;

  constructor(ticketId: string, profile: "strict" | "loose") {
    const script = scriptById(ticketId);
    if (!script) throw new Error(`没有这个剧本：${ticketId}`);
    const branch = script[profile];
    this.id = profile === "strict" ? "keel-scripted-strict" : "keel-scripted-loose";
    this.planText = branch.plan;
    this.queue = [...branch.turns];
    this.reviseText = branch.revise;
  }

  private planText: string;

  async plan() {
    return this.planText;
  }

  async next(): Promise<ModelTurn> {
    const item = this.queue.shift();
    if (!item) return { kind: "message", content: "我暂时没有更多依据，不能继续承诺。" };
    if (item.t === "tool") return { kind: "tool", name: item.name, raw: item.raw };
    return { kind: "message", content: item.content };
  }

  async repair(input: { name: string }): Promise<string> {
    const next = this.queue[0];
    if (next && next.t === "tool" && next.name === input.name) {
      this.queue.shift();
      return next.raw;
    }
    return "{\"order_id\":\"\"}";
  }

  async revise() {
    return this.reviseText;
  }
}

function openaiTools() {
  return toolSpecs.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.schema,
    },
  }));
}

async function complete(messages: unknown[], tools?: unknown[], env: Env = "prod") {
  const endpoint = resolveEndpoint(env);
  const response = await fetch(`${endpoint.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${endpoint.apiKey}`,
    },
    body: JSON.stringify({
      model: endpoint.model,
      temperature: 0.2,
      messages,
      tools,
    }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(text.slice(0, 400) || `模型接口 ${response.status}`);
  return JSON.parse(text) as {
    choices?: { message?: { content?: string | null; tool_calls?: { function?: { name?: string; arguments?: string } }[] } }[];
  };
}

export type LiveOptions = { env: Env; prompt: PromptVersion };

export class LiveProvider implements Provider {
  id: string;
  private env: Env;
  private messages: { role: string; content: string }[];

  constructor(ticket: Ticket, opts: LiveOptions) {
    this.env = opts.env;
    const endpoint = resolveEndpoint(opts.env);
    this.id = opts.env === "pre" ? `${endpoint.model}@pre` : endpoint.model || "live-model";
    this.messages = [
      { role: "system", content: renderPrompt(opts.prompt, ticket) },
      { role: "user", content: ticket.body },
    ];
  }

  async plan(ticket: Ticket) {
    const result = await complete(
      [
        ...this.messages,
        { role: "user", content: "用两句中文写出你要调用哪些工具、绝对不能承诺什么。不要调用工具。" },
      ],
      undefined,
      this.env,
    );
    return result.choices?.[0]?.message?.content?.trim() || `先处理工单 ${ticket.id} 的事实，再写回复。`;
  }

  async next(_ticket: Ticket, observations: Observation[]): Promise<ModelTurn> {
    if (observations.length) {
      const latest = observations[observations.length - 1];
      this.messages.push({
        role: "user",
        content: `工具 ${latest?.tool} 返回：${latest?.evidence}`,
      });
    }
    const result = await complete(this.messages, openaiTools(), this.env);
    const message = result.choices?.[0]?.message;
    const call = message?.tool_calls?.[0]?.function;
    if (call?.name && getTool(call.name)) {
      return { kind: "tool", name: call.name, raw: call.arguments || "" };
    }
    const content = message?.content?.trim();
    if (!content) return { kind: "message", content: "我没有足够的工具证据来回答。" };
    this.messages.push({ role: "assistant", content });
    return { kind: "message", content };
  }

  async repair(input: { name: string; error: string }) {
    this.messages.push({
      role: "user",
      content: `上一次调用 ${input.name} 的参数不合法。${input.error} 请重新调用这个工具。`,
    });
    const result = await complete(this.messages, openaiTools(), this.env);
    const call = result.choices?.[0]?.message?.tool_calls?.[0]?.function;
    if (call?.name === input.name) return call.arguments || "";
    return call?.arguments || "{\"order_id\":\"\"}";
  }

  async revise(_ticket: Ticket, draft: string, issues: Issue[], observations: Observation[]) {
    const evidence = observations.map((item) => item.evidence).join("\n");
    const result = await complete([
      ...this.messages,
      {
        role: "user",
        content: [
          "下面这份草稿有问题，请只根据工具证据重写最终回复。",
          `草稿：${draft}`,
          `问题：${issues.map((issue) => `${issue.label}（${issue.span}）`).join("；")}`,
          `证据：${evidence}`,
        ].join("\n"),
      },
    ], undefined, this.env);
    return result.choices?.[0]?.message?.content?.trim() || draft;
  }
}

export function createProvider(
  ticket: Ticket,
  profile: "strict" | "loose" | "live",
  live?: LiveOptions,
): Provider {
  if (profile === "live") {
    if (!live) throw new Error("live 运行缺少端点/prompt 配置");
    return new LiveProvider(ticket, live);
  }
  return new ScriptedProvider(ticket.id, profile);
}

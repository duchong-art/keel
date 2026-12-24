import type { OpenApiError, OpsOperationView, OpsSpecView, ToolSpec } from "../shared/types.js";

/**
 * 后端接口文档 → 大模型 Tools 的唯一转换层。
 * 契约只有一个来源（ops/openapi.json），Python 服务与 Keel 本地兜底都按它走，
 * 所以字段对齐问题只会在这里暴露一次，而不是散落在每个工具调用里。
 */

type Any = Record<string, unknown>;

export type ResolvedParam = {
  name: string;
  in: "query" | "path" | "header" | "cookie";
  required: boolean;
  description?: string;
  schema: Any;
  /** 由运行时注入（幂等键、鉴权票），不进模型可见的 Schema。 */
  inject?: string;
};

export type OpenApiOperation = {
  operationId: string;
  tool: string;
  title: string;
  summary: string;
  description: string;
  method: string;
  path: string;
  write: boolean;
  danger?: string;
  params: ResolvedParam[];
  body: Any | null;
  toolSchema: Any;
  defaults: Record<string, unknown>;
  errors: OpenApiError[];
  responses: string[];
};

export type OpenApiIndex = {
  title: string;
  version: string;
  operations: OpenApiOperation[];
  errors: OpenApiError[];
  problems: string[];
  byTool: Map<string, OpenApiOperation>;
  byId: Map<string, OpenApiOperation>;
};

const METHODS = ["get", "post", "put", "patch", "delete"];
const READ_METHODS = new Set(["get", "head", "options"]);

function snake(name: string) {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

function deref(node: unknown, doc: Any, depth = 0): unknown {
  if (depth > 8 || !node || typeof node !== "object") return node ?? {};
  const record = node as Any;
  const ref = record.$ref;
  if (typeof ref !== "string") return node;
  const parts = ref.replace(/^#\/?/, "").split("/");
  let cursor: unknown = doc;
  for (const part of parts) {
    if (!cursor || typeof cursor !== "object") return {};
    cursor = (cursor as Any)[part];
  }
  return deref(cursor, doc, depth + 1);
}

/** 递归清掉 $ref，让丢给模型的 Schema 是一个自包含的 JSON Schema。 */
function inline(node: unknown, doc: Any, depth = 0): Any {
  if (!node || typeof node !== "object" || Array.isArray(node)) return { items: node ?? {} } as Any;
  const record = node as Any;
  if (typeof record.$ref === "string") return inline(deref(record, doc, depth + 1), doc, depth + 1);
  const out: Any = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === "properties" && value && typeof value === "object") {
      const props: Any = {};
      for (const [name, schema] of Object.entries(value as Any)) props[name] = inline(schema, doc, depth + 1);
      out.properties = props;
    } else if (key === "items") {
      out.items = inline(value, doc, depth + 1);
    } else if (key === "allOf" || key === "oneOf" || key === "anyOf") {
      out[key] = (value as unknown[]).map((item) => inline(item, doc, depth + 1));
    } else {
      out[key] = value;
    }
  }
  return out;
}

function typeLabel(schema: Any): string {
  const base = typeof schema.type === "string" ? schema.type : schema.enum ? "enum" : "object";
  if (base === "array") return `${typeLabel((schema.items ?? {}) as Any)}[]`;
  if (Array.isArray(schema.enum)) return `${base}/${schema.enum.length}选1`;
  return base;
}

function normalizeError(raw: unknown): OpenApiError | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Any;
  const code = typeof item.code === "string" ? item.code : "";
  if (!code) return null;
  return {
    code,
    httpStatus: Number(item.httpStatus) || 0,
    meaning: String(item.meaning ?? ""),
    hint: String(item.hint ?? ""),
  };
}

/** 解析一份 OpenAPI 文档。宁可带着 problems 返回，也不要静默丢掉某个 operation。 */
export function indexSpec(raw: unknown): OpenApiIndex {
  const problems: string[] = [];
  const empty: OpenApiIndex = {
    title: "",
    version: "",
    operations: [],
    errors: [],
    problems: ["接口文档不是合法的 JSON 对象"],
    byTool: new Map(),
    byId: new Map(),
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return empty;
  const doc = raw as Any;
  const info = (doc.info ?? {}) as Any;
  const paths = doc.paths;
  if (!paths || typeof paths !== "object") {
    problems.push("缺少 paths 段");
    return { ...empty, title: String(info.title ?? ""), version: String(info.version ?? "") };
  }

  const catalog = new Map<string, OpenApiError>();
  for (const item of Array.isArray(doc["x-error-codes"]) ? doc["x-error-codes"] : []) {
    const error = normalizeError(item);
    if (error) catalog.set(error.code, error);
  }

  const operations: OpenApiOperation[] = [];
  for (const [path, holder] of Object.entries(paths as Any)) {
    if (!holder || typeof holder !== "object") continue;
    for (const method of METHODS) {
      const op = (holder as Any)[method];
      if (!op || typeof op !== "object") continue;
      const operationId = typeof (op as Any).operationId === "string" ? String((op as Any).operationId) : "";
      if (!operationId) {
        problems.push(`${method.toUpperCase()} ${path} 缺 operationId，已跳过`);
        continue;
      }
      if (catalog.size === 0) problems.push("根级 x-error-codes 为空，错误码映射只能靠 HTTP 状态码");

      const params: ResolvedParam[] = [];
      const declared = (op as Any).parameters;
      for (const item of Array.isArray(declared) ? declared : []) {
        const param = deref(item, doc) as Any;
        const name = typeof param.name === "string" ? param.name : "";
        const place = typeof param.in === "string" ? (param.in as ResolvedParam["in"]) : "query";
        if (!name) {
          problems.push(`${operationId}: 有参数没有 name`);
          continue;
        }
        params.push({
          name,
          in: place,
          required: Boolean(param.required),
          description: typeof param.description === "string" ? param.description : undefined,
          schema: inline((param.schema ?? {}) as Any, doc),
          inject: typeof param["x-keel-inject"] === "string" ? String(param["x-keel-inject"]) : undefined,
        });
      }

      const bodyHolder = ((op as Any).requestBody ? deref((op as Any).requestBody, doc) : null) as Any | null;
      const bodyJson = bodyHolder
        ? (((bodyHolder.content ?? {}) as Any)["application/json"] as Any | undefined)
        : undefined;
      const body = bodyJson?.schema ? (inline(bodyJson.schema, doc) as Any) : null;

      const properties: Any = {};
      const required: string[] = [];
      const defaults: Record<string, unknown> = {};
      for (const param of params) {
        if (param.inject) continue;
        if (param.in === "header" || param.in === "cookie") continue;
        const schema = { ...param.schema };
        if (schema.default !== undefined) {
          defaults[param.name] = schema.default;
          delete schema.default;
        }
        if (param.description && !schema.description) schema.description = param.description;
        properties[param.name] = schema;
        if (param.required) required.push(param.name);
      }
      if (body && body.type === "object") {
        for (const [name, schema] of Object.entries((body.properties ?? {}) as Any)) {
          properties[name] = schema;
        }
        for (const name of Array.isArray(body.required) ? (body.required as string[]) : []) {
          if (!required.includes(name)) required.push(name);
        }
        for (const [name, schema] of Object.entries((body.properties ?? {}) as Any)) {
          const dflt = (schema as Any).default;
          if (dflt !== undefined && defaults[name] === undefined) defaults[name] = dflt;
        }
      }

      const write = !READ_METHODS.has(method) || (op as Any)["x-keel-write"] === true;
      const summary = String((op as Any).summary ?? "");
      const description = String((op as Any).description ?? "");
      const codes = Array.isArray((op as Any)["x-error-codes"]) ? ((op as Any)["x-error-codes"] as string[]) : [];
      if (!codes.length) problems.push(`${operationId}: 没有声明 x-error-codes，接口异常时给不出修复口径`);

      operations.push({
        operationId,
        tool: snake(operationId),
        title: String((op as Any)["x-keel-title"] ?? summary ?? operationId),
        summary,
        description,
        method: method.toUpperCase(),
        path,
        write,
        danger: typeof (op as Any)["x-keel-danger"] === "string" ? String((op as Any)["x-keel-danger"]) : undefined,
        params,
        body,
        toolSchema: {
          type: "object",
          // 没有请求体的 GET 也要收紧：模型自作聪明塞进来的字段（比如自己编的幂等键）必须被拒掉。
          additionalProperties: body ? body.additionalProperties === true : false,
          required,
          properties,
        },
        defaults,
        errors: codes.map((code) => catalog.get(code)).filter((item): item is OpenApiError => Boolean(item)),
        responses: Object.keys(((op as Any).responses ?? {}) as Any),
      });
    }
  }

  const seen = new Set<string>();
  for (const op of operations) {
    if (seen.has(op.tool)) problems.push(`operationId 转成的工具名撞车：${op.tool}`);
    seen.add(op.tool);
  }
  if (!operations.length) problems.push("接口文档里一个 operation 都没解析出来");

  return {
    title: String(info.title ?? ""),
    version: String(info.version ?? ""),
    operations,
    errors: [...catalog.values()],
    problems,
    byTool: new Map(operations.map((op) => [op.tool, op])),
    byId: new Map(operations.map((op) => [op.operationId, op])),
  };
}

/** 只挑 Skill 声明过的 operation：模型每轮只看见用得上的工具，不是全量接口。 */
export function toolsFromIndex(index: OpenApiIndex, only?: string[]): ToolSpec[] {
  const wanted = only && only.length ? new Set(only) : null;
  return index.operations
    .filter((op) => !wanted || wanted.has(op.operationId))
    .map((op) => ({
      name: op.tool,
      title: op.title,
      description: [op.summary, op.description].filter(Boolean).join(" "),
      write: op.write,
      schema: op.toolSchema,
      source: "openapi" as const,
      operationId: op.operationId,
      method: op.method,
      path: op.path,
      errors: op.errors,
      injected: op.params.filter((param) => param.inject).map((param) => param.name),
      danger: op.danger,
    }));
}

export function openAiTools(tools: ToolSpec[]) {
  return tools.map((tool) => ({
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.schema },
  }));
}

export function specView(index: OpenApiIndex): OpsSpecView {
  const operations: OpsOperationView[] = index.operations.map((op) => ({
    operationId: op.operationId,
    tool: op.tool,
    title: op.title,
    summary: op.summary,
    method: op.method,
    path: op.path,
    write: op.write,
    danger: op.danger,
    params: op.params.map((param) => ({
      name: param.name,
      in: param.in,
      required: param.required,
      type: typeLabel(param.schema),
      description: param.description,
    })),
    injected: op.params.filter((param) => param.inject).map((param) => `${param.name}:${param.inject}`),
    errors: op.errors.map((error) => error.code),
    responses: op.responses,
  }));
  return {
    title: index.title,
    version: index.version,
    operations,
    tools: toolsFromIndex(index),
    errors: index.errors,
    problems: index.problems,
  };
}

export function typeOf(schema: Any): string {
  return typeLabel(schema);
}

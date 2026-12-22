import Ajv, { type ValidateFunction } from "ajv";

const ajv = new Ajv({ allErrors: true, strict: false });
const cache = new Map<string, ValidateFunction>();

export type Validation =
  | {
      ok: true;
      data: Record<string, unknown>;
      stripped: boolean;
      stage: "ok";
    }
  | {
      ok: false;
      stage: "parse" | "schema";
      error: string;
      stripped: boolean;
      json: string;
    };

export function extractJson(raw: string): { json: string; stripped: boolean } {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) return { json: fenced[1].trim(), stripped: true };
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start >= 0 && end > start) {
    const json = raw.slice(start, end + 1);
    return { json, stripped: json.trim() !== raw.trim() };
  }
  return { json: raw.trim(), stripped: false };
}

function validator(schema: Record<string, unknown>): ValidateFunction {
  const key = JSON.stringify(schema);
  let fn = cache.get(key);
  if (!fn) {
    fn = ajv.compile(schema);
    cache.set(key, fn);
  }
  return fn;
}

export function parseAndValidate(raw: string, schema: Record<string, unknown>): Validation {
  const { json, stripped } = extractJson(raw);
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch (error) {
    const message = error instanceof Error ? error.message : "JSON 解析失败";
    return { ok: false, stage: "parse", error: message, stripped, json };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { ok: false, stage: "schema", error: "参数必须是 JSON 对象", stripped, json };
  }
  const validate = validator(schema);
  if (!validate(data)) {
    return {
      ok: false,
      stage: "schema",
      error: ajv.errorsText(validate.errors, { separator: "；" }),
      stripped,
      json,
    };
  }
  return { ok: true, data: data as Record<string, unknown>, stripped, stage: "ok" };
}

export function validationFeedback(result: Extract<Validation, { ok: false }>): string {
  const peeled = result.stripped ? "已剥掉 Markdown 围栏。" : "没有围栏可剥。";
  const stage = result.stage === "parse" ? "JSON.parse 失败" : "Schema 校验失败";
  return `${peeled}${stage}：${result.error}。请只返回一个合法 JSON 对象，不要加解释。`;
}

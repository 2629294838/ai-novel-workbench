import { isMap, isScalar, parseDocument, visit } from "yaml";
import { z } from "zod";

const locked = new Set([
  "model", "models", "messages", "prompt", "input", "stream", "max_tokens", "max_completion_tokens",
  "max_output_tokens", "n", "best_of", "api_key", "apikey", "authorization", "headers", "extra_headers",
  "base_url", "api_base", "extra_body", "__proto__", "constructor", "prototype",
]);
const fieldName = /^[a-zA-Z_][a-zA-Z0-9_.-]{0,127}$/;
const headerBlock = /^(?:authorization|proxy-.*|cookie2?|set-cookie|content-.*|accept-encoding|host|connection|upgrade|expect|transfer-encoding|trailer|te|keep-alive|forwarded|x-forwarded-.*|x-real-ip|x-local-session|x-workbench|x-api-key|api-key|origin|sec-.*)$/i;

// 仅接受普通 YAML 数据。拒绝重复键、引用与自定义类型，错误不包含原始文本。
function readYaml(raw: string, headers = false): unknown {
  if (raw.length > 8192) throw new Error("参数过长，请控制在 8192 字符以内。");
  try {
    const doc = parseDocument(raw, { schema: headers ? "failsafe" : "core", prettyErrors: false, strict: true });
    if (doc.errors.length || doc.warnings.length) throw new Error();
    visit(doc, (_, node, path) => {
      if (path.length > 24 || (node && typeof node === "object" && "tag" in node && node.tag)) throw new Error();
      if (isMap(node) && node.items.some(({ key }) =>
        !isScalar(key) || typeof key.value !== "string" || ["__proto__", "constructor", "prototype", "<<"].includes(key.value)))
        throw new Error();
    });
    return doc.toJS({ maxAliasCount: 0 });
  } catch { throw new Error("YAML 格式有误。请检查缩进、冒号后的空格与重复字段，不支持引用或标签。"); }
}

const integer = z.int().nonnegative().max(1_000_000_000);
const bodySchema = z.object({
  enable_thinking: z.boolean().optional(),
  thinking: z.object({ type: z.string(), budget_tokens: integer.optional() }).catchall(z.json()).optional(),
  seed: z.int().optional(), top_p: z.number().min(0).max(1).optional(), top_k: integer.optional(),
  repetition_penalty: z.number().positive().optional(),
  frequency_penalty: z.number().min(-2).max(2).optional(),
  presence_penalty: z.number().min(-2).max(2).optional(),
  stream_options: z.object({ include_usage: z.boolean().optional() }).catchall(z.json()).optional(),
}).catchall(z.json());

function checkField(key: string) {
  if (!fieldName.test(key)) throw new Error("参数名应使用英文字母、数字、下划线、点或短横线。");
  if (locked.has(key.toLowerCase())) throw new Error("不允许修改模型、消息、流式开关、输出上限或连接凭据等保留字段。");
}

export function extraFields(raw?: string): Record<string, unknown> {
  if (!raw?.trim()) return {};
  const result = bodySchema.safeParse(readYaml(raw));
  if (!result.success) throw new Error("请填写 YAML 对象，并检查参数类型与取值范围。");
  for (const key of Object.keys(result.data)) {
    checkField(key);
    if (key === "temperature" || key === "reasoning_effort") throw new Error("温度和推理强度请在专用字段中设置。");
  }
  return result.data;
}

export function excludedFields(raw?: string): string[] {
  if (!raw?.trim()) return [];
  const result = z.array(z.string()).max(100).safeParse(readYaml(raw));
  if (!result.success) throw new Error("请填写参数名数组，每行以短横线和空格开头。");
  result.data.forEach(checkField);
  return [...new Set(result.data)];
}

export function requestHeaders(raw?: string): Record<string, string> {
  if (!raw?.trim()) return {};
  const result = z.record(z.string(), z.string()).safeParse(readYaml(raw, true));
  if (!result.success || Object.keys(result.data).length > 32) throw new Error("请填写 YAML 键值对，最多 32 个请求头。");
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(result.data)) {
    const name = key.toLowerCase();
    if (!/^[a-z][a-z0-9_-]{0,79}$/.test(name) || headerBlock.test(name) || Object.hasOwn(headers, name))
      throw new Error("请求头名称重复、格式有误，或涉及认证、路由及传输控制。");
    if (!/^[\x20-\x7e]{1,2048}$/.test(value) || !value.trim())
      throw new Error("请求头值只能包含单行可打印的英文字符、数字和符号。");
    headers[name] = value.trim();
  }
  return headers;
}

export function parameterError(parse: (raw: string) => unknown, raw: string) {
  try { parse(raw); return ""; }
  catch (e) { return e instanceof Error ? e.message : "格式有误"; }
}

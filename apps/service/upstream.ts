import type { LegacyProvider as AIProviderConfig, ChatMessage } from "../../src/features/ai/aiTypes.ts";
import { AIError, AICompletionError, AIStreamError, assertMessagesFitContextWindow } from "../../src/features/ai/aiClient.ts";
import { excludedFields, extraFields, requestHeaders } from "../../src/shared/relay.ts";
export { AIError, AICompletionError, AIStreamError };

/** 正文生成可能持续数分钟，不能用连接测试的短超时。 */
const DEFAULT_REQUEST_TIMEOUT_MS = 15 * 60 * 1000;
/** 流式请求超过该时间没有任何数据才判定连接卡死。 */
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
/** 连接测试只验证握手，保持短超时。 */
export const CONNECTION_TEST_TIMEOUT_MS = 60 * 1000;

export type AIStreamResult = {
  text: string;
  finishReason?: string;
  sawDone: boolean;
  usage?: Record<string, number>;
};

export type AICompletionResult = {
  text: string;
  finishReason?: string;
  usage?: Record<string, number>;
};

type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null;
}

function getChatCompletionsUrl(config: AIProviderConfig): string {
  const baseUrl = config.baseUrl.trim().replace(/\/+$/, "");
  if (!baseUrl) throw new AIError("Base URL 不能为空。");
  return `${baseUrl}/chat/completions`;
}

function tokenLimitKey(config: AIProviderConfig): string {
  return config.tokenLimitParam === "max_completion_tokens"
    ? "max_completion_tokens"
    : "max_tokens";
}

export function upstreamHeaders(config: { apiKey: string; extraHeaders?: string }) {
  return { ...requestHeaders(config.extraHeaders), Authorization: `Bearer ${config.apiKey.trim()}` };
}

function parseExtraBody(raw?: string): RecordValue {
  try { return extraFields(raw); }
  catch { throw new AIError("高级请求参数 extraBody 无效。", undefined, { code: "invalid" }); }
}

/**
 * 组装请求体。厂商扩展参数在前，核心字段在后，因此 extraBody
 * 可以附加 thinking/enable_thinking 等字段，但不能覆盖 model/messages/输出上限。
 */
function buildRequestBody(
  config: AIProviderConfig,
  messages: ChatMessage[],
  options: { temperature?: number; maxTokens?: number; stream?: boolean } = {}
): RecordValue {
  const body: RecordValue = {
    ...parseExtraBody(config.extraBody),
    model: config.model.trim(),
    messages,
  };
  if (!config.omitTemperature) {
    body.temperature = options.temperature ?? config.temperature;
  }
  const maxTokens = options.maxTokens ?? config.maxTokens;
  if (maxTokens !== undefined) {
    body[tokenLimitKey(config)] = maxTokens;
  }
  const reasoningEffort = config.reasoningEffort?.trim();
  if (reasoningEffort) body.reasoning_effort = reasoningEffort;
  if (options.stream) body.stream = true;
  else delete body.stream_options;
  // 排除项最后应用，兼容只接受特定采样字段的中转站。
  for (const key of excludedFields(config.excludeBody)) delete body[key];
  return body;
}

function transportError(error: unknown): AIError | undefined {
  if (error instanceof Error && error.name === "AbortError") {
    return new AIError("请求超时，请检查网络连接或稍后重试。", undefined, {
      code: "timeout",
    });
  }

  // 上游连接失败时不向工作台透传底层错误。
  if (error instanceof TypeError) {
    return new AIError(
      "无法连接到 AI 服务，请检查地址和网络。",
      undefined,
      { code: "network" }
    );
  }

  return undefined;
}

function createRequestSignal(
  externalSignal?: AbortSignal,
  options: { totalTimeoutMs?: number; idleTimeoutMs?: number } = {}
): {
  signal: AbortSignal;
  wasCancelledByUser: () => boolean;
  timedOut: () => AIError | undefined;
  touch: () => void;
  cleanup: () => void;
} {
  const controller = new AbortController();
  let idle = false;
  let cancelledByUser = false;
  const abortFromUser = () => {
    cancelledByUser = true;
    controller.abort();
  };
  if (externalSignal) {
    if (externalSignal.aborted) abortFromUser();
    else externalSignal.addEventListener("abort", abortFromUser, { once: true });
  }
  const totalTimeout = setTimeout(
    () => controller.abort(),
    Math.max(1, options.totalTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS)
  );
  let idleTimeout: ReturnType<typeof setTimeout> | undefined;
  // 只有流式请求需要空闲超时；非流式请求在拿到响应前本来就收不到数据。
  const touch = () => {
    if (options.idleTimeoutMs === undefined) return;
    if (idleTimeout) clearTimeout(idleTimeout);
    idleTimeout = setTimeout(
      () => { idle = true; controller.abort(); },
      Math.max(1, options.idleTimeoutMs)
    );
  };
  touch();
  return {
    signal: controller.signal,
    wasCancelledByUser: () => cancelledByUser,
    timedOut: () => controller.signal.aborted
      ? new AIError("上游超时", undefined, { code: idle ? "idle_timeout" : "timeout" }) : undefined,
    touch,
    cleanup: () => {
      clearTimeout(totalTimeout);
      if (idleTimeout) clearTimeout(idleTimeout);
      externalSignal?.removeEventListener("abort", abortFromUser);
    },
  };
}

async function readErrorPayload(response: Response): Promise<{
  message?: string;
  code?: string;
  retryAfter?: number;
}> {
  let payload: unknown;
  try {
    const text = await response.text();
    if (text.trim()) payload = JSON.parse(text) as unknown;
  } catch {
    // Some gateways return an HTML/plain-text error page. The status is still
    // useful, so keep going without treating parsing as a second failure.
  }

  const root = isRecord(payload) ? payload : undefined;
  const nestedError = root && isRecord(root.error) ? root.error : undefined;
  const messageValue = nestedError?.message ?? root?.message;
  const codeValue = nestedError?.code ?? root?.code ?? nestedError?.type;
  const message = typeof messageValue === "string" ? messageValue.trim() : undefined;
  const code = typeof codeValue === "string" ? codeValue.trim() : undefined;
  const retryAfterHeader = response.headers.get("retry-after");
  const retryAfter = retryAfterHeader ? (/^\d+$/.test(retryAfterHeader)
    ? Number(retryAfterHeader) : Math.max(0, Math.ceil((Date.parse(retryAfterHeader) - Date.now()) / 1000))) : undefined;

  return {
    message: message || undefined,
    code: code || undefined,
    retryAfter: Number.isFinite(retryAfter) ? retryAfter : undefined,
  };
}

async function responseError(response: Response): Promise<AIError> {
  const details = await readErrorPayload(response);
  const suffix = details.message ? `：${details.message}` : "";

  if (response.status === 401 || response.status === 403) {
    return new AIError(
      `API Key 或接口权限无效（HTTP ${response.status}）${suffix}`,
      response.status,
      details
    );
  }
  if (response.status === 429) {
    const retryHint = details.retryAfter
      ? `，请约 ${details.retryAfter} 秒后重试`
      : "，请稍后重试";
    return new AIError(
      `AI 服务限流（HTTP 429）${suffix}${retryHint}`,
      response.status,
      details
    );
  }

  return new AIError(
    `AI 请求失败（HTTP ${response.status}）${suffix}`,
    response.status,
    details
  );
}

function usageFields(raw: unknown): Record<string, number> | undefined {
  if (!isRecord(raw)) return;
  const result: Record<string, number> = {};
  const details = raw.prompt_tokens_details;
  const cached = (isRecord(details) ? details.cached_tokens : undefined) ?? raw.cached_tokens ?? raw.prompt_cache_hit_tokens;
  for (const [key, value] of Object.entries({ ...raw, cached_tokens: cached })) {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1e9) result[key] = value;
  }
  return result;
}

function completionPayload(payload: unknown): AICompletionResult | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.choices)) return undefined;
  const firstChoice = payload.choices[0];
  if (!isRecord(firstChoice) || !isRecord(firstChoice.message)) return undefined;
  const content = firstChoice.message.content;
  if (typeof content !== "string") return undefined;
  const finishReason =
    typeof firstChoice.finish_reason === "string" ? firstChoice.finish_reason : undefined;
  const usage = usageFields(payload.usage);
  return { text: content, finishReason, usage };
}

export async function createChatCompletionDetailed(
  config: AIProviderConfig,
  messages: ChatMessage[],
  options?: {
    temperature?: number;
    maxTokens?: number;
    signal?: AbortSignal;
    timeoutMs?: number;
    onUsage?: (usage: Record<string, number>) => void;
  }
): Promise<AICompletionResult> {
  const maxTokens = options?.maxTokens ?? config.maxTokens;
  assertMessagesFitContextWindow(config, messages, maxTokens);
  const request = createRequestSignal(options?.signal, {
    totalTimeoutMs: options?.timeoutMs ?? config.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
  });

  try {
    const response = await fetch(getChatCompletionsUrl(config), {
      method: "POST",
      redirect: "error",
      headers: {
        ...upstreamHeaders(config),
        "Content-Type": "application/json",
      },
      signal: request.signal,
      body: JSON.stringify(
        buildRequestBody(config, messages, {
          temperature: options?.temperature,
          maxTokens,
        })
      ),
    });

    if (!response.ok) {
      throw await responseError(response);
    }

    const data: unknown = await response.json().catch(() => {
      throw new AIError("响应不是 JSON", undefined, { code: "invalid_response" });
    });
    const result = completionPayload(data);
    if (result === undefined) {
      throw new AIError(
        "AI 服务返回成功，但响应中没有 choices[0].message.content；请确认该接口兼容 OpenAI Chat Completions 格式。",
        response.status,
        { code: "invalid_response" }
      );
    }
    if (result.usage) options?.onUsage?.(result.usage);
    if (result.finishReason === "length") {
      throw new AICompletionError("模型输出达到长度上限，内容已截断。", result.text, result.finishReason);
    }
    if (result.finishReason === "content_filter") {
      throw new AICompletionError("模型因内容过滤停止输出。", result.text, result.finishReason);
    }
    if (result.finishReason !== "stop") throw new AICompletionError("缺少完成标志", result.text, "interrupted");
    return result;
  } catch (error) {
    if (request.wasCancelledByUser()) {
      throw new DOMException("请求已取消", "AbortError");
    }
    const normalized = request.timedOut() ?? transportError(error);
    if (normalized) throw normalized;
    throw error;
  } finally {
    request.cleanup();
  }
}

export async function createChatCompletion(
  config: AIProviderConfig,
  messages: ChatMessage[],
  options?: {
    temperature?: number;
    maxTokens?: number;
    signal?: AbortSignal;
    timeoutMs?: number;
    onUsage?: (usage: Record<string, number>) => void;
  }
): Promise<string> {
  const result = await createChatCompletionDetailed(config, messages, options);
  return result.text;
}

export async function streamChatCompletion(
  config: AIProviderConfig,
  messages: ChatMessage[],
  options?: {
    temperature?: number;
    maxTokens?: number;
    signal?: AbortSignal;
    timeoutMs?: number;
    onUsage?: (usage: Record<string, number>) => void;
    onChunk?: (chunk: string) => void;
  }
): Promise<string> {
  const result = await streamChatCompletionDetailed(config, messages, options);
  return result.text;
}

export async function streamChatCompletionDetailed(
  config: AIProviderConfig,
  messages: ChatMessage[],
  options?: {
    temperature?: number;
    maxTokens?: number;
    signal?: AbortSignal;
    timeoutMs?: number;
    onUsage?: (usage: Record<string, number>) => void;
    onChunk?: (chunk: string) => void;
  }
): Promise<AIStreamResult> {
  const maxTokens = options?.maxTokens ?? config.maxTokens;
  assertMessagesFitContextWindow(config, messages, maxTokens);
  const request = createRequestSignal(options?.signal, {
    totalTimeoutMs: options?.timeoutMs ?? config.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    // 流式请求只要还在持续收到数据（包括 reasoning_content），就重置空闲计时。
    idleTimeoutMs: config.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
  });
  let response: Response;
  try {
    response = await fetch(getChatCompletionsUrl(config), {
      method: "POST",
      redirect: "error",
      headers: {
        ...upstreamHeaders(config),
        "Content-Type": "application/json",
      },
      signal: request.signal,
      body: JSON.stringify(
        buildRequestBody(config, messages, {
          temperature: options?.temperature,
          maxTokens,
          stream: true,
        })
      ),
    });
  } catch (error) {
    request.cleanup();
    if (request.wasCancelledByUser()) {
      throw new DOMException("请求已取消", "AbortError");
    }
    const normalized = request.timedOut() ?? transportError(error);
    if (normalized) throw normalized;
    throw error;
  }

  if (!response.ok) {
    try { throw await responseError(response); }
    finally { request.cleanup(); }
  }
  if (!response.body) {
    request.cleanup();
    throw new AIError(
      "AI 服务返回成功，但没有可读取的流式响应；请关闭流式输出，或检查中转站是否支持 SSE。",
      response.status,
      { code: "missing_stream_body" }
    );
  }

  const reader = response.body.getReader();
  // Some relay transports keep a read pending even after the fetch signal fires.
  const cancelRead = () => { void reader.cancel().catch(() => {}); };
  request.signal.addEventListener("abort", cancelRead, { once: true });
  const decoder = new TextDecoder();
  let buffer = "";
  let fullText = "";
  let finishReason: string | undefined;
  let sawDone = false;
  let usage: Record<string, number> | undefined;

  const processLine = (line: string) => {
    const trimmed = line.trim();
    if (sawDone || !trimmed.startsWith("data:")) return;
    // 思考阶段通常只返回 reasoning_content，同样算连接仍然活跃。
    request.touch();

    const payload = trimmed.slice(5).trim();
    if (payload === "[DONE]") {
      sawDone = true;
      return;
    }

    try {
      const parsed = JSON.parse(payload);
      if (parsed.error?.message) {
        throw new AIStreamError(parsed.error.message, fullText);
      }
      const choice = parsed.choices?.[0];
      const chunk = choice?.delta?.content ?? "";
      if (typeof chunk !== "string") throw new AIStreamError("无效的文字增量", fullText, "invalid_response");
      if (chunk) {
        fullText += chunk;
        options?.onChunk?.(chunk);
      }
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      if (parsed.usage) { usage = usageFields(parsed.usage); if (usage) options?.onUsage?.(usage); }
    } catch (error) {
      if (error instanceof AIStreamError || error instanceof AIError) throw error;
      throw new AIStreamError("无效的流式事件", fullText, "invalid_response");
    }
  };

  try {
    while (true) {
      request.signal.throwIfAborted();
      const { value, done } = await reader.read();
      request.signal.throwIfAborted();
      if (done) {
        buffer += decoder.decode();
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > 2_097_152) throw new AIError("事件过大", undefined, { code: "too_large" });
      request.touch();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) processLine(line);
      if (sawDone) {
        await reader.cancel();
        break;
      }
    }

    if (buffer.trim()) processLine(buffer);

    if (finishReason === "length") {
      throw new AIStreamError("模型输出达到长度上限，内容已截断。", fullText, finishReason);
    }
    if (finishReason === "content_filter") {
      throw new AIStreamError("模型因内容过滤停止输出。", fullText, finishReason);
    }
    if ((finishReason && finishReason !== "stop") || (!sawDone && !finishReason)) {
      throw new AIStreamError("生成连接意外中断，已保留部分输出。", fullText);
    }

    return { text: fullText, finishReason, sawDone, usage };
  } catch (error) {
    if (request.wasCancelledByUser()) {
      throw new DOMException("请求已取消", "AbortError");
    }
    const normalized = request.timedOut() ?? transportError(error);
    if (normalized) throw normalized;
    throw error;
  } finally {
    request.signal.removeEventListener("abort", cancelRead);
    request.cleanup();
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

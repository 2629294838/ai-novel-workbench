import type { Kind, Profile } from "../../shared/gateway.ts";

export type AIProviderConfig = Profile & { overrides?: Partial<Record<Kind, Profile>> };
export type LegacyProvider = {
  idleTimeoutMs?: number;
  id: string;
  version: number;
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens?: number;
  contextWindow?: number;
  supportsStreaming?: boolean;
  /**
   * 顶层 reasoning_effort。不同厂商可选值不同（low/medium/high/max/xhigh），
   * 留空则不发送，交由服务端默认值决定。
   */
  reasoningEffort?: string;
  /**
   * 追加到 /chat/completions 请求体的 YAML 或 JSON 对象，用于厂商扩展参数
   * （例如 thinking、enable_thinking、seed）。不会覆盖 model/messages 等核心字段。
   */
  extraBody?: string;
  excludeBody?: string;
  extraHeaders?: string;
  /** 推理模型的输出上限字段名；OpenAI 新模型需要 max_completion_tokens。 */
  tokenLimitParam?: "max_tokens" | "max_completion_tokens";
  /** Claude 5.x 等模型只接受默认采样参数时，可完全省略 temperature。 */
  omitTemperature?: boolean;
  /** 单次请求总超时（毫秒）。正文生成默认 15 分钟；连接测试固定 60 秒。 */
  timeoutMs?: number;
};

export type GenerationRun = {
  id: string;
  version: number;
  projectId: string;
  kind:
    | "retrieval_plan"
    | "context_pack"
    | "chapter_generation"
    | "chapter_summary"
    | "volume_summary"
    | "volume_planning"
    | "consistency_review";
  input: unknown;
  output: string;
  model: string;
  createdAt: string;
};

export type ChatMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

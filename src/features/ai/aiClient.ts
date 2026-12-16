import { inputTokens } from "../../shared/gateway.ts";
import type { ChatMessage } from "./aiTypes.ts";

export class AIError extends Error {
  status?: number;
  code?: string;
  retryAfter?: number;

  constructor(
    message: string,
    status?: number,
    details?: { code?: string; retryAfter?: number }
  ) {
    super(message);
    this.name = "AIError";
    this.status = status;
    this.code = details?.code;
    this.retryAfter = details?.retryAfter;
  }
}

export class AIStreamError extends AIError {
  partialText: string;
  finishReason?: string;

  constructor(message: string, partialText: string, finishReason?: string) {
    super(message);
    this.name = "AIStreamError";
    this.partialText = partialText;
    this.finishReason = finishReason;
  }
}

export class AICompletionError extends AIError {
  partialText: string;
  finishReason?: string;

  constructor(message: string, partialText: string, finishReason?: string) {
    super(message, undefined, { code: finishReason });
    this.partialText = partialText;
    this.finishReason = finishReason;
  }
}

/** 在真正发出请求之前执行的最后一道上下文预算检查。 */
export function assertMessagesFitContextWindow(
  config: { contextWindow?: number; maxTokens?: number },
  messages: ChatMessage[],
  maxTokens = config.maxTokens ?? 0
): number {
  const estimatedInputTokens = inputTokens(messages);
  if (
    config.contextWindow !== undefined &&
    estimatedInputTokens + maxTokens > config.contextWindow
  ) {
    throw new AIError(
      `请求上下文预计 ${estimatedInputTokens} Token，连同预留输出 ${maxTokens} Token 已超过模型窗口 ${config.contextWindow} Token。请精简资料或降低输出长度。`,
      undefined,
      { code: "context_overflow" }
    );
  }
  return estimatedInputTokens;
}


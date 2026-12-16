import test from "node:test";
import assert from "node:assert/strict";
import {
  RetrievalPlanSchema,
  VolumePlanningDraftSchema,
} from "../src/features/ai/aiSchemas.ts";
import {
  AIStreamError,
  AICompletionError,
  AIError,
  createChatCompletion,
  streamChatCompletionDetailed,
} from "../apps/service/upstream.ts";
import {
  calculateContextTokenBudget,
  extractKeywords,
  selectRecentMemoryIds,
} from "../src/features/workbench/contextPolicy.ts";
import { countWords, hashText } from "../src/lib/contentHash.ts";
import { selectFactsBeforeChapter } from "../src/features/storyControl/storyTypes.ts";

const config = {
  id: "test",
  version: 1,
  name: "test",
  baseUrl: "https://example.invalid/v1",
  apiKey: "secret",
  model: "test-model",
  temperature: 0.5,
};

function sseResponse(...chunks: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } }
  );
}

test("中文标点会被正确切分为关键词", () => {
  assert.deepEqual(extractKeywords("张三，王五 进城。寻找玉佩"), [
    "张三",
    "王五",
    "进城",
    "寻找玉佩",
  ]);
});

test("上下文预算预留输出和提示词空间，并且不会成为软上限", () => {
  assert.equal(calculateContextTokenBudget(1000, 250, 100), 550);
  assert.equal(calculateContextTokenBudget(100, 100, 50), 0);
});

test("章节记忆只选择当前卷最近三章", () => {
  const ids = selectRecentMemoryIds(
    [1, 2, 3, 4, 5].map((number) => ({
      volumeId: number === 5 ? "other" : "volume-a",
      volumeNumber: number,
      memoryDocumentId: `memory-${number}`,
    })),
    "volume-a"
  );
  assert.deepEqual([...ids], ["memory-4", "memory-3", "memory-2"]);
});

test("重写早章时不会把未来章节记忆作为既有事实", () => {
  const ids = selectRecentMemoryIds(
    [1, 2, 3, 4, 5].map((number) => ({
      volumeId: "volume-a",
      volumeNumber: number,
      memoryDocumentId: `memory-${number}`,
    })),
    "volume-a",
    3,
    3
  );
  assert.deepEqual([...ids], ["memory-2", "memory-1"]);
});

test("事实账本只注入目标章节之前的已确认事实", () => {
  const base = {
    id: "fact",
    version: 1,
    revision: 1,
    contentHash: "hash",
    projectId: "project",
    kind: "event" as const,
    subject: "主角",
    predicate: "获得",
    value: "信物",
    knownBy: [],
    sourceContentHash: undefined,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const facts = [
    { ...base, id: "earlier", status: "confirmed" as const, effectiveVolumeNumber: 1, effectiveChapterNumber: 2 },
    { ...base, id: "same", status: "confirmed" as const, effectiveVolumeNumber: 1, effectiveChapterNumber: 3 },
    { ...base, id: "future", status: "confirmed" as const, effectiveVolumeNumber: 2, effectiveChapterNumber: 1 },
    { ...base, id: "proposal", status: "proposed" as const, effectiveVolumeNumber: 1, effectiveChapterNumber: 1 },
  ];
  assert.deepEqual(
    selectFactsBeforeChapter(facts, 1, 3).map((fact) => fact.id),
    ["earlier"]
  );
});

test("检索计划拒绝字段类型错误的 AI JSON", () => {
  assert.equal(
    RetrievalPlanSchema.safeParse({ keywords: "不是数组" }).success,
    false
  );
  assert.equal(
    RetrievalPlanSchema.safeParse({
      neededTypes: ["character"],
      keywords: ["张三"],
      reasons: [],
      mustInclude: [],
      avoid: [],
    }).success,
    true
  );
});

test("卷策划草案拒绝非数组人物字段并补齐可选内容", () => {
  assert.equal(
    VolumePlanningDraftSchema.safeParse({ keyCharacters: "张三" }).success,
    false
  );
  const parsed = VolumePlanningDraftSchema.parse({
    goal: "主角完成第一次不可逆选择",
  });
  assert.equal(parsed.goal, "主角完成第一次不可逆选择");
  assert.deepEqual(parsed.keyCharacters, []);
  assert.deepEqual(parsed.openQuestions, []);
  assert.equal(VolumePlanningDraftSchema.safeParse({}).success, false);
});

test("内容哈希稳定且字数统计覆盖中英文", () => {
  assert.equal(hashText("同一正文"), hashText("同一正文"));
  assert.notEqual(hashText("正文 A"), hashText("正文 B"));
  assert.equal(countWords("三个人 hello world-2"), 5);
});

test("SSE 在末行没有换行符时仍处理最终数据", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    sseResponse(
      'data: {"choices":[{"delta":{"content":"结尾"},"finish_reason":"stop"}]}'
    );
  try {
    const result = await streamChatCompletionDetailed(config, [
      { role: "user", content: "写作" },
    ]);
    assert.equal(result.text, "结尾");
    assert.equal(result.finishReason, "stop");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("SSE 长度截断会携带部分正文并报告失败", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    sseResponse(
      'data: {"choices":[{"delta":{"content":"半章"},"finish_reason":"length"}]}\n'
    );
  try {
    await assert.rejects(
      () =>
        streamChatCompletionDetailed(config, [
          { role: "user", content: "写作" },
        ]),
      (error) => {
        assert.ok(error instanceof AIStreamError);
        assert.equal(error.partialText, "半章");
        assert.equal(error.finishReason, "length");
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("SSE 无终止标记时不会把半截内容当作成功", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    sseResponse('data: {"choices":[{"delta":{"content":"未完成"}}]}');
  try {
    await assert.rejects(
      () =>
        streamChatCompletionDetailed(config, [
          { role: "user", content: "写作" },
        ]),
      (error) => {
        assert.ok(error instanceof AIStreamError);
        assert.equal(error.partialText, "未完成");
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("普通请求会保留中转站的限流原因和重试时间", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        error: {
          message: "探针请求过于频繁",
          code: "probe_rate_limited",
        },
      }),
      {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "120" },
      }
    );
  try {
    await assert.rejects(
      () => createChatCompletion(config, [{ role: "user", content: "测试" }]),
      (error) => {
        assert.ok(error instanceof AIError);
        assert.equal(error.status, 429);
        assert.equal(error.code, "probe_rate_limited");
        assert.equal(error.retryAfter, 120);
        assert.match(error.message, /探针请求过于频繁/);
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("非流式 length 响应不会被当作完整正文", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        choices: [{ message: { content: "未写完的半章" }, finish_reason: "length" }],
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  try {
    await assert.rejects(
      () => createChatCompletion(config, [{ role: "user", content: "测试" }]),
      (error) => {
        assert.ok(error instanceof AICompletionError);
        assert.equal(error.partialText, "未写完的半章");
        assert.equal(error.finishReason, "length");
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("最终请求超出模型窗口时不会发起网络调用", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response("{}", { status: 200 });
  };
  try {
    await assert.rejects(
      () =>
        createChatCompletion(
          { ...config, contextWindow: 10, maxTokens: 8 },
          [{ role: "user", content: "这里是一段明显超过很小窗口的输入" }]
        ),
      (error) => error instanceof AIError && error.code === "context_overflow"
    );
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("服务端模型连接失败会给出可行动的错误码", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new TypeError("Failed to fetch");
  };
  try {
    await assert.rejects(
      () => createChatCompletion(config, [{ role: "user", content: "测试" }]),
      (error) => {
        assert.ok(error instanceof AIError);
        assert.equal(error.code, "network");
        assert.match(error.message, /网络/);
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("请求体会合并 reasoning_effort / extraBody，并支持 max_completion_tokens", async () => {
  const originalFetch = globalThis.fetch;
  let body: Record<string, unknown> | undefined;
  globalThis.fetch = async (_input, init) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "完成" }, finish_reason: "stop" }],
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };
  try {
    await createChatCompletion(
      {
        ...config,
        maxTokens: 1234,
        reasoningEffort: "low",
        extraBody: '{"enable_thinking": false, "seed": 7}',
        tokenLimitParam: "max_completion_tokens",
        omitTemperature: true,
      },
      [{ role: "user", content: "写作" }]
    );
    assert.ok(body);
    assert.equal(body.model, config.model);
    assert.equal(body.reasoning_effort, "low");
    assert.equal(body.enable_thinking, false);
    assert.equal(body.seed, 7);
    assert.equal(body.max_completion_tokens, 1234);
    assert.equal(body.max_tokens, undefined);
    assert.equal(body.temperature, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("extraBody 不是 JSON 对象时会在发请求前失败", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response("{}", { status: 200 });
  };
  try {
    await assert.rejects(
      () =>
        createChatCompletion(
          { ...config, extraBody: "不是 JSON" },
          [{ role: "user", content: "测试" }]
        ),
      (error) => {
        assert.ok(error instanceof AIError);
        assert.match(error.message, /extraBody/);
        return true;
      }
    );
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("请求超时可由调用方配置，用于长章节生成", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      signal?.addEventListener(
        "abort",
        () => reject(new DOMException("Aborted", "AbortError")),
        { once: true }
      );
    });
  try {
    await assert.rejects(
      () =>
        createChatCompletion(config, [{ role: "user", content: "测试" }], {
          timeoutMs: 30,
        }),
      (error) => {
        assert.ok(error instanceof AIError);
        assert.equal(error.code, "timeout");
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

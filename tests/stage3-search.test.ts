import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { WebSearch, parseResults } from "../apps/service/webSearch.ts";
import { searchQuery, webSelection, type SearchQuery } from "../src/shared/webSearch.ts";
import { request } from "../src/shared/assistant.ts";

const base: SearchQuery = {
  thread: "private-thread",
  project: "private-project",
  enabled: true,
  query: "驿站",
  provider: "openalex",
};
const key = "secret-token-for-search";
const articles = {
  results: [
    {
      title: "驿站",
      id: "https://openalex.org/W1337",
      abstract_inverted_index: { 沿途: [0], 歇脚: [1] },
      publication_date: "2001-02-01",
    },
    { title: "河流", doi: "https://doi.org/10.1000/2", abstract_inverted_index: null },
  ],
};
function mock(send: typeof fetch) {
  const secure = new Map<string, string>();
  const vault = {
    read: async (id: string) => secure.get(id) ?? null,
    put: async (id: string, s: string) => {
      secure.set(id, s);
    },
    remove: async (id: string) => secure.delete(id),
  };
  return { search: new WebSearch("mock-library", vault, send), vault, secure };
}
test("W01 仅允许明确开启并确认的关键词，未选择网页的普通动作拒绝附加来源", () => {
  for (const patch of [
    { enabled: false },
    { enabled: undefined },
    { query: " " },
    { query: "a".repeat(161) },
    { messages: ["正文"] },
    { url: "https://example.com" },
    { provider: "unknown" },
  ])
    assert.equal(searchQuery.safeParse({ ...base, ...patch }).success, false);
  const ticket = randomUUID();
  for (const indices of [[], [0, 0], [-1], [8], [0, 1, 2, 3, 4, 5]])
    assert.equal(webSelection.safeParse({ ticket, indices }).success, false);
  for (const action of ["retry", "organize", "scope", "model", "preview"])
    assert.equal(
      request.safeParse({ action, purpose: "draft", web: { ticket, indices: [0] } }).success,
      false,
    );
});
test("W02 免密钥文献检索只发关键词，顺序还原摘要，结果限本会话，过期后不外发", async (t) => {
  const { search } = mock(async (url, init) => {
    const u = new URL(String(url));
    assert.equal(u.origin, "https://api.openalex.org");
    assert.equal(u.searchParams.get("search"), base.query);
    assert.doesNotMatch(u.href, /private/);
    assert.equal(init?.headers, undefined);
    assert.equal(init?.redirect, "error");
    return Response.json(articles);
  });
  const { ticket, results } = await search.find(base, new AbortController().signal);
  assert.equal(results[0].excerpt, "沿途 歇脚");
  assert.equal(results[1].excerpt, "");
  const choice = { ticket, indices: [0] };
  assert.deepEqual(search.selected(choice, base.thread, base.project), [results[0]]);
  for (const [thread, project] of [
    ["other", base.project],
    [base.thread, undefined],
    [base.thread, "foreign"],
  ])
    assert.throws(() => search.selected(choice, thread!, project), { code: "search_expired" });
  assert.throws(() => search.selected({ ...choice, indices: [2] }, base.thread, base.project), {
    code: "search_expired",
  });
  const later = Date.now() + 16 * 60_000;
  t.mock.method(Date, "now", () => later);
  assert.throws(() => search.selected(choice, base.thread, base.project), { code: "search_expired" });
  search.close();
});
test("W03 博查和 Tavily 密钥独立，支持替换、临时覆盖、重启、删除，不回显", async () => {
  const calls: string[] = [];
  const send: typeof fetch = async (url, init) => {
    const vendor = String(url);
    calls.push(vendor);
    const parsed = JSON.parse(String(init?.body));
    assert.deepEqual(parsed.query, base.query);
    assert.doesNotMatch(JSON.stringify(parsed), /private|secret/);
    const item = {
      name: "邮驿",
      url: "https://example.org/read",
      summary: "驿站沿革",
      datePublished: "2001-02-01",
    };
    if (vendor === "https://api.bochaai.com/v1/web-search") {
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer " + key);
      return Response.json({ code: 200, data: { webPages: { value: [item] } } });
    }
    assert.equal(vendor, "https://api.tavily.com/search");
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer " + key + "-two");
    return Response.json({ results: [{ title: item.name, content: item.summary, url: item.url }] });
  };
  const { search, secure, vault } = mock(send);
  const signal = new AbortController().signal;
  const args = { ...base, provider: "bocha" as const };
  await assert.rejects(search.find(args, signal), { code: "search_key" });
  assert.equal(calls.length, 0);
  assert.deepEqual(await search.change("bocha", { key: "older", storage: "system" }), { storage: "system" });
  await search.change("bocha", { key, storage: "system" });
  await search.change("bocha", { key: "temporary", storage: "session" });
  assert.deepEqual(await search.state("bocha"), { storage: "session" });
  assert.deepEqual(await search.change("bocha"), { storage: "system" });
  await search.change("tavily", { key: key + "-two", storage: "session" });
  assert.equal(secure.size, 1);
  for (const provider of ["bocha", "tavily"] as const) {
    const data = await search.find({ ...base, provider }, signal);
    assert.equal(data.results[0].excerpt, "驿站沿革");
    assert.doesNotMatch(JSON.stringify(data), /secret/);
  }
  search.close();
  const next = new WebSearch("mock-library", vault, send);
  assert.equal((await next.state("bocha")).storage, "system");
  assert.equal((await next.state("tavily")).storage, "none");
  assert.equal((await next.change("bocha")).storage, "none");
  assert.equal(secure.size, 0);
});
test("W04 搜索结果过滤危险链接、密钥、重复来源，限制文本长度", () => {
  const valid = { title: "<b>驿站</b>", url: "https://example.org/1", content: "文".repeat(1600) };
  const results = parseResults(
    "tavily",
    {
      results: [
        valid,
        { ...valid, url: valid.url + "#hash" },
        { ...valid, title: key, url: "https://example.org/2" },
        ...["javascript:alert(1)", "https://u:p@example.org", "data:,abc", "file:///tmp", "/relative"].map(
          (url) => ({ ...valid, url }),
        ),
      ],
    },
    key,
  );
  assert.equal(results.length, 1);
  assert.equal(results[0].title, "驿站");
  assert.equal(results[0].excerpt.length, 600);
  assert.throws(() => parseResults("bocha", { code: 500 }), { code: "search_failed" });
  assert.throws(() => parseResults("openalex", {}), { code: "search_response" });
  assert.deepEqual(parseResults("openalex", { results: [] }), []);
});
test("W05 上游失败或取消不重试，限制体积，不透传返回的敏感内容", async () => {
  for (const [status, body, code] of [
    [403, key, "search_auth"],
    [429, key, "search_limit"],
    [500, key, "search_failed"],
    [200, key, "search_response"],
    [200, "x".repeat(1048577), "too_large"],
  ] as const) {
    let calls = 0;
    const { search } = mock(async () => {
      calls++;
      return new Response(body, { status });
    });
    await assert.rejects(search.find(base, new AbortController().signal), { code });
    assert.equal(calls, 1);
  }
  let aborted = false;
  const { search } = mock(
    async (_, init) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error());
        });
      }),
  );
  const controller = new AbortController();
  const pending = search.find(base, controller.signal);
  controller.abort();
  await assert.rejects(pending, { code: "cancelled" });
  assert.ok(aborted);
});

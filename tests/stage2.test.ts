import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { buildService } from "../apps/service/server.ts";
import { Execution } from "../apps/service/runs.ts";
import { librarySchema, planSchema, resolveProfile, kinds, checkpointSchema, consume, publicSchema, type Checkpoint, type Command, type SaveProvider } from "../src/shared/gateway.ts";

const initial: Checkpoint = { runId: "r", attemptId: "a", status: "running", seq: 0, text: "" };
const delta = { runId: "r", attemptId: "a", type: "delta" as const, seq: 1, text: "白" };
const first = consume(initial, delta);
test("S2-U01 文字顺序与游标", () => {
  assert.deepEqual(consume(first, { ...delta, text: "塔", seq: 2 }), { ...initial, text: "白塔", seq: 2 });
});
test("S2-U02 跳过重复与其他尝试", () => {
  assert.equal(consume(first, delta), first);
  assert.equal(consume(first, { ...delta, attemptId: "old", seq: 2 }), first);
});
test("S2-U03 缺号不推进", () => {
  assert.throws(() => consume(first, { ...delta, seq: 3 }), /REPLAY_REQUIRED/);
  assert.equal(first.seq, 1);
});
test("S2-U04 终态保护", () => {
  const end = consume(first, { ...delta, type: "end", seq: 2, status: "succeeded" });
  assert.equal(consume(end, { ...delta, seq: 3 }), end);
  assert.equal(consume(end, { ...delta, type: "end", seq: 3, status: "cancelled" }), end);
});

const secret = "test-test-credential";
const marker = "虚构正文记号";
const response = (text: string, finish_reason = "stop") =>
  JSON.stringify({ choices: [{ message: { content: text }, finish_reason }] });
const line = (content: string, finish_reason?: string) =>
  "data: " + JSON.stringify({ choices: [{ delta: { content }, finish_reason }] }) + "\n\n";

async function setup(t: TestContext, options: { eventLimit?: number } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "gateway-test-"));
  const logs: unknown[] = [];
  const secrets = new Map<string, string>();
  const vault = {
    async read(id: string) { return secrets.get(id) ?? null; },
    async remove(id: string) { secrets.delete(id); },
    async put(id: string, value: string) { secrets.set(id, value); },
  };
  const calls: Record<string, unknown>[] = [];
  const received: { method?: string; path?: string; agent?: string; client?: string; authenticated: boolean }[] = [];
  const mock = { respond: (res: ServerResponse) => { res.end(response("好")); } };
  const upstream = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    received.push({ method: req.method, path: req.url, agent: req.headers["user-agent"],
      client: req.headers["x-client-name"] as string, authenticated: req.headers.authorization === "Bearer " + secret });
    if (text) calls.push(JSON.parse(text));
    mock.respond(res);
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();
  assert.ok(address && typeof address === "object");
  const config: SaveProvider = { name: "示例", model: "A", storage: "system", baseUrl: "http://127.0.0.1:" + address.port,
    apiKey: secret, temperature: 1, maxTokens: 2000, contextWindow: 8000, supportsStreaming: false };
  const start = async () => {
    const app = await buildService({ ...options, directory, vault, log: item => logs.push(item) });
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    const { session } = await (await fetch(url + "/v1/session", { headers: { "x-workbench": "1" } })).json();
    return { app, url, session };
  };
  let service = await start();
  t.after(async () => {
    await service.app.close();
    upstream.closeAllConnections();
    upstream.close();
    await rm(directory, { recursive: true, force: true });
  });
  const api = (path: string, method = "GET", body?: unknown, headers?: Record<string, string>) =>
    fetch(service.url + "/v1" + path, { method, headers: { "x-local-session": service.session,
      ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: JSON.stringify(body) });
  const save = async (fields: Partial<SaveProvider> = {}) => {
    const res = await api("/providers/default", "PUT", { ...config, ...fields });
    assert.equal(res.status, 200);
    return publicSchema.parse(await res.json());
  };
  const root = "/projects/book/runs";
  const command = (version: number): Command => ({ runId: randomUUID(), attemptId: randomUUID(), idempotencyKey: randomUUID(),
    targetId: "chapter", providerId: "default", providerVersion: version, messages: [{ role: "user", content: marker }],
    kind: "chapter_generation", maxTokens: 2000 });
  const read = async (cmd: Command) => checkpointSchema.parse(await (await api(root + "/" + cmd.runId + "?attemptId=" + cmd.attemptId)).json());
  const submit = (cmd: Command) => api(root, "POST", cmd);
  const run = async (version: number, fields: Partial<Command> = {}) => {
    const cmd = { ...command(version), ...fields };
    assert.equal((await submit(cmd)).status, 202);
    for (let i = 0; i < 250; i++) {
      const state = await read(cmd);
      if (state.status !== "running") return state;
      await wait(10);
    }
    throw new Error("等待超时");
  };
  return { mock, calls, received, save, command, submit, read, run, root, logs, api, vault, directory, config,
    checkSize: () => service.app.inject({ method: "POST", url: "/v1" + root,
      headers: { host: new URL(service.url).host, "x-local-session": service.session },
      payload: { text: "x".repeat(2_100_000) } }),
    restart: async () => { await service.app.close(); service = await start(); } };
}

test("S2-U05 凭据库读回验证、错误与日志脱敏、仅内存连接重启清除", async t => {
  const h = await setup(t);
  const profile = await h.save();
  assert.equal(profile.hasKey, true);
  h.mock.respond = res => { res.writeHead(401); res.end(JSON.stringify({ error: { message: marker + secret } })); };
  const state = await h.run(profile.version);
  assert.equal(state.code, "auth");
  const rejected = await h.api("/providers/" + randomUUID() + "/migrate", "POST",
    { ...h.config, expectedVersion: 0, model: "replacement" });
  assert.deepEqual(await rejected.json(), { code: "auth" });
  assert.deepEqual(await (await h.api("/providers")).json(), [profile]);
  const disk = await readFile(join(h.directory, "providers.json"), "utf8");
  const list = await (await h.api("/providers")).text();
  const testResult = await (await h.api("/providers/default/test", "POST", { version: profile.version })).text();
  for (const value of [disk, list, testResult, JSON.stringify(state), JSON.stringify(h.logs)]) {
    assert.ok(!value.includes(secret) && !value.includes(marker));
  }
  const temp = await h.save({ storage: "session", supportsStreaming: true });
  h.mock.respond = res => { res.end(line("test-test-") + line("credential", "stop")); };
  assert.equal((await h.run(temp.version)).text, "[已隐藏]");
  await h.restart();
  assert.deepEqual(await (await h.api("/providers")).json(), [profile]);
  h.vault.put = async () => { throw new Error(secret); };
  const failed = await h.api("/providers/default", "PUT", h.config);
  assert.deepEqual(await failed.json(), { code: "vault" });
  assert.equal(await readFile(join(h.directory, "providers.json"), "utf8"), disk);
});

test("S2-U06 两套上限参数、无温度与扩展字段白名单", async t => {
  const h = await setup(t);
  await h.run((await h.save()).version);
  await h.run((await h.save({ model: "B", tokenLimitParam: "max_completion_tokens", omitTemperature: true,
    extraBody: '{"enable_thinking":false}', reasoningEffort: "high" })).version);
  const [a,b] = h.calls;
  assert.equal(a.max_tokens, 2000);
  assert.equal(a.temperature, 1);
  assert.ok(!("max_completion_tokens" in a));
  assert.equal(b.max_completion_tokens, 2000);
  assert.equal(b.reasoning_effort, "high");
  assert.ok(!("temperature" in b || "max_tokens" in b));
  assert.equal((await h.api("/providers/default", "PUT", { ...h.config, extraBody: '{"messages":[]}' })).status, 400);
  assert.equal(h.calls.length, 2);
});

test("S2-U07 6000 输入 + 2000 预留的窗口边界、配置归属", async t => {
  const h = await setup(t);
  const messages: Command["messages"] = [{ role: "user", content: "白".repeat(4000) }];
  const small = await h.save({ contextWindow: 7999 });
  assert.deepEqual(await (await h.submit({ ...h.command(small.version), messages })).json(), { code: "context_overflow" });
  assert.equal((await h.submit(h.command((await h.save({ projectId: "other" })).version))).status, 422);
  assert.equal(h.calls.length, 0);
  assert.equal((await h.run((await h.save()).version, { messages })).status, "succeeded");
  assert.equal(h.calls.length, 1);
});

test("S2-U08 普通与流式的截断、过滤、缺结束标志和完整末行", async t => {
  const h = await setup(t);
  for (const supportsStreaming of [true, false]) {
    const { version } = await h.save({ supportsStreaming });
    for (const reason of ["length", "content_filter", "", "stop"]) {
      h.mock.respond = res => {
        res.end(supportsStreaming ? line("部分稿", reason || undefined).trimEnd() : response("部分稿", reason));
      };
      const result = await h.run(version);
      assert.equal(result.text, "部分稿");
      assert.equal(result.code, reason === "stop" ? undefined : reason || "interrupted");
      assert.equal(result.status === "succeeded", reason === "stop");
    }
  }
});

test("S2-U09 心跳、超时、限流与主动停止互相独立", async t => {
  assert.deepEqual(consume(first, { ...delta, seq: 2, type: "heartbeat" }), { ...first, seq: 2 });
  const h = await setup(t);
  h.mock.respond = res => { res.write(line("开头")); };
  let profile = await h.save({ supportsStreaming: true, idleTimeoutMs: 80 });
  const idle = await h.run(profile.version);
  assert.equal(idle.code, "idle_timeout");
  assert.equal(idle.text, "开头");
  profile = await h.save({ supportsStreaming: true, idleTimeoutMs: 200, timeoutMs: 300 });
  h.mock.respond = res => {
    res.write(line("开头"));
    const timer = setInterval(() => res.write(": keepalive\n\n"), 35);
    res.once("close", () => clearInterval(timer));
  };
  assert.equal((await h.run(profile.version)).code, "timeout");
  const cmd = h.command(profile.version);
  await h.submit(cmd);
  const cancel = async (attemptId: string) => h.api(h.root + "/" + cmd.runId + "/cancel", "POST", { attemptId });
  assert.equal((await cancel("old")).status, 404);
  for (let i = 0; i < 2; i++) assert.equal((await (await cancel(cmd.attemptId)).json()).status, "cancelled");
  h.mock.respond = res => { res.writeHead(429, { "Retry-After": "17" }); res.end(); };
  const limited = await h.run(profile.version);
  assert.equal(limited.code, "rate_limit");
  assert.equal(limited.retryAfter, 17);
  assert.equal(h.calls.length, 4);
});

test("S2-U10 并发幂等、同键异参与回放边界", async t => {
  const h = await setup(t, { eventLimit: 2 });
  h.mock.respond = res => { res.end(line("白") + line("塔", "stop")); };
  const cmd = h.command((await h.save({ supportsStreaming: true })).version);
  const [a, b] = await Promise.all([h.submit(cmd), h.submit(cmd)]);
  assert.equal(a.status, 202);
  assert.equal((await a.json()).attemptId, (await b.json()).attemptId);
  assert.equal((await h.submit({ ...cmd, messages: [] })).status, 400);
  assert.equal((await h.submit({ ...cmd, messages: [{ role: "user", content: "冲突" }] })).status, 409);
  const url = h.root + "/" + cmd.runId + "/events?attemptId=" + cmd.attemptId;
  const stream = await h.api(url);
  await stream.text();
  assert.equal((await h.api(url)).status, 409);
  const replay = await (await h.api(url, "GET", undefined, { "last-event-id": "1" })).text();
  assert.match(replay, /^id: 2/);
  assert.equal((await h.read(cmd)).text, "白塔");
  assert.equal(h.calls.length, 1);
});

test("S2-U11 用量区分估算与实报，保留缓存与耗时", async t => {
  const h = await setup(t);
  const { version } = await h.save();
  const estimated = (await h.run(version)).meter!;
  assert.equal(estimated.estimated, true);
  assert.ok(estimated.input > 0 && estimated.output > 0);
  h.mock.respond = res => { res.end(JSON.stringify({ ...JSON.parse(response("好")),
    usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 10 } } })); };
  const actual = (await h.run(version)).meter!;
  assert.ok(actual.elapsedMs! >= 0);
  assert.deepEqual(actual, { elapsedMs: actual.elapsedMs, estimated: false, input: 100, output: 20, cached: 10 });
});

test("S2-U12 重启后查询不到的执行不会重发", async t => {
  const h = await setup(t);
  const { version } = await h.save({ supportsStreaming: true });
  h.mock.respond = res => { res.write(line("已存")); };
  const cmd = h.command(version);
  await h.submit(cmd);
  for (let i = 0; i < 80 && !(await h.read(cmd)).seq; i++) await wait(10);
  const saved = await h.read(cmd);
  await h.restart();
  assert.equal((await h.api(h.root + "/" + cmd.runId)).status, 404);
  assert.equal(saved.text, "已存");
  assert.equal(h.calls.length, 1);
});

test("固定时钟下保留 10 分钟内事件及完整检查点", () => {
  const now = 1_700_000_000_000;
  const profile = publicSchema.parse({ id: "default", version: 1, name: "mock", model: "mock",
    hasKey: true, baseUrl: "https://example.invalid", storage: "session",
    contextWindow: 8000, maxTokens: 100, supportsStreaming: true, temperature: 1 });
  const run = new Execution({ runId: "r", attemptId: "a", idempotencyKey: "a", targetId: "c",
    kind: "chapter_generation", providerId: "default", providerVersion: 1,
    messages: [{ role: "user", content: "测试" }], maxTokens: 100 }, profile, () => {}, 2000);
  run.state = first;
  run.events.push({ time: now, frame: delta });
  run.prune(now + 599999);
  assert.equal(run.events.length, 1);
  run.prune(now + 600000);
  assert.equal(run.events.length, 0);
  assert.equal(run.state.text, "白");
});

test("本机 HTTP 会话与请求大小边界", async t => {
  const h = await setup(t);
  assert.equal((await h.api("/health")).status, 200);
  assert.deepEqual(await (await h.api("/providers/default/unknown", "POST", {})).json(), { code: "endpoint_missing" });
  assert.deepEqual(await (await h.api(h.root + "/unknown")).json(), { code: "missing" });
  assert.equal((await h.api("/providers", "GET", undefined, { "x-local-session": "" })).status, 403);
  assert.equal((await h.api("/session")).status, 403);
  assert.equal((await h.api("/providers", "GET", undefined, { origin: "http://localhost:1" })).status, 403);
  assert.equal((await h.checkSize()).statusCode, 413);
  assert.equal(h.calls.length, 0);
});

test("中转站目录只需要地址和密钥，忽略重复、缺失字段及凭据回显", async t => {
  const h = await setup(t);
  const baseUrl = h.config.baseUrl + "/custom/v1/";
  h.mock.respond = res => { res.end(JSON.stringify({
    data: [{ id: "book-10" }, { id: "book-2" }, { id: "book-2" }, {}, { id: secret }, { id: "private-client" }],
  })); };
  const list = await h.api("/providers/default/models", "POST", {
    apiKey: secret, baseUrl, extraHeaders: "User-Agent: Writer/1.2\nX-Client-Name: private-client",
  });
  assert.deepEqual(await list.json(), { baseUrl, models: ["book-2", "book-10"] });
  assert.deepEqual(h.received, [{ method: "GET", path: "/custom/v1/models", agent: "Writer/1.2",
    client: "private-client", authenticated: true }]);
  assert.deepEqual(h.calls, []);
  assert.deepEqual(await (await h.api("/providers")).json(), []);
  assert.deepEqual(h.logs, []);
});

test("裸域名兼容同站 /v1，目录为空、无权限和非 JSON 仅返回安全提示", async t => {
  const h = await setup(t);
  const request = () => h.api("/providers/default/models", "POST", { apiKey: secret, baseUrl: h.config.baseUrl });
  h.mock.respond = res => {
    if (h.received.length === 1) { res.writeHead(404); res.end(); return; }
    res.end(JSON.stringify({ models: ["one", { name: "two" }] }));
  };
  assert.deepEqual(await (await request()).json(), { baseUrl: h.config.baseUrl + "/v1", models: ["one", "two"] });
  assert.deepEqual(h.received.map(r => r.path), ["/models", "/v1/models"]);
  for (const [status, body, code] of [[200, '[]', "models_empty"], [200, "<html>", "models_unavailable"],
    [403, secret, "auth"], [429, secret, "rate_limit"]] as const) {
    h.mock.respond = res => { res.writeHead(status); res.end(body); };
    assert.deepEqual(await (await request()).json(), { code });
  }
  assert.equal(h.received.length, 6);
  assert.deepEqual(h.calls, []);
});

test("中转站的 YAML 配置用于测试、普通与流式生成，排除优先，标头保管随密钥", async t => {
  const h = await setup(t);
  const client = "private-workspace";
  const extraHeaders = "X-Client-Name: " + client + "\nUser-Agent: MyWriter/1.1";
  const extraBody = "top_k: 20\nrepetition_penalty: 1.1\nfrequency_penalty: 0.4\ncustom:\n  flags: [fast, draft]";
  const excludeBody = "- frequency_penalty\n- presence_penalty\n- temperature\n- reasoning_effort";
  const options = { extraBody, excludeBody, reasoningEffort: "low" };
  const profile = await h.save({ ...options, extraHeaders });
  assert.equal(profile.hasExtraHeaders, true);
  const disk = await readFile(join(h.directory, "providers.json"), "utf8");
  assert.ok(!disk.includes(client) && !JSON.stringify(profile).includes(client));
  await h.restart();
  h.mock.respond = res => { res.end(JSON.stringify(["one"])); };
  const lookup = (baseUrl: string) => h.api("/providers/default/models", "POST", { baseUrl, expectedVersion: profile.version });
  assert.equal((await lookup(h.config.baseUrl + "/different")).status, 422);
  assert.equal((await lookup(h.config.baseUrl)).status, 200);
  h.mock.respond = res => { res.end(response("正文")); };
  assert.equal((await h.api("/providers/default/test", "POST", { version: profile.version })).status, 200);
  assert.equal((await h.run(profile.version)).text, "正文");
  const streamed = await h.save({ ...options, apiKey: undefined, supportsStreaming: true });
  h.mock.respond = res => { res.end(line("private-") + line("workspace", "stop")); };
  assert.equal((await h.run(streamed.version)).text, "[已隐藏]");
  assert.equal(h.received.length, 4);
  assert.ok(h.received.every(r => r.authenticated && r.agent === "MyWriter/1.1" && r.client === client));
  for (const body of h.calls) {
    assert.equal(body.top_k, 20);
    assert.equal(body.repetition_penalty, 1.1);
    assert.deepEqual(body.custom, { flags: ["fast", "draft"] });
    assert.ok(!("frequency_penalty" in body || "temperature" in body || "reasoning_effort" in body));
    assert.ok(body.model && body.messages && body.max_tokens);
  }
  assert.equal(h.calls.at(-1)?.stream, true);
  assert.ok(!JSON.stringify(h.logs).includes(client));
  const cleared = await h.save({ apiKey: undefined, extraHeaders: "" });
  assert.ok(!cleared.hasExtraHeaders);
  h.mock.respond = res => { res.end(response("正文")); };
  await h.run(cleared.version);
  assert.equal(h.received.at(-1)?.client, undefined);
});

test("附加参数类型错误、核心字段改写、重复请求头在调用模型前拦截", async t => {
  const h = await setup(t);
  for (const invalid of [
    { extraBody: "- top_k" }, { extraBody: "model: B" }, { extraBody: "top_k: xx" },
    { extraBody: "messages: []" }, { extraBody: "stream: true" }, { extraBody: "top_k: 5\ntop_k: 6" },
    { excludeBody: "- max_tokens" }, { excludeBody: "temperature: true" }, { excludeBody: '["messages"]' },
    { extraHeaders: "Authorization: other" }, { extraHeaders: "User-Agent: one\nuser-agent: two" },
    { extraHeaders: "Host: other" }, { extraHeaders: "X-Client-Name: |\n  line1\n  line2" },
  ]) {
    const res = await h.api("/providers/default/test", "POST", { ...h.config, ...invalid });
    assert.equal(res.status, 400, JSON.stringify(invalid));
    assert.deepEqual(await res.json(), { code: "invalid" });
  }
  assert.equal(h.received.length, 0);
});

type Setup = Awaited<ReturnType<typeof setup>>;
const library = async (h: Setup) => librarySchema.parse(await (await h.api("/library")).json());
const select = async (h: Setup, mode: "single" | "plan", id: string | null) => {
  const expectedRevision = (await library(h)).revision;
  const res = await h.api("/selection", "PUT", { mode, id, expectedRevision });
  assert.equal(res.status, 200);
  return library(h);
};

test("预设 01 旧文件只读升级，保留原任务分配，旧预算不拦截请求", async t => {
  const h = await setup(t);
  await h.save();
  await h.api("/providers/planning_chat", "PUT", { ...h.config, model: "B" });
  const file = join(h.directory, "providers.json");
  const { providers } = JSON.parse(await readFile(file, "utf8"));
  for (const entry of providers) Object.assign(entry.profile, {
    budgetMicros: 1, currency: "USD", price: { input: 100000, output: 100000, version: "v1" },
  });
  const original = JSON.stringify(providers);
  await writeFile(file, original);
  await h.restart();
  const migrated = await library(h);
  assert.equal(migrated.selection.mode, "plan");
  assert.equal(migrated.plans.length, 1);
  for (const kind of kinds) {
    const profile = resolveProfile(migrated, kind)!;
    assert.equal(profile.model, kind === "planning_chat" ? "B" : "A");
    assert.equal((await h.run(profile.version, { providerId: profile.id, kind })).status, "succeeded");
  }
  assert.equal(await readFile(file, "utf8"), original);
  assert.doesNotMatch(await (await h.api("/library")).text(), /budgetMicros|currency|price/);
  await select(h, "single", "default");
  assert.doesNotMatch(await readFile(file, "utf8"), /budgetMicros|currency|price/);
  await h.restart();
  assert.deepEqual((await library(h)).plans, migrated.plans);
  assert.equal((await library(h)).selection.mode, "single");
  await writeFile(file, JSON.stringify(providers.slice(1)));
  await h.restart();
  const orphan = await library(h);
  assert.equal(orphan.plans.length, 1);
  assert.equal(resolveProfile(orphan, "chapter_generation"), undefined);
});

test("预设 02 复制后凭据和参数独立，删除原预设不影响副本", async t => {
  const h = await setup(t);
  const source = await h.save({ extraHeaders: "X-Client-Name: novel-1" });
  const duplicate = publicSchema.parse(await (await h.api("/providers/default/copy", "POST",
    { expectedVersion: source.version })).json());
  assert.notEqual(source.id, duplicate.id);
  assert.equal(duplicate.model, source.model);
  const file = JSON.parse(await readFile(join(h.directory, "providers.json"), "utf8"));
  assert.notEqual(file.providers[0].slot, file.providers[1].slot);
  assert.doesNotMatch(await (await h.api("/library")).text(), /novel-1|test-test-credential/);
  const changed = await h.save({ apiKey: "changed-credential", extraHeaders: "", temperature: 0.1 });
  assert.equal((await library(h)).selection.singleId, source.id);
  await select(h, "single", duplicate.id);
  assert.equal((await h.api("/providers/default", "DELETE", { expectedVersion: changed.version })).status, 200);
  assert.equal(await h.vault.read(file.providers[1].slot) !== null, true);
  await h.restart();
  await h.run(duplicate.version, { providerId: duplicate.id });
  assert.equal(h.received.at(-1)?.authenticated, true);
  assert.equal(h.received.at(-1)?.client, "novel-1");
  assert.equal(h.calls.at(-1)?.temperature, 1);
});

test("预设 03 修改预设同步两个方案，拒绝无效引用、过期编辑与删除使用中的项目", async t => {
  const h = await setup(t);
  const base = await h.save();
  const id = randomUUID();
  const saved = publicSchema.parse(await (await h.api("/providers/" + id, "PUT", { ...h.config, model: "B" })).json());
  const draft = { name: "正文优先", defaultId: base.id, overrides: { chapter_generation: id }, expectedVersion: 0 };
  const plan = planSchema.parse(await (await h.api("/plans/" + randomUUID(), "PUT", draft)).json());
  const second = planSchema.parse(await (await h.api("/plans/" + randomUUID(), "PUT", { ...draft, name: "副本" })).json());
  assert.equal((await h.api("/plans/" + plan.id, "PUT", draft)).status, 409);
  assert.equal((await h.api("/plans/" + randomUUID(), "PUT", { ...draft, defaultId: randomUUID() })).status, 422);
  assert.equal((await h.api("/plans/" + randomUUID(), "PUT", { ...draft, overrides: { bogus: id } })).status, 400);
  assert.equal((await h.api("/providers/" + id, "DELETE", { expectedVersion: saved.version })).status, 409);
  assert.equal((await h.api("/providers/default", "DELETE", { expectedVersion: base.version })).status, 409);
  await select(h, "plan", plan.id);
  assert.equal((await h.api("/plans/" + plan.id, "DELETE", { expectedVersion: 1 })).status, 409);
  const update = { ...h.config, name: "改名", model: "C", expectedVersion: saved.version };
  const changed = publicSchema.parse(await (await h.api("/providers/" + id, "PUT", update)).json());
  assert.equal((await h.api("/providers/" + id, "PUT", update)).status, 409);
  assert.equal((await h.api("/selection", "PUT", { mode: "single", id: base.id, expectedRevision: 0 })).status, 409);
  assert.equal((await h.submit(h.command(base.version))).status, 422);
  assert.equal((await h.submit({ ...h.command(saved.version), providerId: id })).status, 422);
  assert.equal(h.calls.length, 0);
  for (const p of [plan, second]) {
    const active = await select(h, "plan", p.id);
    assert.equal(resolveProfile(active, "chapter_generation")?.name, "改名");
    assert.equal(resolveProfile(active, "planning_chat")?.id, base.id);
    await h.run(changed.version, { providerId: id });
    assert.equal(h.calls.at(-1)?.model, "C");
  }
  await select(h, "single", id);
  await h.restart();
  assert.deepEqual((await library(h)).selection, { mode: "single", singleId: id, planId: second.id });
  assert.equal((await h.api("/plans/" + second.id, "DELETE", { expectedVersion: 1 })).status, 200);
  assert.equal((await library(h)).selection.planId, undefined);
});

test("预设 04 已发出的请求和重复提交沿用原运行，后续请求切到新预设", async t => {
  const h = await setup(t);
  const base = await h.save();
  const id = randomUUID();
  const other = publicSchema.parse(await (await h.api("/providers/" + id, "PUT", { ...h.config, model: "B" })).json());
  let release!: () => void;
  const started = new Promise<void>(resolve => {
    h.mock.respond = res => { release = () => res.end(response("原稿")); resolve(); };
  });
  const cmd = h.command(base.version);
  assert.equal((await h.submit(cmd)).status, 202);
  await started;
  await select(h, "single", id);
  assert.equal((await h.submit(cmd)).status, 202);
  assert.equal((await h.submit(h.command(base.version))).status, 422);
  h.mock.respond = res => res.end(response("新稿"));
  assert.equal((await h.run(other.version, { providerId: id })).text, "新稿");
  release();
  for (let i = 0; i < 80 && (await h.read(cmd)).status === "running"; i++) await wait(10);
  assert.equal((await h.read(cmd)).text, "原稿");
  assert.deepEqual(h.calls.map(c => c.model), ["A", "B"]);
});

test("预设 05 临时预设及其方案只存内存，重启后无静默切换和悬空引用", async t => {
  const h = await setup(t);
  const base = await h.save();
  const id = randomUUID();
  const temp = publicSchema.parse(await (await h.api("/providers/" + id, "PUT",
    { ...h.config, storage: "session", model: "temporary-model" })).json());
  const plan = planSchema.parse(await (await h.api("/plans/" + randomUUID(), "PUT",
    { name: "temporary-plan", defaultId: base.id, overrides: { chapter_generation: id }, expectedVersion: 0 })).json());
  await select(h, "plan", plan.id);
  await h.run(temp.version, { providerId: id });
  const file = await readFile(join(h.directory, "providers.json"), "utf8");
  assert.ok(!file.includes(id) && !file.includes(plan.id) && !file.includes("temporary-"));
  await h.restart();
  const result = await library(h);
  assert.deepEqual(result.profiles, [base]);
  assert.deepEqual(result.plans, []);
  assert.equal(resolveProfile(result, "chapter_generation"), undefined);
  assert.equal((await h.submit(h.command(base.version))).status, 422);
  assert.equal(h.calls.length, 1);
});

test("预设 06 超过旧七槽限制，单独迁入旧连接不会替换现有预设或切换选择", async t => {
  const h = await setup(t);
  const original = await h.save();
  for (let i = 0; i < 8; i++) {
    const result = await h.api("/providers/" + randomUUID(), "PUT",
      { ...h.config, expectedVersion: 0, name: "预设 " + i, temperature: i / 10 });
    assert.equal(result.status, 200);
  }
  const id = randomUUID();
  const data = { ...h.config, expectedVersion: 0, name: "旧版独立迁入", model: "old" };
  const migrated = await h.api("/providers/" + id + "/migrate", "POST", data);
  assert.equal(migrated.status, 200);
  assert.equal((await h.api("/providers/" + id + "/migrate", "POST", data)).status, 409);
  assert.equal(h.calls.length, 1);
  await h.restart();
  const result = await library(h);
  assert.equal(result.profiles.length, 10);
  assert.equal(result.profiles.find(p => p.id === id)?.model, "old");
  for (const kind of kinds) assert.deepEqual(resolveProfile(result, kind), original);
});

test("S2-U09b 中转站响应体忽略网络取消，流式等待仍在总时限停止", {timeout:2500},async t=>{
  const {streamChatCompletionDetailed}=await import("../apps/service/upstream.ts");
  let stopped=false;
  t.mock.method(globalThis,"fetch",async()=>new Response(new ReadableStream<Uint8Array>({
    start(controller){controller.enqueue(new TextEncoder().encode(line("残稿")))},
    cancel(){stopped=true}
  })));
  const config={id:"test",version:1,name:"临时",apiKey:"mock",model:"mock",baseUrl:"http://localhost",temperature:0.5,maxTokens:1000};
  await assert.rejects(streamChatCompletionDetailed(config,[{role:"user",content:"继续"}],{timeoutMs:60}),{code:"timeout"});
  assert.ok(stopped);
});

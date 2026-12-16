import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { harness } from "./gatewayHarness.mjs";
import { loadWorkspace } from "./workspaceHarness.mjs";

const key = "mock-s2-test-key";
const calls = [];
const chunks = Array.from({ length: 100 }, (_, i) => "雨" + (i + 1) + "。");
const usage = { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 10 } };
const line = (content, finish_reason) => "data: " + JSON.stringify({ choices: [{ delta: { content }, finish_reason }],
  usage: finish_reason ? usage : undefined }) + "\n\n";
let mode = "reject", reply = "已连接", release;
const server = await harness((body, res) => {
  calls.push({ mode, model: body.model, max: body.max_tokens ?? body.max_completion_tokens });
  if (mode === "reject") {
    res.writeHead(401);
    res.end(JSON.stringify({ error: { message: key + "模拟正文" } }));
    return;
  }
  if (mode === "plain") {
    res.end(body.stream ? line(reply, "stop") :
      JSON.stringify({ choices: [{ message: { content: reply }, finish_reason: "stop" }], usage }));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  if (mode === "replay") {
    res.write(chunks.slice(0, 37).map(s => line(s)).join(""));
    release = () => res.end(chunks.slice(37).map(s => line(s)).join("") + line("", "stop").trimEnd());
  } else if (mode === "checkpoint") {
    res.end(chunks.map(s => line(s)).join("") + line("", "stop"));
  } else if (mode === "truncated") {
    res.end(line("部分稿", "length"));
  } else {
    res.write(line("部分稿"));
    release = () => res.end(line("已完成", "stop"));
  }
}, 80, true);
const browser = await chromium.launch();
const errors = [], external = [], submissions = [];
const evidence = { node: process.version, chromium: browser.version(), passed: [] };
const pass = text => { console.log("✓", text); evidence.passed.push(text); };
const { base } = server;
const capture = async (page, name) => {
  if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, name + ".png") });
};
try {
  const context = await browser.newContext({ viewport: { width: 1400, height: 930 } });
  context.setDefaultTimeout(9000);
  context.on("page", page => page.on("pageerror", e => { errors.push(e.message); console.error(e.message); }));
  context.on("request", req => {
    if (req.method() === "POST" && req.url().endsWith("/runs")) submissions.push(req.postDataJSON());
  });
  await context.route("**/*", route => {
    const url = route.request().url();
    if (url.startsWith(base + "/")) return route.continue();
    external.push(url);
    return route.abort();
  });
  const page = await context.newPage();
  await page.goto(base + "/projects");
  await loadWorkspace(page);
  const p = await page.evaluate(async ({ baseUrl, key }) => {
    await w.db.aiConfigs.add({ id: "old", version: 1, baseUrl, apiKey: key, temperature: 1, model: "mock-default",
      name: "本机模拟", supportsStreaming: false, maxTokens: 4000, contextWindow: 32000 });
    return (await w.seed("渡江")).p;
  }, { baseUrl: server.baseUrl, key });
  await page.goto(base + "/settings/ai");
  await loadWorkspace(page);
  const migrate = page.getByRole("button", { name: "确认迁移并测试" });
  await migrate.waitFor();
  const dismiss = page.getByRole("button", { name: "关闭旧配置提示" });
  const restore = page.getByRole("button", { name: /查看旧配置/ });
  await capture(page, "legacy-notice");
  await dismiss.click();
  await migrate.waitFor({ state: "detached" });
  await page.reload();
  await loadWorkspace(page);
  await restore.waitFor();
  assert.equal(await migrate.count(), 0);
  assert.equal(await page.evaluate(() => w.db.aiConfigs.count()), 1);
  assert.equal(await page.evaluate(key => JSON.stringify(localStorage).includes(key), key), false);
  await restore.click();
  await migrate.waitFor();
  assert.equal(calls.length, 0);
  page.once("dialog", d => d.dismiss());
  await migrate.click();
  assert.equal(calls.length, 0);
  page.on("dialog", d => d.accept());
  const put = server.vault.put;
  server.vault.put = async () => { throw new Error(key); };
  await migrate.click();
  await page.getByText(/凭据库不可用/).waitFor();
  assert.equal(await page.evaluate(() => w.db.aiConfigs.count()), 1);
  assert.equal(calls.length, 0);
  server.vault.put = put;
  await migrate.click();
  await page.getByText(/拒绝访问/).waitFor();
  assert.equal(await page.evaluate(() => w.db.aiConfigs.count()), 1);
  assert.equal(calls.length, 1);
  mode = "plain";
  await migrate.click();
  await page.getByText(/已清除这条旧配置/).waitFor();
  await migrate.waitFor({ state: "detached" });
  assert.equal(await restore.count(), 0);
  assert.equal(await page.evaluate(() => w.db.aiConfigs.count()), 0);
  assert.equal(await page.getByLabel("API Key", { exact: true }).inputValue(), "");
  await page.getByRole("button", { name: "测试连接" }).click();
  await page.getByText(/连接成功，耗时/).waitFor();
  const click = name => page.getByRole("button", { name, exact: true }).click();
  const field = name => page.getByLabel(name, { exact: true });
  await click("复制预设");
  await page.getByText(/预设已复制/).waitFor();
  await field("预设名称").fill("草案助手");
  await field("模型").fill("mock-draft");
  await click("保存预设");
  await page.getByText("预设已保存。").waitFor();
  const [original, draft] = await page.evaluate(() => w.profiles());
  assert.notEqual(draft.id, original.id);
  assert.equal(await field("切换当前配置").inputValue(), original.id);
  await click("方案模式");
  await field("方案名称").fill("长篇连载");
  await field("策划草案").selectOption(draft.id);
  await click("保存方案");
  await page.getByText("方案已保存。").waitFor();
  await click("启用方案");
  await page.getByText(/已切换，后续请求/).waitFor();
  await page.locator("dl").getByText("mock-draft").waitFor();
  assert.ok(await page.getByRole("button", { name: "删除方案" }).isDisabled());
  await page.evaluate(() => window.scrollTo(0, 0));
  await capture(page, "profiles");
  pass("旧配置先确认，凭据库与连接测试失败均保留旧值，通过后清除。复制预设后独立编辑，启用方案指定草案模型");

  await page.evaluate(async p => {
    const [volume] = await w.listVolumes(p);
    const [ch] = await w.listChaptersByVolume(volume.id);
    w.x = { p, v: volume.id, ch };
    w.config = await w.getActiveConfig();
    await w.continueVolumePlanningConversation(w.config, p, volume, [], [], "怎么渡江");
  }, p);
  reply = JSON.stringify({ goal: "过江" });
  await page.evaluate(async () => w.generateVolumePlanningDraft(w.config, w.x.p, await w.getVolume(w.x.v), [], []));
  assert.equal(calls.at(-1).model, "mock-draft");
  reply = JSON.stringify({ keywords: ["撑船"] });
  await page.evaluate(async () => { w.planResult = await w.generateRetrievalPlan(w.config, w.x.p, "撑船", w.x.ch.id); });
  reply = "模拟正文";
  await page.evaluate(async () => {
    const { p, v, ch } = w.x;
    w.input = await w.preview(w.x, w.planResult);
    await w.generateChapterCandidate(w.input);
    await w.summarizeChapterMemory(w.config, p, ch.content, ch.globalNumber, ch.id);
    await w.generateVolumeSummary(w.config, p, v);
  });
  evidence.six = await page.evaluate(async ({ key, p }) => {
    const data = await w.backup(p);
    const records = data.productionRuns;
    const chapter = records.filter(r => r.targetId === w.x.ch.id);
    const tables = await Promise.all(w.db.tables.map(t => t.toArray()));
    w.check(!JSON.stringify([tables, data, await w.profiles()]).includes(key), "密钥残留");
    w.check(data.contextSnapshots.length === 6 && data.generationRuns.length === 0, "未冻结调用");
    w.check(records.every(r => r.meter.cached === 10 && r.meter.input === 100 && r.meter.output === 20 &&
      r.meter.elapsedMs >= 0 && !r.meter.estimated && !("costMicros" in r.meter)), "用量不符");
    w.check(chapter.length === 3, "缺少精细模式记录");
    w.check(records.every(r => r.kind === "planning_draft" ? r.model === "mock-draft" && r.providerName === "草案助手" :
      r.model === "mock-default" && r.providerName === "本机模拟"), "任务模型分配错误");
    return { kinds: records.map(r => r.kind).sort(), chapterRequests: chapter.length };
  }, { key, p });
  assert.equal(new Set(evidence.six.kinds).size, 6);
  assert.equal(submissions.length, 6);
  assert.deepEqual(external, []);
  assert.ok(!JSON.stringify(submissions).includes(key));
  const tab = await context.newPage();
  const recordsUrl = base + "/projects/" + p + "/runs";
  await tab.goto(recordsUrl);
  await tab.getByText("Token · 实报").first().waitFor();
  assert.equal(await tab.getByText("输入 100 / 输出 20 / 缓存 10").count(), 6);
  assert.equal(await tab.getByText(/耗时 /).count(), 6);
  assert.equal(await tab.getByText(/费用|单价|结算|CNY/).count(), 0);
  await loadWorkspace(tab);
  await capture(tab, "usage");
  await tab.setViewportSize({ width: 390, height: 844 });
  await capture(tab, "mobile");
  await tab.setViewportSize({ width: 1280, height: 880 });
  pass("六类真实业务入口访问同源服务，六份快照与实际预设、Token 和耗时一致");

  const streamConfig = async (timeoutMs = 10000) => page.evaluate(async timeoutMs => {
    const { overrides, ...profile } = await w.getActiveConfig();
    const { id, version, hasKey, hasExtraHeaders, ...data } = profile;
    await w.saveConfig({ ...data, supportsStreaming: true, timeoutMs, expectedVersion: version }, id);
    w.config = await w.getActiveConfig();
    w.input.config = w.config;
  }, timeoutMs);
  await streamConfig();
  mode = "replay";
  const before = calls.length;
  await page.evaluate(() => {
    const realFetch = globalThis.fetch;
    w.cursors = [];
    globalThis.fetch = async (path, init) => {
      if (!path.includes("/events?")) return realFetch(path, init);
      const cursor = Number(init.headers.get("last-event-id"));
      w.cursors.push(cursor);
      if (cursor === 37) {
        init.headers.set("last-event-id", "35");
        globalThis.fetch = realFetch;
        return realFetch(path, init);
      }
      const response = await realFetch(path, init);
      const reader = response.body.getReader();
      let text = "";
      const decoder = new TextDecoder();
      while (!text.includes('"seq":37,')) {
        const next = await reader.read();
        if (next.done) throw new Error("缺少第 37 条");
        text += decoder.decode(next.value, { stream: true });
      }
      await reader.cancel();
      return new Response(text);
    };
    w.pending = w.generateChapterCandidate(w.input);
  });
  await page.waitForFunction(() => w.cursors.length === 2);
  const saved = await page.evaluate(async () => {
    const { artifact, run } = (await w.listProductionRuns(w.x.p))[0];
    return { seq: run.seq, text: artifact.content, cursors: w.cursors };
  });
  assert.deepEqual(saved.cursors, [0, 37]);
  assert.equal(saved.seq, 37);
  assert.equal(saved.text, chunks.slice(0, 37).join(""));
  const input = await page.evaluate(() => w.input);
  await tab.evaluate(input => { w.pending = w.generateChapterCandidate(input); }, input);
  await tab.waitForFunction(async () => (await w.db.productionRuns.where("status").equals("running").count()) === 1);
  await tab.waitForTimeout(150);
  release();
  const results = await Promise.all([tab, page].map(p => p.evaluate(() => w.pending)));
  assert.equal(results[0].id, results[1].id);
  assert.equal(results[0].content, chunks.join(""));
  assert.equal(calls.length - before, 1);
  assert.equal(await page.evaluate(id => w.db.candidates.where("runId").equals(id).count(), results[0].runId), 1);
  evidence.recovery = { disconnect: saved.seq, replayAfter: 35, deltas: chunks.length, exactMatch: true, candidates: 1, upstream: 1 };
  pass("第 37 条后断开，重放重叠两条，100 条增量逐字一致；双窗口只请求一次且只生成一个候选");

  mode = "checkpoint";
  const restored = await page.evaluate(async () => {
    const real = globalThis.fetch;
    let gap = false, reads = 0;
    globalThis.fetch = async (path, init) => {
      if (path.includes("/events?")) await new Promise(resolve => setTimeout(resolve, 150));
      if (path.includes("/runs/") && !path.includes("events?")) reads++;
      const result = await real(path, init);
      if (result.status === 409) gap = true;
      return result;
    };
    try { return { text: (await w.generateChapterCandidate(w.input)).content, gap, reads }; }
    finally { globalThis.fetch = real; }
  });
  assert.equal(restored.text, chunks.join(""));
  assert.ok(restored.gap && restored.reads > 0);
  pass("事件缓冲不足时读取完整检查点，输出一致");

  const begin = async () => {
    await page.evaluate(() => {
      w.pending = w.generateChapterCandidate(w.input).then(() => "unexpected", e => e.message);
    });
    for (let i = 0; i < 100; i++) {
      const ready = await page.evaluate(async () => {
        const [item] = await w.listProductionRuns(w.x.p);
        return item.run.status === "running" && item.run.seq > 0 && item.artifact.content === "部分稿";
      });
      if (ready) return;
      await page.waitForTimeout(25);
    }
    throw new Error("没有取得已写入的部分稿");
  };
  const partial = async status => {
    const result = await page.evaluate(async () => {
      const message = await w.pending;
      const [{ run, artifact }] = await w.listProductionRuns(w.x.p);
      w.check(message !== "unexpected" && artifact.isPartial && !run.candidateId, "产生了错误候选");
      w.check((await w.db.chapters.get(w.x.ch.id)).content === w.x.ch.content, "正文被修改");
      return { status: run.status, content: artifact.content, code: run.errorCode };
    });
    assert.equal(result.status, status);
    assert.equal(result.content, "部分稿");
    return result;
  };
  evidence.partials = [];
  mode = "cancel";
  await begin();
  await tab.getByRole("button", { name: "停止请求", exact: true }).click();
  evidence.partials.push(await partial("cancelled"));
  mode = "truncated";
  await page.evaluate(() => { w.pending = w.generateChapterCandidate(w.input).catch(e => e.message); });
  evidence.partials.push(await partial("truncated"));
  const retry = submissions.slice(-2);
  assert.equal(retry[0].runId, retry[1].runId);
  assert.notEqual(retry[0].attemptId, retry[1].attemptId);
  mode = "timeout";
  await streamConfig(550);
  await begin();
  evidence.partials.push(await partial("failed"));
  assert.equal(evidence.partials.at(-1).code, "timeout");
  pass("跨页停止、截断、总超时只保留部分稿，不修改正文");

  mode = "plain";
  reply = JSON.stringify({ keywords: ["回程"] });
  const dropped = calls.length;
  const result = await page.evaluate(async () => {
    const real = globalThis.fetch;
    let lost = false;
    globalThis.fetch = async (path, init) => {
      const response = await real(path, init);
      if (path.endsWith("/runs") && init.method === "POST") {
        lost = true;
        throw new TypeError("模拟创建成功后应答丢失");
      }
      return response;
    };
    try {
      const text = await w.generateRetrievalPlan(w.config, w.x.p, "再渡江", w.x.ch.id);
      return { text, lost };
    } finally { globalThis.fetch = real; }
  });
  assert.equal(result.lost, true);
  assert.equal(result.text.keywords[0], "回程");
  assert.equal(calls.length, dropped + 1);
  pass("创建请求应答丢失后只查询检查点，主动重试保留运行编号并更新尝试编号");

  await streamConfig();
  mode = "restart";
  await begin();
  const count = calls.length;
  await server.restart();
  evidence.partials.push(await partial("verify"));
  await tab.getByText("结果待核对", { exact: true }).waitFor();
  await tab.getByRole("button", { name: "恢复输出", exact: true }).click();
  await tab.getByRole("alert").waitFor();
  await page.evaluate(async () => {
    await w.reject(w.generateChapterCandidate(w.input), /核对/);
    const data = await w.backup(w.x.p);
    const copy = await w.backup(await w.restore(data));
    w.check(copy.productionRuns.every(r => r.status !== "verify" && r.status !== "running"), "导入后误恢复运行");
  });
  assert.equal(calls.length, count);
  assert.ok(!(await readFile(join(server.directory, "providers.json"), "utf8")).includes(key));
  assert.doesNotMatch(JSON.stringify(server.logs), /mock-s2-test-key|模拟正文|部分稿|渡江/);
  assert.deepEqual(external, []);
  assert.deepEqual(errors, []);
  pass("服务重启保留上次检查点，手动恢复与导入均无重发；配置、作品、导出和普通日志无测试密钥");
  await page.route("**/v1/**", route => route.abort());
  await page.evaluate(async () => {
    w.check(!(await w.getActiveConfig()), "离线仍取得配置");
    const fresh = await w.seed("离线写作");
    await w.save(fresh, "离线正文");
    w.check((await w.backup(fresh.p)).chapters[0].content === "离线正文", "离线保存导出失败");
  });
  pass("模型服务不可用时仍可手写、保存和导出");
  evidence.upstream = calls;
  evidence.browserRunPosts = submissions.length;
  evidence.externalBrowserRequests = external.length;
  evidence.logSample = server.logs.slice(0, 3);
  if (process.argv.includes("--evidence"))
    await writeFile(new URL("fixtures/stage2-gateway.json", import.meta.url), JSON.stringify(evidence, null, 2) + "\n");
} finally {
  await browser.close();
  await server.close();
}

import assert from "node:assert/strict";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { harness } from "./gatewayHarness.mjs";

const key = "local-mock-key";
const client = "mock-unique-workspace";
const calls = [], errors = [];
let unsupported = false;
const server = await harness((body, res, req) => {
  calls.push({ path: req.url, method: req.method, body, client: req.headers["x-client-name"],
    agent: req.headers["user-agent"], authorized: req.headers.authorization === "Bearer " + key });
  if (req.method === "GET") {
    if (unsupported) { res.writeHead(404); res.end(key); return; }
    const data = Array.from({ length: 12 }, (_, i) => ({ id: "writer/novel-" + (i + 1) }));
    res.end(JSON.stringify({ data: data.concat(data[0]) }));
  } else {
    res.end("data: " + JSON.stringify({ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] }) + "\n\n");
  }
});
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1380, height: 960 } });
  page.setDefaultTimeout(6000);
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => {
    if (route.request().url().startsWith(server.base + "/")) return route.continue();
    errors.push("非同源请求");
    return route.abort();
  });
  const shot = async name => {
    if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, name + ".png") });
  };
  const btn = name => page.getByRole("button", { name, exact: true });
  const field = name => page.getByLabel(name, { exact: true });
  const advanced = page.locator("summary").filter({ hasText: "附加参数" });
  await page.goto(server.base + "/settings/ai");
  await field("Base URL").fill(server.baseUrl);
  await field("API Key").fill(key);
  await shot("relay-new");
  // 兼容已更新网页仍连接 2.0 网关的场景，目录请求不会涉及任何生成任务。
  await page.route("**/v1/providers/*/models", route =>
    route.fulfill({ status: 404, json: { code: "missing" } }), { times: 1 });
  await btn("显示").click();
  await btn("连接并获取模型").click();
  await page.getByText(/本机网关不支持此接口/).waitFor();
  assert.equal(await field("API Key").getAttribute("type"), "password");
  assert.equal(await page.getByText(/请核对已有结果/).count(), 0);
  assert.equal(calls.length, 0);
  console.log("✓ 旧版网关 404 提示重启网关，不误报生成失败，自动隐藏密钥");
  await btn("连接并获取模型").click();
  await field("可用模型").waitFor();
  assert.equal(calls.length, 1);
  assert.ok(calls[0].authorized && calls[0].method === "GET" && calls[0].path === "/v1/models" && !calls[0].body);
  assert.equal(await field("可用模型").locator("option").count(), 13);
  await field("搜索模型").fill("novel-12");
  assert.equal(await field("可用模型").locator("option").count(), 2);
  await field("可用模型").selectOption("writer/novel-12");
  await shot("relay-picker");
  assert.equal(calls.length, 1);
  console.log("✓ 首次连接仅输入 URL 与密钥，目录去重、搜索和选择均未发送聊天消息");

  await advanced.click();
  await page.locator("#extraBody").fill("top_k: 20\nrepetition_penalty: 1.1\nfrequency_penalty: 0.3");
  await page.locator("#excludeBody").fill("- frequency_penalty\n- presence_penalty\n- temperature");
  await page.locator("#extraHeaders").fill("User-Agent: NovelWorkbench/1.0\nX-Client-Name: " + client);
  assert.equal(await field("可用模型").count(), 0);
  await advanced.evaluate(el => el.scrollIntoView({ block: "start" }));
  await shot("relay-params");
  await btn("连接并获取模型").click();
  await field("可用模型").waitFor();
  assert.equal(await field("可用模型").inputValue(), "writer/novel-12");
  assert.equal(calls.at(-1).client, client);
  await btn("测试连接").click();
  await page.getByText(/连接成功，耗时/).waitFor();
  const chat = calls.at(-1);
  assert.ok(chat.authorized && chat.agent === "NovelWorkbench/1.0" && chat.client === client);
  assert.equal(chat.path, "/v1/chat/completions");
  assert.equal(chat.body.model, "writer/novel-12");
  assert.equal(chat.body.top_k, 20);
  assert.equal(chat.body.repetition_penalty, 1.1);
  assert.ok(!("frequency_penalty" in chat.body || "temperature" in chat.body));
  await btn("保存预设").click();
  await page.getByText(/预设已保存/).waitFor();
  await server.restart();
  await page.reload();
  await btn("连接并获取模型").waitFor();
  assert.equal(await field("模型").inputValue(), "writer/novel-12");
  assert.equal(await field("API Key").inputValue(), "");
  await advanced.click();
  assert.equal(await page.locator("#extraHeaders").inputValue(), "");
  assert.match(await page.locator("#extraHeaders").getAttribute("placeholder"), /已保存/);
  assert.match(await page.locator("#excludeBody").inputValue(), /temperature/);
  await btn("连接并获取模型").click();
  await field("可用模型").waitFor();
  assert.ok(calls.at(-1).authorized && calls.at(-1).client === client);
  const metadata = await readFile(join(server.directory, "providers.json"), "utf8");
  for (const text of [metadata, JSON.stringify(server.logs), await page.content()])
    assert.ok(!text.includes(key) && !text.includes(client));
  console.log("✓ YAML 参数进入真实测试请求，保存重启后可复用凭据和请求头，元数据与页面无私密值");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await shot("relay-mobile");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.locator("#extraHeaders").fill("X-Client-Name: tmp-client");
  await field("Base URL").fill(server.baseUrl + "/other");
  assert.equal(await page.locator("#extraHeaders").inputValue(), "");
  assert.equal(await field("可用模型").count(), 0);
  await field("API Key").fill(key);
  unsupported = true;
  await btn("连接并获取模型").click();
  await page.getByText(/没有返回兼容的模型列表/).waitFor();
  assert.equal(calls.at(-1).client, undefined);
  await field("模型").fill("manual-model");
  await btn("保存预设").click();
  await page.getByText(/预设已保存/).waitFor();
  assert.equal(calls.filter(c => c.method === "POST").length, 1);
  assert.deepEqual(errors, []);
  console.log("✓ 手机布局可用，新地址清除旧列表和标头，目录不支持时可手动配置");
} finally {
  await browser.close();
  await server.close();
}

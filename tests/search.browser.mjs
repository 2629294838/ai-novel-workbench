import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { harness } from "./gatewayHarness.mjs";
import { loadWorkspace } from "./workspaceHarness.mjs";

const searches = [],
  chats = [];
const secret = "book-private-marker",
  password = "search-private-key";
const articleTitle = "邮驿制度研究";
const example = "驿舍可以为过往使者提供住宿。";
const input = "我想写一个在驿站长大的少年，他该怎样认识第一个朋友？";
const answer =
  "**从一匹迷路的马开始**\n\n少年替人看马时，第一次遇到那个比他还小的旅客。孩子没有问他叫什么，只问他有没有见过一匹白马。\n\n可以让两人轮流照料小马，在各自讲述的故事里，慢慢发现对方也在等一个迟迟未归的人。";
const live = process.env.LIVE_OPENALEX === "1";
const started = Promise.withResolvers(),
  cancelled = Promise.withResolvers();
const deadline = (promise) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("搜索状态未按时变化")), 3500).unref()),
  ]);
const searchFetch = async (url, init) => {
  const target = new URL(url),
    query = init.body ? JSON.parse(init.body).query : target.searchParams.get("search");
  searches.push({ url: String(url), body: init.body, query });
  if (live && target.hostname === "api.openalex.org" && query === "丝绸之路") return fetch(url, init);
  if (query === "慢查询")
    return new Promise((_, reject) => {
      started.resolve();
      init.signal.addEventListener("abort", () => {
        cancelled.resolve();
        reject(new Error("cancelled"));
      });
    });
  if (query === "失败") return new Response("mock failure", { status: 429 });
  if (query === "无结果") return Response.json({ results: [] });
  const items = [
    { title: articleTitle, content: example, url: "https://example.org/relay", published_date: "2024-01-20" },
    { title: "江南驿路", content: "不选择的内容", url: "https://example.org/route" },
  ];
  if (target.hostname === "api.openalex.org")
    return Response.json({
      results: items.map((i) => ({
        title: i.title,
        id: i.url,
        abstract_inverted_index: { [i.content]: [0] },
      })),
    });
  if (new Headers(init.headers).get("authorization") !== "Bearer " + password)
    return new Response("", { status: 401 });
  if (target.hostname === "api.bochaai.com")
    return Response.json({
      code: 200,
      data: { webPages: { value: items.map((i) => ({ ...i, name: i.title, summary: i.content })) } },
    });
  return Response.json({ results: items });
};
const server = await harness(
  async (body, res) => {
    chats.push(body);
    const content =
      body.messages.at(-1).content === "展开讨论"
        ? "**长回复开头**\n" + ("车马走过石桥。".repeat(16) + "\n").repeat(20) + "长回复末尾"
        : chats.length === 1
          ? answer
          : JSON.stringify(body).includes(example)
            ? "可以安排一名投宿的旅人 [网1]。"
            : "继续讨论。";
    res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }));
  },
  undefined,
  false,
  searchFetch,
);
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1470, height: 804 } });
page.setDefaultTimeout(8000);
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
const by = (role, name) => page.getByRole(role, { name, exact: true });
const action = (name) => by("button", name).click();
const field = (name) => page.getByLabel(name, { exact: true });
const see = (text) => page.getByText(text, { exact: true }).first().waitFor();
const toggle = by("switch", "联网搜索");
const shot = async (name) => {
  if (process.env.SCREENSHOTS) {
    await mkdir(process.env.SCREENSHOTS, { recursive: true });
    await page.screenshot({ path: join(process.env.SCREENSHOTS, "search-" + name + ".png") });
  }
};
const ask = async (q) => {
  await field("核对关键词").fill(q);
  await action("查询");
};
const send = async (text) => {
  await field("创作对话输入").fill(text);
  await action("发送");
};
try {
  await page.goto(server.base + "/projects");
  await loadWorkspace(page);
  const alt = await page.evaluate(async (baseUrl) => {
    const save = (name, model) =>
      w.saveConfig({
        name,
        model,
        temperature: 0.3,
        apiKey: "mock-only",
        baseUrl,
        storage: "system",
        supportsStreaming: false,
        contextWindow: 32000,
        maxTokens: 6000,
      });
    await save("日常讨论", "mock-01");
    return (await save("深度思考", "mock-02")).id;
  }, server.baseUrl);
  await page.goto(server.base + "/assistant");
  await action("开始自由构思");
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute("aria-checked"), "false");
  await send(input);
  await see("从一匹迷路的马开始");
  assert.equal(searches.length, 0);
  const region = by("region", "对话内容");
  const box = await region.boundingBox();
  assert.ok(box.height > 570 && box.width > 980, JSON.stringify(box));
  await action("收起会话列表");
  assert.ok((await region.boundingBox()).width > box.width + 150);
  await action("展开会话列表");
  await shot("chat");
  console.log("✓ 默认关闭，普通聊天零搜索，消息可视范围与会话栏收放");
  await field("创作对话输入").fill("能否帮我查查唐代驿站怎么接待客人？ " + secret);
  await toggle.click();
  await field("核对关键词").waitFor();
  assert.equal(searches.length, 0);
  if (live) {
    await ask("丝绸之路");
    await page.getByRole("checkbox").first().waitFor({ timeout: 20000 });
    assert.ok((await page.getByRole("checkbox").count()) > 0);
    console.log("✓ 真实 OpenAlex 仅查询公开词，取得文献", await page.getByRole("checkbox").count());
  }
  await ask("驿站");
  await field("引用 " + articleTitle).check();
  await action("引用 1 项，返回对话");
  await toggle.click();
  assert.equal(await toggle.getAttribute("aria-checked"), "false");
  await send("我先自己想想。");
  await see("继续讨论。");
  assert.doesNotMatch(JSON.stringify(chats.at(-1)), /驿舍可以|联网检索摘要/);
  console.log("✓ 打开不自动外发，关闭清除所选来源，未发送的书稿未进入搜索");
  await field("创作对话输入").fill("帮我看看历史上驿站的用途。");
  await toggle.click();
  await field("搜索服务").selectOption("bocha");
  await field("搜索密钥").fill(password);
  await field("搜索密钥保存方式").selectOption("system");
  await action("保存密钥");
  await see("已存入系统凭据库");
  await ask("唐代 驿站");
  await field("引用 " + articleTitle).check();
  await shot("sources");
  await action("引用 1 项，返回对话");
  const switched = page.waitForResponse(
    (r) =>
      r.url().endsWith("/assistant") &&
      r.request().method() === "POST" &&
      r.request().postDataJSON()?.action === "model",
  );
  await field("对话模型").selectOption(alt);
  await switched;
  await see("仅本会话生效。下次请求会把相关对话和取材发给所选模型。");
  const count = searches.length;
  await action("发送");
  await by("link", "[网1]").waitFor();
  assert.equal(await by("link", "[网1]").getAttribute("href"), "https://example.org/relay");
  assert.equal(chats.at(-1).model, "mock-02");
  assert.equal(searches.length, count);
  assert.ok(JSON.stringify(chats.at(-1)).includes(example));
  assert.doesNotMatch(JSON.stringify(chats), /不选择的内容|search-private-key/);
  assert.doesNotMatch(JSON.stringify(searches), /book-private-marker|mock-only|小说|少年|旅人/);
  await page.getByText("本轮联网来源 · 1").click();
  const link = page.getByRole("link", { name: /邮驿制度研究/ });
  assert.equal(await link.getAttribute("href"), "https://example.org/relay");
  await shot("evidence");
  await page.reload();
  await by("link", "[网1]").waitFor();
  assert.equal(await by("link", "[网1]").getAttribute("href"), "https://example.org/relay");
  assert.equal(await toggle.getAttribute("aria-checked"), "false");
  await page.getByText("本轮联网来源 · 1").click();
  await link.waitFor();
  assert.equal(searches.length, count);
  console.log("✓ 博查独立密钥、换模型不重复查询、只送勾选结果，刷新保留来源并关闭联网");
  await toggle.click();
  await see("已存入系统凭据库");
  page.once("dialog", (d) => d.accept());
  await action("删除密钥");
  await field("搜索密钥").waitFor();
  await field("搜索服务").selectOption("openalex");
  await ask("失败");
  await see("搜索服务限流，请稍后重试。");
  await ask("无结果");
  await see("未找到结果。可精简关键词或更换服务。");
  await ask("慢查询");
  await deadline(started.promise);
  await action("取消查询");
  await by("button", "查询").waitFor();
  await deadline(cancelled.promise);
  assert.equal(searches.filter((s) => s.query === "慢查询").length, 1);
  await action("关闭联网");
  assert.equal(await toggle.getAttribute("aria-checked"), "false");
  console.log("✓ 删除凭据、空结果、限流、主动取消与关闭均可恢复普通聊天");
  await page.setViewportSize({ width: 390, height: 844 });
  await toggle.click();
  await ask("驿站");
  await field("引用 " + articleTitle).check();
  await shot("mobile");
  await action("引用 1 项，返回对话");
  await action("已选 1 项");
  await action("清空结果");
  await page.keyboard.press("Escape");
  await by("complementary", "联网搜索面板").waitFor({ state: "hidden" });
  assert.equal(await by("button", "查资料").count(), 1);
  assert.ok(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <= innerWidth &&
        document.documentElement.scrollHeight <= innerHeight + 1,
    ),
  );
  await action("会话");
  await action("＋ 新建对话");
  await see("从一个念头开始");
  assert.equal(await toggle.getAttribute("aria-checked"), "false");
  assert.deepEqual(errors, []);
  console.log("✓ 手机引用、复查和移除，无页面横溢，切换会话不继承联网状态");
  await send("展开讨论");
  await see("长回复开头");
  await by("button", "↓ 回到最新").waitFor();
  const top = await page.getByText("长回复开头").boundingBox();
  const history = await region.boundingBox();
  assert.ok(top.y >= history.y && top.y < history.y + 100);
  await action("↓ 回到最新");
  assert.ok(await region.evaluate((r) => r.scrollHeight - r.scrollTop - r.clientHeight < 2));
  await region.evaluate((r) => (r.scrollTop = 0));
  await by("button", "↓ 回到最新").waitFor();
  await field("创作对话输入").fill("草稿换行\n".repeat(12));
  assert.ok(await region.evaluate((r) => r.scrollTop < 2));
  console.log("✓ 长回复从开头读，回到最新和向上翻阅后继续输入均正常");
  await page.setViewportSize({ width: 1470, height: 804 });
  await loadWorkspace(page);
  const p = await page.evaluate(async () => (await w.createProject("渡口")).id);
  await page.goto(server.base + "/projects/" + p + "/assistant");
  await action("开始作品讨论");
  await field("创作对话输入").fill("写一段渡口的场景");
  await toggle.click();
  await field("搜索服务").selectOption("tavily");
  await field("搜索密钥").fill(password);
  await action("保存密钥");
  await see("本次服务已配置");
  await ask("渡口");
  await field("引用 " + articleTitle).check();
  await action("引用 1 项，返回对话");
  await action("预览对话取材");
  await page.getByText("本轮联网来源 · 1").waitFor();
  await action("关闭侧栏");
  await toggle.click();
  assert.equal(await by("button", "取消本次预览").count(), 0);
  await action("发送");
  await see("继续讨论。");
  assert.doesNotMatch(JSON.stringify(chats.at(-1)), /驿舍可以|联网检索摘要/);
  assert.deepEqual(errors, []);
  console.log("✓ 作品讨论通过 Tavily 选择摘要，取材预览后关闭联网不会发送旧来源");
} catch (e) {
  console.error((await page.locator("body").innerText()).slice(-850), errors);
  await shot("error");
  throw e;
} finally {
  await browser.close();
  await server.close();
}

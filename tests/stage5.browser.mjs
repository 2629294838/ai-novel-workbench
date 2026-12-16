import assert from "node:assert/strict";
import { chromium } from "playwright";
import { harness } from "./gatewayHarness.mjs";
import { loadWorkspace } from "./workspaceHarness.mjs";

const sent = [];
const server = await harness(async (body, res) => {
  sent.push(body.messages);
  res.end(JSON.stringify({ choices: [{ message: { content: "秋雨。" }, finish_reason: "stop" }] }));
});
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1360, height: 960 } });
page.setDefaultTimeout(16000);
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
const button = (name) => page.getByRole("button", { name, exact: true });
try {
  await page.goto(server.base + "/projects");
  await loadWorkspace(page);
  const book = await page.evaluate(async (baseUrl) => {
    w.config = await w.saveConfig({
      name: "写作",
      model: "mock",
      temperature: 0.5,
      apiKey: "mock-test-key",
      baseUrl,
      storage: "system",
      supportsStreaming: false,
      contextWindow: 32000,
      maxTokens: 6000,
    });
    const p = (await w.createProject("云上旧事")).id;
    const first = (await w.createVolume(p, { title: "塔下" })).id;
    const v = (await w.createVolume(p, { title: "寻访" })).id;
    const a = await w.createChapter(p, {
      content: "白塔下的承诺。\nHIDDEN_SECRET",
      volumeId: first,
      userIdea: "回忆",
    });
    const ch = await w.createChapter(p, { content: "秋雨", volumeId: v, userIdea: "雪色高楼旁的旧约" });
    await w.plan(p, v, ch.id, ch.title);
    await w.reviewMemory(p, {
      status: "confirmed",
      data: {
        kind: "event",
        subject: "旅人",
        predicate: "曾经",
        value: "赴约",
        paragraph: "p1",
        quote: "白塔下的承诺。",
        sourceId: a.id,
        sourceType: "chapter",
        sourceRevision: a.revision,
        includeQuote: true,
        after: a.id,
        reader: a.id,
        public: true,
      },
    });
    return { p, v, ch };
  }, server.baseUrl);
  const path = server.base + "/projects/" + book.p;
  await page.goto(path + "/memory");
  const enable = button("启用本机语义检索");
  await enable.waitFor();
  page.once("dialog", async (d) => {
    assert.match(d.message(), /云上旧事.*已保存正文/s);
    await d.dismiss();
  });
  await enable.click();
  page.once("dialog", (d) => d.accept());
  await enable.click();
  const panel = page.getByRole("region", { name: "本机语义检索" });
  await panel.getByText("可用", { exact: true }).waitFor();
  assert.equal(sent.length, 0);
  await page.getByPlaceholder("例如，白塔").fill("雪色高楼旁的旧约");
  await button("查找").click();
  await page
    .getByText(/语义 #1/)
    .first()
    .waitFor();
  await page.getByRole("blockquote").filter({ hasText: "白塔下的承诺" }).first().waitFor();
  await page.screenshot({ path: "/tmp/anw5.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByLabel("仅用全文与别名").check();
  await button("查找").click();
  await page.getByText(/未找到依据/).waitFor();
  await page.setViewportSize({ width: 1360, height: 960 });
  console.log("✓ 取消授权、本机启用、同义原句、仅全文与窄屏，未调用创作端");
  await server.restart();
  await page.goto(path + "/workbench?chapterId=" + book.ch.id);
  await button("取材").click();
  await page.getByPlaceholder("输入本章想法...").fill("雪色高楼旁的旧约");
  await button("生成上下文包").click();
  await page.getByText(/相较仅全文，增加 1 条/).waitFor();
  await button("切回仅全文").click();
  await button("尝试混合检索").click();
  await page.getByText(/相较仅全文，增加 1 条/).waitFor();
  assert.equal(sent.length, 0);
  await loadWorkspace(page);
  const messages = await page.evaluate(async (x) => {
    const input = await w.preview(x, undefined, "雪色高楼旁的旧约");
    const candidate = await w.generateChapterCandidate(input);
    w.testCandidate = candidate.id;
    const data = await w.backup(x.p);
    const snapshot = data.contextSnapshots.find((s) => s.id === candidate.contextSnapshotId);
    w.check(snapshot.memory.trace.mode === "hybrid", "缺少取证记录");
    return snapshot.messages;
  }, book);
  assert.deepEqual(sent, [messages]);
  assert.match(JSON.stringify(messages), /白塔下的承诺/);
  assert.doesNotMatch(JSON.stringify(messages), /HIDDEN_SECRET/);
  console.log("✓ 重启复用索引、B/C 切换、正文请求和快照一致，未发送相邻秘密");
  const candidateId = await page.evaluate(() => w.testCandidate);
  await page.goto(path + "/memory");
  await button("重建向量").click();
  await panel.getByText("可用", { exact: true }).waitFor();
  await button("关闭语义检索").click();
  await enable.waitFor();
  page.once("dialog", (d) => d.accept());
  await button("清除向量").click();
  await button("清除向量").waitFor({ state: "detached" });
  await page.reload();
  await enable.waitFor();
  await loadWorkspace(page);
  assert.equal(sent.length, 1);
  const adopted = await page.evaluate(
    async ({ book, candidateId }) => (await w.adoptChapterCandidate(book.p, candidateId)).chapter.content,
    { book, candidateId },
  );
  assert.equal(adopted, "秋雨。");
  await page.waitForFunction(
    async (p) => (await w.listPostAdoptionTasks(p)).some((t) => t.status === "succeeded"),
    book.p,
  );
  assert.equal(sent.length, 2);
  assert.match(sent[1][0].content, /章节记忆整理/);
  assert.deepEqual(errors, []);
  console.log("✓ 重建、关闭、清除与刷新后保持关闭，既有候选稿仍可核验采纳");
} catch (err) {
  console.error(
    errors,
    await page
      .locator("body")
      .innerText()
      .then((v) => v.slice(0, 900)),
  );
  await page.screenshot({ path: "/tmp/anw5-error.png" });
  throw err;
} finally {
  await browser.close();
  await server.close();
}

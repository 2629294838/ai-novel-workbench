import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { harness } from "./gatewayHarness.mjs";
import { loadWorkspace } from "./workspaceHarness.mjs";

const fixture = JSON.parse(await readFile(new URL("fixtures/project-v4.json", import.meta.url)));
let response = "来自后端的候选";
const calls = [];
const server = await harness(async (body, res) => {
  calls.push(body.model);
  const content = response;
  await new Promise(resolve => setTimeout(resolve, 450));
  res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }));
});
const browser = await chromium.launch();
const errors = [];
async function eventually(read) {
  for (let i = 0; i < 80; i++) {
    if (await read()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail("等待后台提交超时");
}
async function open() {
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  context.setDefaultTimeout(9500);
  await context.route("**/*", route => route.request().url().startsWith(server.base + "/") ? route.continue() : route.abort());
  context.on("page", page => page.on("pageerror", e => { errors.push(e.message); console.error(e.message); }));
  const page = await context.newPage();
  await page.goto(server.base + "/projects");
  await loadWorkspace(page, fixture);
  return page;
}
try {
  let page = await open();
  const button = name => page.getByRole("button", { name, exact: true });
  const editor = () => page.getByPlaceholder(/章节正文将在/);
  const book = await page.evaluate(async baseUrl => {
    w.check(!w.legacyTest, "未连接 SQLite");
    w.config = await w.saveConfig({ name: "测试", model: "mock", temperature: 0.5, apiKey: "mock-test-key", baseUrl,
      storage: "system", supportsStreaming: false, contextWindow: 32000, maxTokens: 4000 });
    const old = await import("/src/features/projects/projectStore.ts");
    await old.createProject("旧版测试书");
    w.check((await w.listProjects()).length === 0, "意外迁移旧书");
    const x = await w.seed("渡口");
    w.check(await w.db.projects.count() === 1, "SQLite 写入污染旧库");
    return x;
  }, server.baseUrl);
  await page.reload();
  await page.getByText(/浏览器旧作品/).click();
  await button("复制到本机书库").click();
  await page.getByText("已恢复为独立作品，原作品保留。").waitFor();
  console.log("✓ 新书直存 SQLite，旧书按需复制");
  const url = server.base + "/projects/" + book.p + "/workbench?chapterId=" + book.ch.id;
  await page.goto(url);
  await editor().fill("第一份正式稿");
  await page.getByText(/编辑副本已保存/).waitFor();
  await button("保存修改").click();
  await page.getByText(/正式正文已保存 · v2/).waitFor();
  await page.context().close();
  await server.restart();
  page = await open();
  await page.goto(url);
  await editor().waitFor();
  assert.equal(await editor().inputValue(), "第一份正式稿");
  await loadWorkspace(page, fixture);
  assert.equal(await page.evaluate(() => w.db.projects.count()), 0);
  console.log("✓ 清空浏览器环境并重启服务，正式正文与版本仍可读");
  await page.route("**/v1/workspace/saveDraft", route => route.abort());
  await editor().fill("断线的文字");
  await page.getByText(/待同步，已在本浏览器保留副本/).waitFor();
  assert.equal(await page.evaluate(id => w.getChapter(id).then(c => c.content), book.ch.id), "第一份正式稿");
  await page.unroute("**/v1/workspace/saveDraft");
  await button("重试保存编辑副本").click();
  await page.getByText(/编辑副本已保存/).waitFor();
  await page.reload();
  await editor().waitFor();
  assert.equal(await editor().inputValue(), "断线的文字");
  await button("保存修改").click();
  await page.getByText(/正式正文已保存 · v3/).waitFor();
  console.log("✓ 断线编辑只保留本机待同步副本，重新连接后显式同步");
  await loadWorkspace(page, fixture);
  const x = await page.evaluate(async () => {
    const x = await w.seed("关页继续");
    const input = await w.preview(x);
    const started = await w.prepareChapter(input);
    return { ...x, run: started.run };
  });
  await page.context().close();
  page = await open();
  await eventually(() => page.evaluate(x => w.getLatestPendingCandidate(x.p, x.ch.id), x));
  response = "章后记忆";
  const taskId = await page.evaluate(async x => {
    const candidate = await w.getLatestPendingCandidate(x.p, x.ch.id);
    w.check(candidate.content === "来自后端的候选", "候选稿内容不符");
    const { receipt } = await w.adoptChapterCandidate(x.p, candidate.id);
    const again = await w.adoptChapterCandidate(x.p, candidate.id);
    w.check(again.receipt.id === receipt.id, "重复采纳回执不一致");
    return receipt.postAdoptionTaskIds[0];
  }, x);
  await page.context().close();
  page = await open();
  await eventually(() => page.evaluate(async ({ p, taskId }) => (await w.listPostAdoptionTasks(p))
    .some(t => t.id === taskId && t.status === "succeeded"), { p: x.p, taskId }));
  assert.equal(calls.length, 2);
  const data = await page.evaluate(p => w.backup(p), x.p);
  assert.equal(data.adoptionReceipts.length, 1);
  assert.equal(data.chapters[0].content, "来自后端的候选");
  assert.ok(data.documents.some(d => d.content === "章后记忆"));
  assert.ok(!JSON.stringify(data).includes("mock-test-key"));
  console.log("✓ 关页后生成候选、采纳后自动记忆，各一次请求和一个回执");
  await button("立即备份").click();
  await page.getByText(/已创建并校验/).waitFor();
  await page.getByText("从备份恢复作品").click();
  await page.getByLabel("选择书库快照").selectOption({ index: 1 });
  await page.locator("details div").filter({ hasText: "关页继续" }).getByText("恢复为新作品").click();
  await page.getByText("关页继续（恢复副本）", { exact: true }).waitFor();
  await page.evaluate(async data => {
    const all = await w.listProjects();
    const restored = await w.backup(all.find(p => p.title === "关页继续（恢复副本）").id);
    w.check(restored.chapters[0].content === data.chapters[0].content, "恢复正文不一致");
    w.check(restored.chapters[0].id !== data.chapters[0].id, "恢复沿用原章 ID");
    w.check(restored.adoptionReceipts[0].candidateId === restored.candidates[0].id, "回执丢失");
    w.check(restored.chapterVersions.length === data.chapterVersions.length, "版本丢失");
    w.check((await w.backup(data.project.id)).chapters[0].content === data.chapters[0].content, "恢复覆盖原作");
    const v4 = await w.restore(w.fixture);
    w.check((await w.backup(v4)).chapters.length === w.fixture.chapters.length, "旧版导入失败");
  }, data);
  if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, "storage.png") });
  console.log("✓ 手动在线备份、校验、独立恢复和 v4 项目包导入");
  await page.evaluate(async () => {
    const x = await w.seed("正常成稿");
    const candidate = await w.generateChapterCandidate(await w.preview(x));
    w.check(candidate.content === "章后记忆", "在线订阅失败");
  });
  const unknown = await page.evaluate(async () => {
    const x = await w.seed("中途重启");
    await w.prepareChapter(await w.preview(x));
    return x;
  });
  await server.restart();
  await page.reload();
  await loadWorkspace(page, fixture);
  assert.equal(await page.evaluate(async p => (await w.backup(p)).productionRuns[0].status, unknown.p), "verify");
  await page.waitForTimeout(550);
  assert.equal(calls.length, 4);
  console.log("✓ 在线生成使用 SSE，服务重启未决执行转待核对且未重发");
  response = "靠岸后再揭开谜底";
  await page.evaluate(async ({ p, v }) => {
    const session = await w.appendVolumePlanningMessage(p, v, { role: "user", content: "怎么过河" });
    void w.completePlanning(w.config, p, v, session.messages.at(-1).id, "reply");
  }, book);
  await eventually(() => calls.length === 5);
  await page.context().close();
  page = await open();
  await eventually(() => page.evaluate(async ({ p, v }) => {
    const session = await w.getVolumePlanningSession(p, v);
    return session.messages.at(-1)?.content === "靠岸后再揭开谜底";
  }, book));
  console.log("✓ 关闭卷策划页面后回复仍写入原会话");

  await page.goto(url);
  await editor().fill("本页保留未提交文字");
  await page.getByText(/编辑副本已保存/).waitFor();
  await loadWorkspace(page, fixture);
  await page.evaluate(async ({ p, ch, v }) => {
    const current = await w.getChapter(ch.id);
    await w.save({ p, ch: current, v }, "另一页已提交文字");
  }, book);
  await button("保存修改").click();
  await page.getByText(/正式正文已更新，请对照/).waitFor();
  assert.equal(await page.getByLabel(/最新正式稿/).inputValue(), "另一页已提交文字");
  assert.equal(await page.getByLabel(/本页编辑稿/).inputValue(), "本页保留未提交文字");
  await page.route("**/v1/workspace/listProjects", route => route.abort());
  await page.goto(server.base + "/projects");
  await button("重新连接").waitFor();
  assert.equal(await page.getByText(/还没有作品/).count(), 0);
  await page.unroute("**/v1/workspace/listProjects");
  await button("重新连接").click();
  await page.getByText("渡口", { exact: true }).waitFor();
  console.log("✓ 保存冲突可对照三份正文，服务不可用时不误报空库");
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await server.close();
}

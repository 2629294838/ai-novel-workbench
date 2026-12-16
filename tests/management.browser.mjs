import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium } from "playwright";
import { harness } from "./gatewayHarness.mjs";
import { loadWorkspace } from "./workspaceHarness.mjs";

const calls = [];
const server = await harness((body, res) => { calls.push(body); res.end(); });
const browser = await chromium.launch();
try {
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(6000);
  const button = name => page.getByRole("button", { name, exact: true });
  const text = name => page.getByText(name, { exact: true });
  const go = async () => { await page.goto(server.base + "/projects"); await loadWorkspace(page); };
  async function dialog(name, accept, message) {
    const shown = page.waitForEvent("dialog");
    const clicked = button(name).click();
    const prompt = await shown;
    const body = prompt.message();
    if (accept === false) await prompt.dismiss();
    else await prompt.accept(typeof accept === "string" ? accept : undefined);
    await clicked;
    assert.match(body, message);
  }
  const shot = async name => {
    if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, name + ".png") });
  };
  await go();
  const book = await page.evaluate(async () => {
    const old = await import("/src/features/projects/projectStore.ts");
    const first = await old.createProject("旧本");
    const chapter = await import("/src/features/workbench/chapterStore.ts");
    await chapter.createChapter(first.id, { title: "旧章", content: "浏览器里的文字", userIdea: "" });
    await w.db.aiConfigs.add({ id: "old", version: 1, model: "本地测试", name: "浏览器配置",
      baseUrl: "http://127.0.0.1:1", apiKey: "fake-key" });
    return w.seed("新书");
  });
  await go();
  const panel = page.getByRole("region", { name: "书库与备份" });
  const second = await page.context().newPage();
  await second.goto(server.base + "/projects");
  const secondPanel = second.getByRole("region", { name: "书库与备份" });
  await secondPanel.waitFor();
  await button("关闭书库与备份").click();
  await panel.waitFor({ state: "hidden" });
  await secondPanel.waitFor({ state: "hidden" });
  await page.reload();
  await button("书库与备份").waitFor();
  assert.equal(await panel.count(), 0);
  await button("书库与备份").click();
  await secondPanel.waitFor();
  await second.close();
  await page.reload();
  await panel.waitFor();
  await loadWorkspace(page);
  assert.equal(await page.evaluate(() => w.db.projects.count()), 1);
  await page.getByText(/浏览器旧作品/).click();
  await button("重命名旧书").click();
  await page.getByLabel("旧书名称").fill("保留下来的旧本");
  await button("保存名称").click();
  await text("保留下来的旧本").waitFor();
  await button("复制到本机书库").click();
  await page.getByRole("heading", { name: "保留下来的旧本" }).waitFor();
  await dialog("删除旧书", false, /当前浏览器/);
  await button("删除旧书").waitFor();
  await shot("book-storage");
  await dialog("删除旧书", true, /本机书库中的副本/);
  await button("删除旧书").waitFor({ state: "hidden" });
  await loadWorkspace(page);
  await page.evaluate(async () => {
    w.check(await w.db.projects.count() === 0 && await w.db.chapters.count() === 0, "旧库有残留");
    w.check(await w.db.aiConfigs.count() === 1, "删除旧书误删旧配置");
    const clone = (await w.listProjects()).find(p => p.title === "保留下来的旧本");
    w.check((await w.backup(clone.id)).chapters[0].content === "浏览器里的文字", "删除旧书影响副本");
  });
  console.log("✓ 关闭和重新打开均跨刷新保留，旧书改名、复制、取消删除、确认删除互不影响");

  await button("立即备份").click();
  await text("已创建并校验书库快照。").waitFor();
  await button("关闭书库提示").click();
  await page.getByText(/从备份恢复作品/).click();
  await dialog("暂停自动备份", false, /自动备份/);
  await dialog("暂停自动备份", true, /已有备份保留/);
  await button("开启自动备份").waitFor();
  await button("关闭书库与备份").click();
  await button("书库与备份 · 自动备份已暂停").click();
  await page.getByText(/从备份恢复作品/).click();
  await button("开启自动备份").waitFor();
  const select = page.getByLabel("选择书库快照");
  await select.selectOption({ index: 1 });
  await button("重命名备份").click();
  await page.getByLabel("备份名称").fill("修订前");
  await button("保存名称").click();
  await text("已更新备份名称。").waitFor();
  await server.restart();
  await go();
  await page.getByText(/从备份恢复作品/).click();
  await button("开启自动备份").waitFor();
  await select.selectOption({ index: 1 });
  await page.getByRole("button", { name: "恢复为新作品" }).first().waitFor();
  assert.match(await select.locator("option:checked").innerText(), /修订前/);
  await page.setViewportSize({ width: 390, height: 844 });
  await shot("book-storage-mobile");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await dialog("删除备份", false, /修订前/);
  assert.equal(await select.locator("option").count(), 2);
  await dialog("删除备份", true, /整库快照/);
  await select.waitFor({ state: "hidden" });
  await button("开启自动备份").click();
  await button("暂停自动备份").waitFor();
  await go();
  assert.equal(await page.evaluate(async () => (await w.listProjects()).length), 2);
  console.log("✓ 备份可改名或删除，暂停自动备份后重启保留设置，手机可用");

  await page.setViewportSize({ width: 1360, height: 900 });
  await button("编辑作品「新书」").click();
  await page.getByLabel("作品简介").fill("远行之前");
  await button("保存").click();
  await text("远行之前").waitFor();
  await page.goto(server.base + "/settings/ai");
  await dialog("删除旧配置", true, /本地密钥/);
  await button("删除旧配置").waitFor({ state: "hidden" });
  await loadWorkspace(page);
  assert.equal(await page.evaluate(() => w.db.aiConfigs.count()), 0);
  console.log("✓ 作品可编辑简介，删除旧配置无模型调用");

  await page.goto(server.base + "/projects/" + book.p + "/runs");
  await dialog("结束任务", false, /已有正文/);
  await dialog("结束任务", true, /已有正文/);
  await button("归档任务").click();
  await button("归档任务").waitFor({ state: "hidden" });
  await page.reload();
  await button("查看已归档").click();
  await button("取消归档任务").click();
  await button("取消归档任务").waitFor({ state: "hidden" });
  await button("返回当前记录").click();
  await button("归档任务").waitFor();
  await loadWorkspace(page);
  const sample = await page.evaluate(() => {
    const at = new Date().toISOString();
    const row = { projectId: "test", version: 1, createdAt: at, updatedAt: at, targetId: "story" };
    return w.importPackage({ version: 5, project: { id: "test", title: "生成记录测试" },
      generationRuns: [{ ...row, id: "legacy", kind: "chapter_generation", input: [], output: "旧输出", model: "旧模型" }],
      productionRuns: [{ ...row, id: "run", kind: "chapter_summary", status: "succeeded", artifactId: "output",
        contextSnapshotId: "snapshot", model: "新模型" }],
      contextSnapshots: [{ ...row, id: "snapshot", messages: [], sources: [] }],
      runArtifacts: [{ ...row, id: "output", runId: "run", content: "本机输出", isPartial: false }],
    });
  });
  await page.goto(server.base + "/projects/" + sample + "/runs");
  await text("旧模型").click();
  await dialog("删除旧版记录", true, /新版运行记录保留/);
  await text("旧模型").waitFor({ state: "hidden" });
  await text("新模型").click();
  await button("归档运行").click();
  await text("新模型").waitFor({ state: "hidden" });
  await button("查看已归档").click();
  await text("新模型").click();
  await page.locator("pre").filter({ hasText: "本机输出" }).waitFor();
  await button("取消归档运行").click();
  await text("新模型").waitFor({ state: "hidden" });
  await go();
  await dialog("删除本机作品「生成记录测试」", false, /已有备份会保留/);
  await dialog("删除本机作品「生成记录测试」", true, /已有备份会保留/);
  await text("生成记录测试").waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(async () => (await w.listProjects()).length), 2);
  console.log("✓ 结束待办，任务与运行归档可恢复，删除旧版记录和指定作品不触发模型");

  await page.goto(server.base + "/projects/" + book.p + "/workbench?chapterId=" + book.ch.id);
  await button("章计划").click();
  await dialog("删除本章计划", true, /正文保留/);
  await button("删除本章计划").waitFor({ state: "hidden" });
  await button("正文").click();
  const editor = page.getByPlaceholder(/章节正文将在/);
  await editor.fill("不提交的修改");
  await dialog("丢弃编辑副本", false, /正式正文/);
  assert.equal(await editor.inputValue(), "不提交的修改");
  await dialog("丢弃编辑副本", true, /计划修改/);
  await button("丢弃编辑副本").waitFor({ state: "hidden" });
  assert.equal(await editor.inputValue(), "已存版本甲");
  await editor.fill("改过的正文");
  await button("保存修改").click();
  await page.getByText(/正式正文已保存 · v2/).waitFor();
  await button("版本").click();
  const record = page.getByRole("button", { name: "删除版本" }).first();
  page.once("dialog", dialog => dialog.accept());
  await record.click();
  await page.getByText("版本历史（1 条）").waitFor();
  assert.equal(await editor.inputValue(), "改过的正文");
  await loadWorkspace(page);
  await page.evaluate(async ({p, v}) => {
    await w.appendVolumePlanningMessage(p, v, { role: "user", content: "最初的消息" });
    await w.saveVolumePlanningDraft(p, v, { goal: "渡河前", settingScope: "", timeScope: "", mainConflict: "",
      keyCharacters: [], keyLocations: [], outline: "清晨", openQuestions: [] });
  }, book);
  await page.goto(server.base + "/projects/" + book.p + "/volumes");
  await page.getByRole("tab", { name: /AI 策划室/ }).click();
  await page.getByText(/旧版草案仅供查阅/).waitFor();
  await button("关闭侧栏").click();
  await button("编辑消息").click();
  await page.getByLabel("编辑策划消息").fill("修改后的消息");
  await button("保存消息").click();
  await text("修改后的消息").waitFor();
  await button("查看草案").click();
  await dialog("删除草案", true, /正式卷资料保留/);
  await button("删除草案").waitFor({ state: "hidden" });
  await text("修改后的消息").waitFor();
  await dialog("删除消息", false, /这条消息/);
  await dialog("删除消息", true, /已有草案|现有草案/);
  await button("删除消息").waitFor({ state: "hidden" });
  await loadWorkspace(page);
  await page.evaluate(async ({p,v}) => {
    const session = await w.getVolumePlanningSession(p, v);
    w.check(!session.draft && !session.messages.length && (await w.getVolume(v)).goal === "渡河", "策划清理错误");
  }, book);
  console.log("✓ 消息可单独编辑和删除，删除策划草案保留对话及正式卷资料");
  await dialog("重命名卷", "江南卷", /修改卷标题/);
  await page.getByRole("heading", { name: "江南卷" }).waitFor();
  await dialog("删除卷", false, /1 章及其历史/);
  await dialog("删除卷", true, /江南卷/);
  await button("删除卷").waitFor({ state: "hidden" });
  await loadWorkspace(page);
  const after = await page.evaluate(p => w.backup(p), book.p);
  assert.equal(after.volumes.length, 0);
  assert.equal(after.chapters.length, 0);
  assert.equal(after.chapterVersions.length, 0);
  assert.ok(after.documents.length && after.documents.every(d => !d.volumeId));
  assert.equal(calls.length, 0);
  assert.deepEqual(errors, []);
  console.log("✓ 删除本章计划和单个版本保留正式稿，整卷删除确认后清理卷内数据");
} finally {
  await browser.close();
  await server.close();
}

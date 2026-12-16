import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium } from "playwright";
import { harness } from "./gatewayHarness.mjs";
import { loadWorkspace } from "./workspaceHarness.mjs";

const calls = [];
const server = await harness((body, res) => {
  calls.push(body.model);
  res.end(JSON.stringify({ choices: [{ message: { content: "模拟记忆" }, finish_reason: "stop" }] }));
});
const browser = await chromium.launch();
try {
  const context = await browser.newContext({ viewport: { width: 1400, height: 940 } });
  context.setDefaultTimeout(6500);
  const errors = [];
  context.on("page", page => page.on("pageerror", e => errors.push(e.message)));
  await context.route("**/*", route => route.request().url().startsWith(server.base + "/") ?
    route.continue() : route.abort());
  const page = await context.newPage();
  const settings = server.base + "/settings/ai";
  const btn = (name, p = page) => p.getByRole("button", { name, exact: true });
  const click = name => btn(name).click();
  const field = (name, p = page) => p.getByLabel(name, { exact: true });
  const row = name => page.locator("nav button").filter({ hasText: name });
  const notice = text => page.getByText(text).waitFor();
  const shot = async name => {
    if (!process.env.SCREENSHOTS) return;
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(200);
    await page.screenshot({ path: join(process.env.SCREENSHOTS, name + ".png") });
  };
  await page.goto(settings);
  await loadWorkspace(page);
  const preset = async (name, model) => {
    await field("预设名称").fill(name);
    await field("Base URL").fill(server.baseUrl);
    await field("API Key").fill("local-preset-mock-key");
    await click("手动填写");
    await field("模型").fill(model);
    await page.locator("summary").filter({ hasText: "生成设置" }).click();
    await field("支持流式输出").uncheck();
    await click("保存预设");
    await notice(/预设已保存/);
  };
  await preset("日常写作", "writer");
  await click("新增预设");
  assert.equal(await field("API Key").inputValue(), "");
  await preset("快速整理", "summary");
  const [a, b] = await page.evaluate(() => w.profiles());
  assert.equal(await field("切换当前配置").inputValue(), a.id);
  assert.equal(await btn("删除预设").isEnabled(), true);
  await click("启用单模型");
  await notice(/已切换/);
  assert.equal(await btn("删除预设").isDisabled(), true);
  assert.equal(await page.locator("dl dd").filter({ hasText: "summary" }).count(), 10);
  await page.evaluate(async baseUrl => {
    await w.db.aiConfigs.add({ id: "legacy-1", version: 1, baseUrl, model: "summary", name: "旧版整理",
      temperature: 1, apiKey: "local-old-mock-key" });
  }, server.baseUrl);
  await page.reload();
  await loadWorkspace(page);
  const dismiss = btn("关闭旧配置提示");
  await dismiss.waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await shot("legacy-mobile");
  await dismiss.click();
  await btn("查看旧配置（1）").waitFor();
  await page.setViewportSize({ width: 1400, height: 940 });
  await page.reload();
  await loadWorkspace(page);
  await btn("查看旧配置（1）").waitFor();
  assert.equal(await dismiss.count(), 0);
  assert.equal(await field("切换当前配置").inputValue(), b.id);
  assert.equal(await page.evaluate(() => w.db.aiConfigs.count()), 1);
  assert.equal(calls.length, 0);
  await shot("legacy-hidden");
  await page.evaluate(async () => {
    await w.db.aiConfigs.update("legacy-1", { version: 2 });
  });
  await page.reload();
  await loadWorkspace(page);
  await dismiss.waitFor();
  await dismiss.click();
  await page.evaluate(async () => { w.book = await w.seed("孤岛"); });
  console.log("✓ 首个预设自动启用，单模型覆盖十类任务，关闭旧配置提示后保留现有分配，旧记录更新时重新提示");

  await click("方案模式");
  await field("方案名称").fill("写作分工");
  await field("默认预设").selectOption(a.id);
  await field("策划对话").selectOption(b.id);
  await field("章节记忆").selectOption(b.id);
  await field("单章审稿").selectOption(b.id);
  await field("局部精修").selectOption(b.id);
  await click("保存方案");
  await notice("方案已保存。");
  assert.equal(await field("切换当前配置").inputValue(), b.id);
  await click("启用方案");
  await notice(/已切换/);
  const planId = await field("切换当前配置").inputValue();
  await click("复制方案");
  await notice(/方案已复制/);
  await field("方案名称").fill("校对分工");
  await field("章节记忆").selectOption("");
  await click("保存方案");
  await notice("方案已保存。");
  assert.equal(await field("切换当前配置").inputValue(), planId);
  await click("启用方案");
  await notice(/已切换/);
  const otherId = await field("切换当前配置").inputValue();
  assert.notEqual(planId, otherId);
  await field("切换当前配置").selectOption(planId);
  await page.locator("dl div").filter({ hasText: "章节记忆" }).getByText("summary").waitFor();
  await page.locator("dl div").filter({ hasText: "单章审稿" }).getByText("summary").waitFor();
  await shot("active-plan");
  await click("单模型模式");
  await btn("启用方案").waitFor({ state: "detached" });
  await field("预设名称").waitFor();
  assert.equal(await field("切换当前配置").inputValue(), b.id);
  await click("方案模式");
  await field("方案名称").waitFor();
  assert.equal(await field("切换当前配置").inputValue(), planId);
  await server.restart();
  await page.reload();
  await loadWorkspace(page);
  await field("预设名称").waitFor();
  assert.equal(await field("切换当前配置").inputValue(), planId);
  await row("快速整理").click();
  await notice(/请先在「写作分工」、「校对分工」中/);
  assert.ok(await btn("删除预设").isDisabled());
  console.log("✓ 方案可复制、改名、切换并跟随默认，两种模式分别记住选择，重启保留引用");

  const tab = await context.newPage();
  await tab.goto(settings);
  await loadWorkspace(tab);
  await tab.evaluate(async () => { w.book = await w.seed("第二本书"); });
  await field("预设名称", tab).waitFor();
  await btn("查看旧配置（1）", tab).click();
  await dismiss.waitFor();
  await dismiss.click();
  await btn("查看旧配置（1）", tab).waitFor();
  assert.equal(calls.length, 0);
  await field("预设名称").fill("记忆整理");
  await field("模型").fill("summary-next");
  await click("保存预设");
  await notice("预设已保存。");
  await tab.locator("dl").getByText("summary-next", { exact: true }).first().waitFor();
  assert.equal(await tab.locator("dl").getByText("summary-next", { exact: true }).count(), 4);
  await tab.evaluate(async () => {
    const { p, ch } = w.book;
    await w.summarizeChapterMemory(w.config, p, ch.content, ch.globalNumber, ch.id);
  });
  assert.deepEqual(calls, ["summary-next"]);
  await click("方案模式");
  await field("切换当前配置").selectOption(otherId);
  await page.locator("dl div").filter({ hasText: "章节记忆" }).getByText("writer").waitFor();
  await tab.evaluate(async () => {
    const { p, ch } = w.book;
    await w.summarizeChapterMemory(w.config, p, ch.content, ch.globalNumber, ch.id);
    const history = (await w.backup(p)).productionRuns;
    w.check(history.some(r => r.providerName === "记忆整理" && r.model === "summary-next") &&
      history.some(r => r.providerName === "日常写作" && r.model === "writer"), "运行快照未冻结");
  });
  assert.deepEqual(calls, ["summary-next", "writer"]);
  console.log("✓ 编辑预设同步两套方案和其他标签页，旧页面发起的新任务重新读取生效模型，保留原快照");

  await field("预设名称", tab).fill("未保存草稿");
  await page.getByRole("button", { name: /^模型预设/ }).click();
  await row("记忆整理").click();
  await field("预设名称").fill("定稿整理");
  await click("保存预设");
  await notice("预设已保存。");
  await tab.getByText(/已保留当前输入/).waitFor();
  assert.equal(await field("预设名称", tab).inputValue(), "未保存草稿");
  tab.once("dialog", d => d.accept());
  await btn("放弃修改", tab).click();
  await tab.locator("nav button").filter({ hasText: "定稿整理" }).waitFor();
  await tab.close();
  await page.setViewportSize({ width: 390, height: 844 });
  await shot("active-mobile");
  assert.equal(await page.evaluate(() => [...document.querySelectorAll("main input,main button, main select")]
    .every(el => el.getBoundingClientRect().right <= innerWidth)), true);
  await click("单模型模式");
  await notice(/已切换/);
  assert.equal(await field("切换当前配置").inputValue(), b.id);
  await page.getByRole("button", { name: /^使用方案/ }).click();
  page.on("dialog", d => d.accept());
  for (const name of ["校对分工", "写作分工"]) {
    await row(name).click();
    await click("删除方案");
    await row(name).waitFor({ state: "detached" });
  }
  await page.getByRole("button", { name: /^模型预设/ }).click();
  await row("日常写作").click();
  await click("删除预设");
  await row("日常写作").waitFor({ state: "detached" });
  await click("停用");
  await notice("已停用 AI。");
  await click("删除预设");
  await notice("预设已删除。");
  assert.equal((await page.evaluate(() => w.profiles())).length, 0);
  assert.equal(calls.length, 2);
  assert.deepEqual(errors, []);
  console.log("✓ 跨页更新保留未保存输入，手机宽度可解除引用、停用及删除，无额外模型调用");
} finally {
  await browser.close();
  await server.close();
}

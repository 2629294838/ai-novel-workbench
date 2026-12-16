import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { harness } from "./gatewayHarness.mjs";
import { loadWorkspace } from "./workspaceHarness.mjs";

const calls = [],
  errors = [];
const sent = "沈舟把原信交给阿梨。";
const body = [
  "\u3000\u3000渡口的最后一声钟，隔着雨传了过来。",
  "\u3000\u3000沈舟摸了摸怀中的信。纸角让海水洇透了，只有封口的一圈朱泥还是干的。",
  "\u3000\u3000“要过河吗？”老人把缆绳从木桩上解下来。",
  "\u3000\u3000“等个人。”",
  "\u3000\u3000远处的石阶上，有人把一盏纸灯藏进蓑衣。灯暗下去，又亮了一次。沈舟认出了那个手势。",
  "\u3000\u3000阿梨走到岸边时，船已离了桩。她没撑伞，额前的碎发贴在眼角。",
  "\u3000\u3000“你说有东西要给我。”",
  "\u3000\u3000他从怀里取出那封信，手却停在半空。她等了一会，悄悄收回手。",
  "\u3000\u3000“天亮就给你。”他说。",
  ...Array.from(
    { length: 24 },
    (_, i) => "\u3000\u3000雨落在第" + (i + 1) + "级石阶上。船影从水雾里浮出来，缓缓靠岸。",
  ),
  "\u3000\u3000" + sent,
  "\u3000\u3000阿梨拆开信封。里面只有一片刻着潮汐的铜牌。",
].join("\n\n");
let mode = "normal";
const server = await harness(async (req, res) => {
  calls.push(req);
  let content = body;
  if (req.messages[0].content.includes("审稿人")) {
    if (mode === "pause") return;
    const { paragraphs, goals } = JSON.parse(req.messages[1].content);
    const paragraph = paragraphs.find((p) => p.text.includes(sent)).number;
    content =
      mode === "bad"
        ? "不是有效的 JSON"
        : JSON.stringify({
            covered: paragraphs.map((p) => p.number),
            items: goals.map((g) => ({
              id: g.id,
              paragraph,
              quote: sent,
              subject: "沈舟",
              time: "本章",
              verdict: g.kind === "钩子" ? "证据不足" : "完成",
              reason:
                g.kind === "钩子" ? "交付动作无法证明谜题已留下。" : "原信已交给指定收件人，承诺在章末兑现。",
            })),
            style: [{ paragraph: 4, quote: "“等个人。”", reason: "这句短答留下悬念，可保留停顿。" }],
          });
  }
  res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }));
});
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1470, height: 804 } });
page.setDefaultTimeout(10000);
page.on("pageerror", (e) => errors.push(e.message));
const button = (name) => page.getByRole("button", { name, exact: true });
const click = (name) => button(name).click();
const show = (text) => page.getByText(text).first().waitFor();
const candidate = page.getByLabel("可编辑的 AI 候选稿");
const review = page.getByRole("complementary", { name: "本章审稿" });
const shot = async (name) => {
  if (!process.env.REVIEW_SHOTS) return;
  await mkdir(process.env.REVIEW_SHOTS, { recursive: true });
  await page.screenshot({ path: process.env.REVIEW_SHOTS + "/" + name + ".png" });
};
try {
  await page.goto(server.base + "/projects");
  await loadWorkspace(page);
  const project = await page.evaluate(async (baseUrl) => {
    const config = {
      baseUrl,
      temperature: 0.5,
      apiKey: "mock-local-secret",
      storage: "system",
      supportsStreaming: false,
      contextWindow: 32000,
      maxTokens: 8000,
    };
    const writer = await w.saveConfig({ ...config, name: "执笔", model: "writer" });
    const reviewer = await w.saveConfig({ ...config, name: "校阅", model: "reviewer" });
    const plan = await w.savePlan(crypto.randomUUID(), {
      name: "写作分工",
      expectedVersion: 0,
      defaultId: writer.id,
      overrides: { chapter_review: reviewer.id },
    });
    await w.selectConfig("plan", plan.id, (await w.getLibrary()).revision);
    const p = (await w.createProject("潮汐邮局")).id;
    const v = await w.createVolume(p, { title: "渡口来信", goal: "解开铜牌之谜" });
    await w.setActiveVolume(p, v.id);
    return p;
  }, server.baseUrl);
  await page.goto(server.base + "/projects/" + project + "/workbench");
  await page.getByPlaceholder(/章节标题/).fill("雨停之前");
  await click("章计划");
  await page.getByPlaceholder(/输入本章想法/).fill("递信时先犹豫，直到船靠岸才交出去。");
  await page.getByLabel("目标字数").fill("1500");
  await page.getByLabel("开场状态").fill("沈舟持原信，阿梨在渡口等他。");
  await page.getByLabel("结束状态").fill("阿梨持有原信");
  await page.getByPlaceholder(/本章结束时/).fill("将原信交给阿梨");
  await page.getByPlaceholder(/双方诉求/).fill("涨潮前必须决定，信中可能藏着父亲的秘密。");
  await page.getByPlaceholder(/限知/).fill("沈舟");
  await page.getByPlaceholder(/必须推进的事件/).fill("沈舟把原信交给阿梨");
  await page.getByPlaceholder(/每行一项；可留空/).fill("HIDDEN_KEY");
  await page.getByPlaceholder(/下一章必须/).fill("铜牌上刻的日期是明天");
  await show(/编辑副本已保存/);
  await page.reload();
  await click("章计划");
  assert.equal(await page.getByLabel("目标字数").inputValue(), "1500");
  assert.match(await page.getByLabel("结束状态").inputValue(), /持有原信/);
  await shot("01-plan");
  await click("确认计划并用于生成");
  await click("前往取材 →");
  await click("生成上下文包");
  await show(/3512 输出预留/);
  const prompt = page.getByText(/查看实际模型消息/);
  await prompt.click();
  const actual = await prompt.locator("..").locator("pre").allTextContents();
  await prompt.click();
  await shot("02-context");
  await click("生成章节");
  await candidate.waitFor();
  assert.equal(await candidate.inputValue(), body);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, "writer");
  assert.deepEqual(
    actual,
    calls[0].messages.map((m) => m.content),
  );
  assert.equal(calls[0].max_tokens, 3512);
  assert.match(calls[0].messages[0].content, /全书开篇/);
  assert.match(calls[0].messages[1].content, /目标字数：1500/);
  assert.doesNotMatch(JSON.stringify(calls), /HIDDEN_KEY/);
  console.log("✓ A01/A02 草稿恢复、1500 字预留、首章真实请求与默认零审稿");
  await click("查看正式稿");
  assert.equal(await page.getByPlaceholder(/章节正文将在/).inputValue(), "");
  await click("查看候选稿");
  await click("专注");
  await button("退出专注").waitFor();
  await shot("03-focus");
  await page.keyboard.press("Escape");
  await button("专注").waitFor();
  const size = await candidate.boundingBox();
  assert.ok(size.height > 420 && size.width > 700, JSON.stringify(size));
  await candidate.evaluate((el) => {
    el.scrollTop = 240;
    el.setSelectionRange(14, 18);
  });
  await click("本章审稿");
  await show(/reviewer · 1 次调用/);
  assert.equal(calls.length, 1);
  await click("关闭审稿");
  await page.waitForFunction(() => document.activeElement.innerText === "本章审稿");
  assert.deepEqual(
    await candidate.evaluate((el) => [el.scrollTop, el.selectionStart, el.selectionEnd]),
    [240, 14, 18],
  );
  await click("本章审稿");
  await click("核对本章");
  await show(/已核对全文/);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].model, "reviewer");
  assert.doesNotMatch(JSON.stringify(calls), /HIDDEN_KEY/);
  await candidate.evaluate((el) => (el.scrollTop = 0));
  const marker=button("查看审稿意见 5");
  await marker.waitFor();
  await shot("04-review");
  await marker.click();
  await page.waitForFunction(()=>document.activeElement.matches("article[id^=review-]"));
  assert.match(await page.locator("article:focus").innerText(), /等个人/);
  assert.equal(await candidate.inputValue(),body);
  console.log("✓ 点击页边编号定位对应文风意见，正文保持原值");

  for (const width of [1470, 1280, 1024, 768, 390, 360]) {
    await page.setViewportSize({ width, height: 804 });
    const bounds = await review.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width, JSON.stringify(bounds));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok(await review.evaluate((el) => el.scrollWidth <= el.clientWidth));
  }
  await page.setViewportSize({ width: 1470, height: 804 });
  await candidate.dispatchEvent("keydown", { key: "Escape", isComposing: true, bubbles: true });
  assert.ok(await review.isVisible());
  console.log("✓ 六种视口宽度无横向溢出，输入法组合期间不会用 Escape 关闭审稿");
  const first = review.locator("article").first();
  await first.getByRole("button", { name: /定位第/ }).click();
  assert.equal(await candidate.evaluate((el) => el.value.slice(el.selectionStart, el.selectionEnd)), sent);
  assert.ok(await candidate.evaluate((el) => el.scrollTop > 500));
  await first.getByText("忽略").click();
  await first.getByText(/已忽略/).waitFor();
  await first.getByText("恢复").click();
  await first.getByText("有意安排").click();
  await first.getByText(/G1 · 有意安排/).waitFor();
  await server.restart();
  await page.reload();
  await click("本章审稿");
  await first.getByText(/G1 · 有意安排/).waitFor();
  await show(/reviewer · 1 次调用/);
  assert.equal(calls.length, 2);
  console.log("✓ A03 关闭恢复阅读位置，独立模型，定位原句，忽略、恢复、有意安排持久化");
  await page.setViewportSize({ width: 390, height: 844 });
  await shot("05-mobile");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await first.getByRole("button", { name: /定位第/ }).click();
  await review.waitFor({ state: "hidden" });
  assert.equal(await candidate.evaluate((el) => el.value.slice(el.selectionStart, el.selectionEnd)), sent);
  await shot("06-mobile-editor");
  await page.setViewportSize({ width: 1470, height: 804 });
  await candidate.fill(body + "\n\u3000\u3000雨停了。");
  await show(/候选修改已保存/);
  await click("本章审稿");
  await show(/仅供回看/);
  assert.ok(await first.getByText("恢复").isDisabled());
  page.once("dialog", (d) => d.dismiss());
  await click("删除报告");
  await show(/仅供回看/);
  page.once("dialog", (d) => d.accept());
  await click("删除报告");
  await show(/还没有审稿报告/);
  console.log("✓ A05 移动端定位、候选修改后报告只读、删除取消与确认");
  mode = "bad";
  await click("核对本章");
  await show(/审稿格式无效/);
  assert.equal(calls.length, 3);
  mode = "pause";
  await click("核对本章");
  await button("停止审稿").waitFor();
  await page.keyboard.press("Escape");
  await review.waitFor({ state: "hidden" });
  await click("本章审稿");
  await click("停止审稿");
  await show(/已停止审稿|已取消/);
  assert.equal(await candidate.inputValue(), body + "\n\u3000\u3000雨停了。");
  assert.equal(calls.length, 4);
  await page.route("**/v1/health", (route) =>
    route.fulfill({ json: { version: "6.0.0", contract: 2, capabilities: ["sqlite"] } }),
  );
  await page.reload();
  await click("本章审稿");
  await show(/请更新本机服务后使用审稿/);
  await click("关闭");
  await click("查看正式稿");
  assert.ok(await page.getByPlaceholder(/章节正文将在/).isEditable());
  await click("章计划");
  assert.ok(await button("确认计划并用于生成").isDisabled());
  assert.equal(calls.length, 4);
  console.log("✓ 旧网关提示升级，可关闭审稿，保留手写与只读计划，零自动重发");
  assert.deepEqual(errors, []);
  console.log("✓ A04 格式错误、关闭仍执行和手动停止均不重发，手改候选保持完整");
} catch (error) {
  console.error((await page.locator("body").innerText()).slice(-1200), errors);
  await page.screenshot({ path: "/tmp/wb34-review-failed.png" });
  throw error;
} finally {
  await browser.close();
  await server.close();
}

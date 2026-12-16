import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { harness } from "./gatewayHarness.mjs";
import { loadWorkspace } from "./workspaceHarness.mjs";
const phrase = "雨停了。";
const prose = [
  "　　" + phrase,
  "　　沈舟把信往袖口里又藏了藏。檐下的水珠隔一会儿才落一颗，敲在渡船的顶棚上。",
  "　　“还走不走？”艄公问。",
  "　　没有人应声。河对岸的雾快要散尽了，石阶上站着一个人，一手提着伞，一手挡在眼前。",
  "　　沈舟认得那把伞。伞沿缺了一个角，是他三年前亲手剪的。",
  "　　" + phrase,
  "　　阿梨把伞收了。她望向这边，没有招手。",
  "　　他从袖里取出那封信，隔着一条河，举过头顶。",
  "　　“走吧。”",
].join("\n\n");
const rewrite = "最后一滴水从伞骨滑到了她手背上。";
const calls = [],
  errors = [],
  dialogs = [];
let mode = "normal";
const server = await harness(async (req, res) => {
  calls.push(req);
  if (mode === "pause") return;
  const { points, goals, paragraphs } = JSON.parse(req.messages[1].content);
  const answer = goals
    ? {
        covered: paragraphs.map((p) => p.number),
        items: goals.map((g) => ({
          id: g.id,
          verdict: "证据不足",
          paragraph: 6,
          quote: phrase,
          subject: "雨",
          time: "本章",
          reason: "讨论过的隐藏答案不能进入改写请求。",
        })),
        style: [],
      }
    : req.messages[0].content.includes("复查编辑")
      ? {
          checks: points.map((p) => ({
            id: p.id,
            verdict: "已解决",
            reason: "从伞沿的动作过渡到收伞，不再复述开场。",
          })),
          additional: [{ quote: points[0].selection, reason: "请确认此处的视角距离。" }],
        }
      : {
          suggestions: points.map((p) => ({
            id: p.id,
            text: p.mode === "插写" ? "风从水面吹来。" : rewrite,
            reason: "把第二次写雨停的句子换成看得见的动作，接住下一句的收伞。",
          })),
        };
  const content = mode === "bad" ? "{}" : JSON.stringify(answer);
  res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }));
});
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1470, height: 860 } });
page.setDefaultTimeout(6000);
page.on("pageerror", (e) => errors.push(e.message));
page.on("dialog", async (d) => {
  dialogs.push(d.message());
  await d.accept();
});
const button = (name, scope = page) => scope.getByRole("button", { name, exact: true });
const click = (name, scope) => button(name, scope).click();
const panel = page.getByRole("complementary", { name: "局部精修" });
const editor = page.getByPlaceholder(/章节正文将在/);
const candidate = page.getByLabel("可编辑的 AI 候选稿");
const tools = page.getByRole("group", { name: "选区操作" });
const show = (text, scope = panel) => scope.getByText(text).first().waitFor();
const shot = async (name) => {
  if (!process.env.REFINE_SHOTS) return;
  await mkdir(process.env.REFINE_SHOTS, { recursive: true });
  await page.screenshot({ path: process.env.REFINE_SHOTS + "/" + name + ".png" });
};
async function select(text = phrase, area = editor) {
  await area.evaluate((a, text) => {
    const i = a.value.lastIndexOf(text);
    if (i < 0) throw Error("没有选段");
    a.focus();
    a.setSelectionRange(i, i + text.length);
    document.dispatchEvent(new Event("selectionchange"));
  }, text);
  await tools.waitFor();
}
async function layout(width, height) {
  await page.setViewportSize({ width, height });
  await page.evaluate(() => document.fonts.ready);
  const ok = await panel.evaluate((el) => {
    const box = el.getBoundingClientRect(),
      scroll = el.querySelector("nav+div");
    return (
      box.right <= window.innerWidth + 1 &&
      box.left >= 0 &&
      box.bottom <= window.innerHeight + 1 &&
      scroll.clientHeight > 100 &&
      scroll.scrollWidth <= scroll.clientWidth + 1 &&
      document.documentElement.scrollWidth <= window.innerWidth &&
      [...el.querySelectorAll("footer button,header button,nav button")].every(
        (b) => b.getBoundingClientRect().right <= window.innerWidth + 1,
      )
    );
  });
  assert.ok(ok, "布局宽度 " + width);
}
try {
  await page.goto(server.base + "/projects");
  await loadWorkspace(page);
  const { p, ch } = await page.evaluate(
    async ({ baseUrl, prose }) => {
      const config = await w.saveConfig({
        baseUrl,
        model: "local-editor",
        name: "精修",
        apiKey: "mock",
        storage: "system",
        supportsStreaming: false,
        temperature: 0.4,
        contextWindow: 32000,
        maxTokens: 4000,
      });
      await w.selectConfig("single", config.id, (await w.getLibrary()).revision);
      const x = await w.seed("隔河来信");
      const ch = await w.save(x, prose);
      await w.createChapter(x.p, { title: "一把旧伞", volumeId: x.v, userIdea: "过河", content: "下一章。" });
      return { p: x.p, ch };
    },
    { baseUrl: server.baseUrl, prose },
  );
  await page.goto(server.base + "/projects/" + p + "/workbench?chapterId=" + ch.id);
  await editor.waitFor();
  await select();
  await editor.dispatchEvent("compositionstart", { bubbles: true });
  await editor.dispatchEvent("keydown", { key: "Enter", isComposing: true, bubbles: true });
  assert.ok(await button("局部精修").isDisabled());
  assert.equal(calls.length, 0);
  await editor.dispatchEvent("compositionend", { bubbles: true });
  await editor.press("Home");
  await select();
  await shot("01-selection");
  await click("批注", tools);
  const comment = panel.getByLabel("批注内容");
  await comment.fill("第二处雨停，改成一个动作。");
  await click("暂存", panel);
  await show("批注 1 · 暂存");
  await click("编辑", panel);
  await comment.fill("避免重复，保留收伞的动作。");
  await click("保存批注", panel);
  await show("批注 1 · 已启用");
  await click("停用", panel);
  await show("批注 1 · 已停用");
  await click("启用", panel);
  await show("批注 1 · 已启用");
  await click("查看批注 1", panel);
  await click("定位第 6 段", panel);
  assert.equal(await editor.evaluate((a) => a.selectionStart), prose.lastIndexOf(phrase));
  assert.equal(await editor.inputValue(), prose);
  await panel.getByLabel("选中批注 1").check();
  await click("预览批注修订", panel);
  await show("发送前核对");
  assert.equal(calls.length, 0);
  await shot("02-preview");
  await panel.getByText("核对随附前后文").click();
  await show(/阿梨把伞收了/);
  await click("生成修改建议", panel);
  await show(rewrite);
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].messages[1].content.includes("批注 1"));
  await click("拒绝", panel);
  await click("恢复建议", panel);
  await click("编辑建议", panel);
  const newText = "最后一滴水从伞尖落下。";
  await panel.getByLabel("编辑建议文字").fill(newText);
  await click("保存建议", panel);
  await show(newText);
  await page.keyboard.press("Escape");
  assert.ok(await panel.isHidden());
  await server.restart();
  await page.reload();
  await click("局部精修");
  await show(newText);
  assert.equal(calls.length, 1);
  console.log("✓ 组合输入、重复句定位、页边批注、停用恢复、编辑建议、关闭和重启恢复");
  for (const width of [1470, 1280, 1024, 768, 390, 360]) {
    await layout(width, width < 700 ? 844 : 820);
    if (width === 1470 || width === 390) await shot("03-compare-" + width);
  }
  await click("应用到候选稿", panel);
  await candidate.waitFor();
  const revised =
    prose.slice(0, prose.lastIndexOf(phrase)) + newText + prose.slice(prose.lastIndexOf(phrase) + phrase.length);
  assert.equal(await candidate.inputValue(), revised);
  assert.equal(await editor.inputValue(), prose);
  await click("预览定向复查", panel);
  await click("开始定向复查", panel);
  await show("新发现");
  await show("P1 · 已解决");
  await layout(1280, 820);
  await shot("04-recheck");
  assert.equal(calls.length, 2);
  await click("撤销本次精修", panel);
  await editor.waitFor();
  assert.equal(await editor.inputValue(), prose);
  await show(newText);
  const previous = panel.getByLabel("采用建议 P1");
  await previous.uncheck();
  await page.waitForFunction(() => document.body.innerText.includes("已选 0 处"));
  await click("关闭精修");
  console.log("✓ 六个视口修改对比、360 宽度应用、定向复查与新发现、撤销候选");
  await click("本章审稿");
  await click("核对本章");
  await page.getByLabel("选中审稿项 G1").check();
  await click("预览局部精修 · 1 项");
  await click("预览审稿修订", panel);
  await click("生成修改建议", panel);
  await show(rewrite);
  assert.doesNotMatch(calls[3].messages[1].content, /讨论过的隐藏答案/);
  await click("应用到候选稿", panel);
  await candidate.waitFor();
  await click("关闭精修");
  await click("采纳为正文");
  await editor.waitFor();
  assert.ok(await editor.inputValue().then((text) => text.includes(rewrite)));
  assert.ok(dialogs.at(-1).includes("一把旧伞"));
  await click("版本");
  await click("撤销上次采纳");
  await editor.waitFor();
  assert.equal(await editor.inputValue(), prose);
  assert.equal(calls.length, 4);
  console.log("✓ 审稿选项转精修，确认后采纳，后续影响可见，单独撤销采纳保留正文且无额外调用");
  await select();
  await editor.press("Alt+e");
  await show("选中的原文");
  mode = "bad";
  await click("预览精修请求", panel);
  await click("生成修改建议", panel);
  await show(/编号无效/);
  await click("清空建议", panel);
  await show(/暂时没有建议/);
  mode = "pause";
  await click("选区", panel);
  await click("预览精修请求", panel);
  await click("生成修改建议", panel);
  await button("停止请求", panel).waitFor();
  await click("关闭精修");
  await click("局部精修");
  await click("停止请求", panel);
  await button("停止请求", panel).waitFor({ state: "hidden" });
  await click("关闭精修");
  await editor.fill(prose + "尾声。");
  assert.ok((await editor.inputValue()).endsWith("尾声。"));
  assert.equal(calls.length, 6);
  await page.route("**/v1/health", (route) =>
    route.fulfill({ json: { version: "6.3.0", capabilities: ["chapter_review", "sqlite"] } }),
  );
  await page.reload();
  await click("局部精修");
  await show(/请更新本机服务后使用局部精修/, page);
  await click("关闭");
  assert.ok(await editor.isEditable());
  assert.deepEqual(errors, []);
  console.log("✓ 键盘入口、格式错误、清空、面板关闭后停止、继续写作、旧版服务手动回退");
  await page.unroute("**/v1/health");
  await loadWorkspace(page);
  const handwritten = await page.evaluate(
    async ({ p, ch }) =>
      w.createChapter(p, {
        title: "月光",
        volumeId: ch.volumeId,
        userIdea: "离岸",
        content: "舟离了岸。雨停了。",
      }),
    { p, ch },
  );
  await page.goto(server.base + "/projects/" + p + "/workbench?chapterId=" + handwritten.id);
  mode = "normal";
  await editor.waitFor();
  await select("舟离了岸。");
  await click("插写", tools);
  await click("预览精修请求", panel);
  await click("生成修改建议", panel);
  await show("在选段后插入");
  await click("应用到候选稿", panel);
  await candidate.waitFor();
  const first = "舟离了岸。风从水面吹来。雨停了。";
  assert.equal(await candidate.inputValue(), first);
  await click("关闭精修");
  await select(phrase, candidate);
  await click("润色", tools);
  await click("预览精修请求", panel);
  await click("生成修改建议", panel);
  await show(rewrite);
  await click("应用到候选稿", panel);
  await show("已应用到候选");
  assert.equal(await candidate.inputValue(), first.replace(phrase, rewrite));
  await page.reload();
  await candidate.waitFor();
  await click("局部精修");
  await click("撤销本次精修", panel);
  await show("已撤销本次精修");
  assert.equal(await candidate.inputValue(), first);
  await click("关闭精修");
  await click("采纳为正文");
  await editor.waitFor();
  assert.equal(await editor.inputValue(), first);
  assert.equal(calls.length, 8);
  assert.deepEqual(errors, []);
  console.log("✓ 无章计划的手写稿插写、候选二次精修、刷新恢复、撤销最后一组和独立采纳");
} catch (e) {
  console.error((await page.locator("body").innerText()).slice(-950), errors, dialogs);
  await page.screenshot({ path: "/tmp/wb35-failed.png" });
  throw e;
} finally {
  await browser.close();
  await server.close();
}

import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { strToU8, zipSync, unzipSync } from "fflate";
import { chromium } from "playwright";
import { harness } from "./gatewayHarness.mjs";
import { loadWorkspace } from "./workspaceHarness.mjs";
const calls = [],
  errors = [];
const server = await harness(async (req, res) => {
  const sys = req.messages[0].content,
    d = JSON.parse(req.messages[1].content);
  calls.push(req);
  const answer = sys.startsWith("你是卷纲编辑")
    ? {
        plans: Array.from({ length: d.count }, (_, i) => ({
          title: ["渡船", "夜航", "急雨", "回信", "归岸"][i],
          objective: "追上渡船",
          conflict: "风浪渐大",
          pointOfView: "雨生",
          startState: "岸边等候",
          endState: "渡船离岸",
          mustHappen: ["撑船"],
          endingHook: "来信",
          expectedWordCount: 2600,
        })),
      }
    : sys.startsWith("你是场景编辑")
      ? {
          scenes: [
            { goal: "渡河", obstacle: "风浪", action: "撑开旧伞", result: "登船", end: "出发", words: 900 },
          ],
        }
      : sys.startsWith("你是文风编辑")
        ? { choices: [0, 2], text: "不应出现的特有实体" }
        : sys.includes("按给定技法")
          ? { text: "渡船已远。" }
          : sys.startsWith("你是原稿整理编辑")
            ? {
                items: [
                  { chapter: d[0].id, quote: "盐霜", kind: "world", title: "世界观", content: "河水含盐。" },
                ],
              }
            : {
                covered: d.paragraphs.map((x) => x.number),
                items: d.goals.map((x) => ({
                  id: x.id,
                  verdict: "证据不足",
                  paragraph: 0,
                  quote: "",
                  subject: "",
                  time: "不明",
                  reason: "尚未看到撑船动作。",
                })),
                style: [],
              };
  res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) }, finish_reason: "stop" }] }));
});
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1470, height: 860 } });
page.setDefaultTimeout(5500);
page.on("pageerror", (e) => errors.push(e.message));
page.on("dialog", (d) => d.accept());
const button = (name) => page.getByRole("button", { name, exact: true });
const click = (name) => button(name).click();
const show = (text) => page.getByText(text).first().waitFor();
const send = async (name) => {
  await click(name);
  await click("确认发送");
};
const go = (path) => page.goto(server.base + path);
async function layout(name) {
  for (const width of [1470, 1280, 1024, 768, 390, 360]) {
    await page.setViewportSize({ width, height: 830 });
    await page.evaluate(() => document.fonts.ready);
    await page.locator("h1").last().evaluate((el) => {
      el.closest("header").parentNode.scrollTop = 0;
    });
    const overflow = await page
      .locator("h1")
      .last()
      .evaluate((el) => {
        const root = el.closest("header").parentNode;
        return [root.scrollWidth - root.clientWidth, document.documentElement.scrollWidth - innerWidth];
      });
    assert.ok(
      overflow.every((n) => n < 3),
      name + " " + width + " " + overflow,
    );
    if (process.env.STUDIO_SHOTS && [1470, 390].includes(width)) {
      await mkdir(process.env.STUDIO_SHOTS, { recursive: true });
      await page.mouse.move(0, 0);
      await page.screenshot({
        path: process.env.STUDIO_SHOTS + "/" + name + "-" + width + ".png",
        animations: "disabled",
      });
    }
  }
  await page.setViewportSize({ width: 1470, height: 860 });
}
try {
  await go("/projects");
  await loadWorkspace(page);
  const { p, ch } = await page.evaluate(async (baseUrl) => {
    const config = await w.saveConfig({
      baseUrl,
      model: "writer",
      name: "本地测试",
      storage: "system",
      apiKey: "mock",
      supportsStreaming: false,
      temperature: 0.5,
      maxTokens: 4000,
      contextWindow: 32000,
    });
    await w.selectConfig("single", config.id, (await w.getLibrary()).revision);
    const x = await w.seed("隔河来信");
    const ch = await w.save(x, "渡船已经靠岸，伞骨还留有盐霜。");
    await w.reviewMemory(x.p, {
      status: "confirmed",
      data: {
        kind: "thread",
        subject: "渡船",
        predicate: "留有",
        value: "盐霜",
        sourceId: ch.id,
        sourceType: "chapter",
        sourceRevision: ch.revision,
        quote: "盐霜",
        paragraph: "p1",
        after: ch.id,
        reader: ch.id,
        public: true,
      },
    });
    const next = await w.createChapter(x.p, {
      volumeId: x.v,
      title: "夜行",
      content: "雨生在岸上看船。",
      userIdea: "过河",
    });
    await w.plan(x.p, x.v, next.id, next.title);
    return { p: x.p, ch };
  }, server.baseUrl);
  const path = "/projects/" + p;
  await go(path + "/planning");
  await page.getByLabel("提议章数").selectOption("5");
  await click("从卷纲提议");
  await page.getByRole("dialog",{name:"核对请求"}).waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog",{name:"核对请求"}).waitFor({state:"hidden"});
  await page.waitForFunction(()=>document.activeElement?.textContent?.trim()==="从卷纲提议");
  assert.equal(calls.length,0);
  await send("从卷纲提议");
  await page.getByLabel("选择计划 5").waitFor();
  for (const i of [1, 3]) await page.getByLabel("选择计划 " + i).check();
  await click("确认所选计划 · 2");
  await show(/已确认所选计划/);
  await layout("01-planning");
  await page.reload();
  await show(/已确认 v1/);
  assert.equal(await page.getByText(/已确认 v1/).count(), 2);
  console.log("✓ 五章只选两章，预览、冻结、持久化和刷新");
  await page.getByText("按已确认版写作").click();
  await click("章计划");
  await click("先排场景");
  await send("AI 排场景");
  await page.locator(`input[value="撑开旧伞"]`).waitFor();
  await click("保存并启用");
  await show(/已启用，生成前/);
  await page.reload();
  await click("章计划");
  await click("先排场景");
  await page.locator(`input[value="撑开旧伞"]`).waitFor();
  const sceneCount = calls.length;
  await click("跳过");
  await show(/已跳过场景/);
  await click("清空场景");
  await button("AI 排场景").waitFor();
  assert.equal(calls.length, sceneCount);
  console.log("✓ 从未来计划进入正文，AI 排场景、保存、重开、跳过与清空");
  await go(path + "/continuity");
  await show("当前状态与关系");
  await click("伏笔排期");
  await show("保存排期");
  assert.equal(await button("伏笔排期").getAttribute("aria-pressed"), "true");
  assert.equal(await button("人物时间线").getAttribute("aria-pressed"), "false");
  await layout("02-continuity");
  await click("归档");
  await show("已归档");
  await click("恢复");
  console.log("✓ 伏笔排期、归档与恢复");
  await go(path + "/rules");
  await show("当前生效项");
  await page.getByLabel("指导内容").fill("动作发生后留一拍。");
  await click("保存规则");
  await show(/已更新/);
  await layout("03-rules");
  await page.locator("summary").filter({ hasText: "文风实验室" }).click();
  await page.getByPlaceholder("粘贴已获授权的样本").fill("独有姓名不外流");
  await page.getByLabel(/有权将此段/).check();
  await send("提取技法");
  await page.getByLabel(/用短句/).check();
  await click("保存文风指南");
  await show(/已存入资料库草稿/);
  await page.getByPlaceholder("同一段试写素材").fill("船远了。");
  await send("试写 A");
  await show("渡船已远。");
  await send("试写 B");
  await page.getByText("渡船已远。").nth(1).waitFor();
  assert.doesNotMatch(JSON.stringify(calls.at(-1)), /独有姓名|特有实体/);
  console.log("✓ 模板编辑、样本分析、受控技法与试写 A/B");
  await go("/import");
  const upload = page.getByLabel("选择长文");
  const src = "\uFEFF第一卷 夜航\r\n序章\r\n雨夜。\r\n第一章 风\r\n河边有盐霜。\r\n番外\r\n别处。";
  const before = calls.length;
  await upload.setInputFiles({ name: "潮汐.txt", mimeType: "text/plain", buffer: Buffer.from(src) });
  await show(/已覆盖 100%/);
  await click("暂存批次");
  await show(/批次已暂存/);
  await page.reload();
  await click("继续核对");
  await layout("04-import");
  await click("发布为新作品");
  await show("打开新作品");
  assert.equal(calls.length, before);
  await page.getByText(/从原稿反推/).click();
  await page.getByLabel(/2 · 第一章/).check();
  await send("反推所选 1 章");
  await page.getByLabel(/世界观 · 第一章/).check();
  await click("确认写入草稿");
  await show("已写入所选草稿");
  console.log("✓ BOM 长文暂存、重开、发布零外发，按勾选章节反推");
  await click("关闭");
  await click("参考作品");
  const epub = zipSync(
    Object.fromEntries(
      Object.entries({
        "META-INF/container.xml": '<container><rootfile full-path="book/book.opf"/></container>',
        "book/book.opf":
          '<package><manifest><item id="a" href="a.xhtml"/><item id="b" href="b.xhtml"/><item id="n" properties="nav" href="toc.xhtml"/></manifest><spine><itemref idref="b"/><itemref idref="a"/></spine></package>',
        "book/toc.xhtml": '<nav><a href="a.xhtml">甲</a><a href="b.xhtml">乙</a></nav>',
        "book/a.xhtml": "<html><body><h1>第二章</h1><p>甲</p></body></html>",
        "book/b.xhtml": "<html><body><h1>第一章</h1><p>乙</p><script>window.testLeak=true</script></body></html>",
      }).map(([k, v]) => [k, strToU8(v)]),
    ),
  );
  await upload.setInputFiles({ name: "参考.epub", mimeType: "application/epub+zip", buffer: Buffer.from(epub) });
  await show("核对 EPUB 目录");
  assert.ok(await button("存入参考区").isDisabled());
  assert.doesNotMatch(await page.getByLabel("原文定位").inputValue(), /script|testLeak/);
  assert.match(await page.getByLabel("原文定位").inputValue(), /乙/);
  await page.getByLabel(/已核对正文顺序/).check();
  await click("存入参考区");
  await show("发布完成");
  await click("关闭");
  await click("删除参考");
  await button("删除参考").waitFor({ state: "detached" });
  console.log("✓ EPUB 按 spine 核对、惰性 XML 取文与参考区删除");
  await go(path + "/delivery");
  await click("核对审稿范围与用量");
  await show(/确认逐章审稿/);
  await layout("05-delivery");
  await click("确认逐章审稿 · 2 次");
  await show(/完整检查 1 \/ 2/);
  await show("部分检查");
  await page.reload();
  await click("核对审稿范围与用量");
  await show(/完整检查 1 \/ 2/);
  assert.equal(await button("确认逐章审稿 · 1 次").count(), 1);
  await click("阅读稿");
  await click("全部非空正式稿");
  await page.getByLabel("阅读稿格式").selectOption("zip");
  const [download] = await Promise.all([page.waitForEvent("download"), click("下载阅读稿")]);
  const files = unzipSync(await (await import("node:fs/promises")).readFile(await download.path()));
  assert.deepEqual(Object.keys(files), ["0001.md", "0002.md"]);
  assert.match(new TextDecoder().decode(files["0001.md"]), /盐霜/);
  console.log("✓ 范围审稿、刷新跳过完成项、ZIP 分章导出");
  await go(path + "/chapters");
  await loadWorkspace(page);
  await page.evaluate(async ({ p, ch }) => w.deleteChapter(ch.id, p, ch.revision), { p, ch });
  await go(path + "/delivery");
  await click("版本与回收站");
  await click("恢复原章");
  await show("已恢复原章，请复核");
  await page.evaluate(() => localStorage.setItem("workbench.storage.hidden", "1"));
  await page.getByRole("link", { name: "从书库快照恢复副本" }).click();
  await click("立即备份");
  await show("已创建并校验书库快照。");
  await click("关闭书库与备份");
  await page.reload();
  await show("我的作品");
  assert.equal(await button("立即备份").count(), 0);
  assert.deepEqual(errors, []);
  console.log("✓ 回收站恢复与六种宽度页面无横溢");
} catch (e) {
  console.error((await page.locator("body").innerText()).slice(-700), errors);
  await page.screenshot({ path: "/tmp/wb36-failed.png" });
  throw e;
} finally {
  await browser.close();
  await server.close();
}

import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { harness } from "./gatewayHarness.mjs";
import { loadWorkspace } from "./workspaceHarness.mjs";

const errors = [],
  requests = [];
const app = await harness((req, res) => {
  requests.push(req);
  res.end("{}");
});
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1470, height: 804 } });
page.setDefaultTimeout(6500);
page.on("pageerror", (e) => errors.push(e.message));
const button = (name) => page.getByRole("button", { name, exact: true });
const link = (name) => page.getByRole("link", { name, exact: true });
const click = (name) => button(name).click();
const go = (path) => page.goto(app.base + path);
const shot = async (name) => {
  if (process.env.UI_SHOTS) {
    await mkdir(process.env.UI_SHOTS, { recursive: true });
    await page.screenshot({ path: process.env.UI_SHOTS + "/" + name + ".png" });
  }
};
const editor = page.getByPlaceholder(/章节正文将在/);
const nav = page.getByRole("navigation", { name: "主导航" });
const escape = () => page.keyboard.press("Escape");
const focus = async (locator) => assert.ok(await locator.evaluate((e) => document.activeElement === e));
const fit = async (selector) => {
  const bad = await page
    .locator(selector)
    .evaluateAll((els) =>
      els
        .filter((el) => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
        .map((el) => [el.nodeName, el.className, el.clientWidth, el.scrollWidth]),
    );
  assert.deepEqual(bad, []);
};
try {
  await go("/projects");
  await loadWorkspace(page);
  const { p, a, b, body } = await page.evaluate(async () => {
    const x = await w.seed("灯塔来信");
    await w.updateVolume(x.v, { title: "北岸的风" });
    const body = [
      "　　沈舟等阿梨。守塔人把船票递给沈舟，指了指岸边。",
      "　　潮水刚退，白石阶一层一层露出来，最下边那一级刻着一个小小的船锚。雨水积在凹处，映得它像是浮在海面上。",
      "　　“最晚一班船，什么时候走？”",
      "　　老人抬头看了看天色，把手里的铜铃收进抽屉。",
      "　　“今天没有船了。”",
      "　　沈舟低头。票上印着今晚的日期，背面有阿梨的字。墨水还没有干，洇开了一笔。",
      "　　他把票翻过来，对着灯看了一遍。",
      "　　那是他们小时候约定的暗号。",
    ].join("\n\n");
    const ch = await w.saveChapter({
      projectId: x.p,
      volumeId: x.v,
      targetId: x.ch.id,
      expectedRevision: x.ch.revision,
      title: "最后一班渡船",
      content: body,
      userIdea: "送信",
      contextPackText: "",
      removedSectionIds: [],
    });
    for (const [subject, predicate, value] of [
      ["沈舟", "等待", "阿梨"],
      ["阿梨", "约在", "北岸"],
      ["守塔人", "送票给", "沈舟"],
      ["沈舟", "接过船票", "守塔人"],
    ]) {
      await w.reviewMemory(x.p, {
        status: "confirmed",
        data: {
          kind: "event",
          subject,
          predicate,
          value,
          quote: "沈舟等阿梨。守塔人把船票递给沈舟，指了指岸边。",
          paragraph: "p1",
          after: ch.id,
          sourceType: "chapter",
          sourceId: ch.id,
          sourceRevision: ch.revision,
          reader: ch.id,
          public: true,
        },
      });
    }
    const b = await w.createChapter(x.p, {
      title: "桥的另一端",
      content: "桥下有一条船。",
      volumeId: x.v,
      userIdea: "过桥",
    });
    return { p: x.p, a: ch.id, b: b.id, body };
  });
  const path = "/projects/" + p;
  await go(path + "/workbench?chapterId=" + a);
  await editor.waitFor();
  await nav.getByText("北岸的风").waitFor();
  await shot("06-writing");
  const title = page.getByLabel("章节标题", { exact: true });
  const initialTitle = await title.boundingBox();
  await editor.evaluate((e) => {
    e.scrollTop = 100;
  });
  await page.waitForFunction(
    () => document.querySelector('[aria-label="章节标题"]').getBoundingClientRect().top < 100,
  );
  assert.ok((await title.boundingBox()).y < initialTitle.y - 50);
  await shot("12-scrolled");
  await title.focus();
  await focus(title);
  assert.equal(await editor.evaluate((e) => e.scrollTop), 0);
  await title.waitFor();
  assert.equal(await editor.inputValue(), body);
  console.log("✓ 章首随正文滚动，显示内容与原稿分离");
  const size = await editor.boundingBox();
  assert.ok(size.height > 430 && size.width >= 700);
  await click("收起导航");
  assert.equal((await nav.boundingBox()).width, 62);
  await page.reload();
  await button("展开导航").waitFor();
  await click("展开导航");
  await click("隐藏章首插图");
  await page.reload();
  await click("显示章首插图");
  assert.equal(await editor.inputValue(), body);
  await click("专注");
  await button("退出专注").waitFor();
  assert.ok((await editor.boundingBox()).height > size.height);
  await click("快速切章");
  await focus(page.getByLabel("查找章节"));
  await escape();
  await focus(button("快速切章"));
  await button("退出专注").waitFor();
  await escape();
  await button("专注").waitFor();
  console.log("✓ 展开、折叠与章首插图偏好，弹窗先于专注退出，原稿逐字保留");
  await editor.focus();
  await editor.evaluate((e) => e.setSelectionRange(e.value.length, e.value.length));
  await page.keyboard.insertText("试写一段");
  await click("撤销输入");
  assert.equal(await editor.inputValue(), body);
  await editor.fill(body + "\n\n　　远处传来一声汽笛。");
  await click("快速切章");
  await page.getByLabel("查找章节").fill("另一端");
  await page.getByRole("link", { name: /桥的另一端/ }).waitFor();
  await shot("07-chapters");
  await page.getByRole("link", { name: /桥的另一端/ }).click();
  await page.waitForURL("**/workbench?chapterId=" + b);
  await page.locator('input[value="桥的另一端"]').waitFor();
  assert.equal(await editor.inputValue(), "桥下有一条船。");
  await nav.getByRole("link", { name: "卷章规划" }).click();
  await link("回到写作").click();
  await page.waitForURL("**/workbench?chapterId=" + b);
  await click("快速切章");
  await page.getByLabel("查找章节").fill("1");
  await page.getByRole("link", { name: /最后一班/ }).click();
  await page.waitForURL("**/workbench?chapterId=" + a);
  await button("丢弃编辑副本").waitFor();
  assert.match(await editor.inputValue(), /汽笛/);
  page.once("dialog", (d) => d.accept());
  await click("丢弃编辑副本");
  await button("丢弃编辑副本").waitFor({ state: "hidden" });
  assert.equal(await editor.inputValue(), body);
  console.log("✓ 搜索跨章切换、编辑副本保留、从专题回到原章");
  for (const [width, height] of [
    [1470, 804],
    [1280, 720],
    [1024, 768],
    [768, 1024],
    [390, 844],
    [360, 640],
  ]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    if (width <= 1050) await button("打开导航").waitFor();
    else await nav.waitFor();
    await fit("html,body,main,[data-focus],[data-manuscript],nav[aria-label=章节工作区]");
    const box = await editor.boundingBox();
    assert.ok(
      box.x >= 0 && box.x + box.width <= width + 1 && box.height >= height * 0.44,
      JSON.stringify({ width, box }),
    );
    if (width === 390) {
      await shot("08-writing-mobile");
      await click("更多章节操作");
      await button("标记定稿").waitFor();
      await escape();
      await focus(button("更多章节操作"));
    }
    if (width <= 1050) {
      assert.equal(await nav.count(), 0);
      await click("打开导航");
      await nav.waitFor();
      await fit("dialog[open],dialog[open] nav");
      if (width === 390) await shot("09-drawer-mobile");
      await escape();
      await focus(button("打开导航"));
      await click("打开导航");
      await page.mouse.click(width - 5, 100);
      await nav.waitFor({ state: "hidden" });
    }
    console.log(width + " × " + height + " · " + Math.round(box.width) + " × " + Math.round(box.height));
  }
  console.log("✓ 六种尺寸正文、移动抽屉、遮罩与关闭后焦点");
  await click("打开导航");
  await nav.getByRole("link", { name: "人物与伏笔" }).click();
  await page.getByRole("dialog", { name: "作品导航" }).waitFor({ state: "hidden" });
  await page.getByRole("img", { name: "核准人物关系图" }).waitFor();
  await page.setViewportSize({ width: 1470, height: 804 });
  await page.getByLabel("章末", { exact: true }).selectOption(a);
  await page.getByRole("img", { name: "核准人物关系图" }).waitFor();
  await shot("10-timeline");
  await page.getByLabel("查看视角").selectOption("reader");
  await click("伏笔排期");
  await click("人物时间线");
  assert.equal(await page.getByLabel("查看视角").inputValue(), "reader");
  assert.equal(await page.getByLabel("章末", { exact: true }).inputValue(), a);
  await page.reload();
  assert.equal(await page.getByLabel("查看视角").inputValue(), "reader");
  console.log("✓ 人物关系与时间点、视角在切页及重载后保留");
  await go(path + "/planning");
  await click("手排一章");
  page.once("dialog", (d) => d.dismiss());
  await link("回到写作").click();
  await button("保存提案").waitFor();
  assert.ok(await button("保存提案").isEnabled());
  page.once("dialog", (d) => d.accept());
  await link("回到写作").click();
  await editor.waitFor();
  await go("/import");
  const pasted = "第一章 来信\n  船已到岸。\n第二章 回声\n寄信人是谁？";
  await page.getByLabel("粘贴原文").fill(pasted);
  await shot("11-import");
  await click("预览拆章");
  await page.getByText(/已覆盖 100%/).waitFor();
  assert.match(await page.getByLabel("原文定位").inputValue(), /船已到岸/);
  await click("取消并退出");
  assert.equal(await page.getByLabel("粘贴原文").inputValue(), pasted);
  const drop = page.locator("label").filter({ has: page.getByLabel("选择长文") });
  const transfer = await page.evaluateHandle(() => {
    const data = new DataTransfer();
    data.items.add(new File(["第一章 雨天\n潮水退了。"], "潮汐.txt"));
    return data;
  });
  await drop.dispatchEvent("drop", { dataTransfer: transfer });
  await page.getByText(/已覆盖 100%/).waitFor();
  assert.equal(await page.getByLabel("书名").inputValue(), "潮汐");
  await transfer.dispose();
  console.log("✓ 未保存提案离开保护、粘贴与拖放预览在本机完成");
  await go(path + "/rules");
  const rule = page.getByLabel("指导内容");
  await rule.fill("尚未保存的创作规则。");
  page.once("dialog", (d) => d.dismiss());
  await click("规划");
  assert.equal(await rule.inputValue(), "尚未保存的创作规则。");
  page.once("dialog", (d) => d.dismiss());
  await page.getByLabel("规则范围").selectOption("");
  assert.equal(await rule.inputValue(), "尚未保存的创作规则。");
  assert.equal(await page.getByLabel("规则范围").inputValue(), p);
  await click("取消编辑");
  await click("规划");
  await page.getByText("开书引导", { exact: false }).first().waitFor();
  console.log("✓ 取消切换阶段与作用范围后，未保存的规则仍可继续编辑");
  await loadWorkspace(page);
  const long = await page.evaluate(async () => {
    const x = await w.seed("风过北岸".repeat(12));
    await w.updateVolume(x.v, { title: "潮汐回廊".repeat(12) });
    const ch = await w.createChapter(x.p, {
      title: "远方的最后一盏灯".repeat(7),
      volumeId: x.v,
      content: "长标题测试。",
      userIdea: "夜航",
    });
    return { path: "/projects/" + x.p, id: ch.id };
  });
  for (const width of [360, 1051]) {
    await page.setViewportSize({ width, height: 760 });
    await go(long.path + "/workbench?chapterId=" + long.id);
    await editor.waitFor();
    await click("章计划");
    assert.equal(await page.getByLabel("章节标题", { exact: true }).count(), 1);
    await fit("html,body,main,[data-focus],[data-focus]>div:first-child");
    await click("快速切章");
    await page.getByRole("link", { name: /远方的最后一盏灯/ }).waitFor();
    await fit("dialog[open],dialog[open] section,dialog[open] section > div");
    await escape();
    await go(long.path + "/planning");
    await button("手排一章").waitFor();
    await fit("html,main,main > div:has(h1),main header");
    await go(long.path + "/chapters");
    await page.getByRole("heading", { name: "章节列表" }).waitFor();
    await fit("html,main,main > div:has(h1)");
    await link("回到写作").click();
    await editor.waitFor();
    assert.equal(await editor.inputValue(), "长标题测试。");
  }
  console.log("✓ 360 与 1051 像素长书名、长卷名和长章名，旧章节列表可返回原章");
  assert.deepEqual(requests, []);
  assert.deepEqual(errors, []);
} catch (e) {
  console.error((await page.locator("body").innerText()).slice(0, 500), errors);
  throw e;
} finally {
  await browser.close();
  await app.close();
}

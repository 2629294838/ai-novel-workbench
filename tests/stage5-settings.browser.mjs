import assert from "node:assert/strict";
import { chromium } from "playwright";
import { harness } from "./gatewayHarness.mjs";
import { loadWorkspace } from "./workspaceHarness.mjs";
const sent = [];
const server = await harness(async (body, res) => {
  const m = body.messages;
  sent.push(m);
  const content = m[0].content.includes("检索助手")
    ? JSON.stringify({ neededTypes: ["location"], keywords: ["高楼"] })
    : "推开阁门，楼上传来脚步声。";
  res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }));
});
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
page.setDefaultTimeout(8500);
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
const button = (name) => page.getByRole("button", { name, exact: true });
const confirm = (accept) => page.once("dialog", (d) => (accept ? d.accept() : d.dismiss()));
const mobile = async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
};
const desktop = () => page.setViewportSize({ width: 1440, height: 960 });
const forbidden = /PRIVATE|SECRET|FUTURE|OTHER_BOOK|SAME_NAME/;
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
    const p = (await w.createProject("三卷验收")).id;
    const goal = "林凡领取外门腰牌";
    const first = await w.createVolume(p, { title: "初入宗门", goal }),
      v = first.id;
    await w.setActiveVolume(p, v);
    const items = [{ kind: "volume", sourceId: v, revision: first.revision, field: "goal", purpose: "fixed" }];
    for (const [i, text] of ["入阁前须登记借阅令", "FUTURE_TWO", "FUTURE_THREE"].entries()) {
      const volume = i === 0 ? first : await w.createVolume(p, { title: "未来卷" + i });
      const d = await w.updateDocument(volume.outlineDocumentId, { content: text, status: "confirmed" });
      items.push({ kind: "document", sourceId: d.id, revision: d.revision, purpose: "fixed" });
    }
    const texts = [
      "全书主线是追回失落的剑谱",
      "动作描写用短句",
      "宗门以木简代替银钱",
      "灵力耗尽后须静坐一夜",
      "林凡惯用左手",
      "柳清雪只用木剑",
      "藏经阁有七层",
      "西市槐树下出售纸伞",
    ];
    let person;
    for (const [i, type] of [
      "outline",
      "style_guide",
      "note",
      "power_system",
      "character",
      "character",
      "location",
      "location",
    ].entries()) {
      const d = await w.createDocument(p, {
        type,
        title: i === 4 ? "人物卡甲" : i === 7 ? "纸伞摊" : "PRIVATE_TITLE",
        content: i === 4 ? "PRIVATE🌙\r\n秘密\r\n" + texts[i] + "SECRET_ID" : texts[i],
        tags: ["PRIVATE_TAG"],
        status: i === 4 ? "draft" : "confirmed",
      });
      if (i === 4) {
        person = d.id;
        continue;
      }
      if (i !== 7)
        items.push({
          kind: "document",
          sourceId: d.id,
          revision: d.revision,
          purpose: i < 4 ? "fixed" : "related",
        });
    }
    await w.changeSettings(p, { action: "save", items });
    const other = (await w.createProject("别书")).id;
    await w.createDocument(other, {
      title: "林凡",
      type: "character",
      status: "confirmed",
      content: "OTHER_BOOK",
    });
    return { p, v, person, expected: [goal, "入阁前须登记借阅令", ...texts.slice(0, 7)] };
  }, server.baseUrl);
  const root = server.base + "/projects/" + book.p;
  await page.goto(root + "/library?document=" + book.person);
  const dialog = page.getByRole("dialog", { name: "正文引用" });
  await button("分段设置").click();
  const raw = page.getByLabel("选择原文");
  await raw.evaluate((el) => {
    const start = el.value.indexOf("林凡");
    el.setSelectionRange(start, start + "林凡惯用左手".length);
  });
  await button("只用选中段").click();
  assert.equal(await dialog.locator("pre").textContent(), "林凡惯用左手");
  await page.getByLabel(/检索别名/).fill("林凡");
  await mobile();
  assert.ok(await dialog.evaluate((e) => e.scrollWidth <= e.clientWidth + 1));
  await page.screenshot({ path: "/tmp/wb5-setting-mobile.png" });
  await button("保存引用").click();
  await dialog.getByText(/已更新/).waitFor();
  await button("批量确认").click();
  await dialog.getByLabel(/纸伞摊/).check();
  confirm(false);
  await button("确认选中 · 1").click();
  await button("取消选择").click();
  await button("批量确认").click();
  await dialog.getByLabel(/纸伞摊/).check();
  confirm(true);
  await button("确认选中 · 1").click();
  const row = dialog.locator("article").filter({ hasText: "纸伞摊" });
  await row.getByText("停用", { exact: true }).click();
  await row.getByText("恢复", { exact: true }).click();
  await row.getByText("停用", { exact: true }).waitFor();
  confirm(false);
  await button("清除设定索引").click();
  await row.getByText("停用", { exact: true }).waitFor();
  confirm(true);
  await button("清除设定索引").click();
  await button("恢复本书自动引用").click();
  await button("暂停本书自动引用").waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await desktop();
  await button("正文引用").click();
  await button("关闭").click();
  await button("+ 新建文档").click();
  await page.locator('input[placeholder="文档标题"][value="新文档"]').waitFor();
  await page.getByPlaceholder("文档标题").fill("临时约束");
  await page.getByLabel("适用资料卷").selectOption("");
  await page.getByLabel("整篇用途").selectOption("fixed");
  await page.getByPlaceholder(/零散灵感/).fill("商队每逢月末休息");
  confirm(true);
  await button("确认并用于正文").click();
  await button("核对引用").waitFor();
  await button("正文引用").click();
  const temporary = dialog.locator("article").filter({ hasText: "临时约束" });
  await temporary.getByText(/固定必读.*全书/).waitFor();
  await temporary.getByRole("button", { name: "修改" }).click();
  await dialog.getByLabel("正文用途").selectOption("related");
  await button("保存引用").click();
  await temporary.getByText(/相关时引用.*全书/).waitFor();
  const remove = temporary.getByRole("button", { name: "删除引用" });
  confirm(false);
  await remove.click();
  confirm(true);
  await remove.click();
  await temporary.waitFor({ state: "detached" });
  await button("关闭").click();
  await button("确认并用于正文").waitFor();
  assert.equal(await page.getByPlaceholder(/零散灵感/).inputValue(), "商队每逢月末休息");
  confirm(true);
  await button("删除").click();
  await page.getByPlaceholder("文档标题").waitFor({ state: "detached" });
  await page.goto(root + "/volumes?volume=" + book.v);
  await button("本卷写作约束").click();
  await button("关闭").click();
  console.log("✓ S5D-02/03、S5E-03 整篇授权、跨行选段、修改与删除、批量确认与取消、停用恢复、卷入口、窄屏和关闭");
  await page.goto(root + "/workbench");
  await loadWorkspace(page);
  const idea = "林凡初入藏经阁，遇见柳清雪。";
  await page.getByPlaceholder("章节标题（可选）").fill("入阁");
  await button("章计划").click();
  await page.getByPlaceholder("输入本章想法...").fill(idea);
  await page.getByPlaceholder(/本章结束时/).fill("寻找剑谱");
  await page.getByPlaceholder("双方诉求、阻碍与代价").fill("借阅受阻");
  await page.getByPlaceholder(/必须推进的事件/).fill("索取令牌");
  await page.getByPlaceholder(/下一章必须/).fill("脚步声");
  await button("确认计划并用于生成").click();
  await button("取材").click();
  await button("快速模式").click();
  await button("生成上下文包").click();
  await page.getByText("藏经阁有七层", { exact: true }).waitFor();
  await button("本次移除").first().click();
  await page.waitForFunction(
    () =>
      document.querySelectorAll("button").length &&
      [...document.querySelectorAll("button")].filter((b) => b.innerText === "本次移除").length === 2,
  );
  await button("恢复自动选择").click();
  await button("本次移除").nth(2).waitFor();
  await button("搜索补入").click();
  await page.getByLabel("搜索可用设定").fill("纸伞");
  await button("本次补入").click();
  await button("本次移除").nth(3).waitFor();
  await button("本次钉选").first().click();
  await button("取消钉选").waitFor();
  await page.getByText(/编辑副本已保存/).waitFor();
  await page.reload();
  await button("取材").click();
  await button("取消钉选").click();
  await button("本次移除").nth(3).waitFor();
  await button("恢复自动选择").click();
  await page.getByText("西市槐树下出售纸伞", { exact: true }).waitFor({ state: "detached" });
  await mobile();
  await button("搜索补入").click();
  await button("关闭补入").click();
  await page.getByText("林凡惯用左手", { exact: true }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: "/tmp/wb5-preview-mobile.png" });
  await desktop();
  await page.screenshot({ path: "/tmp/wb5-preview-desktop.png" });
  assert.equal(sent.length, 0);
  console.log("✓ S5H-01/03 重算预算、移除、搜索补入、钉选、刷新后恢复、取消和自动选择");
  await loadWorkspace(page);
  await button("生成章节").click();
  await page.getByLabel("可编辑的 AI 候选稿").waitFor();
  const result = await page.evaluate(async (p) => {
    const data = await w.backup(p),
      candidate = data.candidates.at(-1);
    const snapshot = data.contextSnapshots.find((s) => s.id === candidate.contextSnapshotId);
    const pack = data.contextPacks.find((c) => c.id === candidate.contextPackId);
    return {
      chapters: data.chapters.length,
      candidate,
      messages: snapshot.messages,
      raw: w.renderContext(pack),
      n: snapshot.memory.selections.filter((s) => s.settingKey).length,
    };
  }, book.p);
  assert.equal(result.chapters, 0);
  assert.equal(result.n, 9);
  assert.deepEqual(sent, [result.messages]);
  assert.ok(sent[0][1].content.includes(result.raw));
  for (const s of book.expected) assert.ok(result.raw.includes(s), s);
  assert.doesNotMatch(JSON.stringify(sent), forbidden);
  assert.ok(!result.raw.includes("纸伞"));
  console.log("✓ S5I-01 首章零正文，6+3 全部到达模拟写作端，预览和快照一致，受限标记 0");
  await page.evaluate(
    async ({ p, c }) => {
      const r = (await w.getSettings(p)).rules[0];
      await w.changeSettings(p, { action: "toggle", id: r.id, version: r.version, disabled: true });
      await w.reject(w.adoptChapterCandidate(p, c.id), /变化/);
      const data = await w.backup(p);
      w.check(
        !data.chapters.length && data.candidates.some((d) => d.status === "stale" && d.content === c.content),
        "旧候选未保留",
      );
      await w.changeSettings(p, { action: "toggle", id: r.id, version: r.version + 1, disabled: false });
    },
    { p: book.p, c: result.candidate },
  );
  await page.goto(root + "/memory");
  const enable = button("启用语义检索并包含设定");
  confirm(false);
  await enable.click();
  confirm(true);
  await enable.click();
  const panel = page.getByRole("region", { name: "本机语义检索" });
  await panel.getByText("可用", { exact: true }).waitFor({ timeout: 30000 });
  await server.restart();
  await page.goto(root + "/workbench");
  await loadWorkspace(page);
  await button("取材").click();
  await page.getByPlaceholder("输入本章想法...").fill("宗门存放秘籍的高楼");
  await button("精细模式").click();
  await button("生成上下文包").click();
  await page.getByText(/相较仅全文，增加 1 条/).waitFor();
  await page.getByText("藏经阁有七层", { exact: true }).waitFor();
  await button("切回仅全文").click();
  await page.getByText("藏经阁有七层", { exact: true }).waitFor({ state: "detached" });
  await button("尝试混合检索").click();
  await page.getByText("藏经阁有七层", { exact: true }).waitFor();
  assert.equal(sent.length, 2);
  assert.match(sent[1][0].content, /检索助手/);
  assert.doesNotMatch(JSON.stringify(sent[1]), /藏经阁|木简|SECRET|PRIVATE|FUTURE/);
  console.log("✓ S5G-01 本机 Ollama 在零章书上同义找回藏经阁，切换仅全文与混合复用精细检索计划");
  const second = await browser.newPage();
  await second.goto(root + "/library");
  await loadWorkspace(second);
  await second.evaluate(async (p) => {
    const r = (await w.getSettings(p)).rules.find((r) => r.type === "style_guide");
    await w.updateDocument(r.sourceId, { tags: ["重新核对"] });
  }, book.p);
  await second.close();
  await page.bringToFront();
  await page
    .getByText(/生成依据.*变化/)
    .first()
    .waitFor();
  assert.ok(await button("生成章节").isDisabled());
  assert.equal(sent.length, 2);
  await page.waitForFunction(async (p) => (await w.getVectorStatus(p)).state === "ready", book.p, {
    timeout: 30000,
    polling: 150,
  });
  await button("快速模式").click();
  await button("生成上下文包").click();
  await button("生成章节").click();
  await page.getByLabel("可编辑的 AI 候选稿").waitFor();
  assert.equal(sent.length, 3);
  assert.doesNotMatch(JSON.stringify(sent), forbidden);
  assert.match(JSON.stringify(sent[2]), /藏经阁有七层/);
  await page.evaluate(async (p) => {
    const candidate = (await w.backup(p)).candidates.find((c) => c.status === "pending");
    await w.changeVectors(p, "clear");
    const a = await w.adoptChapterCandidate(p, candidate.id),
      b = await w.adoptChapterCandidate(p, candidate.id);
    const data = await w.backup(p);
    w.check(
      a.receipt.id === b.receipt.id && data.adoptionReceipts.length === 1 && data.chapters.length === 1,
      "重复采纳",
    );
  }, book.p);
  assert.deepEqual(errors, []);
  console.log("✓ S5H-02/S5I-01 撤销后保留候选、跨窗口修改阻断、清除向量后重复采纳仅一次生效");
} catch (e) {
  console.error(
    errors,
    await page
      .locator("body")
      .innerText()
      .then((s) => s.slice(-1400)),
  );
  await page.screenshot({ path: "/tmp/wb5-setting-error.png" });
  throw e;
} finally {
  await browser.close();
  await server.close();
}

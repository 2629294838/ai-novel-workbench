import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { harness } from "./gatewayHarness.mjs";

// The author starts in an empty browser. All mutations go through visible controls.
const story = "潮汐邮局";
const outline = "沈舟要把最后一封退信送到北岸。";
const style = "用第三人称，动作写短句。";
const rule = "落潮之后才有路通往灯塔。";
const character = "沈舟惯用左手。";
const firstGoal = "赶在落潮前拿到邮袋";
const firstArc = "夜班邮差接过旧邮袋，循铃声下堤。";
const secondGoal = "抵达北岸并交付退信";
const secondArc = "退信要交给守塔人。";
const authorOnly = "寄信人其实是未来的沈舟";
const raw = "风从门缝挤进来。沈舟接过蓝色邮袋。";
const delivered = "风从门缝挤进来。沈舟接过红色邮袋。";
const manual = "堤下只剩半尺水。沈舟举着邮袋，听见北岸的铜铃。";
const revised = manual.replace("半尺", "三寸");
const last = "守塔人接过信，掸掉信封上的盐霜。天亮时，邮局的灯灭了。";
const handover = "沈舟带着红色邮袋离开邮局。";
const key = "journey-fake-local-key";
const calls = [],
  errors = [];
const requests = (kind) => calls.filter((c) => c.kind === kind);
const pass = (name) => {
  console.log("✓", name);
};
let release;
const delaySummary = new Promise((resolve) => {
  release = resolve;
});
const server = await harness(async (body, res, req) => {
  if (req.method === "GET") {
    if (req.url !== "/v1/models") errors.push("未知目录请求");
    res.end(JSON.stringify({ data: [{ id: "mock-writer" }] }));
    return;
  }
  const m = body.messages,
    s = m[0].content;
  const [kind, content] = s.includes("卷策划编辑")
    ? ["chat", "让潮水成为倒计时。"]
    : s.includes("卷策划整理")
      ? ["draft", JSON.stringify({ items: [["goal","领取邮袋"],["volume_outline",firstArc]].map(([kind,quote])=>({
        kind,quote,state:"confirmed",messageId:JSON.parse(m.at(-1).content.split("\n")[0]).id
      })) })]
      : s.includes("proposals")
        ? [
            "extract",
            JSON.stringify({
              proposals: [
                {
                  kind: "action",
                  subject: "沈舟",
                  predicate: "持有",
                  value: "接过红色邮袋",
                  quote: "沈舟接过红色邮袋。",
                  paragraph: "p1",
                },
              ],
            }),
          ]
        : s.includes("检索助手")
          ? ["plan", JSON.stringify({ keywords: ["沈舟", "邮袋"], mustInclude: ["红色邮袋"] })]
          : s.includes("卷总结助手")
            ? ["volume", requests("volume").length ? "退信送达北岸。" : "沈舟听见北岸铜铃，带着邮袋下堤。"]
            : s.includes("章节记忆整理")
              ? ["memory", requests("memory").length ? "守塔人收到了退信。" : handover]
              : s.includes("小说写作者")
                ? ["chapter", requests("chapter").length ? last : raw]
                : ["unknown", "未知任务"];
  calls.push({ kind, m });
  if (kind === "memory" && requests("memory").length === 1) await delaySummary;
  if (body.stream) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (text, finish_reason) =>
      "data: " + JSON.stringify({ choices: [{ delta: { content: text }, finish_reason }] }) + "\n\n";
    res.end(chunk(content.slice(0, 4)) + chunk(content.slice(4), "stop"));
  } else res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }));
});
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
page.setDefaultTimeout(8500);
page.on("pageerror", (e) => errors.push(e.message));
await page.route("**/*", (route) =>
  route
    .request()
    .url()
    .startsWith(server.base + "/")
    ? route.continue()
    : route.abort(),
);
const btn = (name) => page.getByRole("button", { name, exact: true });
const click = (name) => btn(name).click();
const show = (txt) => page.getByText(txt, { exact: true }).filter({ visible: true }).first().waitFor();
const nav = (txt) =>
  page
    .locator("nav")
    .getByRole("link", { name: new RegExp(txt) })
    .click();
const field = (label) => page.getByLabel(label, { exact: true });
const by = (placeholder) => page.getByPlaceholder(placeholder);
const body = () => by(/章节正文将在/);
const accept = () => page.once("dialog", (d) => d.accept());
const settings = page.getByRole("dialog", { name: "正文引用" });
const title = () => by("章节标题（可选）");
const candidate = () => field("可编辑的 AI 候选稿");
const shot = async (name) => {
  if (process.env.SCREENSHOTS)
    await page.screenshot({ path: join(process.env.SCREENSHOTS, name + ".png"), fullPage: true });
};
const saved = () => show(/正式正文已保存 · v/);
const download = async (locator) => {
  const [file] = await Promise.all([page.waitForEvent("download"), locator.click()]);
  return readFile(await file.path(), "utf8");
};
async function material(name, text, purpose) {
  await page.getByRole("region", { name: "资料清单" }).getByText(name, { exact: true }).first().click();
  await page.locator('input[placeholder="文档标题"][value="' + name + '"]').waitFor();
  await page.locator("textarea").first().fill(text);
  if (purpose) {
    await page.getByLabel("整篇用途").selectOption(purpose);
    accept();
    await click("确认并用于正文");
    await btn("核对引用").waitFor();
  } else {
    await click("保存");
    await btn("分段设置").waitFor();
  }
}
async function newVolume(name, goal) {
  await click("+ 新建卷");
  await by("卷标题").fill(name);
  await by(/本卷目标（可选）/).fill(goal);
  await click("创建");
  await page.getByRole("heading", { name, exact: true }).waitFor();
}
async function plan(name, idea, objective, conflict, hook) {
  await nav("章节工作台");
  await title().waitFor();
  assert.equal(await title().inputValue(), "", "应打开当前卷的新章");
  await title().fill(name);
  await click("章计划");
  await by(/输入本章想法/).fill(idea);
  await by(/本章结束时/).fill(objective);
  await by(/双方诉求/).fill(conflict);
  await by(/限知/).fill("沈舟");
  await by(/必须推进/).fill(objective);
  await by(/每行一项；可留空/).fill(authorOnly);
  await by(/下一章必须/).fill(hook);
  await click("确认计划并用于生成");
  await show(/已确认 · 将随候选稿冻结/);
  await click("取材");
}
async function finalize() {
  await click("标记定稿");
  await show(/已人工定稿/);
  await page.getByRole("link",{name:"续写下一章"}).waitFor();
  await page.getByText(/本章事实已核准/).waitFor();
}
async function closeVolume() {
  await nav("卷管理");
  await click("进入结卷检查");
  await btn("完成本卷").waitFor();
  await click("生成本卷总结");
  await click("确认作为跨卷交接");
  await show(/卷总结 v\d+ · 已确认/);
  await click("完成本卷");
  await btn("重新打开本卷").waitFor();
}
try {
  await page.goto(server.base + "/projects");
  await show(/还没有作品/);
  await nav("AI 配置");
  await field("Base URL").fill(server.baseUrl);
  await field("API Key").fill(key);
  await click("连接并获取模型");
  await field("可用模型").selectOption("mock-writer");
  await click("保存预设");
  await show(/预设已保存/);
  await nav("作品管理");
  await click("+ 新建作品");
  await by("作品标题").fill(story);
  await by(/简要描述/).fill("一封退信，一夜潮汐。");
  await click("创建");
  await btn("+ 新建卷").waitFor();
  await nav("资料库");
  await show("6 / 6 份");
  const docLink = (name) =>
    page.getByRole("region", { name: "资料清单" }).getByText(name, { exact: true }).first();
  await docLink("全书大纲").click();
  await page.locator('input[placeholder="文档标题"][value="全书大纲"]').waitFor();
  const contents = page.locator("textarea").first();
  await contents.fill("尚未保存的大纲");
  for (const change of [() => docLink("世界观").click(), () => click("+ 新建文档"), () => nav("卷管理")]) {
    const warning = page.waitForEvent("dialog", { timeout: 3000 }).then(async (dialog) => {
      await dialog.dismiss();
      assert.match(dialog.message(), /未保存/);
    });
    await Promise.all([warning, change()]);
    assert.equal(await contents.inputValue(), "尚未保存的大纲");
  }
  accept();
  await docLink("世界观").click();
  await page.locator('input[placeholder="文档标题"][value="世界观"]').waitFor();
  pass("资料未保存时可取消切换、新建或离开，明确放弃后可继续");
  await material("全书大纲", outline, "fixed");
  await material("世界观", rule, "fixed");
  await material("文风指南", style, "fixed");
  await material("角色档案", character, "related");
  await material("伏笔与未解决线索", authorOnly);
  assert.equal(calls.length, 0);
  pass("空书库配置模型、建书和录入全书资料，无生成调用");
  await nav("卷管理");
  await newVolume("晚潮", "");
  await page.getByRole("tab", { name: /AI 策划室/ }).click();
  await click("参考资料");
  await page.getByLabel("包含资料草稿").check();
  await click("关闭侧栏");
  await field("卷策划对话输入").fill("帮我安排沈舟取信的第一夜。目标是领取邮袋。"+firstArc);
  await click("发送");
  await show("让潮水成为倒计时。");
  assert.ok(JSON.stringify(requests("chat")[0].m).includes(authorOnly));
  await click("提炼策划草案");
  await show(/策划草案已生成/);
  await field("本卷目标").fill(firstGoal);
  await click("预览修改");
  await click("确认并写入本卷");
  await click("核对写作约束");
  await settings.getByLabel(/晚潮 · 卷目标/).check();
  await settings.getByLabel(/卷大纲 · 晚潮/).check();
  accept();
  await click("确认选中 · 2");
  await settings.getByText(/已更新/).waitFor();
  await click("关闭");
  await click("开始本卷创作");
  await btn("进入结卷检查").waitFor();
  await newVolume("晨钟", secondGoal);
  await click("本卷写作约束");
  await settings.getByLabel(/晨钟 · 卷目标/).check();
  accept();
  await click("确认选中 · 1");
  await settings.getByText(/已更新/).waitFor();
  await click("关闭");
  await nav("资料库");
  await material("晨钟 - 大纲", secondArc, "fixed");
  pass("卷策划对话、提炼、人工改目标、采纳、分别授权两卷");
  await plan("夜班", "沈舟在邮局接班。", "拿到退信", "潮水封路", "远处传来铃声");
  await click("生成上下文包");
  await show(firstGoal);
  await shot("01-first");
  await click("生成章节");
  await btn("采纳为正文").waitFor();
  assert.equal(await candidate().inputValue(), raw);
  const first = JSON.stringify(requests("chapter")[0].m);
  assert.match(first,/全书开篇/);
  for (const text of [outline, style, rule, character, firstGoal, firstArc])
    assert.ok(first.includes(text), text);
  for (const text of [authorOnly, secondGoal, secondArc]) assert.ok(!first.includes(text), text);
  assert.equal(await body().inputValue(), "");
  await candidate().fill(delivered);
  await show("候选修改已保存");
  await page.reload();
  await btn("采纳为正文").waitFor();
  assert.equal(await candidate().inputValue(), delivered);
  await click("采纳为正文");
  await saved();
  assert.equal(await body().inputValue(), delivered);
  pass("首章请求包含六项依据，无未授权秘密和未来卷，候选改稿刷新后采纳");
  await show(/正在自动生成章节记忆/);
  await finalize();
  await page.reload();
  await show(/正在自动生成章节记忆/);
  await page.getByText(/手写章节交接/).click();
  const draftHandover = "我仍在手写交接。";
  await by(/上章最后的动作/).fill(draftHandover);
  release();
  await page.getByText(/正在自动生成章节记忆/).waitFor({ state: "hidden" });
  assert.equal(await by(/上章最后的动作/).inputValue(), draftHandover);
  await click("取消手写交接");
  await show(handover);
  await click("保存修改");
  await show(/正式正文已保存 · v2/);
  assert.ok(JSON.stringify(requests("memory")[0].m).includes(delivered));
  pass("慢速章后任务与定稿同时进行，交接自动更新");
  await nav("记忆查证");
  accept();
  await click("提取本章提案");
  await show(/已完成 1 章/);
  await click("核对与修订");
  await page.getByLabel("读者得知章末").selectOption({ index: 1 });
  await field("所有角色知情").check();
  await field("允许引用原句").check();
  await field("符合视角时必读").check();
  await click("确认记忆");
  await show(/已确认 · 修订/);
  await shot("02-memory");
  pass("章后提取、逐字引文审核、授权为读者已知");
  await plan("下堤", "沈舟拿着邮袋走下堤坝。", "找到渡口", "水深不明", "北岸的铃声");
  await click("精细模式");
  await click("生成上下文包");
  await show(/沈舟接过红色邮袋/);
  assert.ok(!JSON.stringify(requests("plan")).includes(authorOnly));
  assert.equal(requests("chapter").length, 1);
  await click("正文");
  await body().fill(manual);
  await page.getByText(/手写章节交接/).click();
  await by(/上章最后的动作/).fill("沈舟已经下堤。");
  await click("保存");
  await saved();
  await body().fill(revised);
  await page.getByText(/手写章节交接/).click();
  await by(/上章最后的动作/).fill("沈舟在三寸深的水里听到北岸铜铃。");
  await click("保存修改");
  await show(/正式正文已保存 · v2/);
  await page.reload();
  await saved();
  assert.equal(await body().inputValue(), revised);
  await finalize();
  pass("精细检索上章动作、手写续章、返修与更新交接、刷新后定稿");
  await closeVolume();
  const summary = JSON.stringify(requests("volume")[0].m);
  assert.ok(summary.includes("北岸铜铃") && summary.includes(handover));
  await shot("03-closing");
  await page.getByText("晨钟", { exact: true }).first().click();
  await click("开始本卷创作");
  await btn("进入结卷检查").waitFor();
  pass("第一卷结卷检查、卷总结、确认跨卷交接和切卷");
  await plan("投递", "沈舟带着邮袋登上北岸。", "交付退信", "雾中难觅灯塔", "天亮了");
  await click("生成上下文包");
  await show(secondGoal);
  await show(/沈舟接过红色邮袋/);
  await click("生成章节");
  await btn("采纳为正文").waitFor();
  const third = JSON.stringify(requests("chapter")[1].m);
  assert.match(third,/续章（含跨卷）/);
  assert.doesNotMatch(third,/全书开篇/);
  for (const text of [secondGoal, secondArc, character, "沈舟接过红色邮袋。"])
    assert.ok(third.includes(text), text);
  for (const text of [firstGoal, firstArc, authorOnly, "沈舟听见北岸铜铃，带着邮袋下堤。"])
    assert.ok(!third.includes(text), text);
  await click("采纳为正文");
  await saved();
  await show("守塔人收到了退信。");
  await finalize();
  await closeVolume();
  pass("第二卷首章保留跨卷记忆，排除第一卷约束，完成全书");
  await server.restart();
  await page.reload();
  await btn("重新打开本卷").waitFor();
  await nav("章节列表");
  await show("第 3 章 - 投递");
  assert.equal(await page.getByText("定稿", { exact: true }).filter({ visible: true }).count(), 3);
  assert.equal(await page.getByText("有记忆", { exact: true }).count(), 3);
  await shot("04-chapters");
  await nav("作品管理");
  const md = await download(btn("导出 Markdown 阅读稿"));
  const txt = await download(btn("导出 TXT 阅读稿"));
  for (const text of [md, txt]) {
    let pos = -1;
    for (const block of [
      "第 1 卷：晚潮",
      "第 1 章 夜班",
      delivered,
      "第 2 章 下堤",
      revised,
      "第 2 卷：晨钟",
      "第 3 章 投递",
      last,
    ]) {
      const at = text.indexOf(block);
      assert.ok(at > pos, block);
      pos = at;
    }
    for (const hidden of [raw, authorOnly, manual, key]) assert.ok(!text.includes(hidden), hidden);
  }
  const json = await download(page.getByTitle("导出项目备份 JSON"));
  assert.ok(!json.includes(key));
  const data = JSON.parse(json);
  assert.equal(data.chapters.length, 3);
  assert.equal(data.adoptionReceipts.length, 2);
  assert.equal(data.productionRuns.length, 10);
  assert.ok(data.productionRuns.every((r) => r.status === "succeeded"));
  assert.ok(data.documents.filter((d) => d.type === "chapter_memory").length === 3);
  assert.equal(data.chapterVersions.filter((v) => v.reason === "finalized").length, 3);
  assert.equal(data.volumes.length, 2);
  assert.equal(data.chapterPlans.length, 3);
  assert.ok(data.volumes.every((v) => v.status === "completed"));
  assert.ok(data.chapterPlans.every((v) => v.status === "completed"));
  assert.ok(data.postAdoptionTasks.every((t) => ["stale", "succeeded"].includes(t.status)));
  assert.ok(data.chapterVersions.some((v) => v.content === manual));
  assert.ok(data.knowledge.versions.some((v) => v.status === "confirmed"));
  assert.equal(data.settings.rules.length, 8);
  for (const { m } of calls)
    assert.ok(data.contextSnapshots.some((s) => JSON.stringify(s.messages) === JSON.stringify(m)));
  pass("重启服务，三章定稿顺序、TXT / Markdown 文件和 JSON 历史一致");
  await field("选择项目备份").setInputFiles({
    name: "story.json",
    mimeType: "application/json",
    buffer: Buffer.from(json),
  });
  await show("已恢复为独立作品，原作品保留。");
  assert.equal(await page.getByRole("heading", { name: story }).count(), 2);
  const headings = page.getByRole("heading", { name: story });
  const index =
    JSON.parse(await download(page.getByTitle("导出项目备份 JSON").first())).project.id === data.project.id
      ? 1
      : 0;
  await headings.nth(index).click();
  await page.waitForURL(
    (url) => url.pathname.endsWith("/volumes") && !url.pathname.includes(data.project.id),
  );
  await btn("重新打开本卷").waitFor();
  await nav("记忆查证");
  await show(/接过红色邮袋/);
  await nav("作品管理");
  await page.getByTitle("导出项目备份 JSON").nth(1).waitFor();
  const copies = await page.getByTitle("导出项目备份 JSON").all();
  assert.equal(copies.length, 2);
  for (const locator of copies) {
    const copy = JSON.parse(await download(locator));
    if (copy.project.id === data.project.id) continue;
    assert.deepEqual(copy.project.importIssues, []);
    assert.deepEqual(
      copy.chapters.sort((a, b) => a.globalNumber - b.globalNumber).map((c) => c.content),
      [delivered, revised, last],
    );
    assert.ok(copy.chapters.every((c) => !data.chapters.some((d) => d.id === c.id)));
    assert.ok(
      copy.settings.rules.every((r) => copy.documents.concat(copy.volumes).some((d) => d.id === r.sourceId)),
    );
    assert.ok(
      copy.knowledge.versions.some(
        (v) => v.status === "confirmed" && copy.chapters.some((c) => c.id === v.sourceId),
      ),
    );
  }
  pass("项目备份导入独立副本，章节、许可和证据重新关联");
  const altered = delivered.replace("红色", "褐色");
  const firstChapter = page.getByText("第 1 章 - 夜班", { exact: true });
  const editFirst = async () => {
    await nav("章节列表");
    await firstChapter.locator("../..").getByRole("link", { name: "编辑" }).click();
    await saved();
  };
  await headings.nth(index).click();
  await page.waitForURL(
    (url) => url.pathname.endsWith("/volumes") && !url.pathname.includes(data.project.id),
  );
  await page.getByText("晚潮", { exact: true }).first().click();
  await page.getByRole("heading", { name: "晚潮", exact: true }).waitFor();
  await click("重新打开本卷");
  await btn("进入结卷检查").waitFor();
  // 前端热更新早于本机服务时，章节列表仍能用已有的只读接口核验交接。
  await page.route(
    "**/v1/workspace/listChapterRows",
    (route) => route.fulfill({ status: 404, json: { code: "endpoint_missing" } }),
    { times: 1 },
  );
  await editFirst();
  await body().fill(altered);
  await click("保存修改");
  await show(/正式正文已保存 · v3/);
  await show("章节记忆（旧稿）");
  await nav("章节列表");
  await firstChapter.waitFor();
  assert.equal(await page.getByText("待复核", { exact: true }).count(), 2);
  assert.equal(await page.getByText("有记忆", { exact: true }).count(), 2, "旧交接不应显示为有效");
  await show("记忆已失效");
  await shot("05-revision");
  await nav("卷管理");
  await show(/卷总结 v\d+ · 已过期/);
  await click("进入结卷检查");
  await show(/尚未人工定稿/);
  await nav("作品管理");
  await page.getByTitle("导出项目备份 JSON").nth(1).waitFor();
  for (const locator of copies) {
    const book = JSON.parse(await download(locator));
    const original = book.project.id === data.project.id;
    assert.equal(book.chapters.find((c) => c.globalNumber === 1).content, original ? delivered : altered);
    assert.equal(book.chapters.filter((c) => c.reviewStatus === "needs_review").length, original ? 0 : 2);
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(
    calls.map((c) => c.kind),
    ["chat", "draft", "chapter", "memory", "extract", "plan", "volume", "chapter", "memory", "volume"],
  );
  pass("仅重开副本返修第一章，旧交接和卷总结失效，后两章待复核，原作不变，无重复请求");
  if (process.env.SCREENSHOTS) {
    await writeFile(join(process.env.SCREENSHOTS, "sample.md"), md);
    await writeFile(join(process.env.SCREENSHOTS, "sample.txt"), txt);
  }
} catch (error) {
  console.error(
    calls.map((c) => c.kind),
    errors,
    page.url(),
    (await page.locator("body").innerText()).slice(-910),
  );
  const db = new DatabaseSync(join(server.directory, "library.sqlite"), { readOnly: true });
  for (const table of ["postAdoptionTasks", "chapters"]) {
    console.error(
      table,
      db
        .prepare("SELECT payload FROM " + table)
        .all()
        .map(({ payload }) => {
          const { status, sourceRevision, errorMessage, revision, title, memoryDocumentId } =
            JSON.parse(payload);
          return { status, sourceRevision, errorMessage, revision, title, memoryDocumentId };
        }),
    );
  }
  db.close();
  await shot("error");
  throw error;
} finally {
  release();
  await browser.close();
  await server.close();
}

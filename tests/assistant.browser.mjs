import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { harness } from "./gatewayHarness.mjs";
import { loadWorkspace } from "./workspaceHarness.mjs";

const requests = [];
const idea = "想写记忆修仙，沈舟是个十六岁的普通人，否决仙帝转世。";
const first = "如果修炼会带走一段记忆，沈舟最舍不得忘掉谁？";
const follow = "他最怕忘记奶奶。第一卷叫归潮，先写他回到荒村。";
const later = "那就从一封旧信开始，他还能认出写信的人吗？";
const normal = "沈舟在渡口遇到故人。要让对方先认出他吗？";
const server = await harness(async (body, res) => {
  requests.push(body);
  const m = body.messages,
    question = m.at(-1).content,
    system = m[0].content;
  if (question === "慢请求") return;
  let content = question === idea ? first : question === follow ? later : normal;
  if (system.includes("卷策划整理")) {
    const author = JSON.parse(question.split("\n")[0]);
    content = JSON.stringify({
      items: [{ kind: "goal", quote: author.content, messageId: author.id, state: "open" }],
    });
  }
  if (system.includes("创作成果整理")) {
    const lines = question.split("\n").map((v) => JSON.parse(v));
    const quote = (kind, quote, more = {}) => ({
      kind,
      quote,
      messageId: lines.find((v) => v.content.includes(quote))?.id,
      state: "confirmed",
      ...more,
    });
    if (system.includes("创作参考资料")) {
      const id = JSON.parse(system.split("创作参考资料\n")[1]).find((v) =>
        v.label.includes("角色档案"),
      ).sourceId;
      content = JSON.stringify({ items: [quote("character", "十八岁", { targetId: id, before: "十六岁" })] });
    } else
      content = JSON.stringify({
        items: [
          quote("world", "记忆修仙"),
          quote("character", "沈舟是个十六岁的普通人", { name: "沈舟" }),
          quote("note", "仙帝转世", { state: "rejected" }),
          quote("description", "他最怕忘记奶奶"),
          quote("volume", "归潮"),
          quote("volume_outline", "先写他回到荒村", { name: "归潮" }),
          quote("foreshadowing", "一封旧信"),
        ],
      });
  }
  res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }));
});
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1500, height: 960 } });
page.setDefaultTimeout(7000);
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
const button = (name) => page.getByRole("button", { name, exact: true });
const click = (name) => button(name).click();
const see = (text) => page.getByText(text, { exact: true }).filter({ visible: true }).first().waitFor();
const field = (name) => page.getByLabel(name, { exact: true });
const accept = (value = "") => page.once("dialog", (d) => d.accept(value));
const send = async (text, reply, label = "创作对话输入") => {
  await field(label).fill(text);
  await click("发送");
  if (reply) await see(reply);
};
const shot = async (name) => {
  if (process.env.SCREENSHOTS) {
    await mkdir(process.env.SCREENSHOTS, { recursive: true });
    await page.screenshot({ path: join(process.env.SCREENSHOTS, "assistant-" + name + ".png") });
  }
};
const chooseModel = async (label, id) => {
  const select = field(label);
  const response = page.waitForResponse(
    (res) =>
      res.url().endsWith("/v1/workspace/assistant") && res.request().postDataJSON()?.action === "model",
  );
  await select.selectOption({ value: id });
  assert.ok((await response).ok());
  await page.waitForFunction(
    ({ label, id }) => {
      const control = document.querySelector('select[aria-label="' + label + '"]');
      return control && control.value === id && !control.disabled;
    },
    { label, id },
  );
};
const menu = async (name) => {
  await page.getByText("管理", { exact: true }).click();
  await click(name);
};
const closeSide = () => click("关闭侧栏");
const closed = async (name) => button(name).waitFor({ state: "hidden" });
try {
  await page.goto(server.base + "/projects");
  await loadWorkspace(page);
  const alternate = await page.evaluate(async (baseUrl) => {
    const save = (name, model) =>
      w.saveConfig({
        name,
        model,
        temperature: 0.5,
        apiKey: "test-key",
        baseUrl,
        storage: "system",
        supportsStreaming: false,
        contextWindow: 32000,
        maxTokens: 6000,
      });
    await save("演示", "mock");
    return (await save("长篇讨论", "writer-2")).id;
  }, server.baseUrl);
  await page.reload();
  await click("从灵感开书");
  await click("开始自由构思");
  await field("创作对话输入").waitFor();
  await shot("empty");
  await send(idea, first);
  await field("创作对话输入").fill(follow);
  const endpoint = "**/v1/workspace/assistant";
  await page.route(endpoint, (route) => route.fulfill({ status: 400, json: { code: "invalid" } }), {
    times: 1,
  });
  await field("对话模型").selectOption(alternate);
  await page.getByRole("alert").filter({ hasText: "未切换模型" }).waitFor();
  assert.equal(await field("对话模型").inputValue(), "");
  assert.equal(requests.length, 1);
  await chooseModel("对话模型", alternate);
  assert.equal(await field("创作对话输入").inputValue(), follow);
  assert.equal(await field("整理模型").inputValue(), "");
  assert.equal(requests.length, 1);
  await click("发送");
  await see(later);
  assert.deepEqual(
    requests.map((r) => r.model),
    ["mock", "writer-2"],
  );
  await see("创作助手 · mock");
  await see("创作助手 · writer-2");
  assert.ok(requests[1].messages[0].content.includes("主动引导"));
  assert.ok(JSON.stringify(requests[1]).includes(idea));
  assert.equal(
    (await page.evaluate(() => import("/src/features/storage/client.ts").then((m) => m.listProjects())))
      .length,
    0,
  );
  await shot("chat");
  const before = page.url();
  await page.getByRole("link", { name: "关闭助手" }).click();
  await click("立即备份");
  await see("已创建并校验书库快照。");
  await click("从灵感开书");
  await page.getByRole("button", { name: /想写记忆修仙/ }).click();
  await see(later);
  assert.equal(page.url(), before);
  console.log("✓ 从空书架连续讨论，关闭助手后重开会话，无占位作品");
  assert.equal(await field("对话模型").inputValue(), alternate);
  await chooseModel("整理模型", alternate);
  await chooseModel("对话模型", "");
  await click("整理创作成果");
  await field("作品名称").fill("忘川来信");
  assert.equal(requests.at(-1).model, "writer-2");
  assert.equal(await field("对话模型").inputValue(), "");
  console.log("✓ 连续讨论中切换模型并保留输入，重开、独立选整理模型和恢复跟随均生效");
  const rejected = page.locator("article").filter({ hasText: "已否决" });
  await rejected.getByText("作者原话").click();
  assert.equal(await rejected.locator("mark").innerText(), "仙帝转世");
  assert.equal(await rejected.locator("details p").innerText(), idea);
  await rejected.getByText("作者原话").click();
  await field("选中作品简介").uncheck();
  assert.equal(await field("选中伏笔与未解决线索").isChecked(), false);
  assert.equal(await field("选中笔记").count(), 0);
  await click("预览修改");
  await button("确认并创建作品").waitFor();
  await closeSide();
  await click("查看草案");
  await click("返回修改");
  assert.equal(await field("作品名称").inputValue(), "忘川来信");
  assert.equal(await field("选中作品简介").isChecked(), false);
  await click("预览修改");
  await shot("create");
  await click("确认并创建作品");
  await page.waitForURL(/\/projects\/[^/]+\/assistant/);
  await see(later);
  await loadWorkspace(page);
  const project = page.url().split("/projects/")[1].split("/")[0];
  const book = await page.evaluate(async (p) => {
    const docs = await w.listDocumentsByProject(p),
      book = await w.getProject(p),
      v = (await w.listVolumes(p))[0];
    w.check(!book.description && book.title === "忘川来信", "误写取消项");
    w.check(
      docs.find((d) => d.title === "力量体系").content === "" && !JSON.stringify(docs).includes("仙帝"),
      "虚构设定",
    );
    w.check(docs.find((d) => d.type === "volume_outline").content === "先写他回到荒村", "卷纲未写入");
    w.check(docs.find((d) => d.type === "foreshadowing").content === "", "未确认的提议被写入");
    await w.createDocument(p, { title: "私密", type: "note", content: "暗号不外传" });
    await w.createDocument(p, { title: "伏线", type: "note", content: "仅作者可见的印章" });
    const c = await w.createChapter(p, {
      volumeId: v.id,
      title: "渡口",
      content: "沈舟在岸边等船。",
      userIdea: "遇到故人",
    });
    return { volume: v.id, chapter: c.id };
  }, project);
  console.log("✓ 只写勾选项，拒绝项和 AI 提议默认排除，建书、人物、新卷与卷纲一次确认");
  await button("确认决定").nth(2).click();
  await field("决定原话").fill("他最怕忘记奶奶");
  await click("确认共享");
  await button("创作决定 1").waitFor();
  await click("＋ 新建对话");
  await page.getByText("下一步，让故事走向哪里？", { exact: true }).waitFor();
  assert.equal(await field("对话模型").inputValue(), "");
  assert.equal(await field("整理模型").inputValue(), "");
  await field("创作对话输入").fill("沈舟已经十八岁，改一下年龄。");
  await click("参考资料");
  await click("预览参考资料");
  await see("已确认决定");
  await closeSide();
  await click("发送");
  await see(normal);
  assert.equal(requests.at(-1).model, "mock");
  const raw = JSON.stringify(requests.at(-1));
  for (const s of ["沈舟在岸边等船", "他最怕忘记奶奶", "沈舟是个十六岁的普通人"])
    assert.ok(raw.includes(s), s);
  for (const s of ["暗号不外传", "否决仙帝转世", "一封旧信"]) assert.ok(!raw.includes(s), s);
  await click("整理创作成果");
  await click("预览修改");
  await see("修改前");
  await see("修改后");
  await see("沈舟是个十八岁的普通人");
  await page.getByText(/章《渡口》/).waitFor();
  await shot("review");
  assert.equal(
    await page.evaluate(
      async (p) => (await w.listDocumentsByProject(p)).some((d) => d.content.includes("十八岁")),
      project,
    ),
    false,
  );
  await click("确认统一修改");
  await page.getByRole("status").filter({ hasText: "已写入所选资料。" }).waitFor();
  const c = await page.evaluate((id) => w.getChapter(id), book.chapter);
  assert.equal(c.content, "沈舟在岸边等船。");
  assert.equal(c.reviewStatus, "needs_review");
  await click("创作决定 1");
  await see("本会话写入记录");
  accept();
  await click("撤回决定");
  await button("创作决定 0").waitFor();
  await closeSide();
  console.log("✓ 作品讨论自动取材、共享决定与撤回、草稿隔离、核对差异和受影响章节，保留正文");
  const current = page.url();
  await chooseModel("对话模型", alternate);
  await send("慢请求");
  await button("停止生成").waitFor();
  assert.ok(await field("对话模型").isDisabled());
  assert.ok(await field("整理模型").isDisabled());
  await page.getByRole("link", { name: "关闭助手" }).click();
  await page.goto(current);
  await click("停止生成");
  await page
    .getByRole("alert")
    .filter({ hasText: /已停止/ })
    .waitFor();
  const count = requests.length;
  await server.restart();
  await page.reload();
  await see("慢请求");
  assert.equal(count, requests.length);
  await field("对话模型").waitFor();
  assert.equal(await field("对话模型").inputValue(), alternate);
  await shot("stopped");
  console.log("✓ 后台生成跨页可见，停止后重启不重发");
  await page.goto(server.base + "/projects/" + project + "/volumes?volume=" + book.volume);
  await page.getByRole("tab", { name: /AI 策划室/ }).click();
  await field("卷策划对话输入").fill("下一章安排谁登场？");
  await chooseModel("对话模型", alternate);
  await shot("volume");
  await click("参考资料");
  await field("包含资料草稿").check();
  await click("预览参考资料");
  await field("草稿 · 私密").uncheck();
  await click("预览参考资料");
  const line = page.locator("article").filter({ hasText: "草稿 · 伏线" });
  await line.getByText("改用短版", { exact: true }).click();
  await field("短版 · 草稿 · 伏线").fill("信纸沾过水");
  await click("仅用这段短版");
  await click("预览参考资料");
  await see("仅短版 · 草稿 · 伏线");
  await closeSide();
  await click("发送");
  await see(normal);
  await click("预览整理取材");
  await see("仅短版 · 草稿 · 伏线");
  await closeSide();
  await click("提炼策划草案");
  await button("删除草案").waitFor();
  await loadWorkspace(page);
  const snapshots = await page.evaluate(
    async (p) => (await w.projectPackage(p)).contextSnapshots.map((s) => s.messages),
    project,
  );
  assert.deepEqual(
    requests.slice(-2).map((r) => r.model),
    ["writer-2", "mock"],
  );
  for (const req of requests.slice(-2)) {
    assert.match(JSON.stringify(req), /信纸沾过水/);
    assert.doesNotMatch(JSON.stringify(req), /暗号不外传|仅作者可见的印章/);
    assert.ok(snapshots.some((s) => JSON.stringify(s) === JSON.stringify(req.messages)));
  }
  accept();
  await click("删除草案");
  await closed("删除草案");
  console.log("✓ 策划和整理可单独预览，排除草稿并只发指定短版，快照与上游消息逐字一致");
  await page.getByRole("link", { name: /在助手中打开/ }).click();
  await see("下一章安排谁登场？");
  assert.equal(await field("对话模型").inputValue(), alternate);
  await button("编辑消息").first().click();
  await field("编辑策划消息").fill("让船夫登场");
  await click("保存消息");
  await see("让船夫登场");
  await page.goBack();
  await page.getByRole("tab", { name: /AI 策划室/ }).click();
  await see("让船夫登场");
  console.log("✓ 卷内和全屏入口共用历史，双向可见");
  await page.goto(current);
  await page.setViewportSize({ width: 390, height: 844 });
  await see("慢请求");
  await click("会话");
  await click("＋ 新建对话");
  await see("下一步，让故事走向哪里？");
  await chooseModel("对话模型", alternate);
  await send("小屏讨论", normal);
  assert.equal(requests.at(-1).model, "writer-2");
  await shot("mobile");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await click("参考资料");
  await shot("mobile-panel");
  await closeSide();
  accept("短篇计划");
  await menu("重命名");
  await see("短篇计划");
  await menu("置顶");
  await click("会话");
  await page.getByRole("button", { name: /★ 短篇计划/ }).waitFor();
  await click("收起会话");
  await menu("归档会话");
  await click("恢复会话");
  await field("创作对话输入").waitFor();
  await button("从此分支").first().click();
  await see("短篇计划 · 分支");
  assert.equal(await field("对话模型").inputValue(), "");
  accept();
  await menu("清空会话");
  await closed("删除消息");
  accept();
  await menu("删除会话");
  await button("开始作品讨论").waitFor();
  await click("会话");
  await field("搜索会话").fill("短篇计划");
  assert.equal(await page.getByRole("button", { name: /短篇计划/ }).count(), 1);
  await click("收起会话");
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.goto(current);
  await loadWorkspace(page);
  await field("对话模型").waitFor();
  assert.equal(await field("对话模型").inputValue(), alternate);
  await field("创作对话输入").fill("保留未送出的想法");
  const total = requests.length;
  await page.evaluate(async (id) => {
    const preset = (await w.getLibrary()).profiles.find((p) => p.id === id);
    await w.deleteConfig("single", id, preset.version);
    window.dispatchEvent(new Event("focus"));
  }, alternate);
  await see("请重选不可用的预设，或恢复跟随配置");
  assert.ok(await button("发送").isDisabled());
  assert.ok(await button("重新生成").isDisabled());
  assert.ok(await button("整理创作成果").isEnabled());
  await chooseModel("对话模型", "");
  assert.ok(await button("发送").isEnabled());
  assert.equal(await field("创作对话输入").inputValue(), "保留未送出的想法");
  assert.equal(requests.length, total);
  await page.getByRole("link", { name: /添加模型预设/ }).waitFor();
  console.log("✓ 旧网关拒绝时选择不变，预设失效只停对应操作，恢复跟随后可继续且无自动调用");
  await page.goto(server.base + "/projects");
  await page.getByText(/从备份恢复作品 · 备份管理/).click();
  const snapshot = field("选择书库快照");
  const manual = await snapshot.locator("option").filter({ hasText: /手动/ }).first().getAttribute("value");
  await snapshot.selectOption(manual);
  await click("恢复为新对话");
  await see("已恢复对话副本。请在 AI 创作助手的自由构思中查看。");
  await click("从灵感开书");
  await page.getByRole("button", { name: /恢复副本/ }).click();
  await see(later);
  assert.notEqual(page.url(), before);
  console.log("✓ 仅含自由构思的备份可恢复独立会话，原作品保留");
  assert.deepEqual(errors, []);
  console.log("✓ 手机端无页面横溢，可收起列表与资料面板，重命名、置顶、归档、恢复、分支、清空、删除和搜索");
} catch (e) {
  console.error(page.url(), (await page.locator("body").innerText()).slice(-1200), errors);
  await shot("failed");
  throw e;
} finally {
  await browser.close();
  await server.close();
}

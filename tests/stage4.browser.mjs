import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { harness } from "./gatewayHarness.mjs";
import { loadWorkspace } from "./workspaceHarness.mjs";

const messages = [];
let extraction = "invalid";
const server = await harness(async (body, res) => {
  const prompt = body.messages[0].content;
  messages.push(body.messages);
  const content = prompt.includes("proposals") ? extraction : prompt.includes("检索") ? "{}" : "一叶扁舟。";
  res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }));
});
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1360, height: 980 } });
page.setDefaultTimeout(8000);
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
try {
  await page.goto(server.base + "/projects");
  await loadWorkspace(page);
  const book = await page.evaluate(async (baseUrl) => {
    w.config = await w.saveConfig({
      name: "测试",
      model: "mock",
      temperature: 0.5,
      apiKey: "mock-test-key",
      baseUrl,
      storage: "system",
      supportsStreaming: false,
      contextWindow: 32000,
      maxTokens: 6000,
    });
    const { hashText } = await import("/src/lib/contentHash.ts");
    const p = (await w.createProject("渡河")).id;
    const v1 = (await w.createVolume(p, { title: "雪夜" })).id;
    const v = (await w.createVolume(p, { title: "江上" })).id;
    const write = async (v, i, content, old) =>
      w.saveChapter({
        projectId: p,
        volumeId: v,
        targetId: old?.id ?? crypto.randomUUID(),
        expectedRevision: old?.revision ?? 0,
        title: "第" + i + "章",
        userIdea: "雨",
        content,
        removedSectionIds: [],
        contextPackText: "",
        memory: { content: "SUMMARY_SECRET", sourceHash: hashText(content) },
      });
    for (let i = 1; i <= 20; i++) await write(v1, i, "前文");
    const a = await write(v1, 21, "船家把半封信掖进蓑衣\n寄信人 HIDDEN_PERSON", await write(v1, 21, "OLD_SECRET"));
    const rows = [];
    for (let i = 1; i <= 10; i++)
      rows.push(await write(v, i, i === 10 ? "FUTURE_SECRET" : i === 8 ? "船家告知雨生" : "CURRENT_SECRET"));
    for (const i of [5, 8, 9]) {
      const ch = rows[i - 1];
      const plan = await w.plan(p, v, ch.id, ch.title);
      await w.upsertChapterPlan(
        p,
        { ...plan, forbiddenReveals: ["寄信人 HIDDEN_PERSON"], objective: "寻找半封信 HIDDEN_PERSON" },
        plan.revision,
      );
    }
    await w.createDocument(p, {
      title: "半封信",
      type: "outline",
      priority: "critical",
      content: "NOTE_SECRET HIDDEN_PERSON",
    });
    await w.appendVolumePlanningMessage(p, v, { role: "user", content: "CHAT_SECRET HIDDEN_PERSON" });
    const other = await w.seed("其他作品");
    await w.save(other, "半封信 OTHER_SECRET");
    await w.reject(w.extractMemory(p, a.id, a.revision), /解析|JSON|格式|结构/);
    w.check((await w.getChapter(a.id)).content === a.content, "提取失败影响正文");
    return { p, v, a, rows };
  }, server.baseUrl);
  assert.equal(messages.length, 1);
  console.log("✓ 保存不触发付费提取，模型返回非 JSON 时正文仍完整");
  extraction = JSON.stringify({
    proposals: [
      {
        kind: "item",
        subject: "半封信",
        predicate: "持有人",
        value: "船家",
        paragraph: "p1",
        quote: "船家把半封信掖进蓑衣",
      },
    ],
  });
  await page.evaluate(async ({ p, a, rows }) => {
    const [f] = await w.extractMemory(p, a.id, a.revision);
    w.check(f.status === "pending", "绕过审核");
    await w.reviewMemory(p, {
      id: f.id,
      revision: f.revision,
      status: "confirmed",
      data: { ...f, reader: a.id, includeQuote: true, learned: [{ who: "雨生", chapter: rows[7].id }] },
    });
  }, book);
  messages.length = 0;
  for (const i of [5, 8, 9]) {
    const log = await page.evaluate(
      async ({ book, i }) => {
        const { p, v, rows } = book,
          ch = rows[i - 1];
        const idea = "寻找半封信 HIDDEN_PERSON";
        const retrieval = await w.generateRetrievalPlan(w.config, p, idea, ch.id);
        const input = await w.preview({ p, v, ch }, retrieval, idea);
        const candidate = await w.generateChapterCandidate(input);
        const data = await w.backup(p);
        const snapshot = data.contextSnapshots.find((s) => s.id === candidate.contextSnapshotId);
        w.check(snapshot.memory.budget.available === 20000, "快照缺少预算");
        if (i === 9) {
          const f = (await w.listMemory(p)).facts[0];
          await w.reviewMemory(p, { id: f.id, revision: f.revision, status: "archived" });
          await w.reject(w.adoptChapterCandidate(p, candidate.id), /变化/);
          await w.reviewMemory(p, { id: f.id, revision: f.revision + 1, status: "confirmed" });
        }
        return snapshot.messages;
      },
      { book, i },
    );
    assert.deepEqual(messages.at(-1), log);
    assert.equal(JSON.stringify(log).includes("掖进蓑衣"), i === 9);
  }
  assert.equal(messages.length, 6);
  assert.doesNotMatch(JSON.stringify(messages), /HIDDEN_PERSON|[A-Z]+_SECRET/);
  if (process.env.WRITE_BENCHMARK)
    await writeFile(
      new URL("fixtures/river-messages.json", import.meta.url),
      JSON.stringify(
        {
          provider: "isolated mock",
          pov: "雨生",
          forbiddenHits: 0,
          requests: messages.map((messages, i) => ({
            chapter: [5, 8, 9][Math.floor(i / 2)],
            kind: i % 2 ? "chapter_generation" : "retrieval_plan",
            messages,
          })),
        },
        null,
        2,
      ) + "\n",
    );
  console.log("✓ 实际检索与生成 6 次请求均无禁用标记，雨生第 9 章才见原句，归档证据阻断采纳");
  await page.evaluate(async ({ p, v, rows }) => {
    const input = await w.preview({ p, v, ch: rows[8] }, undefined, "半封信");
    const candidate = await w.generateChapterCandidate(input);
    await w.upsertStoryFact(p, {
      kind: "event",
      volumeId: v,
      effectiveVolumeNumber: 2,
      effectiveChapterNumber: 1,
      subject: "新约束",
      predicate: "须",
      value: "保密",
      knownBy: [],
      visibility: "public",
      status: "confirmed",
    });
    await w.reject(w.adoptChapterCandidate(p, candidate.id), /变化/);
    const blocked = await w.preview({ p, v, ch: rows[8] }, { mustInclude: ["无此证据"] });
    await w.reject(w.prepareChapter(blocked), /必读/);
  }, book);
  assert.equal(messages.length, 7);
  console.log("✓ 新约束阻断旧候选，缺必读内容不发请求");
  messages.length = 0;
  await page.evaluate(
    async ({ p, v1 }) => {
      const result = await w.generateVolumeSummary(w.config, p, v1);
      w.check(result.memoryRefs.length === 1, "缺少确认终态");
    },
    { p: book.p, v1: book.a.volumeId },
  );
  assert.equal(messages.length, 3);
  assert.match(JSON.stringify(messages.at(-1)), /半封信 · 持有人 · 船家/);
  console.log("✓ 21 章按两节归纳，最终汇总附确认状态");
  await page.goto(server.base + "/projects/" + book.p + "/memory");
  const button = (name) => page.getByRole("button", { name, exact: true });
  await page.getByPlaceholder("例如，白塔").fill("半封信");
  await button("查找").click();
  await button("从此段登记").first().click();
  await page.keyboard.press("Escape");
  await button("清除结果").click();
  await page.getByRole("button", { name: /查看证据/ }).click();
  assert.equal(await page.locator("mark").textContent(), "船家把半封信掖进蓑衣");
  await button("关闭").click();
  await button("核对与修订").click();
  await page.getByLabel("别名（顿号分隔）").fill("旧信");
  await button("确认记忆").click();
  await page.getByText(/已确认 · 修订 5/).waitFor();
  await button("已核准 · 1").click();
  await page.getByText(/已确认 · 修订 5/).waitFor();
  await button("冲突或失效 · 0").click();
  await page.getByRole("heading",{name:"记忆账本 · 0"}).waitFor();
  await button("冲突或失效 · 0").click();
  await button("归档").click();
  await button("恢复到待确认").click();
  await button("待确认 · 1").click();
  await page.getByText(/待确认 · 修订 7/).waitFor();
  await button("待确认 · 1").click();
  await page.screenshot({ path: "/tmp/anw-memory.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await button("核对与修订").click();
  await button("取消").click();
  await page.setViewportSize({ width: 1360, height: 960 });
  await page.getByLabel("选择已保存章节").selectOption({ index: 0 });
  await page.getByLabel("提取范围").selectOption({ index: 1 });
  const start = messages.length;
  page.once("dialog", (d) => d.dismiss());
  await button("按范围逐章提取").click();
  assert.equal(messages.length, start);
  page.once("dialog", (d) => d.accept());
  extraction = JSON.stringify({ proposals: [] });
  await button("按范围逐章提取").click();
  await page.getByText(/已完成 2 章/).waitFor();
  assert.equal(messages.length, start + 2);
  console.log("✓ 范围提取取消不发请求，确认两章只调用两次");
  await page.goto(server.base + "/projects/" + book.p + "/workbench?chapterId=" + book.rows[9].id);
  await page.getByText(/手写章节交接/).click();
  await page.getByPlaceholder(/上章最后的动作/).fill("手写交接，灯船已靠岸。");
  await button("保存修改").click();
  await page.waitForTimeout(550);
  await page.reload();
  await page.getByText("手写交接，灯船已靠岸。", { exact: true }).last().waitFor();
  assert.equal(messages.length, start + 2);
  console.log("✓ 不请求模型，手写交接保存后刷新仍可读");
  assert.deepEqual(errors, []);
  console.log("✓ 桌面和窄屏查证、证据高亮、修订、关闭、归档与恢复");
} catch (error) {
  console.error(errors);
  await page.screenshot({ path: "/tmp/anw-memory-error.png" });
  throw error;
} finally {
  await browser.close();
  await server.close();
}

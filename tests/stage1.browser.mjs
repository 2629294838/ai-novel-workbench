import { loadWorkspace } from "./workspaceHarness.mjs";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { harness } from "./gatewayHarness.mjs";

const fixture = JSON.parse(await readFile(new URL("fixtures/project-v4.json", import.meta.url)));
const server = await harness((body, res) => {
  requests.push(body.messages);
  res.end(JSON.stringify({ choices: [{ message: { content: reply }, finish_reason: "stop" }] }));
}, undefined, true);
const browser = await chromium.launch();
const evidence = { chromium: browser.version(), passed: [] };
const pass = name => { evidence.passed.push(name); console.log("✓", name); };
const errors = [];
const requests = [];
let reply = "模拟生成正文";

try {
  const { base } = server;
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  context.setDefaultTimeout(7000);
  context.on("page", p => p.on("pageerror", e => { errors.push(e.message); console.error(e.message); }));
  await context.route("**/*", route => {
    const url = route.request().url();
    if (url.startsWith(base + "/")) return route.continue();
    return route.abort();
  });
  const page = await context.newPage();
  await page.goto(base + "/projects");
  const load = p => loadWorkspace(p, fixture);
  await load(page);
  await page.evaluate(async baseUrl => {
    w.config = await w.saveConfig({ name: "模拟", model: "mock", temperature: 0.5, apiKey: "mock-test-key", baseUrl,
      storage: "session", supportsStreaming: false, contextWindow: 32000, maxTokens: 4000 });
    w.check(w.db.verno === 6, "Dexie 版本");
    for (const version of [1, 2, 3]) {
      const old = { version, project: { id: "origin", title: "旧版", description: "" }, volumes: [],
        documents: [{ id: "doc", type: "note", title: "旧笔记", content: "旧版资料", tags: [] }],
        chapters: [{ id: "ch", content: "保留的章节", title: "甲", volumeNumber: 1, globalNumber: 1 }] };
      const id = await w.restore(old);
      const book = await w.backup(id);
      w.check(book.chapters[0].content === "保留的章节" && book.documents[0].revision === 1, "旧版恢复");
    }
    const broken = structuredClone(w.fixture);
    broken.volumePlanningSessions[0].draftSourceRefs[0].sourceId = "missing-volume";
    const brokenId = await w.restore(broken);
    w.check((await w.getProject(brokenId)).importIssues.join().includes("missing-volume"), "缺失引用未报告");
    const p = await w.restore(w.fixture);
    const v = (await w.listVolumes(p))[0].id;
    const ch = (await w.listChaptersByVolume(v)).find(c => c.volumeNumber === 3);
    w.x = { p, v, ch, plan: await w.plan(p, v, ch.id, ch.title) };
    w.retrieval = term => ({ neededTypes: [], keywords: ["玉佩"], mustInclude: [term], avoid: [], reasons: [] });
    await w.generateChapterCandidate(await w.preview(w.x, undefined, "玉佩"));
  }, server.baseUrl);
  reply = JSON.stringify({ keywords: ["玉佩"], mustInclude: ["撑船"] });
  await page.evaluate(async () => { w.precision = await w.generateRetrievalPlan(w.config, w.x.p, "玉佩"); });
  reply = "模拟生成正文";
  await page.evaluate(async () => { await w.generateChapterCandidate(await w.preview(w.x, w.precision, "玉佩")); });
  assert.equal(requests.length, 3);
  evidence.messages = { fast: requests[0], precision: requests[2] };
  for (const messages of Object.values(evidence.messages)) {
    assert.match(JSON.stringify(messages), /过桥/);
    assert.doesNotMatch(JSON.stringify(messages), /真相揭晓|茶楼|送信/);
  }
  pass("A 快速与精细最终消息只含历史记忆");
  let before = requests.length;
  await page.evaluate(async () => {
    const { p, v, ch } = w.x;
    await w.reject(w.generateChapterCandidate(await w.preview(w.x, w.retrieval("孤雁"))), /范围/);
    const input = await w.preview(w.x, w.retrieval("撑船"));
    const pack = await w.db.contextPacks.get(input.contextPackId);
    input.removedSectionIds = [pack.sections.find(s => s.content === "撑船").id];
    input.contextPackText = w.renderContext(pack, input.removedSectionIds);
    await w.reject(w.generateChapterCandidate(input), /移除/);
    const tiny = await w.buildLocalContextPack(p, v, "玉佩", 1, { targetId: ch.id, retrievalPlan: w.retrieval("撑船") });
    w.check(tiny.blockingWarnings.some(i => i.includes("撑船") && i.includes("预算")), "预算遗漏");
    await w.reject(w.generateChapterCandidate({ ...input, contextPackId: undefined }), /重新构建/);
    w.check(await w.db.productionRuns.where("projectId").equals(p).filter(r => r.kind === "chapter_generation").count() === 2, "预检创建了运行");
  });
  assert.equal(requests.length, before);
  pass("B 必读越界、移除、预算不足与缺包拒绝发起运行");
  await page.evaluate(async () => {
    const { p, v, ch } = w.x;
    const before = await w.preview(w.x);
    const fact = await w.upsertStoryFact(p, { volumeId: v, effectiveVolumeNumber: 1, effectiveChapterNumber: 1,
      kind: "event", subject: "主角", predicate: "取得", value: "旧印", knownBy: [], status: "proposed" });
    const confirmed = await w.setStoryFactStatus(p, fact.id, "confirmed");
    w.check(confirmed.revision === 2 && fact.contentHash !== confirmed.contentHash, "事实版本");
    const chapters = (await w.listChaptersByVolume(v)).reverse();
    w.check(chapters[0].reviewStatus === "clear" && chapters.slice(1).every(c => c.reviewStatus === "needs_review"), "复核范围");
    await w.reject(w.generateChapterCandidate(before), /变化/);
    const candidate = await w.getLatestPendingCandidate(p, ch.id);
    await w.reject(w.adoptChapterCandidate(p, candidate.id), /依据/);
    await w.completeChapterPlan(ch.id);
    const plan = await w.getChapterPlan(ch.id);
    w.check(plan.revision === 2 && plan.contentHash !== w.x.plan.contentHash && plan.status === "completed", "计划版本");
  });
  pass("C、D 快捷确认事实、下游复核与完成计划的修订");
  await page.evaluate(async () => {
    const { p, v } = w.x;
    const session = await w.getVolumePlanningSession(p, v);
    w.check(session.draftSourceRefs[0].sourceId === v, "旧卷引用残留");
    const { volume } = await w.adoptVolumePlanningDraft(p, v, session.draft, session.draftSourceRefs);
    const outline = await w.getDocument(volume.outlineDocumentId);
    const pack = await w.buildLocalContextPack(p, v, "渡河", 32000, { targetChapterNumber: 3 });
    w.check(!outline.stale && pack.selectedDocumentIds.includes(outline.id), "新卷纲失效");
    w.check(!outline.sourceRefs.some(ref => ref.sourceId === v), "卷纲引用自身");
    const summary = await w.createDocument(p, { type: "volume_summary", volumeId: v, title: "交接", content: "旧总结", status: "confirmed" });
    const updated = await w.updateVolume(v, { summaryDocumentId: summary.id });
    w.check(updated.revision === volume.revision && !(await w.getDocument(outline.id)).stale, "总结指针污染卷纲");
    const changed = await w.updateDocument(summary.id, { content: "新总结" });
    w.check(changed.status === "draft", "改总结未撤销确认");
    await w.reject(w.confirmVolumeSummary(v, summary.id, summary.revision), /更新/);
    const old = await w.backup(p);
    const clone = await w.backup(await w.restore(old));
    for (const list of Object.values(old).filter(Array.isArray))
      for (const row of list) w.check(!JSON.stringify(clone).includes(row.id), "旧 ID 残留 " + row.id);
    w.check(clone.project.importIssues.length === 0, "v5 导入缺失引用");
    const preview = await w.preview(w.x);
    await w.moveChapterWithinVolume(p, w.x.ch.id, "up");
    await w.reject(w.generateChapterCandidate(preview), /变化/);
    await w.deleteChapter((await w.listChaptersByVolume(v)).find(c => c.volumeNumber === 1).id);
    w.check((await w.listStoryFacts(p)).some(f => f.needsReview), "旧生效点未提示复核");
  });
  pass("E、F v1～v4 恢复、v5 引用重映射、卷纲依赖与调序删章");
  before = requests.length;
  await page.evaluate(async () => {
    const x = await w.seed("失联");
    const { db } = w;
    await db.postAdoptionTasks.update(x.task.id, { status: "running" });
    w.check((await w.listPostAdoptionTasks(x.p))[0].status === "verify", "未知外发必须核对");
    await w.reject(w.runChapterMemoryTask(w.config, x.p, x.task.id), /核对/);
    const copy = await w.restore(await w.backup(x.p));
    const imported = (await w.listPostAdoptionTasks(copy))[0];
    w.check(imported.status === "verify", "导入失联任务未标记");
    await w.finishUncertainTask(copy, imported.id);
    w.check((await db.postAdoptionTasks.get(imported.id)).status === "stale", "人工结束失败");
    await w.runChapterMemoryTask(w.config, x.p, x.task.id, {});
    const race = await w.seed("迟到响应");
    const fetch = globalThis.fetch;
    let release, start;
    const started = new Promise(resolve => { start = resolve; });
    globalThis.fetch = async (...args) => {
      const response = await fetch(...args);
      if (!String(args[0]).includes("/events?")) return response;
      const body = await response.text();
      return new Promise(resolve => {
        release = () => resolve(new Response(body.replaceAll("模拟生成正文", "旧响应")));
        start();
      });
    };
    const late = w.runChapterMemoryTask(w.config, race.p, race.task.id);
    await started;
    globalThis.fetch = fetch;
    const task = await db.postAdoptionTasks.get(race.task.id);
    w.check(task.dispatched && task.attemptId, "缺少发送标志");
    await db.postAdoptionTasks.update(task.id, { leaseUntil: 1 });
    const latest = await w.runChapterMemoryTask(w.config, race.p, task.id, { attemptId: task.attemptId });
    release();
    await w.reject(late, /过期/);
    w.check((await w.getDocument(latest.id)).content === "模拟生成正文", "旧执行覆盖新结果");
    w.h = await w.seed("结卷");
    const h = w.h;
    await w.runChapterMemoryTask(w.config, h.p, h.task.id);
    await w.reject(w.beginVolumeClosing(h.v), /定稿/);
    await db.volumes.update(h.v, { status: "closing" });
  });
  assert.equal(requests.length - before, 4);
  pass("G 领取、未知发送待核对、人工结束与重试、迟到响应隔离");
  const h = await page.evaluate(() => w.h);
  const button = (name, p = page) => p.getByRole("button", { name, exact: true });
  await page.goto(base + "/projects/" + h.p + "/volumes");
  await button("返回创作").click();
  await button("进入结卷检查").waitFor();
  await load(page);
  await page.evaluate(async x => {
    const result = await w.final(x);
    await w.beginVolumeClosing(x.v);
    await w.reject(w.deleteChapter(x.ch.id), /结卷/);
    await w.reject(w.moveChapterWithinVolume(x.p, x.ch.id, "up"), /结卷/);
    await w.reject(w.save({ ...x, ch: result.chapter }, "禁止写入"), /结卷/);
    await w.reject(w.completeVolume(x.v), /总结/);
    const summary = await w.createDocument(x.p, { type: "volume_summary", volumeId: x.v, title: "总结", content: "总结正文" });
    await w.updateVolume(x.v, { summaryDocumentId: summary.id });
    await w.confirmVolumeSummary(x.v, summary.id, summary.revision);
    await w.completeVolume(x.v);
    w.check((await w.getVolume(x.v)).status === "completed", "未完成结卷");
    await w.reopenVolume(x.p, x.v);
    await w.createChapter(x.p, { volumeId: x.v, title: "新章", userIdea: "回家", content: "归途" });
    w.check((await w.getDocument(summary.id)).stale, "新增章节未使旧总结失效");
  }, h);
  pass("H 缺定稿禁结卷、旧 closing 返回创作、关闭期间拦截写入与总结确认");
  await page.evaluate(async () => {
    const x = await w.seed("采纳");
    const input = await w.preview(x);
    const original = await w.generateChapterCandidate(input);
    const duplicate = await w.generateChapterCandidate(input);
    const { db } = w;
    const revision = await w.saveCandidateEdit(x.p, original.id, "编辑结果", { sessionId: "a", sequence: 9, revision: 0 });
    await w.saveCandidateEdit(x.p, original.id, "早到稿", { sessionId: "a", sequence: 8, revision: 0 });
    await w.reject(w.adoptChapterCandidate(x.p, original.id, 0), /编辑版本/);
    const adopted = await w.adoptChapterCandidate(x.p, original.id, revision);
    w.check(adopted.chapter.content === "编辑结果", "没有采纳编辑版本");
    const hand = await w.save({ ...x, ch: adopted.chapter }, "手工修订");
    const second = await w.adoptChapterCandidate(x.p, original.id);
    w.check(second.receipt.id === adopted.receipt.id && second.chapter.content === hand.content, "采纳重复覆盖");
    await w.reject(w.adoptChapterCandidate(x.p, duplicate.id), /依据/);
    w.check(await db.adoptionReceipts.where("projectId").equals(x.p).count() === 1, "重复写回执");
    w.check((await db.candidates.get(duplicate.id)).status === "stale", "旧候选未过期");
    const version = await db.chapterVersions.where("chapterId").equals(x.ch.id).filter(v => v.reason === "pre_adoption").first();
    const restored = await w.restoreVersion(x.p, x.ch.id, version.id, hand.revision);
    w.check(restored.content === x.ch.content && (await db.chapterGroups.where("chapterId").equals(x.ch.id).first()).content === x.ch.content, "回退未同步");
    const run = await db.productionRuns.where("projectId").equals(x.p).first();
    await db.productionRuns.update(run.id, { status: "running", updatedAt: "2000-01-01" });
    await w.listProductionRuns(x.p);
    w.check((await db.productionRuns.get(run.id)).status === "running", "只读操作更改了运行状态");
  });
  pass("I 编辑版本核对、重复采纳回执、旧候选冲突、回退同步及只读运行列表");
  const editor = page.getByPlaceholder(/章节正文将在这里生成/);
  const open = async x => {
    await page.goto(base + "/projects/" + x.p + "/workbench?chapterId=" + x.ch.id);
    await editor.waitFor();
    await page.getByText("AI 已配置", { exact: true }).waitFor();
  };
  const { j, k, l } = await page.evaluate(async () => ({
    j: await w.seed("J", true), k: await w.seed("K"), l: await w.seed("L"),
  }));
  before = requests.length;
  await open(j);
  await button("取材").click();
  await button("生成上下文包").click();
  await page.getByText(/缺少有效章节记忆/).first().waitFor();
  await page.getByText(/编辑副本已保存/).waitFor();
  assert.ok(await button("生成章节").isDisabled());
  await page.reload();
  await button("取材").click();
  await page.getByText(/缺少有效章节记忆/).first().waitFor();
  assert.ok(await button("生成章节").isDisabled());
  await button("精细模式").click();
  await button("生成上下文包").click();
  await page.getByText(/上一章缺少有效章节记忆/).first().waitFor();
  assert.equal(requests.length, before);
  pass("J 缺少交接在刷新前后及精细检索前均为零调用");
  await open(k);
  await button("取材").click();
  await button("生成上下文包").click();
  await page.getByText(/编辑副本已保存/).waitFor();
  await button("编辑原文").click();
  const raw = page.locator("textarea").filter({ visible: true }).nth(1);
  await raw.fill((await raw.inputValue()) + "\n人工补充");
  await page.getByRole("checkbox", { name: /已核对手改/ }).check();
  await page.getByText(/编辑副本已保存/).waitFor();
  await page.reload();
  await button("取材").click();
  await page.getByRole("checkbox", { name: /已核对手改/ }).waitFor();
  assert.ok(await button("生成章节").isDisabled());
  await page.getByRole("checkbox", { name: /已核对手改/ }).check();
  await button("生成章节").click();
  const candidate = page.getByLabel("可编辑的 AI 候选稿");
  await candidate.fill("作者润色乙");
  await page.getByText("候选修改已保存").waitFor();
  await page.reload();
  await candidate.waitFor();
  assert.equal(await candidate.inputValue(), "作者润色乙");
  assert.match(JSON.stringify(requests.at(-1)), /人工补充/);
  await load(page);
  evidence.roundtrip = await page.evaluate(async x => {
    const old = await w.backup(x.p);
    const imported = await w.restore(old);
    const clone = await w.backup(imported);
    w.check(old.version === 5 && clone.candidates[0].edit.content === "作者润色乙" &&
      clone.runArtifacts[0].content === "模拟生成正文", "候选或原始输出丢失");
    w.check(clone.workspaceDrafts[0].contextPackId === clone.contextPacks[0].id, "副本丢包");
    for (const list of Object.values(old).filter(Array.isArray))
      for (const row of list) w.check(!JSON.stringify(clone).includes(row.id), "旧引用残留 " + row.id);
    await w.adoptChapterCandidate(imported, clone.candidates[0].id, 1);
    const counts = Object.fromEntries(Object.keys(old).filter(key => Array.isArray(old[key])).map(
      key => [key, [old[key].length, clone[key].length]]));
    await w.deleteProject(imported);
    w.check(!await w.db.candidates.get(clone.candidates[0].id), "删除作品遗留编辑稿");
    return counts;
  }, k);
  for (const [a, b] of Object.values(evidence.roundtrip)) assert.equal(a, b);
  await button("采纳为正文").click();
  await page.waitForFunction(() => [...document.querySelectorAll("textarea")].some(t => t.placeholder.includes("章节正文将在") && t.value === "作者润色乙"));
  await page.getByText("候选稿已采纳，章节记忆已更新").waitFor();
  pass("K 候选编辑与手改上下文恢复、重新确认、真实采纳、v5 往返和删除");
  await open(l);
  await editor.fill("乙版正式正文");
  await page.getByText(/请先保存正文与标题再定稿/).waitFor();
  assert.ok(await button("标记定稿").isDisabled());
  await button("保存修改").click();
  await page.getByText(/正式正文已保存 · v2/).waitFor();
  await button("标记定稿").click();
  await page.getByText(/已人工定稿/).waitFor();
  await page.reload();
  await editor.waitFor();
  assert.equal(await editor.inputValue(), "乙版正式正文");
  await load(page);
  await page.evaluate(async x => {
    const manuscript = await w.download(() => w.exportManuscript(x.p));
    const book = await w.backup(x.p);
    const final = book.chapterVersions.find(v => v.reason === "finalized");
    w.check(final.content === "乙版正式正文" && final.chapterRevision === 3 &&
      final.planRevision === 2 && book.chapters[0].status === "final" && manuscript.includes(final.content), "定稿不符");
    const clone = await w.restore(book);
    const copy = (await w.backup(clone)).chapterVersions.find(v => v.reason === "finalized");
    w.check(copy.content === final.content && copy.chapterId !== final.chapterId, "定稿往返失败");
    await w.deleteProject(clone);
    w.check(!await w.db.chapterVersions.get(copy.id), "定稿残留");
  }, l);
  pass("L 未保存不可定稿，保存、定稿、刷新、阅读稿与恢复内容一致");
  await page.goto(base + "/projects");
  await load(page);
  await page.evaluate(async () => {
    const { db } = w;
    const x = await w.seed("回滚");
    const candidate = await w.generateChapterCandidate(await w.preview(x));
    async function fail(table, event, action) {
      const snapshot = async () => JSON.stringify(await Promise.all(db.tables.map(t => t.toArray())));
      const before = await snapshot();
      const hook = () => { throw new Error("injected:" + table.name); };
      table.hook(event, hook);
      try { await w.reject(action(), new RegExp("injected:" + table.name)); }
      finally { table.hook(event).unsubscribe(hook); }
      db.close();
      await db.open();
      w.check(await snapshot() === before, table.name + " 事务存在部分写入");
    }
    await db.chapterVersions.add({ id: "baseline", chapterId: x.ch.id, content: x.ch.content,
      title: x.ch.title, reason: "manual_save", createdAt: new Date().toISOString() });
    await fail(db.chapterVersions, "creating", () => w.save(x, "不会写入"));
    await fail(db.chapterPlans, "updating", () => w.final(x));
    await fail(db.chapterVersions, "creating", () => w.final(x));
    await fail(db.adoptionReceipts, "creating", () => w.adoptChapterCandidate(x.p, candidate.id));
    await fail(db.chapterGroups, "creating", () => w.restoreVersion(x.p, x.ch.id, "baseline", x.ch.revision));
    await fail(db.storyFacts, "creating", () => w.restore(w.fixture));
    await db.chapters.update(x.ch.id, { reviewStatus: "needs_review", reviewReasons: ["上游修改"] });
    await w.reject(w.final(x), /复核/);
    w.check((await w.getChapter(x.ch.id)).reviewStatus === "needs_review", "复核被清空");
  });
  pass("事务故障注入后重开库，版本、计划、回执、导入均无部分写入");
  const extra = await page.evaluate(async () => {
    const a = await w.seed("必读刷新");
    const legacy = await w.seed("旧副本");
    const fresh = (await w.createProject("新章")).id;
    const volume = await w.createVolume(fresh, { title: "新卷", goal: "渡河" });
    await w.setActiveVolume(fresh, volume.id);
    await w.updateDocument(volume.outlineDocumentId, { content: "写作大纲" });
    const draft = {
      id: legacy.p + ":" + legacy.ch.id, projectId: legacy.p, version: 1, chapterId: legacy.ch.id, volumeId: legacy.v,
      chapterTitle: legacy.ch.title, userIdea: legacy.ch.userIdea, chapterContent: legacy.ch.content,
      contextPackText: "旧副本原文", removedSectionIds: [], updatedAt: new Date(Date.now() + 100).toISOString(),
    };
    await w.db.workspaceDrafts.put(draft);
    w.db.close();
    await w.db.open();
    return { a, legacy, fresh };
  });
  await open(extra.legacy);
  await button("取材").click();
  await page.getByText(/旧上下文仅供阅读/).waitFor();
  assert.ok(await button("生成章节").isDisabled());
  await open(extra.a);
  await button("取材").click();
  reply = JSON.stringify({ mustInclude: ["卷纲内容"] });
  await button("精细模式").click();
  await button("生成上下文包").click();
  await page.getByText(/编辑副本已保存/).waitFor();
  await page.locator('[title="移除此节"]').last().click();
  await page.getByText(/必读资料.*被移除/).first().waitFor();
  before = requests.length;
  await page.getByText(/编辑副本已保存/).waitFor();
  await page.reload();
  await button("取材").click();
  await page.getByText(/必读资料.*被移除/).first().waitFor();
  assert.ok(await button("生成章节").isDisabled());
  await button("快速模式").click();
  await button("生成上下文包").click();
  await page.getByText(/编辑副本已保存/).waitFor();
  await load(page);
  await page.evaluate(async x => {
    const vol = await w.getVolume(x.v);
    await w.updateDocument(vol.outlineDocumentId, { content: "改动的卷纲内容" });
  }, extra.a);
  await page.getByText(/生成依据.*变化/).waitFor();
  await page.reload();
  await button("取材").click();
  await page.getByText(/生成依据.*变化/).waitFor();
  assert.ok(await button("生成章节").isDisabled());
  assert.equal(requests.length, before);
  pass("旧 v6 副本只读、移除必读和来源变更在刷新后均阻断");
  reply = "模拟生成正文";
  await page.goto(base + "/projects/" + extra.fresh + "/workbench");
  await page.getByPlaceholder("章节标题（可选）").fill("渡口");
  await button("章计划").click();
  await page.getByPlaceholder("输入本章想法...").fill("过河");
  await page.getByPlaceholder(/本章结束时/).fill("启程");
  await page.getByPlaceholder("双方诉求、阻碍与代价").fill("无船");
  await page.getByPlaceholder(/必须推进的事件/).fill("相遇");
  await page.getByPlaceholder(/下一章必须/).fill("风起");
  await page.getByText(/编辑副本已保存/).waitFor();
  await page.reload();
  assert.equal(await page.getByPlaceholder(/本章结束时/).inputValue(), "启程");
  await button("章计划").click();
  await button("确认计划并用于生成").click();
  await button("取材").click();
  await button("生成上下文包").click();
  await button("生成章节").click();
  await candidate.fill("未建章的候选编辑");
  await page.getByText("候选修改已保存").waitFor();
  await page.reload();
  assert.equal(await candidate.inputValue(), "未建章的候选编辑");
  await button("采纳为正文").click();
  await page.waitForURL(/chapterId=/);
  assert.equal(await editor.inputValue(), "未建章的候选编辑");
  await load(page);
  await page.waitForFunction(async p => (await w.listPostAdoptionTasks(p))[0]?.status === "succeeded", extra.fresh);
  await page.goto(base + "/projects/" + extra.fresh + "/workbench");
  await page.getByPlaceholder("章节标题（可选）").fill("上岸");
  await editor.fill("手写第二章");
  await button("保存").click();
  await page.waitForURL(/chapterId=/);
  assert.equal(await editor.inputValue(), "手写第二章");
  await load(page);
  await page.evaluate(async p => {
    const book = await w.backup(p);
    w.check(book.chapters.length === 2 && book.workspaceDrafts.length === 0, "新章或副本数量不符");
    const { id } = book.volumes[0];
    const additional = await w.createVolume(p, { title: "备用卷" });
    w.check((await w.getActiveVolume(p)).id === id && additional.id !== id, "新建卷意外激活");
  }, extra.fresh);
  pass("未确认计划恢复、新章候选采纳与记忆任务、新章手写保存、卷隔离");
  await page.goto(base + "/projects");
  await page.getByLabel("选择项目备份").setInputFiles({
    name: "合成备份.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(fixture)),
  });
  await page.getByText(/已恢复为独立作品/).waitFor();
  await load(page);
  pass("从我的作品实际导入 v4 备份");
  const tab = await context.newPage();
  await tab.goto(base + "/projects");
  await load(tab);
  const race = await page.evaluate(async () => {
    const x = await w.seed("双窗口");
    return { ...x, candidate: await w.generateChapterCandidate(await w.preview(x)) };
  });
  const raceWrites = async kind => {
    const results = await Promise.all([page, tab].map((p, i) => p.evaluate(async ({ x, i, kind }) => {
      try {
        if (kind === "candidate") await w.saveCandidateEdit(x.p, x.candidate.id, "版本" + i, { revision: 0, sequence: 1, sessionId: String(i) });
        else if (kind === "draft") {
          const { saveDraft } = await import("/src/lib/autoDraft.ts");
          await saveDraft(x.p, { chapterId: x.ch.id, targetChapterId: x.ch.id, volumeId: x.v, chapterTitle: x.ch.title,
            baseRevision: 1, chapterContent: "版本" + i, userIdea: "渡河", contextPackText: "", removedSectionIds: [],
            timestamp: Date.now() }, { revision: 0, sequence: 1, sessionId: String(i) });
        } else await w.save(x, "版本" + i);
        return "ok";
      } catch (e) { return e.message; }
    }, { x: race, i, kind })));
    assert.equal(results.filter(r => r === "ok").length, 1);
    assert.match(results.find(r => r !== "ok"), /另存/);
  };
  await raceWrites("candidate");
  await raceWrites("draft");
  await raceWrites("chapter");
  await page.evaluate(async x => {
    const row = await w.db.candidates.get(x.candidate.id);
    const draft = await w.db.workspaceDrafts.get(x.p + ":" + x.ch.id);
    w.check(row.conflicts.length === 1 && row.edit.content !== row.conflicts[0].content, "候选冲突未保留");
    w.check(draft.recovery.length === 1 && draft.chapterContent !== draft.recovery[0].chapterContent, "副本冲突未保留");
  }, race);
  pass("两个真实标签页竞争候选、工作区和正式正文，各一次成功一次冲突");
  assert.deepEqual(errors, []);
  if (process.argv.includes("--evidence"))
    await writeFile(new URL("fixtures/stage1-after.json", import.meta.url), JSON.stringify(evidence, null, 2) + "\n");
} finally {
  await browser.close();
  await server.close();
}

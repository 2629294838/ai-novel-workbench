/**
 * 灿梦写作链路诊断。运行方法见方案 16。在项目根目录启动，依赖独立目录中的 Playwright。
 * 仅使用新建的无头浏览器上下文、合成作品和模拟模型响应。输出观察值，不将已知缺陷断言为成功。
 */
import { chromium } from "playwright";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
const req = createRequire(join(process.cwd(), "package.json"));
const { createServer } = await import(pathToFileURL(req.resolve("vite")));
const server = await createServer({
  server: { host: "127.0.0.1", port: 0, open: false, hmr: false },
  logLevel: "error",
});
let browser;
try {
  await server.listen();
  const base = "http://127.0.0.1:" + server.httpServer.address().port;
  browser = await chromium.launch({ headless: true });
  console.log("chromium", browser.version());
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(15000);
  page.on("pageerror", (e) => console.error("Browser error", e.message));
  const requests = [];
  await page.route("**/*", async (route) => {
    const url = route.request().url();
    if (url.startsWith(base + "/")) return route.continue();
    if (url === "https://example.invalid/v1/chat/completions") {
      requests.push(route.request().postDataJSON().messages);
      return route.fulfill({
        json: { choices: [{ message: { content: "模拟生成正文" }, finish_reason: "stop" }] },
      });
    }
    return route.abort();
  });
  await page.goto(base + "/projects");

  // 前半部分直接走实际的业务函数和浏览器 IndexedDB，拦截导出下载以便原样测试导入。
  const observations = await page.evaluate(async () => {
    const feature = (p) => import("/src/features/" + p + ".ts");
    const { db } = await feature("storage/db");
    const { createProject } = await feature("projects/projectStore");
    const {
      createVolume,
      setActiveVolume,
      getVolumeCompletionIssues,
      beginVolumeClosing,
      completeVolume,
    } = await feature("workbench/volumeStore");
    const { createChapter, updateChapter } = await feature("workbench/chapterStore");
    const { buildLocalContextPack: build } = await feature("workbench/contextBuilder");
    const { createDocument, updateDocument } = await feature("documents/documentStore");
    const { upsertStoryFact, setStoryFactStatus } = await feature("storyControl/storyFactStore");
    const { upsertChapterPlan, completeChapterPlan, getChapterPlan } = await feature(
      "workbench/chapterPlanStore",
    );
    const { saveVolumePlanningDraft, adoptVolumePlanningDraft, getVolumePlanningSession } = await feature(
      "volumePlanning/volumePlanningStore",
    );
    const { generateVolumePlanningDraft } = await feature("ai/aiBusiness");
    const { exportProject } = await feature("storage/exportProject");
    const { importProject } = await feature("storage/importProject");
    const { runChapterMemoryTask } = await feature("production/postAdoption");
    const { generateChapterCandidate } = await feature("production/chapterProduction");
    const { adoptChapterCandidate } = await feature("production/chapterAdoption");
    const { hashText } = await import("/src/lib/contentHash.ts");

    const config = {
      name: "fixture",
      model: "mock",
      apiKey: "",
      baseUrl: "https://example.invalid/v1",
      supportsStreaming: false,
      contextWindow: 32000,
    };
    let reply = "";
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return Response.json({ choices: [{ message: { content: reply }, finish_reason: "stop" }] });
    };
    const reports = {};
    const report = (name, data) => {
      reports[name] = data;
    };
    const errorOf = async (fn) => {
      try {
        await fn();
        return "成功";
      } catch (err) {
        return err.message;
      }
    };
    const project = await createProject("测试作品");
    const p = project.id;
    const v = (await createVolume(p, { title: "第一卷", goal: "渡河" })).id;
    await setActiveVolume(p, v);
    const volume = await db.volumes.get(v);
    const chapters = [];
    const memories = [];
    for (let i = 1; i <= 5; i++) {
      const content = ["过桥", "撑船", "茶楼", "送信", "玉佩真相揭晓"][i - 1];
      const chapter = await createChapter(p, {
        volumeId: v,
        title: "章" + i,
        userIdea: content,
        content,
      });
      const task = await db.postAdoptionTasks.where("chapterId").equals(chapter.id).first();
      reply = content;
      const memory = await runChapterMemoryTask(config, p, task.id);
      chapters.push(chapter);
      memories.push(memory);
    }
    const pack = await build(p, v, "玉佩", 32000, { targetChapterNumber: 3 });
    report("A 返修第三章", {
      selectedChapters: memories.flatMap((m, i) =>
        pack.selectedDocumentIds.includes(m.id) ? [i + 1] : [],
      ),
      blocking: pack.blockingWarnings,
    });
    const nextVolume = await createVolume(p, { title: "第二卷" });
    const future = await createDocument(p, {
      volumeId: nextVolume.id,
      title: "远山来信",
      content: "孤雁",
      type: "note",
    });
    const required = await build(p, v, "撑船", 32000, {
      targetChapterNumber: 3,
      retrievalPlan: { neededTypes: [], keywords: [], mustInclude: ["孤雁"], avoid: [], reasons: [] },
    });
    report("B 必读仅出现在未来卷", {
      included: required.selectedDocumentIds.includes(future.id),
      blocking: required.blockingWarnings,
    });
    const fact = await upsertStoryFact(p, {
      volumeId: v,
      effectiveVolumeNumber: 1,
      effectiveChapterNumber: 1,
      kind: "item",
      subject: "雨生",
      predicate: "持有",
      value: "旧印",
      knownBy: ["雨生"],
      status: "proposed",
    });
    const confirmed = await setStoryFactStatus(p, fact.id, "confirmed");
    report("C 快捷确认事实", {
      status: confirmed.status,
      revision: [fact.revision, confirmed.revision],
      sameHash: fact.contentHash === confirmed.contentHash,
      chapter2Review: (await db.chapters.get(chapters[1].id)).reviewStatus,
    });
    const plan = await upsertChapterPlan(p, {
      chapterId: chapters[0].id,
      volumeId: v,
      title: "首章",
      objective: "启程",
      conflict: "时间",
      pointOfView: "雨生",
      mustHappen: ["渡河"],
      forbiddenReveals: [],
      endingHook: "雨",
      acceptanceCriteria: [],
      status: "ready",
    });
    await completeChapterPlan(chapters[0].id);
    const completed = await getChapterPlan(chapters[0].id);
    report("D 完成计划", {
      revision: [plan.revision, completed.revision],
      hashChanged: plan.contentHash !== completed.contentHash,
      status: completed.status,
    });
    reply = JSON.stringify({ goal: "寻找失踪的船家", outline: "河上起雾，众人走散。" });
    const { draft, sourceRefs } = await generateVolumePlanningDraft(
      config,
      p,
      volume,
      await db.documents.where("projectId").equals(p).toArray(),
      [{ role: "user", content: "策划" }],
    );
    await saveVolumePlanningDraft(p, v, draft, sourceRefs);
    let backup;
    const oldClick = HTMLAnchorElement.prototype.click;
    const oldCreateURL = URL.createObjectURL;
    HTMLAnchorElement.prototype.click = () => {};
    URL.createObjectURL = (blob) => {
      backup = blob;
      return "blob:mock";
    };
    try {
      await exportProject(p);
    } finally {
      HTMLAnchorElement.prototype.click = oldClick;
      URL.createObjectURL = oldCreateURL;
    }
    const imported = await importProject(new File([backup], "backup.json"));
    const importedV = (await db.volumes.where("projectId").equals(imported).sortBy("number"))[0];
    const session = await getVolumePlanningSession(imported, importedV.id);
    report("E v4 备份还原", {
      refsPointToOldVolume: session.draftSourceRefs.some((ref) => ref.sourceId === v),
      adopt: await errorOf(() =>
        adoptVolumePlanningDraft(imported, importedV.id, session.draft, session.draftSourceRefs),
      ),
    });
    await adoptVolumePlanningDraft(p, v, draft, sourceRefs);
    const outline = await db.documents.get(volume.outlineDocumentId);
    const after = await build(p, v, "渡河", 32000, { targetChapterNumber: 3 });
    report("F 采纳卷草案", {
      outline: outline.content,
      stale: outline.stale,
      selected: after.selectedDocumentIds.includes(outline.id),
      issues: await getVolumeCompletionIssues(v),
    });
    const taskChapter = await createChapter(p, { volumeId: v, userIdea: "独白", content: "独白" });
    const job = await db.postAdoptionTasks.where("chapterId").equals(taskChapter.id).first();
    await db.postAdoptionTasks.update(job.id, {
      status: "running",
      updatedAt: "2020-01-01T00:00:00.000Z",
    });
    const before = calls;
    const result = await errorOf(() => runChapterMemoryTask(config, p, job.id));
    report("G 模拟陈旧 running 任务", {
      result,
      calls: calls - before,
      status: (await db.postAdoptionTasks.get(job.id)).status,
    });
    const q = (await createProject("结卷检查")).id;
    const vol = (await createVolume(q, { title: "卷", goal: "离别" })).id;
    await setActiveVolume(q, vol);
    await updateDocument((await db.volumes.get(vol)).outlineDocumentId, { content: "雨中话别" });
    const ch = await createChapter(q, { volumeId: vol, userIdea: "独白", content: "独白" });
    const t = await db.postAdoptionTasks.where("chapterId").equals(ch.id).first();
    reply = "独白";
    await runChapterMemoryTask(config, q, t.id);
    await beginVolumeClosing(vol);
    report("H 章节未定稿且无计划时进入结卷", {
      state: (await db.volumes.get(vol)).status,
      finish: await errorOf(() => completeVolume(vol)),
      finalize: await errorOf(() => updateChapter(ch.id, { status: "final" }, ch.revision)),
      activate: await errorOf(() => setActiveVolume(q, vol)),
    });
    const r = (await createProject("采纳检查")).id;
    const rv = (await createVolume(r, { title: "卷", goal: "离别" })).id;
    const rc = await createChapter(r, { volumeId: rv, userIdea: "船", content: "旧正文" });
    const rp = await upsertChapterPlan(r, {
      chapterId: rc.id,
      volumeId: rv,
      title: "首章",
      objective: "启程",
      conflict: "时间",
      pointOfView: "雨生",
      mustHappen: ["渡河"],
      forbiddenReveals: [],
      endingHook: "雨",
      acceptanceCriteria: [],
      status: "ready",
    });
    const input = {
      projectId: r,
      volumeId: rv,
      config,
      chapterId: rc.id,
      userIdea: "船",
      contextPackText: "计划渡河",
      sourceRefs: [
        {
          sourceType: "chapter_plan",
          sourceId: rp.id,
          revision: rp.revision,
          contentHash: rp.contentHash,
          title: "首章",
        },
      ],
    };
    reply = "新正文";
    const candidate = await generateChapterCandidate(input);
    const first = await adoptChapterCandidate(r, candidate.id);
    const second = await adoptChapterCandidate(r, candidate.id);
    const obsolete = await generateChapterCandidate(input);
    await updateChapter(rc.id, { content: "手改正文" }, first.chapter.revision);
    const conflict = await errorOf(() => adoptChapterCandidate(r, obsolete.id));
    report("I 采纳对照", {
      sameReceipt: first.receipt.id === second.receipt.id,
      conflict,
      oldCandidate: (await db.candidates.get(obsolete.id)).status,
      kept: (await db.chapters.get(rc.id)).contentHash === hashText("手改正文"),
    });
    return reports;
  });
  console.log(observations);
  // 重新载入以还原页面环境，再检查界面与真实落库值之间的差别。
  await page.reload();
  const { p, ch, doc } = await page.evaluate(async () => {
    const { createProject } = await import("/src/features/projects/projectStore.ts");
    const { createVolume, setActiveVolume } = await import("/src/features/workbench/volumeStore.ts");
    const { createChapter } = await import("/src/features/workbench/chapterStore.ts");
    const { upsertChapterPlan } = await import("/src/features/workbench/chapterPlanStore.ts");
    const { saveConfig } = await import("/src/features/ai/aiStore.ts");
    const { createDocument } = await import("/src/features/documents/documentStore.ts");
    const p = (await createProject("样书")).id;
    const v = (await createVolume(p, { title: "第一卷", goal: "渡河" })).id;
    await setActiveVolume(p, v);
    const doc = (
      await createDocument(p, {
        title: "风格",
        type: "style_guide",
        content: "旧版风格提示",
        status: "confirmed",
      })
    ).id;
    await saveConfig({
      name: "test",
      apiKey: "mock",
      baseUrl: "https://example.invalid/v1",
      model: "test",
      temperature: 0.5,
      contextWindow: 32000,
      maxTokens: 4000,
      supportsStreaming: false,
    });
    await createChapter(p, { volumeId: v, title: "上一章", userIdea: "首章", content: "过桥" });
    const ch = (
      await createChapter(p, { volumeId: v, title: "本章", userIdea: "撑船", content: "已存版本甲" })
    ).id;
    await upsertChapterPlan(p, {
      chapterId: ch,
      volumeId: v,
      title: "本章",
      objective: "启程",
      conflict: "时间",
      pointOfView: "雨生",
      mustHappen: ["渡河"],
      forbiddenReveals: [],
      endingHook: "雨",
      acceptanceCriteria: [],
      status: "ready",
    });
    return { p, ch, doc };
  });
  const editor = page.getByPlaceholder(/章节正文将在这里生成/);
  const button = (name) => page.getByRole("button", { name, exact: true });
  await page.goto(base + "/projects/" + p + "/workbench?chapterId=" + ch);
  await editor.waitFor();
  await page.getByText("AI 已配置", { exact: true }).waitFor();
  await button("生成上下文包").click();
  await page
    .getByText(/缺少有效章节记忆/)
    .first()
    .waitFor();
  console.log("J 刷新前", { generateDisabled: await button("生成章节").isDisabled() });
  await page.getByText(/草稿已自动保存/).waitFor();
  await page.evaluate(async (doc) => {
    const { updateDocument } = await import("/src/features/documents/documentStore.ts");
    await updateDocument(doc, { content: "新版风格提示" });
  }, doc);
  await page.reload();
  await editor.waitFor();
  await page.getByText("AI 已配置", { exact: true }).waitFor();
  console.log("J 刷新后", {
    generateDisabled: await button("生成章节").isDisabled(),
    missingWarningCount: await page.getByText(/缺少有效章节记忆/).count(),
  });
  if (await button("生成章节").isEnabled()) {
    await button("生成章节").click();
    const editCandidate = page.getByLabel("可编辑的 AI 候选稿");
    await editCandidate.waitFor();
    console.log("J 生成请求", {
      calls: requests.length,
      usedOld: JSON.stringify(requests).includes("旧版风格提示"),
      usedNew: JSON.stringify(requests).includes("新版风格提示"),
      sources: await page.evaluate(async (projectId) => {
        const { db } = await import("/src/features/storage/db.ts");
        const snapshot = await db.contextSnapshots.where("projectId").equals(projectId).first();
        return snapshot?.sources.map((r) => r.sourceType);
      }, p),
    });
    await editCandidate.fill("候选改动乙");
    // 覆盖当前页面的 1.2 秒草稿保存延迟。
    await page.waitForTimeout(1600);
    await page.reload();
    await editCandidate.waitFor();
    console.log("K 重新载入候选", await editCandidate.inputValue());
  }
  await editor.fill("尚未保存正文乙");
  await button("标记定稿").click();
  await page.getByText(/已人工定稿/).waitFor();
  console.log("L 标记定稿", {
    editor: await editor.inputValue(),
    stored: await page.evaluate(async (id) => {
      const { db } = await import("/src/features/storage/db.ts");
      const c = await db.chapters.get(id);
      return [c.status, c.content];
    }, ch),
  });

  // 仅用于观察资料预算和召回范围。重复文本不代表真实作品质量或性能。
  const results = await page.evaluate(async () => {
    const { db } = await import("/src/features/storage/db.ts");
    const { hashText } = await import("/src/lib/contentHash.ts");
    const { buildLocalContextPack } = await import("/src/features/workbench/contextBuilder.ts");
    const { createProject } = await import("/src/features/projects/projectStore.ts");
    const { createVolume } = await import("/src/features/workbench/volumeStore.ts");
    const p = (await createProject("长度测试")).id;
    const volumes = [];
    for (let i = 1; i <= 5; i++) volumes.push(await createVolume(p, { title: "旅程" + i, goal: "启程" }));
    const now = new Date().toISOString();
    const base = { version: 1, projectId: p, createdAt: now, updatedAt: now, revision: 1 };
    const chapters = [],
      docs = [],
      facts = [];
    for (let i = 0; i < 500; i++) {
      const vi = Math.floor(i / 100),
        j = (i % 100) + 1;
      const volumeId = volumes[vi].id;
      const c = {
        ...base,
        id: "ch" + i,
        volumeId,
        volumeNumber: j,
        globalNumber: i + 1,
        content: "秋雨落在河面上了没有".repeat(200),
        title: "第" + (i + 1) + "章",
        memoryDocumentId: "mem" + i,
        status: "final",
        reviewStatus: "clear",
        userIdea: "旅程",
        wordCount: 2000,
      };
      c.contentHash = hashText(c.content);
      chapters.push(c);
      const content = "秋雨落在河面上了没有".repeat(20) + (i === 20 ? "白塔" : "");
      docs.push({
        ...base,
        id: c.memoryDocumentId,
        volumeId,
        title: c.title + "记忆",
        type: "chapter_memory",
        tags: [],
        stale: false,
        priority: "high",
        status: "confirmed",
        content,
        contentHash: hashText(content),
        sourceRefs: [{ sourceType: "chapter", sourceId: c.id, revision: 1, contentHash: c.contentHash }],
      });
      for (let k = 0; k < 2; k++) {
        const f = {
          ...base,
          id: "fact" + i + "-" + k,
          volumeId,
          subject: "旅人" + i,
          predicate: "收到",
          value: "船家送的第" + k + "封来自远方的信件",
          kind: "item",
          knownBy: ["船家", "旅人" + i],
          status: "confirmed",
          effectiveVolumeNumber: vi + 1,
          effectiveChapterNumber: j,
          sourceChapterId: c.id,
          sourceContentHash: c.contentHash,
        };
        f.contentHash = hashText(JSON.stringify(f));
        facts.push(f);
      }
    }
    await db.chapters.bulkAdd(chapters);
    await db.documents.bulkAdd(docs);
    await db.storyFacts.bulkAdd(facts);
    const results = [];
    for (const [vol, window, reserve] of [
      [0, 32000, 4000],
      [4, 32000, 4000],
      [4, 128000, 32000],
    ]) {
      const pack = await buildLocalContextPack(p, volumes[vol].id, "白塔", window, {
        targetChapterNumber: 100,
        reservedOutputTokens: reserve,
      });
      results.push({
        vol: vol + 1,
        window,
        reserve,
        tokenBudget: pack.tokenBudget,
        packEstimate: pack.estimatedTokens,
        selectedFacts: pack.sourceRefs.filter((r) => r.sourceType === "story_fact").length,
        memories: pack.selectedDocumentIds.length,
        found: pack.selectedDocumentIds.includes("mem20"),
        blocking: pack.blockingWarnings,
        bytes: new Blob([JSON.stringify(pack)]).size,
      });
    }
    return { characters: chapters.reduce((s, c) => s + c.content.length, 0), results };
  });
  console.log("M 合成数据的上下文预算", JSON.stringify(results, null, 2));
} finally {
  await browser?.close();
  await server.close();
}

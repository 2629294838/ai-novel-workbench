export async function loadWorkspace(p, fixture) {
  return p.evaluate(async fixture => {
    const modules = [
      "projects/projectStore", "workbench/volumeStore", "workbench/chapterPlanStore", "workbench/chapterStore",
      "workbench/contextBuilder", "documents/documentStore", "storyControl/storyFactStore", "storage/db",
      "volumePlanning/volumePlanningStore", "storage/exportProject", "storage/importProject", "ai/aiStore",
      "production/postAdoption", "production/contextPreflight", "production/chapterProduction",
      "production/chapterAdoption", "production/chapterCommands", "production/gatewayRun", "ai/aiBusiness",
    ];
    const w = globalThis.w = Object.assign({}, ...await Promise.all(modules.map(m => import("/src/features/" + m + ".ts"))));
    const client = await import("/src/features/storage/client.ts");
    if (!client.legacyTest) Object.assign(w, client);
    w.fixture = fixture;
    w.config = await w.getActiveConfig();
    w.check = (value, reason) => { if (!value) throw new Error(reason); };
    w.reject = async (promise, regex) => {
      try { await promise; } catch (e) { if (regex.test(e.message)) return; throw e; }
      throw new Error("预期拒绝 " + regex);
    };
    w.restore = data => w.importProject(new File([JSON.stringify(data)], "book.json"));
    w.download = async action => {
      const create = URL.createObjectURL, click = HTMLAnchorElement.prototype.click;
      let blob;
      URL.createObjectURL = b => { blob = b; return "blob:mock"; };
      HTMLAnchorElement.prototype.click = () => {};
      try { await action(); return blob.text(); }
      finally { URL.createObjectURL = create; HTMLAnchorElement.prototype.click = click; }
    };
    w.backup = async id => JSON.parse(await w.download(() => w.exportProject(id)));
    w.plan = (p, v, id, title) => w.upsertChapterPlan(p, {
      chapterId: id, volumeId: v, title, objective: "渡河", conflict: "无船", pointOfView: "雨生",
      mustHappen: ["撑船"], forbiddenReveals: [], endingHook: "雨", acceptanceCriteria: [], status: "ready",
    });
    w.seed = async (name, previous = false) => {
      const p = (await w.createProject(name)).id;
      const volume = await w.createVolume(p, { title: "第一卷", goal: "渡河" });
      const v = volume.id;
      await w.setActiveVolume(p, v);
      await w.updateDocument(volume.outlineDocumentId, { content: "卷纲内容" });
      if (previous) await w.createChapter(p, { title: "前章", volumeId: v, userIdea: "过桥", content: "无交接" });
      const ch = await w.createChapter(p, { title: "本章", volumeId: v, userIdea: "撑船", content: "已存版本甲" });
      const plan = await w.plan(p, v, ch.id, ch.title);
      const task = (await w.listPostAdoptionTasks(p)).find(t => t.chapterId === ch.id);
      return { p, v, ch, plan, task };
    };
    w.preview = async (x, retrievalPlan, userIdea = "撑船") => {
      const pack = await w.buildLocalContextPack(x.p, x.v, userIdea, 32000, { targetId: x.ch.id, retrievalPlan });
      return { projectId: x.p, volumeId: x.v, chapterId: x.ch.id, targetId: x.ch.id, title: x.ch.title,
        userIdea, contextPackId: pack.id, contextPackText: w.renderContext(pack), config: w.config };
    };
    w.final = x => w.finalizeChapter(x.p, x.ch.id, { ...x.ch, planRevision: x.plan.revision, review: false });
    w.save = (x, content) => w.saveChapter({ projectId: x.p, volumeId: x.v, targetId: x.ch.id, expectedRevision: x.ch.revision,
      content, userIdea: x.ch.userIdea, title: x.ch.title, contextPackText: "", removedSectionIds: [] });
  }, fixture);
}

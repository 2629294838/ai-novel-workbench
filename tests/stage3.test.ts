import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm, writeFile, readFile, rename } from "node:fs/promises";
import { BookDatabase, db, verifyDatabase } from "../apps/service/sqlite.ts";
import { Backups, expired } from "../apps/service/backups.ts";
import { Providers } from "../apps/service/providers.ts";
import { Runs } from "../apps/service/runs.ts";
import { Workspace } from "../apps/service/workspace.ts";
import { commands } from "../src/features/storage/commands.ts";
import { buildService } from "../apps/service/server.ts";

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "writing-stage3-"));
  const providers = new Providers(dir);
  await providers.load();
  const service = new Workspace(dir, providers, new Runs(providers, () => {}));
  const { books } = service;
  const snapshots = new Backups(dir, books);
  t.after(async () => {
    service.stop();
    await service.close();
    await rm(dir, { recursive: true, force: true });
  });
  const run = <T>(action: () => Promise<T>) => service.run(action);
  const project = await run(() => books.transact(() => commands.createProject("江南")));
  const save = { projectId: project.id, title: "渡口", content: "上篇", userIdea: "雨中",
    expectedRevision: 0, targetId: randomUUID(), contextPackText: "", removedSectionIds: [] };
  const call = (name: keyof typeof commands, args: unknown[], key?: string) => run(() => service.dispatch(name, args, key));
  return { dir, books, service, project, save, call, run, snapshots };
}

test("S3-U05 项目包缺版本、错类型与跨书引用不落盘", async t => {
  const { project, call, run } = await setup(t);
  for (const data of [{ project }, { project, version: 9 }, { version: 5, project, chapters: [{ id: "c", content: 3 }] },
    { version: 5, project, documents: [{ id: "d", content: "", projectId: "other" }] }]) {
    await assert.rejects(call("importPackage", [data]), /项目包/);
  }
  assert.equal((await run(commands.listProjects)).length, 1);
});

test("S3-U06 v1 到 v5 项目包可独立导入，重映射预分配目标与会话", async t => {
  const { project, call, run } = await setup(t);
  for (const version of [1, 2, 3]) await call("importPackage", [{ version, project: { ...project } }]);
  const data = JSON.parse(await readFile(new URL("fixtures/project-v4.json", import.meta.url), "utf8"));
  const id = String(await call("importPackage", [data]));
  const v5 = await run(() => commands.projectPackage(id));
  assert.equal(v5.version, 5);
  const volume = v5.volumes[0];
  const target = randomUUID();
  await call("upsertChapterPlan", [id, { title: "新章", chapterId: target, volumeId: volume.id, status: "draft",
    objective: "过河", conflict: "", pointOfView: "", mustHappen: [], forbiddenReveals: [], endingHook: "", acceptanceCriteria: [] }]);
  await call("saveDraft", [id, { volumeId: volume.id, targetChapterId: target, chapterContent: "预分配",
    chapterTitle: "新章", userIdea: "", timestamp: Date.now() }, { sessionId: "tab", sequence: 1, revision: 0 }]);
  await call("appendVolumePlanningMessage", [id, volume.id, { role: "user", content: "测试会话" }]);
  const clone = String(await call("importPackage", [await run(() => commands.projectPackage(id))]));
  const book = await run(() => commands.projectPackage(clone));
  const draft = book.workspaceDrafts.find(d => d.chapterContent === "预分配")!;
  assert.notEqual(draft.targetChapterId, target);
  assert.ok(book.chapterPlans.some(plan => plan.chapterId === draft.targetChapterId));
  assert.ok(book.volumePlanningSessions.some(s => s.messages.at(-1)?.content === "测试会话"));
});

test("S3-U07 正文重试只写一次，历史与回退跨重启保留", async t => {
  const { project, books, dir, save, call, run } = await setup(t);
  const key = randomUUID();
  await Promise.all([call("saveChapter", [save], key), call("saveChapter", [save], key)]);
  await assert.rejects(call("saveChapter", [{ ...save, content: "偷换" }], key), /冲突/);
  const old = (await run(() => commands.projectPackage(project.id))).chapterVersions;
  assert.equal(old.length, 1);
  for (let i = 1; i < 23; i++)
    await call("saveChapter", [{ ...save, content: "修订" + i, expectedRevision: i }], randomUUID());
  await call("restoreVersion", [project.id, save.targetId, old[0].id, 23]);
  verifyDatabase(books.sql);
  const second = new BookDatabase(dir);
  try {
    const book = await second.run(() => commands.projectPackage(project.id));
    assert.equal(book.chapters[0].revision, 24);
    assert.equal(book.chapters[0].content, save.content);
    assert.equal(book.chapterGroups[0].content, save.content);
    assert.ok(book.chapterVersions.length >= 24);
  } finally { await second.close(); }
});

test("S3-U08 写历史失败回滚正文、章节组与交接任务，强制退出回滚未提交事务", async t => {
  const { dir, project, books, call, run, save } = await setup(t);
  await call("saveChapter", [save]);
  const before = await run(() => commands.projectPackage(project.id));
  books.sql.exec("CREATE TEMP TRIGGER fail BEFORE INSERT ON chapterVersions BEGIN SELECT RAISE(ABORT,'full'); END");
  await assert.rejects(call("saveChapter", [{ ...save, expectedRevision: 1, content: "未提交" }]), /full/);
  const script = `import { BookDatabase } from './apps/service/sqlite.ts';
    const books = new BookDatabase(process.argv[1]);
    books.sql.exec("BEGIN IMMEDIATE; DELETE FROM projects;");
    process.kill(process.pid, 'SIGKILL')`;
  await assert.rejects(promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, dir]),
    (e: Error & { signal?: string }) => e.signal === "SIGKILL");
  const after = await run(() => commands.projectPackage(project.id));
  assert.deepEqual({ ...after, exportedAt: before.exportedAt }, before);
  verifyDatabase(books.sql);
});

test("S3-U09 两进程竞争同一正式修订，恰有一个成功，重复回执不能插入", async t => {
  const { dir, project, save, call, books, run } = await setup(t);
  await call("saveChapter", [save]);
  const script = `import { BookDatabase } from './apps/service/sqlite.ts';
    import { commands } from './src/features/storage/commands.ts';
    const books = new BookDatabase(process.argv[1]);
    try { await books.run(() => commands.saveChapter(JSON.parse(process.argv[2]))); console.log("ok"); }
    catch(e) { console.log(e.message); }
    finally { await books.close(); }`;
  const result = await Promise.all(["甲", "乙"].map(content => promisify(execFile)(process.execPath,
    ["--input-type=module", "-e", script, dir, JSON.stringify({ ...save, content, expectedRevision: 1 })])));
  assert.equal(result.filter(r => r.stdout.trim() === "ok").length, 1);
  assert.match(result.map(r => r.stdout).join(""), /正式正文已更新/);
  const book = await run(() => commands.projectPackage(project.id));
  assert.equal(book.chapters[0].revision, 2);
  assert.equal(book.postAdoptionTasks.filter(t => t.status === "pending").length, 1);
  const receipt = { id: "one", projectId: project.id, version: 1, candidateId: "same", targetId: save.targetId,
    fromRevision: 1, toRevision: 2, adoptedAt: new Date().toISOString() };
  await assert.rejects(books.transact(async () => {
    await db.adoptionReceipts.add(receipt);
    await db.adoptionReceipts.add({ ...receipt, id: "two" });
  }), /UNIQUE/);
  assert.equal((await run(() => commands.projectPackage(project.id))).adoptionReceipts.length, 0);
});

test("S3-U10 离线基线过期，409 带最新稿，保留冲突编辑副本", async t => {
  const { dir, project, save, run, call } = await setup(t);
  await call("saveChapter", [save]);
  const app = await buildService({ directory: dir });
  await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    const token = (await (await fetch(app.listeningOrigin + "/v1/session", { headers: { "x-workbench": "1" } })).json()).session;
    const send = (name: string, args: unknown[]) => fetch(app.listeningOrigin + "/v1/workspace/" + name, {
      method: "POST", headers: { "x-local-session": token, "content-type": "application/json" }, body: JSON.stringify({ args }),
    });
    const stale = await send("saveChapter", [{ ...save, content: "旧稿" }]);
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).current.content, save.content);
    const draft = { chapterId: save.targetId, targetChapterId: save.targetId, baseRevision: 0,
      chapterTitle: "渡口", chapterContent: "离线", userIdea: "", timestamp: Date.now() };
    assert.equal((await send("saveDraft", [project.id, draft, { sessionId: "第二页", sequence: 1, revision: 0 }])).status, 409);
    assert.equal((await run(() => commands.loadDraft(project.id, save.targetId)))?.chapterContent, "离线");
    assert.equal((await run(() => commands.getChapter(save.targetId)))?.content, save.content);
    assert.equal((await send("tables", [])).status, 404);
  } finally { await app.close(); }
});

test("S3-U11 校验损坏快照、阻止跨书引用，恢复副本可继续保存", async t => {
  const { project, books, snapshots, save, call, run } = await setup(t);
  await call("saveChapter", [save]);
  const id = await snapshots.create();
  const other = (await snapshots.inspect(id, project.id)).projectId!;
  const copy = await run(() => commands.projectPackage(other));
  await call("saveChapter", [{ ...save, projectId: other, targetId: copy.chapters[0].id, expectedRevision: 1, content: "另一个结局" }]);
  assert.equal((await run(() => commands.getChapter(save.targetId)))?.content, "上篇");
  await assert.rejects(books.transact(() => db.chapters.update(save.targetId,
    { memoryDocumentId: copy.documents[0].id })), /其他作品/);
  await writeFile(join(snapshots.directory, id), "损坏");
  await assert.rejects(snapshots.inspect(id, project.id), /校验失败/);
  assert.equal((await run(commands.listProjects)).length, 2);
});

test("S3-U12 备份写入失败仍保留最近快照，验证后按日周轮转", async t => {
  const { snapshots, save, call } = await setup(t);
  await call("saveChapter", [save]);
  await snapshots.auto();
  const original = (await snapshots.list()).items;
  const directory = snapshots.directory;
  await rename(directory, directory + "-kept");
  await writeFile(directory, "目录不可用");
  await assert.rejects(snapshots.create(), /备份失败/);
  await rm(directory);
  await rename(directory + "-kept", directory);
  assert.deepEqual((await snapshots.list()).items, original);
  assert.ok(snapshots.error);
  const now = Date.now();
  const names = Array.from({ length: 40 }, (_, i) => "auto-" + (now - i * 86400000) + "-" + "a".repeat(64) + ".sqlite");
  assert.equal(expired(names, now).length, 29);
  assert.equal(expired(names.map(n => n.replace("auto", "manual")), now).length, 0);
});

test("S3-U13 备份名称和开关跨重启保留，暂停不影响手动备份且退出不创建快照", async t => {
  const { snapshots, books, dir, save, call, project } = await setup(t);
  assert.equal((await snapshots.list()).automatic, true);
  snapshots.configure({ automatic: false });
  await call("saveChapter", [save]);
  await snapshots.auto();
  const id = await snapshots.create();
  const bytes = await readFile(join(snapshots.directory, id));
  snapshots.configure({ id, label: "  第一稿  " });
  await snapshots.close();
  const restarted = new Backups(dir, books);
  await restarted.auto();
  const state = await restarted.list();
  assert.equal(state.automatic, false);
  assert.deepEqual(state.items.map(s => s.label), ["第一稿"]);
  assert.deepEqual(await readFile(join(snapshots.directory, id)), bytes);
  assert.equal((await restarted.inspect(id)).projects?.[0].id, project.id);
  restarted.configure({ id, label: "" });
  restarted.configure({ automatic: true });
  await restarted.auto();
  assert.equal((await restarted.list()).items.length, 2);
  assert.equal((await restarted.list()).items.find(item => item.id === id)?.label, "");
});

test("S3-U14 删除指定损坏快照，保留其他快照、主库及非快照文件", async t => {
  const { snapshots, books, project, call, save, run } = await setup(t);
  const id = await snapshots.create();
  snapshots.configure({ id, label: "测试清理" });
  await call("saveChapter", [save]);
  const keep = await snapshots.create();
  const note = join(snapshots.directory, "说明.txt");
  await writeFile(note, "保留");
  for (const invalid of ["../library.sqlite", "library.sqlite", "说明.txt", "../backups/" + id, id + "\n"])
    assert.throws(() => snapshots.remove(invalid));
  await writeFile(join(snapshots.directory, id), "故障");
  snapshots.remove(id);
  assert.throws(() => snapshots.remove(id));
  assert.deepEqual((await snapshots.list()).items.map(s => s.id), [keep]);
  assert.equal((await snapshots.inspect(keep)).projects?.[0].id, project.id);
  assert.equal(await readFile(note, "utf8"), "保留");
  assert.equal((await run(() => commands.getChapter(save.targetId)))?.content, save.content);
  verifyDatabase(books.sql);
});

test("S3-U15 删除整卷复核归属、内容和任务状态，清理卷内数据并标记后续复核", async t => {
  const { project: { id: p }, books, call, run, save } = await setup(t);
  const v = (await run(() => commands.createVolume(p, { title: "出发" }))).id;
  const next = (await run(() => commands.createVolume(p, { title: "归来" }))).id;
  await call("saveChapter", [{ ...save, volumeId: v }]);
  await call("saveChapter", [{ ...save, volumeId: next, targetId: randomUUID(), content: "归来" }]);
  await call("upsertStoryFact", [p, { volumeId: v, sourceChapterId: save.targetId,
    subject: "船", predicate: "在", value: "渡口", kind: "event", knownBy: [], status: "proposed",
    effectiveVolumeNumber: 1, effectiveChapterNumber: 1 }]);
  const inspect = () => run(() => commands.getVolumeRemoval(p, v));
  const first = await inspect();
  assert.equal(first.versions, 1);
  await assert.rejects(call("deleteVolume", [randomUUID(), v, first.stamp]), /不属于/);
  await call("appendVolumePlanningMessage", [p, v, { role: "user", content: "新消息" }]);
  await assert.rejects(call("deleteVolume", [p, v, first.stamp]), /已变化/);
  const task = (await run(() => commands.listPostAdoptionTasks(p))).find(task => task.chapterId === save.targetId)!;
  await books.transact(() => db.postAdoptionTasks.update(task.id, { status: "verify" }));
  await assert.rejects(inspect(), /待核对/);
  await books.transact(() => db.postAdoptionTasks.update(task.id, { status: "stale" }));
  const final = await inspect();
  assert.equal(final.messages, 1);
  books.sql.exec("CREATE TEMP TRIGGER fail BEFORE DELETE ON volumes BEGIN SELECT RAISE(ABORT,'stop'); END");
  await assert.rejects(call("deleteVolume", [p, v, final.stamp]), /stop/);
  assert.deepEqual(await inspect(), final);
  books.sql.exec("DROP TRIGGER fail");
  await call("deleteVolume", [p, v, final.stamp]);
  const book = await run(() => commands.projectPackage(p));
  assert.equal(book.project.activeVolumeId, next);
  assert.deepEqual(book.volumes.map(vol => vol.id), [next]);
  assert.deepEqual(book.chapters.map(ch => ch.content), ["归来"]);
  assert.equal(book.chapters[0].reviewStatus, "needs_review");
  assert.equal(book.storyFacts[0].needsReview, true);
  assert.equal(book.storyFacts[0].volumeId, undefined);
  assert.equal(book.volumePlanningSessions.length, 0);
  assert.ok(!book.documents.some(d => d.volumeId === v));
  assert.ok(book.documents.some(d => !d.volumeId));
  assert.equal(book.chapterVersions.length, 1);
  assert.equal(book.chapterGroups.length, 1);
  assert.equal(book.postAdoptionTasks.length, 1);
  await assert.rejects(call("createDocument", [p, { volumeId: v, title: "旧页", type: "note" }]), /已删除/);
  await assert.rejects(call("getVolumePlanningSession", [p, v]), /已删除/);
  await assert.rejects(call("saveDraft", [p, { volumeId: v, chapterTitle: "", userIdea: "", chapterContent: "保留",
    timestamp: Date.now() }, { sessionId: "tab", sequence: 1, revision: 0 }]), /已删除/);
  verifyDatabase(books.sql);
});

test("S3-U16 计划、历史和编辑副本不能跨书或按旧版本删除，定稿计划保留", async t => {
  const { project: { id: p }, run, save, call } = await setup(t);
  const id = save.targetId;
  await call("saveChapter", [save]);
  const chapter = (await run(() => commands.getChapter(id)))!;
  const plan = await run(() => commands.upsertChapterPlan(p, { chapterId: id, title: chapter.title,
    objective: "过河", conflict: "无船", pointOfView: "", mustHappen: ["落雨"], forbiddenReveals: [],
    endingHook: "雷鸣", acceptanceCriteria: [], status: "ready" }));
  await assert.rejects(call("deleteChapterPlan", [p, id, plan.id, plan.revision + 1]), /已变化/);
  await assert.rejects(call("deleteChapterPlan", ["other", id, plan.id, plan.revision]), /已变化/);
  const version = (await run(() => commands.listVersionsByChapter(id)))[0];
  await assert.rejects(call("deleteChapterVersion", ["other", id, version.id]), /已变化/);
  const draft = { chapterId: id, targetChapterId: id, chapterTitle: "修改", chapterContent: "草稿",
    userIdea: "", timestamp: Date.now() };
  await call("saveDraft", [p, draft, { sessionId: "tab", revision: 0, sequence: 1 }]);
  await assert.rejects(call("discardDraft", [p, id, undefined, 0, draft.timestamp]), /已变化/);
  assert.equal((await run(() => commands.loadDraft(p, id)))?.chapterContent, "草稿");
  await call("discardDraft", [p, id, undefined, 1, draft.timestamp]);
  await call("deleteChapterVersion", [p, id, version.id]);
  await call("finalizeChapter", [p, id, { ...chapter, planRevision: plan.revision, review: false }]);
  const latest = (await run(() => commands.getChapterPlan(id)))!;
  await assert.rejects(call("deleteChapterPlan", [p, id, latest.id, latest.revision]), /定稿/);
  assert.equal((await run(() => commands.getChapter(id)))?.content, save.content);
});

test("S3-U17 策划室禁止旧页面清空新消息或重新写回已删除草案", async t => {
  const { project: { id: p }, run, call } = await setup(t);
  const v = (await run(() => commands.createVolume(p, { title: "海上" }))).id;
  const draft = { goal: "航海", settingScope: "", timeScope: "", mainConflict: "",
    keyCharacters: [], keyLocations: [], outline: "", openQuestions: [] };
  const before = await run(() => commands.saveVolumePlanningDraft(p, v, draft));
  const current = await run(() => commands.appendVolumePlanningMessage(p, v, { role: "user", content: "新消息" }));
  await assert.rejects(call("changeVolumePlanningSession", [p, v, before.updatedAt, { action: "clearAll" }]), /已变化/);
  await call("changeVolumePlanningSession", [p, v, current.updatedAt, { action: "clearDraft" }]);
  await assert.rejects(call("saveVolumePlanningDraft", [p, v, draft, undefined, current.updatedAt]), /已变化/);
  await assert.rejects(call("adoptVolumePlanningDraft", [p, v, draft, [], current.updatedAt]), /已变化/);
  const remaining = await run(() => commands.getVolumePlanningSession(p, v));
  assert.equal(remaining.messages[0].content, "新消息");
  assert.equal(remaining.draft, undefined);
  assert.equal((await run(() => commands.getVolume(v)))?.goal, "");
});

test("S3-U18 未决任务和运行不能被归档或随书删除，已结束的运行归档后可恢复", async t => {
  const { project: { id: p }, run, call, save, books } = await setup(t);
  await call("saveChapter", [save]);
  const task = (await run(() => commands.listPostAdoptionTasks(p)))[0];
  await assert.rejects(call("setHistoryArchived", [p, "task", task.id, true]), /先处理/);
  const now = new Date().toISOString();
  const id = randomUUID();
  await books.transact(() => db.productionRuns.add({ id, projectId: p, version: 1, status: "verify",
    operation: "chapter_summary", skillId: "chapter_summary", skillVersion: "2", model: "mock", targetId: save.targetId,
    contextSnapshotId: "original", artifactId: "result", createdAt: now, updatedAt: now }));
  await assert.rejects(call("setHistoryArchived", [p, "run", id, true]), /未结束/);
  await assert.rejects(call("deleteProject", [p]), /待核对/);
  await assert.rejects(call("deleteChapter", [save.targetId, p, 1]), /待核对/);
  await books.transact(() => db.productionRuns.update(id, { status: "interrupted" }));
  await assert.rejects(call("setHistoryArchived", ["other", "run", id, true]), /不存在/);
  const list = (archived: boolean) => run(() => commands.listProductionRuns(p, { expandedId: null, limit: 10, archived }));
  await call("setHistoryArchived", [p, "run", id, true]);
  assert.equal((await list(false)).length, 0);
  assert.equal((await list(true))[0].run.contextSnapshotId, "original");
  await call("setHistoryArchived", [p, "run", id, false]);
  assert.equal((await list(false))[0].run.status, "interrupted");
  await call("deleteProject", [p]);
  assert.equal((await run(commands.listProjects)).length, 0);
});

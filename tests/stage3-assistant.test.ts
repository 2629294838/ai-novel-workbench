import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BookDatabase } from "../apps/service/sqlite.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { library } from "./memoryHarness.ts";
import { makeProposal, selectItems } from "../apps/service/assistantMaterials.ts";
import { scopes, type Thread, type AssistantRequest, type Room } from "../src/shared/assistant.ts";

type RequestBody = { model: string; messages: { content: string; role: string }[] };
async function fixture(t: TestContext) {
  const data = await library(t);
  const { workspace: w } = data;
  const save = (model: string, projectId?: string) =>
    w.providers.save(randomUUID(), {
      model,
      name: model,
      projectId,
      storage: "session",
      apiKey: "test-only",
      baseUrl: "http://127.0.0.1:1/v1",
      temperature: 0.4,
      maxTokens: 4000,
      contextWindow: 32000,
      supportsStreaming: false,
    });
  const model = await save("chat");
  const requests: RequestBody[] = [];
  let reply = "再想想他会失去什么？";
  t.mock.method(globalThis, "fetch", async (_: unknown, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    return Response.json({ choices: [{ message: { content: reply }, finish_reason: "stop" }] });
  });
  const api = (r: AssistantRequest) => w.assistant.execute(r);
  const start = (project?: string) => api({ action: "new", project });
  async function act(room: Room, action: AssistantRequest["action"], args: Partial<AssistantRequest> = {}) {
    const thread = room.thread!;
    let result = await api({
      action,
      thread: thread.id,
      project: thread.projectId,
      revision: thread.updatedAt,
      ...args,
    });
    for (let i = 0; i < 150 && result.thread?.running; i++) {
      await sleep(8);
      result = await api({ action: "list", thread: thread.id, project: thread.projectId });
    }
    assert.ok(!result.thread?.running, "未结束");
    return result;
  }
  async function organize(r: Room, items: object[]) {
    reply = JSON.stringify({
      items: items.map((i) => ({ messageId: r.thread!.messages[0].id, state: "confirmed", ...i })),
    });
    const result = await act(r, "organize");
    assert.ok(result.thread?.proposal, result.thread?.error);
    return result;
  }
  return { ...data, requests, save, model, api, start, act, organize };
}
const edits = (r: Room) =>
  r.thread!.proposal!.items.filter((i) => i.state === "confirmed").map(({ id, after }) => ({ id, after }));

test("A01/A02 从灵感开书，失败回滚，预览不能换内容，重复确认只创建一部", async (t) => {
  const { act, start, organize, requests, books, call, api } = await fixture(t);
  const text = "记忆修仙。沈舟是普通人。否决仙帝转世。第一卷归潮，卷纲是夜探邮局。";
  const r = await act(await start(), "send", { text });
  assert.match(requests[0].messages[0].content, /主动引导/);
  assert.doesNotMatch(JSON.stringify(requests), /渡河|雨夜/);
  const draft = await organize(r, [
    { kind: "world", quote: "记忆修仙" },
    { kind: "character", name: "沈舟", quote: "沈舟是普通人" },
    { kind: "note", quote: "仙帝转世", state: "rejected" },
    { kind: "volume", quote: "归潮" },
    { kind: "volume_outline", name: "归潮", quote: "夜探邮局" },
  ]);
  const args = { edits: edits(draft), title: "潮声" };
  const { token } = await act(draft, "review", args);
  assert.equal((await call("listProjects")).length, 1);
  await assert.rejects(act(draft, "apply", { ...args, token, title: "另一部书" }), /重新预览/);
  books.sql.exec(
    "CREATE TRIGGER simulate_error BEFORE INSERT ON assistant_data WHEN NEW.kind='receipt' BEGIN SELECT RAISE(ABORT, '模拟写入失败'); END",
  );
  await assert.rejects(act(draft, "apply", { ...args, token }), /模拟写入失败/);
  assert.equal((await call("listProjects")).length, 1);
  books.sql.exec("DROP TRIGGER simulate_error");
  const submitted = await Promise.allSettled([
    act(draft, "apply", { ...args, token }),
    act(draft, "apply", { ...args, token }),
  ]);
  assert.equal(submitted.filter((v) => v.status === "fulfilled").length, 1);
  const p = (await call("listProjects")).find((v) => v.title === "潮声")!.id;
  const docs = await call("listDocumentsByProject", p);
  assert.equal(docs.find((d) => d.title === "力量体系")?.content, "");
  assert.equal(docs.find((d) => d.title === "世界观")?.content, "记忆修仙");
  assert.equal(docs.find((d) => d.type === "volume_outline")?.content, "夜探邮局");
  assert.doesNotMatch(JSON.stringify(docs), /仙帝|境界|年龄/);
  const moved = await api({ action: "open", project: p, thread: r.thread?.id });
  assert.equal(moved.thread?.messages[0].content, text);
  assert.equal(moved.changes.length, 1);
  await assert.rejects(api({ action: "open", thread: r.thread?.id }), /会话不存在/);
});

test("A03 共享决定、资料和正文，草稿与同书聊天须主动选择，不同书隔离，撤回后不再引用", async (t) => {
  const { p, call, start, act, api, write, requests } = await fixture(t);
  await call("createDocument", p, { type: "note", title: "秘密", content: "未定草稿" });
  await call("createDocument", p, { type: "note", title: "天气", content: "夜里飘雨", status: "confirmed" });
  await write("河面起雾，雨生躲进船篷。");
  for (const status of ["proposed", "confirmed", "superseded"] as const)
    await call("upsertStoryFact", p, {
      subject: "河神",
      predicate: "住在",
      value: "水底" + status,
      status,
      knownBy: [],
      kind: "world_rule",
      effectiveVolumeNumber: 1,
      effectiveChapterNumber: 1,
    });
  const a = await act(await start(p), "send", { text: "作者脑洞，决定不设仙帝" });
  const d = await act(a, "decide", { target: a.thread!.messages[0].id, text: "决定不设仙帝" });
  const b = await start(p);
  const pre = await act(b, "preview", { text: "雨生" });
  await assert.rejects(act(b, "send", { text: "改了输入", referenceToken: pre.referenceToken }), /重新预览/);
  assert.equal(requests.length, 1);
  const refs = JSON.stringify(pre.sources);
  assert.match(refs, /水底confirmed/);
  assert.doesNotMatch(refs, /水底proposed|水底superseded/);
  assert.match(refs, /夜里飘雨/);
  assert.match(refs, /决定不设仙帝/);
  assert.match(refs, /河面起雾/);
  assert.doesNotMatch(refs, /未定草稿|作者脑洞/);
  const c = await act(b, "scope", {
    scope: { ...b.thread!.scope, references: [a.thread!.id], drafts: true },
  });
  const sent = await act(c, "send", { text: "雨生下一步呢" });
  assert.match(JSON.stringify(requests.at(-1)), /未定草稿/);
  assert.match(JSON.stringify(requests.at(-1)), /作者脑洞/);
  const other = (await call("createProject", "渡河")).id;
  const remote = await start(other);
  await assert.rejects(api({ action: "open", project: other, thread: a.thread!.id }), /会话不存在/);
  await assert.rejects(act(remote, "scope", { scope: c.thread!.scope }), /本书/);
  assert.doesNotMatch(
    JSON.stringify((await act(remote, "preview")).sources),
    /夜里飘雨|作者脑洞|决定不设仙帝/,
  );
  const forgotten = await act(d, "forget", { target: d.decisions[0].id });
  await act(forgotten, "remove");
  const final = await act(sent, "preview");
  assert.doesNotMatch(JSON.stringify(final.sources), /作者脑洞|决定不设仙帝/);
  assert.deepEqual(final.thread!.scope.references, []);
});

test("A04 局部修改只改选中资料，正文保持原样并标记，过期预览整批拒绝", async (t) => {
  const { p, call, start, act, organize, write } = await fixture(t);
  const doc = await call("createDocument", p, {
    type: "character",
    title: "角色档案 · 沈舟",
    content: "沈舟十六岁。爱听雨。",
    status: "confirmed",
  });
  const chapter = await write("沈舟十六岁。他走向渡口。");
  const r = await act(await start(p), "send", { text: "改成十八岁，新增天降流星" });
  const items = [
    { kind: "character", quote: "十八岁", targetId: doc.id, before: "十六岁" },
    { kind: "note", quote: "天降流星" },
  ];
  const draft = await organize(r, items);
  const reviewed = await act(draft, "review", { edits: edits(draft) });
  assert.equal(reviewed.preview!.impact[0].id, chapter.id);
  assert.equal(reviewed.preview!.items[0].before, doc.content);
  assert.equal(reviewed.preview!.items[0].after, "沈舟十八岁。爱听雨。");
  await call("updateDocument", doc.id, { content: doc.content + "怕冷。" }, doc.revision);
  await assert.rejects(act(draft, "apply", { token: reviewed.token, edits: edits(draft) }), /已变化/);
  const next = await organize(draft, items);
  const chosen = edits(next).slice(0, 1);
  const { token } = await act(next, "review", { edits: chosen });
  await act(next, "apply", { token, edits: chosen });
  const saved = await call("getChapter", chapter.id);
  assert.equal(saved?.content, chapter.content);
  assert.equal(saved?.reviewStatus, "needs_review");
  assert.equal((await call("getDocument", doc.id))?.content, "沈舟十八岁。爱听雨。怕冷。");
  assert.doesNotMatch(JSON.stringify(await call("listDocumentsByProject", p)), /天降流星/);
});

test("A05 伪造消息、额外字段、无依据原文、越界资料、待定和否决项均不能写入", () => {
  const thread: Thread = {
    id: "t",
    title: "m",
    updatedAt: "v",
    messages: [{ id: "a", role: "assistant", content: "仙帝转世", createdAt: "v" }],
    scope: scopes.parse({}),
  };
  const base = { kind: "world", quote: "仙帝转世", messageId: "a", state: "confirmed" };
  const parse = (patch: object) =>
    makeProposal(
      JSON.stringify({ items: [{ ...base, ...patch }] }),
      thread,
      undefined,
      new Set(),
      new Set(["a"]),
    );
  for (const bad of [
    { messageId: "b" },
    { quote: "未讨论" },
    { targetId: "foreign" },
    { extra: "附加" },
    { name: "未讨论" },
  ])
    assert.throws(() => parse(bad));
  assert.throws(() => makeProposal("非法 JSON", thread, undefined, new Set(), new Set()));
  assert.equal(parse({}).items[0].state, "suggested");
  for (const state of ["open", "conflict", "rejected"]) {
    const prop = parse({ state });
    assert.throws(() => selectItems(prop, [{ id: prop.items[0].id, after: "覆盖" }]), /未定/);
  }
  thread.messages[0].dismissed = true;
  assert.throws(() => parse({}));
});

test("A05/A06 双窗口编辑与重新生成使之前的草案失效，方案分配对话和整理预设", async (t) => {
  const { p, workspace, model, save, requests, start, act, organize } = await fixture(t);
  const draftModel = await save("organizer");
  const plan = await workspace.providers.savePlan(randomUUID(), {
    name: "创作",
    defaultId: model.id,
    overrides: { creative_draft: draftModel.id },
    expectedVersion: 0,
  });
  await workspace.providers.select("plan", plan.id, workspace.providers.library().revision);
  const chat = await act(await start(p), "send", { text: "渡船无主" });
  const proposal = await organize(chat, [{ kind: "note", quote: "渡船无主" }]);
  assert.deepEqual(
    requests.map((v) => v.model),
    ["chat", "organizer"],
  );
  const edited = await act(proposal, "edit", { target: chat.thread!.messages[0].id, text: "渡船有主" });
  assert.ok(!edited.thread!.proposal);
  await assert.rejects(act(proposal, "review", { edits: edits(proposal) }), /会话已变化/);
  const next = await organize(edited, [{ kind: "note", quote: "渡船有主" }]);
  const retried = await act(next, "retry");
  assert.ok(!retried.thread!.proposal);
  assert.equal(retried.thread!.messages.length, 2);
  const fork = await act(retried, "branch", { target: retried.thread!.messages[0].id });
  assert.equal(fork.thread!.messages.length, 1);
  assert.notEqual(fork.thread!.messages[0].id, retried.thread!.messages[0].id);
  const cleared = await act(fork, "clear");
  assert.equal(cleared.thread!.messages.length, 0);
});

test("A07 卷聊天单一来源，作品包重映射消息及决定，恢复副本不沿用草案、引用或执行权限", async (t) => {
  const { p, v, api, act, call, organize } = await fixture(t);
  const r = await api({ action: "open", project: p, volume: v });
  const sent = await act(r, "send", { text: "渡船只有一艘" });
  const id = sent.thread!.messages[0].id;
  const decided = await act(sent, "decide", { target: id, text: "渡船只有一艘" });
  await organize(decided, [{ kind: "goal", quote: "渡船只有一艘" }]);
  const pack = await call("projectPackage", p);
  assert.equal(pack.assistant!.threads[0].messages.length, 0);
  assert.equal(pack.volumePlanningSessions![0].messages[0].id, id);
  const copy = await call("importPackage", pack);
  const vol = (await call("listVolumes", copy))[0];
  const restored = await api({ action: "open", project: copy, volume: vol.id });
  assert.equal(restored.threads.length, 1);
  assert.equal(restored.thread!.messages[0].content, "渡船只有一艘");
  assert.notEqual(restored.thread!.messages[0].id, id);
  assert.equal(restored.thread!.messages[0].id, restored.decisions[0].messageId);
  assert.equal(restored.thread!.id, restored.decisions[0].thread);
  assert.ok(!restored.thread!.proposal && !restored.thread!.running);
  assert.deepEqual(restored.thread!.scope, scopes.parse({}));
  await call("deleteProject", copy);
  assert.equal((await api({ action: "list", project: p })).threads.length, 1);
});
test("A07 schema 4 升级保留旧卷对话和章稿，升级前有可读快照", async (t) => {
  const { books, call, p, v, write } = await library(t);
  await write("夜里下起小雨。");
  await call("appendVolumePlanningMessage", p, v, { role: "user", content: "保留旧讨论" });
  const dir = await mkdtemp(join(tmpdir(), "assistant-upgrade-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  books.sql.prepare("VACUUM INTO ?").run(join(dir, "library.sqlite"));
  const copy = new BookDatabase(dir);
  copy.sql.exec("DROP TABLE assistant_data;PRAGMA user_version=4");
  await copy.close();
  const current = new BookDatabase(dir),
    backups = join(dir, "backups");
  const old = new BookDatabase(dir, join(backups, (await readdir(backups))[0]));
  try {
    assert.equal(old.sql.prepare("PRAGMA user_version").get()?.user_version, 4);
    assert.equal(current.sql.prepare("PRAGMA user_version").get()?.user_version, 6);
    for (const table of [
      "chapters",
      "documents",
      "projects",
      "volumePlanningSessions",
      "setting_preferences",
    ]) {
      const sql = "SELECT * FROM " + table;
      assert.deepEqual(current.sql.prepare(sql).all(), old.sql.prepare(sql).all());
    }
  } finally {
    await old.close();
    await current.close();
  }
});
test("A03 参与整理的其他对话已编辑，原预览失效，导入聊天与阅读稿隔离", async (t) => {
  const { p, call, start, act, organize, api } = await fixture(t);
  const earlier = await act(await start(p), "send", { text: "隐秘脑洞" });
  const discussion = await start(p);
  const scoped = await act(discussion, "scope", {
    scope: { ...discussion.thread!.scope, references: [earlier.thread!.id] },
  });
  const chat = await act(scoped, "send", { text: "就选蓝色的船" });
  const draft = await organize(chat, [{ kind: "note", quote: "蓝色的船" }]);
  const { token } = await act(draft, "review", { edits: edits(draft) });
  await act(earlier, "edit", { text: "改回白色", target: earlier.thread!.messages[0].id });
  await assert.rejects(act(draft, "apply", { token, edits: edits(draft) }), /已变化/);
  const pack = await call("projectPackage", p);
  const other = await call("importPackage", pack);
  const restored = await api({ action: "list", project: other });
  assert.equal(restored.threads.length, 2);
  const next = await api({
    action: "open",
    project: other,
    thread: restored.threads.find((t) => t.title.includes("蓝色"))!.id,
  });
  assert.equal(next.thread!.messages[0].content, "就选蓝色的船");
  assert.ok(!next.thread!.proposal);
  assert.deepEqual(next.thread!.scope.references, []);
  assert.doesNotMatch(JSON.stringify(await call("manuscriptData", p)), /隐秘脑洞|改回白色|蓝色的船/);
});
test("A03 卷策划短版在来源变化后停止引用，不会回退到完整草稿", async (t) => {
  const { p, v, call, api, act, requests } = await fixture(t);
  const doc = await call("createDocument", p, { title: "线索", type: "note", content: "不外发的线索" });
  const a = await api({ action: "open", project: p, volume: v });
  const scoped = await act(a, "scope", {
    scope: {
      ...a.thread!.scope,
      drafts: true,
      briefs: [{ key: doc.id, revision: doc.revision, content: "信纸沾过水" }],
    },
  });
  const pre = await act(scoped, "preview", { text: "如何续写？" });
  assert.match(JSON.stringify(pre.sources), /信纸沾过水/);
  await call("updateDocument", doc.id, { content: "更新的秘密线索" }, doc.revision);
  await assert.rejects(
    act(scoped, "send", { text: "如何续写？", referenceToken: pre.referenceToken }),
    /重新预览/,
  );
  assert.equal(requests.length, 0);
  const updated = await act(scoped, "preview", { text: "如何续写？" });
  assert.ok(!updated.selected?.includes(doc.id));
  await act(scoped, "send", { text: "如何续写？", referenceToken: updated.referenceToken });
  assert.doesNotMatch(JSON.stringify(requests), /信纸沾过水|更新的秘密线索|不外发的线索/);
});

test("A08 自由构思中途换模型、保留历史，重开和重试沿用本会话，恢复跟随不改全局", async (t) => {
  const { api, act, start, requests, save, workspace, model } = await fixture(t);
  const other = await save("writer2");
  const first = await act(await start(), "send", { text: "先有海雾" });
  const changed = await act(first, "model", { purpose: "chat", profileId: other.id });
  assert.equal(requests.length, 1);
  assert.deepEqual(first.thread!.messages, changed.thread!.messages);
  await assert.rejects(act(first, "send", { text: "另一页旧输入" }), /会话已变化/);
  const reopened = await api({ action: "open", thread: changed.thread!.id });
  assert.deepEqual(reopened.thread!.models, { chat: other.id });
  const continued = await act(reopened, "send", { text: "港口呢？" });
  assert.match(JSON.stringify(requests.at(-1)), /先有海雾/);
  assert.deepEqual(
    continued.thread!.messages.filter((m) => m.role === "assistant").map((m) => m.model),
    ["chat", "writer2"],
  );
  const re = await act(continued, "retry");
  assert.equal(re.thread!.messages.length, 4);
  const branch = await act(re, "branch", { target: re.thread!.messages[0].id });
  assert.equal(branch.thread?.models, undefined);
  await act(await start(), "send", { text: "独立讨论" });
  const restored = await act(re, "model", { purpose: "chat", profileId: null });
  await act(restored, "send", { text: "跟随配置" });
  assert.deepEqual(
    requests.map((r) => r.model),
    ["chat", "writer2", "writer2", "chat", "chat"],
  );
  assert.equal(workspace.providers.library().selection.singleId, model.id);
});

test("A08 作品讨论与整理独立切换，旧取材失效，预设更新和恢复方案按任务分别生效", async (t) => {
  const { p, act, start, save, workspace, model, requests, organize, call } = await fixture(t);
  const writer = await save("writer2");
  const analyst = await save("analyst");
  const { providers } = workspace;
  const plan = await providers.savePlan(randomUUID(), {
    name: "分工",
    defaultId: model.id,
    overrides: { creative_draft: analyst.id },
    expectedVersion: 0,
  });
  await providers.select("plan", plan.id, providers.library().revision);
  const text = "老船夫回家";
  const pre = await act(await start(p), "preview", { text });
  const chosen = await act(pre, "model", { purpose: "chat", profileId: writer.id });
  await assert.rejects(act(chosen, "send", { text, referenceToken: pre.referenceToken }), /重新预览/);
  const updated = await act(chosen, "preview", { text });
  await providers.save(writer.id, { ...writer, model: "writer3", expectedVersion: writer.version });
  await assert.rejects(act(chosen, "send", { text, referenceToken: updated.referenceToken }), /重新预览/);
  assert.equal(requests.length, 0);
  const chat = await act(chosen, "send", { text });
  const items = [{ kind: "note", quote: text }];
  const draft = await organize(chat, items);
  const other = await act(draft, "model", { purpose: "draft", profileId: model.id });
  assert.deepEqual(other.thread!.proposal, draft.thread!.proposal);
  assert.deepEqual(other.thread!.models, { chat: writer.id, draft: model.id });
  const redrafted = await organize(other, items);
  const reset = await act(redrafted, "model", { purpose: "draft", profileId: null });
  await organize(reset, items);
  assert.deepEqual(
    requests.map((r) => r.model),
    ["writer3", "analyst", "chat", "analyst"],
  );
  assert.equal(providers.library().selection.planId, plan.id);
  const pack = await call("projectPackage", p);
  assert.ok(!("models" in pack.assistant!.threads[0]));
  assert.ok(
    pack.productionRuns.some(
      (r) => r.kind === "creative_chat" && r.providerId === writer.id && r.model === "writer3",
    ),
  );
});

test("A08 卷策划与全屏共用选择，支持本书预设，归档、异书和已删除预设拒发", async (t) => {
  const { p, v, api, act, start, save, requests, workspace, organize } = await fixture(t);
  const scoped = await save("volume-writer", p);
  const other = await save("volume-draft");
  const setChat = { purpose: "chat" as const, profileId: scoped.id };
  await assert.rejects(act(await start(), "model", setChat), /不可用/);
  const room = await api({ action: "open", project: p, volume: v });
  const alien = await save("other", randomUUID());
  await assert.rejects(act(room, "model", { ...setChat, profileId: alien.id }), /不可用/);
  const chosen = await act(room, "model", setChat);
  const both = await act(chosen, "model", { purpose: "draft", profileId: other.id });
  const full = await api({ action: "open", thread: room.thread!.id, project: p });
  assert.deepEqual(full.thread?.models, both.thread?.models);
  const chat = await act(full, "send", { text: "送信" });
  const draft = await organize(chat, [{ kind: "goal", quote: "送信" }]);
  const archived = await act(draft, "archive");
  await assert.rejects(act(archived, "model", { purpose: "chat", profileId: null }), /恢复会话/);
  const active = await act(archived, "archive");
  await workspace.providers.remove("single", scoped.id, scoped.version);
  await assert.rejects(act(active, "retry"), /不可用/);
  await assert.rejects(act(active, "preview"), /不可用/);
  const follow = await act(active, "model", { purpose: "chat", profileId: null });
  await act(follow, "retry");
  assert.deepEqual(
    requests.map((r) => r.model),
    ["volume-writer", "volume-draft", "chat"],
  );
});

test("A08 全局停用覆盖会话选择，普通运行接口不能指定非当前模型", async (t) => {
  const { p, start, act, save, requests, workspace } = await fixture(t);
  const writer = await save("writer2");
  const { providers } = workspace;
  const id = randomUUID();
  await assert.rejects(
    workspace.runs.create(p, {
      runId: id,
      attemptId: id,
      idempotencyKey: id,
      kind: "creative_chat",
      targetId: id,
      maxTokens: 512,
      providerId: writer.id,
      providerVersion: writer.version,
      messages: [{ role: "user", content: "讨论" }],
    }),
    { code: "provider" },
  );
  const selected = await act(await start(p), "model", { purpose: "chat", profileId: writer.id });
  await providers.select("single", null, providers.library().revision);
  await assert.rejects(act(selected, "send", { text: "讨论" }), /不可用/);
  await assert.rejects(act(selected, "model", { purpose: "draft", profileId: writer.id }), /不可用/);
  const reset = await act(selected, "model", { purpose: "chat", profileId: null });
  await assert.rejects(act(reset, "send", { text: "讨论" }), /请在 AI 配置/);
  assert.equal(requests.length, 0);
});

test("A08 小窗口预设严格限制取材，拒绝随消息临时指定模型，失败不丢对话", async (t) => {
  const { p, act, start, save, workspace, requests, model } = await fixture(t);
  const tiny = await save("tiny");
  await workspace.providers.save(tiny.id, { ...tiny, contextWindow: 4100, expectedVersion: tiny.version });
  const room = await act(await start(p), "send", { text: "头一场雪" });
  const limited = await act(room, "model", { purpose: "chat", profileId: tiny.id });
  const text = "长篇讨论".repeat(200);
  await assert.rejects(act(limited, "preview", { text }), /窗口/);
  await assert.rejects(act(limited, "send", { text }), /窗口/);
  await assert.rejects(act(limited, "send", { text, profileId: model.id }), { name: "ZodError" });
  assert.equal(requests.length, 1);
  const restored = await act(limited, "model", { purpose: "chat", profileId: null });
  assert.deepEqual(restored.thread!.messages, room.thread!.messages);
  const sent = await act(restored, "send", { text });
  assert.equal(sent.thread!.messages.length, 4);
  assert.equal(requests.length, 2);
});

test("W06 取材预览包含选中的联网摘要，仅本次使用，切换模型不重新联网，快照与回复来源可追溯", async (t) => {
  const { p, workspace, act, start, save, requests, call, organize } = await fixture(t);
  const { WebSearch } = await import("../apps/service/webSearch.ts");
  let external = 0;
  workspace.search = new WebSearch("test", undefined, async () => {
    external++;
    return Response.json({
      results: [
        { title: "纸张考证", id: "https://example.com/page", abstract_inverted_index: { 构皮纸样: [0] } },
        { title: "无关网页", id: "https://example.com/other", abstract_inverted_index: { 拒收标识: [0] } },
      ],
    });
  });
  const room = await start(p);
  const batch = await workspace.search.find(
    { thread: room.thread!.id, project: p, enabled: true, provider: "openalex", query: "查纸" },
    new AbortController().signal,
  );
  const web = { ticket: batch.ticket, indices: [0] };
  const text = "纸做的船";
  const other = await save("writer2");
  const selected = await act(room, "model", { purpose: "chat", profileId: other.id });
  const preview = await act(selected, "preview", { purpose: "chat", web, text });
  await assert.rejects(
    act(selected, "send", { text, referenceToken: preview.referenceToken, web: { ...web, indices: [1] } }),
    /重新预览/,
  );
  assert.equal(requests.length, 0);
  const sent = await act(selected, "send", { text, web, referenceToken: preview.referenceToken });
  assert.equal(requests[0].model, "writer2");
  assert.match(JSON.stringify(requests[0]), /构皮纸样/);
  assert.doesNotMatch(JSON.stringify(requests[0]), /拒收标识|无关网页|查纸/);
  assert.equal(sent.thread?.messages[0].content, text);
  assert.equal(sent.thread?.messages[1].web?.[0].title, "纸张考证");
  assert.equal(sent.thread?.messages[1].web?.length, 1);
  const pkg = await call("projectPackage", p);
  assert.deepEqual(pkg.contextSnapshots[0].messages, requests[0].messages);
  assert.equal(pkg.assistant!.threads[0].messages[1].web?.[0].title, "纸张考证");
  assert.doesNotMatch(JSON.stringify(pkg), /拒收标识|无关网页/);
  await assert.rejects(act(sent, "send", { text, web }), { code: "search_expired" });
  const organized = await organize(sent, [{ kind: "note", quote: text }]);
  await act(organized, "retry");
  assert.doesNotMatch(JSON.stringify(requests.slice(1)), /构皮纸样|拒收标识/);
  assert.equal(external, 1);
});

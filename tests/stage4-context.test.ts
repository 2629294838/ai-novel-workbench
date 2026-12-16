import test from "node:test";
import assert from "node:assert/strict";
import { example, library } from "./memoryHarness.ts";
import { renderContext } from "../src/features/production/contextPreflight.ts";
import { hashText } from "../src/lib/contentHash.ts";
import { db } from "../apps/service/sqlite.ts";

test("S4-U02/U12 渡河跨卷，时间、视角、自由文本和禁揭示覆盖预览和手改", async (t) => {
  const { p, volume, write, plan, call } = await library(t);
  const a = await write("船家把半封信掖进蓑衣\n寄信人SECRET_77");
  const v = await volume("冬雨");
  const b = await write("寻找信件", v),
    c = await write("船家告诉雨生", v),
    d = await write("新一天", v);
  await call("reviewMemory", p, {
    status: "confirmed",
    data: { ...example(a), public: false, learned: [{ who: "雨生", chapter: c.id }] },
  });
  await call("createDocument", p, { type: "note", title: "半封信", content: "SECRET_77", priority: "critical" });
  for (const ch of [b, c, d]) {
    await plan(ch, "雨生", "SECRET_77");
    const userIdea = "寻找半封信 SECRET_77";
    const pack = await call("buildLocalContextPack", p, v, userIdea, 32000, { targetId: ch.id });
    assert.deepEqual(pack.blockingWarnings, []);
    const input = {
      projectId: p,
      volumeId: v,
      chapterId: ch.id,
      targetId: ch.id,
      title: ch.title,
      contextPackId: pack.id,
      userIdea,
      contextPackText: renderContext(pack),
    };
    const request = await call("preflightChapter", input);
    assert.equal(request.text.includes("掖进蓑衣"), ch.id === d.id);
    assert.doesNotMatch(request.text + request.safeIdea, /SECRET_77/);
    await assert.rejects(
      call("preflightChapter", {
        ...input,
        manualContextConfirmed: true,
        contextPackText: input.contextPackText + " SECRET_77",
      }),
      /未获授权/,
    );
  }
});
test("S4-U09 必读不能移除、超限和无依据阻断，旧 knownBy 不推断公开", async (t) => {
  const { p, v, write, plan, call } = await library(t);
  const a = await write("船家"),
    b = await write("后文");
  await plan(b);
  await call("upsertStoryFact", p, {
    kind: "event",
    volumeId: v,
    effectiveVolumeNumber: 1,
    effectiveChapterNumber: 1,
    subject: "寻找信件",
    predicate: "发现",
    value: "UNKNOWN",
    knownBy: ["雨生"],
    status: "confirmed",
  });
  await call("reviewMemory", p, { status: "confirmed", data: { ...example(a), pinned: true } });
  const build = (window: number) => call("buildLocalContextPack", p, v, "半封信", window, { targetId: b.id });
  const pack = await build(32000);
  assert.doesNotMatch(renderContext(pack), /UNKNOWN/);
  assert.match((await build(80)).blockingWarnings.join(), /预算/);
  const required = await call("buildLocalContextPack", p, v, "信", 32000, {
    targetId: b.id,
    retrievalPlan: { mustInclude: ["不存在"], keywords: [], reasons: [], avoid: [], neededTypes: [] },
  });
  assert.match(required.blockingWarnings.join(), /必读/);
  const removedSectionIds = [pack.sections[1].id];
  await assert.rejects(
    call("preflightChapter", {
      projectId: p,
      volumeId: v,
      chapterId: b.id,
      targetId: b.id,
      title: b.title,
      contextPackId: pack.id,
      userIdea: "半封信",
      removedSectionIds,
      contextPackText: renderContext(pack, removedSectionIds),
    }),
    /必读/,
  );
});
test("S4-U10 预览后新增约束、证据返修、知识版本与实际可见集分别复核", async (t) => {
  const { p, v, write, plan, call, workspace } = await library(t);
  const a = await write("船家"),
    b = await write("后文");
  await plan(b);
  async function preview() {
    const pack = await call("buildLocalContextPack", p, v, "半封信", 32000, { targetId: b.id });
    return {
      projectId: p,
      volumeId: v,
      chapterId: b.id,
      targetId: b.id,
      title: b.title,
      contextPackId: pack.id,
      userIdea: "半封信",
      contextPackText: renderContext(pack),
    };
  }
  const first = await preview();
  await call("reviewMemory", p, { status: "confirmed", data: example(a) });
  await assert.rejects(call("preflightChapter", first), /变化/);
  const second = await preview();
  await workspace.run(async () => {
    const pack = (await db.contextPacks.get(second.contextPackId))!;
    pack.memory!.visible = [];
    await db.contextPacks.put(pack);
  });
  await assert.rejects(call("preflightChapter", second), /变化/);
  const third = await preview();
  await write("空手", v, a);
  await assert.rejects(call("preflightChapter", third), /变化/);
});
test("S4-U11 只读具体确认版本的安全摘录，排除已回收伏笔和策划猜想", async (t) => {
  const { p, v, volume, write, plan, call, workspace } = await library(t);
  const a = await write("白塔约定"),
    b = await write("履约");
  await call("reviewMemory", p, {
    status: "confirmed",
    data: { ...example(a), kind: "thread", due: b.id, resolved: b.id, value: "不再提醒" },
  });
  const summary = await call("createDocument", p, {
    type: "volume_summary",
    title: "卷总结",
    volumeId: v,
    priority: "high",
    status: "draft",
    content: "白塔安全摘录\nUNAPPROVED",
  });
  await call("updateVolume", v, { summaryDocumentId: summary.id });
  await call("appendVolumePlanningMessage", p, v, { role: "user", content: "白塔 GUESS" });
  const second = await volume("冬雨"),
    ch = await write("以后", second);
  await plan(ch);
  const build = async () =>
    renderContext(await call("buildLocalContextPack", p, second, "白塔半封信", 32000, { targetId: ch.id }));
  const draft = await call("reviewMemory", p, {
    status: "confirmed",
    data: {
      ...example(a),
      kind: "event",
      subject: "白塔",
      sourceId: summary.id,
      sourceType: "document",
      quote: "白塔安全摘录",
      value: "历史承诺",
      after: b.id,
      reader: b.id,
    },
  });
  assert.doesNotMatch(await build(), /历史承诺|GUESS|不再提醒/);
  await workspace.run(() => db.documents.update(summary.id, { status: "confirmed", revision: 2 }));
  await call("reviewMemory", p, {
    id: draft.id,
    revision: 1,
    status: "confirmed",
    data: { ...draft, sourceRevision: 2 },
  });
  assert.match(await build(), /白塔安全摘录/);
  assert.doesNotMatch(await build(), /UNAPPROVED|GUESS|不再提醒/);
  await workspace.run(() =>
    db.documents.update(summary.id, { revision: 3, content: "新版", contentHash: hashText("新版") }),
  );
  assert.doesNotMatch(await build(), /历史承诺|白塔安全摘录/);
});

test("S4-U08 同名角色须用专属别名，禁止混入另一人的证据", async (t) => {
  const { p, v, write, plan, call } = await library(t);
  const a = await write("北城访客"),
    b = await write("南城访客"),
    ch = await write("问路");
  await plan(ch);
  for (const [c, alias] of [
    [a, "绣娘"],
    [b, "商人"],
  ] as const)
    await call("reviewMemory", p, {
      distinct: true,
      status: "confirmed",
      data: { ...example(c, alias), kind: "event", subject: "阿青", aliases: [alias] },
    });
  const pack = await call("buildLocalContextPack", p, v, "阿青，绣娘", 32000, { targetId: ch.id });
  assert.match(renderContext(pack), /北城访客/);
  assert.doesNotMatch(renderContext(pack), /南城访客/);
  assert.equal((await call("searchMemory", p, "绣娘")).length, 1);
});

test("S4-U10/U11 旧确认记录修订，依赖卷总结随之过期", async (t) => {
  const { p, v, write, call } = await library(t);
  const ch = await write("信件");
  const fact = await call("reviewMemory", p, { status: "confirmed", data: example(ch) });
  const doc = await call("createDocument", p, {
    type: "volume_summary",
    volumeId: v,
    title: "卷末",
    content: "信件在船家手中",
    status: "confirmed",
    memoryRefs: [{ id: fact.id, revision: fact.revision }],
  });
  await call("reviewMemory", p, { status: "archived", id: fact.id, revision: fact.revision });
  assert.equal((await call("getDocument", doc.id))?.stale, true);
});

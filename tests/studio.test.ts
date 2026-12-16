import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { library, example } from "./memoryHarness.ts";
import { studioOps as ops } from "../src/features/studio/operations.ts";
import { newCard } from "../src/features/studio/planning.ts";
import { compressedHistory, digestFor } from "../src/features/studio/conversation.ts";
import { scopes, type Thread } from "../src/shared/assistant.ts";
import { renderContext } from "../src/features/production/contextPreflight.ts";

async function book(t: TestContext) {
  const b = await library(t);
  const op = <K extends keyof typeof ops>(key: K, ...args: Parameters<(typeof ops)[K]>) =>
    b.workspace.run(() =>
      b.books.transact(() => (ops[key] as (...args: unknown[]) => Promise<unknown>)(...args)),
    ) as ReturnType<(typeof ops)[K]>;
  return { ...b, op };
}
const card = (n: number) =>
  newCard({
    title: "第" + n + "章",
    objective: "渡河",
    conflict: "船坏",
    mustHappen: ["过河"],
    endingHook: "来信",
  });
test("C01 C02 五选二、重复提交与未来计划互相独立，无空章，编辑冲突整批拒绝", async (t) => {
  const { call, p, v, op } = await book(t);
  await call("appendVolumePlanningMessage", p, v, { role: "user", content: "第三章过河" });
  const cards = [1, 2, 3, 4, 5].map(card);
  const d = await op("changePlanning", p, v, 0, { type: "save", cards });
  assert.equal(d.context.quotes[0].quote, "第三章过河");
  const req = {
    type: "accept" as const,
    basis: d.basis,
    targets: [cards[1].target, cards[3].target],
    receipt: "one",
  };
  await op("changePlanning", p, v, 1, req);
  const accepted = await op("changePlanning", p, v, 1, req);
  assert.equal(accepted.future.length, 2);
  assert.equal((await call("listChaptersByProject", p)).length, 0);
  const old = accepted.future[0];
  await call("upsertChapterPlan", p, { ...old, objective: "改道" }, old.revision);
  await assert.rejects(
    op("changePlanning", p, v, 2, { ...req, targets: [cards[0].target, old.chapterId], receipt: "two" }),
    /修改/,
  );
  assert.equal((await op("getPlanning", p, v)).future.length, 2);
  for (const c of accepted.future)
    await call(
      "saveDraft",
      p,
      {
        chapterTitle: c.title,
        chapterContent: c.title,
        userIdea: "渡河",
        targetChapterId: c.chapterId,
        planned: true,
        volumeId: v,
        timestamp: Date.now(),
        removedSectionIds: [],
        contextPackText: "",
      },
      { revision: 0, sessionId: "a", sequence: 1 },
    );
  for (const c of accepted.future)
    assert.equal((await call("loadDraft", p, undefined, v, c.chapterId))?.chapterContent, c.title);
});
test("C03 未来伏笔按编号跟随调序，删除目标可改派，不能跨书安排", async (t) => {
  const { p, v, call, op, write } = await book(t);
  const ch = await write("伞骨留有盐霜。");
  await call("reviewMemory", p, { status: "confirmed", data: { ...example(ch), kind: "thread" } });
  const f = (await call("listMemory", p)).facts[0];
  const cards = [11, 12].map(card);
  const d = await op("changePlanning", p, v, 0, { type: "save", cards });
  await op("changePlanning", p, v, 1, {
    type: "accept",
    targets: cards.map((c) => c.target),
    receipt: "A",
    basis: d.basis,
  });
  await op("changeSchedule", p, f.id, 0, "assign", cards[1].target, "解释盐霜");
  await assert.rejects(op("changeSchedule", p, f.id, 1, "assign", "other"));
  const active = await op("getPlanning", p, v);
  const moved = await op("changePlanning", p, v, 2, { type: "save", cards: active.board.cards.reverse() });
  assert.equal(moved.scheduled[0], moved.board.cards[0].target);
  const deleted = await op("changePlanning", p, v, 3, {
    type: "delete",
    target: cards[1].target,
    reassign: cards[0].target,
  });
  assert.deepEqual(deleted.scheduled, [cards[0].target]);
});
test("C04 手排场景进入真实预览，跳过不进入，计划变化必须重排", async (t) => {
  const { p, v, call, op } = await book(t);
  const c = card(1);
  const plan = await call("upsertChapterPlan", p, { ...c, chapterId: c.target, volumeId: v, status: "ready" });
  const pack = await call("buildLocalContextPack", p, v, "渡河", 32000, { targetId: c.target });
  const preview = async () =>
    JSON.stringify(
      (
        await call("preflightChapter", {
          projectId: p,
          volumeId: v,
          targetId: c.target,
          title: c.title,
          userIdea: "渡河",
          contextPackId: pack.id,
          contextPackText: renderContext(pack),
        })
      ).messages,
    );
  const d = await op("getScenes", p, c.target);
  const rows = [{ goal: "摆渡", obstacle: "下雨", action: "收起白伞", result: "离岸", end: "抵达", words: 500 }];
  await op("saveScenes", p, c.target, 0, d.basis, rows, true);
  assert.match(await preview(), /收起白伞/);
  await op("saveScenes", p, c.target, 1, d.basis, rows, false);
  assert.doesNotMatch(await preview(), /收起白伞/);
  await call("upsertChapterPlan", p, { ...plan, objective: "改道" }, plan.revision);
  await assert.rejects(op("saveScenes", p, c.target, 2, d.basis, rows, true), /过期/);
});
test("C05 三十轮对话保留决定与否决出处，摘要与近期消息不重复，决定变化则失效", () => {
  const t: Thread = {
    id: "t",
    title: "卷一",
    updatedAt: "now",
    scope: scopes.parse({}),
    messages: Array.from({ length: 60 }, (_, i) => ({
      id: String(i),
      content: "故事" + i,
      role: i % 2 ? "assistant" : "user",
      createdAt: "now",
      dismissed: i === 4,
    })),
  };
  const d = [{ id: "d", messageId: "0", thread: "t", content: "故事0", createdAt: "now" }];
  const digest = digestFor(t, d)!;
  assert.equal(digest.count, 48);
  assert.equal(digest.items[0].state, "决定");
  assert.equal(digest.items.find((x) => x.id === "4")?.state, "否决");
  assert.notEqual(digestFor(t, [])?.basis, digest.basis);
  const view = compressedHistory(t, d, t.messages);
  assert.equal(view.history.length, 12);
  assert.ok(!view.notes?.some((n) => n.id === "4" || view.history.some((m) => m.id === n.id)));
});
test("D01 人物、读者和作者视角独立，身份在第八章末获知，同名分开", async (t) => {
  const { p, write, call, op } = await book(t);
  const a = await write("雨生藏信。");
  const b = await write("有人看到信。");
  const c = await write("雨生再度出现。");
  await call("reviewMemory", p, {
    status: "confirmed",
    data: {
      ...example(a, "藏信"),
      subject: "雨生",
      kind: "state",
      public: false,
      reader: b.id,
      learned: [{ who: "雨生", chapter: b.id }],
    },
  });
  const one = await op("getContinuity", p, a.id);
  assert.equal(one.states.length, 1);
  assert.equal((await op("getContinuity", p, a.id, "reader")).states.length, 0);
  assert.equal((await op("getContinuity", p, a.id, one.entities[0].id)).states.length, 0);
  assert.equal((await op("getContinuity", p, b.id, "reader")).states.length, 1);
  assert.equal((await op("getContinuity", p, b.id, one.entities[0].id)).states.length, 1);
  await call("reviewMemory", p, {
    status: "confirmed",
    distinct: true,
    data: { ...example(c), subject: "雨生", kind: "event" },
  });
  const two = await op("getContinuity", p, c.id);
  assert.equal(two.entities.filter((e) => e.name === "雨生").length, 2);
  assert.equal((await op("getContinuity", p, a.id)).states.length, 1);
});
test("D02 复现不是回收，逐字引文、排期撤销、归档和恢复均可核验", async (t) => {
  const { p, write, call, op } = await book(t);
  const a = await write("船边有盐霜。");
  const b = await write("盐霜来自船舱。");
  const f = await call("reviewMemory", p, { status: "confirmed", data: { ...example(a), kind: "thread" } });
  const view = () => op("getContinuity", p, b.id);
  await op("changeSchedule", p, f.id, 0, "assign", b.id, "解释盐霜");
  assert.equal((await view()).threads[0].status, "指定本章");
  await op("changeSchedule", p, f.id, 1, "archive");
  assert.equal((await view()).threads[0].status, "已归档");
  await op("changeSchedule", p, f.id, 2, "restore");
  await assert.rejects(op("changeSchedule", p, f.id, 3, "close", b.id, "", "虚构"));
  await op("changeSchedule", p, f.id, 3, "close", b.id, "", "盐霜来自船舱");
  assert.equal((await view()).threads[0].status, "已收束");
  await op("changeSchedule", p, f.id, 4, "undo");
  assert.equal((await view()).threads[0].status, "指定本章");
});
test("D03 影响清单不改后文，证据版本变更使例外失效", async (t) => {
  const { p, write, call, op } = await book(t);
  const ch = await write("舟上有人。"),
    next = await write("第二章");
  const f = await call("reviewMemory", p, { status: "confirmed", data: example(ch) });
  const state = (await op("getContinuity", p)).states[0];
  await op("changeException", p, f.id, state.basis, "回忆");
  const impact = await op("getImpact", p, ch.id, "无人。");
  assert.equal(impact.downstream.length, 1);
  assert.equal(impact.changes[0].retained, false);
  assert.equal((await call("getChapter", next.id))?.content, next.content);
  await call("reviewMemory", p, {
    id: f.id,
    revision: f.revision,
    status: "confirmed",
    data: { ...example(ch), value: "客人" },
  });
  assert.equal((await op("getContinuity", p)).states[0].exception, undefined);
  await assert.rejects(op("changeException", p, f.id, state.basis, "旧记录"));
});

import { balanced } from "../src/domain/balancedBudget.ts";
test("D04 必选优先，剩余额度互借，不隐式删必选", () => {
  const a = { required: true, tokens: 4, meta: {} },
    b = { required: false, tokens: 2, meta: { factId: "1" } },
    c = { ...b, meta: { settingKey: "a" } };
  assert.deepEqual(balanced([b, { ...b }, c, a], 8).kept, [b, c, a]);
  assert.deepEqual(balanced([b, { ...b }, a], 8).kept, [b, b, a]);
  assert.equal(balanced([a], 3).blocked, true);
});
test("E01 E02 全局、单书、停用和回退，历史快照不被回写，缺值或脚本拒绝", async (t) => {
  const { p, op, call, v } = await book(t);
  const other = await call("createProject", "乙");
  const r = (await op("getRules", "")).items.find((r) => r.id === "opening")!;
  const g = { ...r, text: "以港口开场" };
  await op("changeRule", "", 0, 0, g.id, g);
  const saved = await op("changeRule", p, 0, 1, g.id, { ...g, text: "{{口吻}}叙述", voice: "冷静" });
  assert.equal((await op("getRules", other.id)).items.find((i) => i.id === r.id)?.value, g.text);
  const c = card(1);
  await call("upsertChapterPlan", p, { ...c, chapterId: c.target, volumeId: v, status: "ready" });
  const pack = await call("buildLocalContextPack", p, v, "渡河", 32000, { targetId: c.target });
  const preview = async () =>
    (
      await call("preflightChapter", {
        projectId: p,
        volumeId: v,
        targetId: c.target,
        title: c.title,
        userIdea: "渡河",
        contextPackId: pack.id,
        contextPackText: renderContext(pack),
      })
    ).messages[0].content;
  const before = await preview();
  assert.match(before, /冷静叙述/);
  await op("changeRule", p, saved.version, 1, g.id, { ...g, enabled: false });
  assert.doesNotMatch(await preview(), /冷静叙述|以港口开场/);
  await op("changeRule", p, 2, 1, g.id);
  assert.match(await preview(), /以港口开场/);
  assert.match(before, /冷静叙述/);
  for (const text of ["{{节奏}}", "<script>alert(1)</script>"])
    await assert.rejects(op("changeRule", p, 3, 1, g.id, { ...g, text }));
});
test("E03 未授权样本不可发送，文风仅能存通用技法草稿", async (t) => {
  const { p, op } = await book(t);
  await assert.rejects(op("getJobPreview", p, { type: "style", sample: "私藏样本", authorized: false }), /授权/);
  await assert.rejects(op("saveStyle", p, [999]));
  const doc = await op("saveStyle", p, [1, 2, 2]);
  assert.equal(doc.status, "draft");
  assert.equal(doc.content.split("\n").length, 2);
  assert.doesNotMatch(doc.content, /私藏样本/);
});

import { decode, splitText, partition, verify } from "../src/features/studio/segments.ts";
const sample =
  "第一卷 霜\r\n序章\r\n甲。\r\n第一章 重名\r\n船家渡河。\r\n第一章 重名\r\n盐霜。\n番外 一\n明月\n尾段\n仅供整理";
const draft = {
  ...decode(new TextEncoder().encode("\uFEFF" + sample)),
  purpose: "own" as const,
  title: "冬渡",
  checked: false,
  parts: splitText(sample),
};
test("F01 中英文编码、序章、同名、番外和尾段完整覆盖，排除和合并可核对", () => {
  assert.equal(draft.text, sample);
  assert.match(draft.format, /BOM.*CRLF/);
  assert.equal(decode(new Uint8Array([0xd6, 0xd0, 0xce, 0xc4])).text, "中文");
  assert.equal(decode(Buffer.from("\ufeff中文", "utf16le")).text, "中文");
  const rows = draft.parts;
  assert.equal(rows.length, 6);
  assert.equal(rows.at(-1)?.kind, "loose");
  assert.equal(rows[2].title, rows[3].title);
  const split = partition(rows, 3, rows[3].body + 1);
  assert.equal(verify(sample, split), 0);
  assert.deepEqual(partition(split, 3), rows);
  assert.equal(
    verify(
      sample,
      rows.map((x, i) => ({ ...x, exclude: i === 1 })),
    ),
    rows[1].end - rows[1].start,
  );
  assert.throws(() => verify(sample, rows.slice(1)));
});
test("F02 原文暂存可取消，故障回滚，恢复发布幂等，参考作品完全隔离", async (t) => {
  const { p, op, books, call } = await book(t);
  const before = await call("listProjects");
  const temp = await op("saveImport", draft, 0);
  assert.equal((await op("getImport", temp.id)).text, sample);
  await op("removeImport", temp.id, temp.version);
  const ref = await op("saveImport", { ...draft, purpose: "reference" }, 0);
  assert.equal((await op("publishImport", ref.id, 1)).project, undefined);
  assert.equal((await call("listProjects")).length, before.length);
  await op("removeImport", ref.id, 2);
  const batch = await op("saveImport", draft, 0);
  books.sql.exec(
    "CREATE TEMP TRIGGER fail_import BEFORE INSERT ON chapters BEGIN SELECT RAISE(ABORT,'stop'); END;",
  );
  await assert.rejects(op("publishImport", batch.id, 1));
  books.sql.exec("DROP TRIGGER fail_import");
  assert.equal((await call("listProjects")).length, before.length);
  const published = await op("publishImport", batch.id, 1);
  assert.equal((await op("publishImport", batch.id, 1)).project, published.project);
  assert.equal((await op("saveImport", draft, 0)).project, published.project);
  assert.equal((await op("getSources", published.project!)).length, 5);
  assert.equal((await op("getSources", p)).length, 0);
});
test("F03 反推逐字来源、冲突仅另存、重复选择整批回滚、版本过期拒绝", async (t) => {
  const { op, write, p, call } = await book(t);
  const c = await write("船家渡河。"),
    r = { chapter: c.id, quote: "船家", kind: "world" as const, title: "世界观", content: "大河相隔" };
  await assert.rejects(op("getInferences", p, [c.id], [{ ...r, quote: "海水" }]));
  const d = await op("getInferences", p, [c.id], [r]);
  await assert.rejects(op("applyInferences", p, [c.id], [r], d.token, [0, 0]));
  await op("applyInferences", p, [c.id], [r], d.token, [0]);
  await assert.rejects(op("applyInferences", p, [c.id], [r], d.token, [0]), /变化/);
  const b = await op("getInferences", p, [c.id], [{ ...r, content: "海岛" }]);
  assert.ok(b.rows[0].conflict);
  await op(
    "applyInferences",
    p,
    [c.id],
    b.rows.map((i) => i.r),
    b.token,
    [0],
  );
  assert.equal((await call("getDocument", b.rows[0].doc!.id))?.content, "大河相隔");
});

import { manuscript } from "../src/features/studio/readingCopy.ts";
test("G01 本地检查伏笔、失效证据和未确认计划，不执行模型或结卷", async (t) => {
  const { p, call, op, write } = await book(t);
  const c = await write("伞骨留有盐霜。");
  await call("reviewMemory", p, { status: "confirmed", data: { ...example(c), kind: "thread" } });
  const d = await op("getDelivery", p);
  assert.ok(d.issues.some((x) => x.label.includes("未回收")));
  assert.ok(d.issues.some((x) => x.label.includes("尚无确认计划")));
  await write("伞骨已经折断。", c.volumeId, c);
  assert.ok((await op("getDelivery", p)).issues.some((x) => x.label.includes("失效")));
  assert.equal((await call("projectPackage", p)).productionRuns.length, 0);
});
test("G02 两个范围共用正式稿清单，分章与合并顺序相同，批注和版本不可外泄", () => {
  const rows = ["甲", "乙", "丙", "丁", ""].map((content, i) => ({
    title: "第" + i + "章",
    volume: "雨夜",
    content,
    notes: "秘密",
    versions: ["旧版"],
    candidate: "候选",
    reviewStatus: i === 2 ? "needs_review" : "clear",
    status: i > 2 ? "draft" : "final",
  }));
  assert.deepEqual(manuscript("书", rows).chapters, rows.slice(0, 2));
  const all = manuscript("书", rows, true);
  assert.equal(all.chapters.length, 4);
  assert.equal(all.parts.length, 4);
  assert.equal(all.pending, 1);
  assert.equal(all.unfinished, 1);
  for (const out of [all.text, all.md, all.parts.map((x) => x.body).join("")]) {
    assert.match(out, /甲.*乙.*丙.*丁/s);
    assert.doesNotMatch(out, /秘密|候选|旧版/);
  }
});
test("G03 软删除保留计划、正文和版本，恢复不覆盖，旧版另建副本，永久删除核对章名", async (t) => {
  const { p, op, write, call, plan } = await book(t);
  const a = await write("渡河之前。");
  const c = await write("渡河之后。", a.volumeId, a);
  await plan(c);
  const versions = await call("listVersionsByChapter", c.id);
  assert.ok(versions.length);
  await call("deleteChapter", c.id, p, c.revision);
  const d = await op("getDelivery", p);
  assert.equal(d.rows.length, 0);
  assert.equal(d.deleted.length, 1);
  assert.ok(d.deleted[0].plan);
  const restored = await op("restoreDeleted", p, d.deleted[0].key);
  assert.equal(restored.rows[0].versions.length, versions.length);
  assert.equal(restored.rows[0].content, c.content);
  assert.equal(restored.rows[0].reviewStatus, "needs_review");
  assert.ok(await call("getChapterPlan", c.id));
  await assert.rejects(op("restoreDeleted", p, d.deleted[0].key));
  const copy = await op("copyVersion", p, c.id, versions[0].id);
  assert.equal(copy.rows.length, 2);
  assert.equal(copy.rows[0].content, c.content);
  await call("deleteChapter", c.id, p);
  const key = (await op("getDelivery", p)).deleted[0].key;
  await assert.rejects(op("purgeDeleted", p, key, "别的章名"));
  assert.equal((await op("purgeDeleted", p, key, c.title)).deleted.length, 0);
});
test("G03 项目包副本重建目标，规则与场景默认停用，恢复回收记录不影响原作", async (t) => {
  const { p, v, op, call, write } = await book(t);
  const c = await write("渡口。");
  await call("deleteChapter", c.id, p, c.revision);
  const first = card(1);
  await op("changePlanning", p, v, 0, { type: "save", cards: [first] });
  const r = (await op("getRules", p)).items[0];
  await op("changeRule", p, 0, 0, r.id, r);
  const pkg = await call("projectPackage", p);
  const q = await call("importPackage", pkg);
  assert.notEqual(p, q);
  const v2 = (await call("listVolumes", q))[0];
  const board = (await op("getPlanning", q, v2.id)).board;
  assert.notEqual(board.cards[0].target, first.target);
  assert.equal((await op("getRules", q)).items[0].enabled, false);
  const copy = await op("getDelivery", q);
  assert.equal((await op("restoreDeleted", q, copy.deleted[0].key)).rows[0].content, c.content);
  assert.equal((await op("getDelivery", p)).deleted.length, 1);
});

import { BookDatabase } from "../apps/service/sqlite.ts";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
test("G04 旧库升级先校验快照，重开新库可恢复章节，旧版数据可以在独立目录回读", async (t) => {
  const { books, p, op, write, call } = await book(t);
  const c = await write("旧版正文。");
  const dir = await mkdtemp(join(tmpdir(), "studio-upgrade-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  books.sql.prepare("VACUUM INTO ?").run(join(dir, "library.sqlite"));
  const before = new BookDatabase(dir);
  before.sql.exec("DROP TABLE studio_data; PRAGMA user_version=5");
  await before.close();
  const current = new BookDatabase(dir);
  assert.equal(current.sql.prepare("PRAGMA user_version").get()?.user_version, 6);
  const folder = join(dir, "backups"),
    old = new BookDatabase(dir, join(folder, (await readdir(folder))[0]));
  try {
    assert.equal(old.sql.prepare("PRAGMA user_version").get()?.user_version, 5);
    assert.deepEqual(
      current.sql.prepare("SELECT payload FROM chapters").all(),
      old.sql.prepare("SELECT payload FROM chapters").all(),
    );
    assert.equal((await current.run(() => ops.getRules(p))).items.length, 10);
  } finally {
    await old.close();
    await current.close();
  }
  await call("deleteChapter", c.id, p);
  const { deleted } = await op("getDelivery", p);
  const copy = await mkdtemp(join(tmpdir(), "studio-reopen-"));
  t.after(() => rm(copy, { recursive: true, force: true }));
  books.sql.prepare("VACUUM INTO ?").run(join(copy, "library.sqlite"));
  const reopened = new BookDatabase(copy);
  try {
    const result = await reopened.transact(() => ops.restoreDeleted(p, deleted[0].key));
    assert.equal(result.rows[0].content, c.content);
    assert.equal((await op("getDelivery", p)).deleted.length, 1);
  } finally {
    await reopened.close();
  }
});

import { hashText } from "../src/lib/contentHash.ts";
import { setTimeout as delay } from "node:timers/promises";
import { db } from "#workbench-db";
test("C01 C05 E02 三十轮讨论与三卷规划，否决不进入拆章或正文。预览变更阻断，冻结消息与真实上游一致", async (t) => {
  const { p, v, call, op, volume, workspace, books } = await book(t);
  await volume("归信");
  await volume("登岸");
  const { providers } = workspace;
  const profile = await providers.save(crypto.randomUUID(), {
    model: "writer",
    name: "mock",
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "mock",
    storage: "session",
    temperature: 0.3,
    maxTokens: 4000,
    contextWindow: 32000,
    supportsStreaming: false,
  });
  await providers.select("single", profile.id, providers.library().revision);
  const messages = Array.from({ length: 60 }, (_, i) => ({
    id: crypto.randomUUID(),
    content: i === 4 ? "禁止复用的结局" : i === 0 ? "使用渡船" : String(i),
    role: i % 2 ? ("assistant" as const) : ("user" as const),
    createdAt: new Date().toISOString(),
    dismissed: i === 4,
  }));
  const session = await call("getVolumePlanningSession", p, v);
  await books.transact(async () => {
    await db.volumePlanningSessions.put({ ...session, messages });
    const d = {
      id: crypto.randomUUID(),
      thread: session.id,
      messageId: messages[0].id,
      content: "使用渡船",
      createdAt: new Date().toISOString(),
    };
    books.sql.prepare("INSERT INTO assistant_data VALUES (?,?,NULL,'decision',?)").run(d.id, p, JSON.stringify(d));
  });
  const request = { type: "plan" as const, volume: v, count: 5 };
  const preview = await op("getJobPreview", p, request);
  const sent: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_: unknown, init: RequestInit) => {
    const messages = JSON.parse(String(init.body)).messages;
    sent.push(messages);
    const plans = Array.from({ length: 5 }, (_, i) => ({ ...card(i + 1), quote: i ? "伪造引文" : "使用渡船" }));
    const content = sent.length === 1 ? JSON.stringify({ plans }) : "雅渡夜航";
    return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
  });
  assert.match(preview.messages[1].content, /决定/);
  assert.doesNotMatch(preview.messages[1].content, /禁止复用的结局/);
  const run = await workspace.run(() => ops.startJob(p, request, preview.token));
  let output = await op("getJob", p, request, run.id);
  for (let i = 0; i < 150 && output.status !== "done"; i++) {
    await delay(10);
    output = await op("getJob", p, request, run.id);
  }
  assert.deepEqual(sent[0], preview.messages);
  assert.equal(output.plans?.[1].quote, "");
  const cards = output.plans!.map((r) => ({ ...newCard(r), ...r }));
  const data = await op("changePlanning", p, v, 0, { type: "save", cards });
  const accepted = await op("changePlanning", p, v, 1, {
    type: "accept",
    targets: cards.slice(0, 2).map((c) => c.target),
    receipt: "one",
    basis: data.basis,
  });
  assert.equal(accepted.future.length, 2);
  const targetId = cards[0].target;
  const pack = await call("buildLocalContextPack", p, v, "渡河", 32000, { targetId });
  const input = {
    config: profile,
    projectId: p,
    volumeId: v,
    targetId,
    title: cards[0].title,
    userIdea: "渡河",
    contextPackId: pack.id,
    contextPackText: renderContext(pack),
  };
  const before = await call("preflightChapter", input);
  const r = (await op("getRules", p)).items.find((r) => r.id === "opening")!;
  await op("changeRule", p, 0, 0, r.id, { ...r, text: "短句起笔" });
  await assert.rejects(
    call("prepareChapter", { ...input, previewHash: hashText(JSON.stringify(before.messages)) }),
    /重新核对实际消息/,
  );
  assert.equal(sent.length, 1);
  const after = await call("preflightChapter", input);
  const frozen = await call("prepareChapter", { ...input, previewHash: hashText(JSON.stringify(after.messages)) });
  for (let i = 0; i < 150 && sent.length < 2; i++) await delay(10);
  assert.deepEqual(sent[1], after.messages);
  assert.match(JSON.stringify(sent[1]), /短句起笔/);
  assert.doesNotMatch(JSON.stringify(sent), /禁止复用的结局/);
  await op("changeRule", p, 1, 0, r.id);
  const pkg = await call("projectPackage", p);
  assert.deepEqual(pkg.contextSnapshots.find((s) => s.id === frozen.run.contextSnapshotId)?.messages, sent[1]);
  assert.deepEqual(pkg.contextSnapshots.find((s) => s.id === run.contextSnapshotId)?.messages, sent[0]);
});
test("F02 作品删除清理原稿，独立参考区与全局规则保留。重新导入不指向旧书", async (t) => {
  const { op, call } = await book(t);
  const own = await op("saveImport", draft, 0);
  const ref = await op("saveImport", { ...draft, purpose: "reference" }, 0);
  const book1 = await op("publishImport", own.id, own.version);
  await call("deleteProject", book1.project!);
  assert.deepEqual(
    (await op("getImports")).map((x) => x.id),
    [ref.id],
  );
  const next = await op("saveImport", draft, 0);
  assert.equal(next.existing, false);
  assert.notEqual((await op("publishImport", next.id, next.version)).project, book1.project);
});

import { orderedChapters } from "../src/features/studio/readingCopy.ts";
test("C03 D02 第十二章排期传递可写目标，作者回收条件保密，成章后保留目标，回收后停止必读", async (t) => {
  const { call, p, v, write, op } = await book(t);
  const first = await write("旧伞留有盐霜。");
  const f = await call("reviewMemory", p, {
    status: "confirmed",
    data: { ...example(first, "旧伞"), kind: "thread", subject: "盐霜" },
  });
  for (let i = 2; i < 12; i++) await write("雨夜" + i);
  const c = card(12),
    d = await op("changePlanning", p, v, 0, { type: "save", cards: [c] });
  await op("changePlanning", p, v, 1, { type: "accept", basis: d.basis, targets: [c.target], receipt: "twelve" });
  await op("changeSchedule", p, f.id, 0, "assign", c.target, "作者谜底不可发送");
  const pack = await call("buildLocalContextPack", p, v, "渡河", 32000, { targetId: c.target });
  assert.ok(pack.memory?.selections.some((s) => s.factId === f.id && s.required));
  const body = await call("preflightChapter", {
    projectId: p,
    targetId: c.target,
    volumeId: v,
    title: c.title,
    contextPackId: pack.id,
    contextPackText: renderContext(pack),
    userIdea: "渡河",
  });
  assert.match(JSON.stringify(body.messages), /推进这条线索/);
  assert.doesNotMatch(JSON.stringify(body.messages), /作者谜底不可发送/);
  const content = "盐霜是从船上带来的。";
  const written = await call("saveChapter", {
    projectId: p,
    volumeId: v,
    targetId: c.target,
    expectedRevision: 0,
    title: c.title,
    userIdea: "渡河",
    content,
    contextPackText: "",
    removedSectionIds: [],
    memory: { content: "抵达", sourceHash: hashText(content) },
  });
  assert.equal(written.volumeNumber, 12);
  assert.equal((await op("getPlanning", p, v)).future.length, 0);
  assert.equal((await op("getContinuity", p)).threads[0].target, written.id);
  await op("changeSchedule", p, f.id, 1, "close", written.id, "", content);
  const next = await call("buildLocalContextPack", p, v, "盐霜", 32000, { targetId: crypto.randomUUID() });
  assert.ok(!next.memory?.selections.some((s) => s.factId === f.id));
});
test("G02 快捷下载与交付清单都遵循调序后的卷内顺序，导入标题不重复编号", async (t) => {
  const { call, p, op, write } = await book(t);
  const a = await write("先写的正文。"),
    b = await write("后来补写。");
  const data = await call("manuscriptData", p);
  const rows = orderedChapters(data.chapters, data.volumes);
  const out = manuscript(data.project.title, rows, true);
  assert.equal(out.text, manuscript(data.project.title, (await op("getDelivery", p)).rows, true).text);
  const reordered = orderedChapters(
    [
      { ...b, volumeNumber: 1, title: "第一章 风声" },
      { ...a, volumeNumber: 2 },
    ],
    data.volumes,
  );
  const md = manuscript("渡河", reordered, true).md;
  assert.match(md, /### 第一章 风声[\s\S]*后来补写[\s\S]*先写/);
  assert.doesNotMatch(md, /第 1 章 第一章/);
});

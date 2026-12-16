import test from "node:test";
import assert from "node:assert/strict";
import { example, library } from "./memoryHarness.ts";
import { repository } from "../src/features/memory/port.ts";
import { DatabaseSync } from "node:sqlite";
import { BookDatabase } from "../apps/service/sqlite.ts";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("S4-U05 不实或歧义引文不能确认，待核验可修订", async (t) => {
  const { p, write, call } = await library(t);
  const ch = await write("白塔白塔");
  for (const [i, patch] of [{ quote: "灯塔" }, { quote: "白塔" }, { paragraph: "p2" }].entries()) {
    const data = { ...example(ch, String(i)), ...patch };
    const f = await call("reviewMemory", p, { status: "pending", data });
    assert.ok(f.issue);
    await assert.rejects(call("reviewMemory", p, { id: f.id, revision: 1, status: "confirmed" }), /引文|段落/);
  }
});
test("S4-U06 拒绝重放、冲突保留证据、显式交接、历史版本", async (t) => {
  const { p, write, call, workspace } = await library(t);
  const c = await write("船家把半封信掖进蓑衣"),
    d = await write("船家交信给雨生");
  const add = () =>
    workspace.run(() =>
      workspace.books.transact(async () =>
        repository().review(p, { data: example(c), status: "pending" }, "extract-v1"),
      ),
    );
  const first = await add();
  await call("reviewMemory", p, { id: first.id, revision: 1, status: "rejected" });
  assert.equal((await add()).status, "rejected");
  await call("reviewMemory", p, { id: first.id, revision: 2, status: "confirmed" });
  const second = await call("reviewMemory", p, { data: example(d, "雨生"), status: "confirmed" });
  assert.equal(second.conflictWith, first.id);
  assert.equal(second.status, "conflict");
  assert.equal(second.quote, d.content);
  assert.equal((await call("memoryHistory", p, first.id))[0].quote, c.content);
  await call("reviewMemory", p, { id: second.id, revision: 1, status: "confirmed", replace: true });
  const versions = await call("memoryHistory", p, first.id);
  assert.equal(versions[0].until, d.id);
  assert.equal(versions.length, 4);
  assert.equal((await call("listMemory", p, d.id)).facts.filter((f) => !f.excluded)[0].value, "船家");
  assert.equal((await call("listMemory", p)).facts.filter((f) => !f.excluded)[0].value, "雨生");
  await assert.rejects(call("reviewMemory", p, { id: first.id, revision: 1, status: "archived" }), /变化/);
});
test("S4-U07 调序重算知情，缺失锚点与改稿停用，后文保持", async (t) => {
  const { p, v, write, call } = await library(t);
  const a = await write("半封信"),
    b = await write("告知雨生"),
    c = await write("写信");
  const data = { ...example(a), public: false, learned: [{ who: "雨生", chapter: b.id }] };
  await call("reviewMemory", p, { data, status: "confirmed" });
  const why = async () => (await call("listMemory", p, c.id, "雨生")).facts[0].excluded;
  assert.equal(await why(), undefined);
  await call("moveChapterWithinVolume", p, b.id, "down");
  assert.match((await why())!, /知情/);
  await assert.rejects(
    call("reviewMemory", p, { data: { ...data, value: "路人", after: "unknown" }, status: "confirmed" }),
    /锚点/,
  );
  await write("船家空手", v, a);
  assert.match((await why())!, /核验/);
  assert.equal((await call("getChapter", c.id))!.contentHash, c.contentHash);
  assert.equal((await call("searchMemory", p, "半封信")).length, 0);
});
test("S4-U08 SQLite FTS5 别名、同名消歧、跨章与跨书、清除重建、项目包重映射", async (t) => {
  const { p, write, call } = await library(t);
  const a = await write("白塔说：“雨来了。”"),
    b = await write("白塔道：“我走了。”");
  const add = (ch: typeof a, alias: string) =>
    call("reviewMemory", p, {
      status: "confirmed",
      distinct: true,
      data: { ...example(ch, alias), subject: "白塔", kind: "event", aliases: [alias] },
    });
  const f = await add(a, "白先生"),
    g = await add(b, "白公子");
  assert.notEqual(f.entityId, g.entityId);
  const hits = await call("searchMemory", p, "白塔");
  assert.equal(hits.length, 2);
  assert.ok(hits.every((h) => h.content === a.content || h.content === b.content));
  assert.equal((await call("searchMemory", p, "白塔", g.entityId))[0].chapter, b.id);
  assert.equal((await call("searchMemory", p, "白先生", f.entityId)).length, 1);
  assert.equal((await call("manageIndex", p, "clear")).chunks, 0);
  assert.equal((await call("manageIndex", p, "rebuild")).fts, true);
  assert.deepEqual(await call("searchMemory", p, "白塔"), hits);
  const clone = await call("importPackage", await call("projectPackage", p));
  const copy = await call("listMemory", clone);
  assert.equal(copy.facts.length, 2);
  assert.ok(copy.facts.every((h) => ![a.id, b.id].includes(h.sourceId) && !h.stale));
  await assert.rejects(call("reviewMemory", clone, { data: example(a), status: "confirmed" }), /来源/);
  await call("deleteProject", clone);
  assert.equal((await call("searchMemory", p, "白塔")).length, 2);
});
test("S4 SQLite 1→当前版本 先保留可读旧快照，再升级且重启不重复备份", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "upgrade-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const seed = new BookDatabase(dir);
  await seed.close();
  const sql = new DatabaseSync(join(dir, "library.sqlite"));
  for (const { name } of sql.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all())
    sql.exec("DROP TRIGGER " + name);
  for (const table of [
    "setting_fts","setting_passages","setting_rules","setting_preferences",
    "embeddings",
    "vector_jobs",
    "passage_fts",
    "passages",
    "dependencies",
    "threads",
    "knowledge_events",
    "evidence",
    "fact_versions",
    "aliases",
    "entities",
    "memory_clock",
    "memory_jobs",
  ])
    sql.exec("DROP TABLE " + table);
  sql.exec("PRAGMA user_version=1");
  sql.prepare("INSERT INTO projects VALUES(?,?)").run("book", JSON.stringify({ id: "book", title: "旧书" }));
  sql.close();
  for (let i = 0; i < 2; i++) {
    const db = new BookDatabase(dir);
    assert.equal(db.sql.prepare("PRAGMA user_version").get()?.user_version, 6);
    assert.ok(db.sql.prepare("SELECT * FROM memory_clock WHERE project='book'").get());
    await db.close();
  }
  const files = await readdir(join(dir, "backups"));
  assert.equal(files.length, 1);
  const snapshot = new BookDatabase(dir, join(dir, "backups", files[0]));
  assert.equal(snapshot.sql.prepare("PRAGMA user_version").get()?.user_version, 1);
  await snapshot.close();
});

test("S4-U07 调序造成两个持有人重叠，双方待核验", async (t) => {
  const { p, write, call } = await library(t);
  const a = await write("船家接信"),
    b = await write("船家放下信"),
    c = await write("雨生接过信");
  await call("reviewMemory", p, { status: "confirmed", data: { ...example(a), until: b.id } });
  await call("reviewMemory", p, { status: "confirmed", data: example(c, "雨生") });
  await call("moveChapterWithinVolume", p, c.id, "up");
  const result = await call("listMemory", p, b.id, "全知");
  assert.equal(result.facts.filter((f) => f.excluded === "互斥状态时间矛盾").length, 2);
  await call("moveChapterWithinVolume", p, c.id, "down");
  assert.equal((await call("listMemory", p)).facts.filter((f) => !f.excluded).length, 1);
});

test("S4 焦点引文保留中文缩进，撤回记忆不覆盖手写交接", async (t) => {
  const { p, write, call } = await library(t);
  const c = await write("  白塔未倒。");
  const f = await call("reviewMemory", p, { status: "confirmed", data: { ...example(c), offset: 0 } });
  assert.equal(f.start, 0);
  assert.equal(f.end, c.content.length);
  await call("reviewMemory", p, { id: f.id, revision: 1, status: "archived" });
  assert.equal((await call("getDocument", c.memoryDocumentId!))?.content, "交接");
  assert.equal((await call("memoryHistory", p, f.id))[0].status, "archived");
});

test("S4 移除可重建 FTS 表后退回本地分词，重建后可再次编辑", async (t) => {
  const { p, v, write, call, books } = await library(t);
  const c = await write("白塔下的承诺");
  const before = await call("searchMemory", p, "白塔");
  books.sql.exec("DROP TABLE passage_fts");
  assert.deepEqual(await call("searchMemory", p, "白塔"), before);
  assert.equal((await call("manageIndex", p, "rebuild")).chunks, 1);
  assert.deepEqual(await call("searchMemory", p, "白塔"), before);
  await write("重修石桥", v, c);
  assert.deepEqual(await call("searchMemory", p, "白塔"), []);
  assert.equal((await call("searchMemory", p, "石桥")).length, 1);
});

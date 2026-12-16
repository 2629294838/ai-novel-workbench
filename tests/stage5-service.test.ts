import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { library, example } from "./memoryHarness.ts";
import { BookDatabase } from "../apps/service/sqlite.ts";
import { encode, ollama, type Encoder } from "../apps/service/localEncoder.ts";
import { renderContext } from "../src/features/production/contextPreflight.ts";
import { vectorDimension } from "../src/features/memory/vectorTypes.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
class Local implements Encoder {
  version = "a".repeat(64);
  calls: string[][] = [];
  probes = 0;
  delay?: () => Promise<void>;
  error = "";
  corrupt = false;
  async digest() {
    this.probes++;
    return this.version;
  }
  async embed(input: string[]) {
    this.calls.push(input);
    await this.delay?.();
    if (this.error) throw new Error(this.error);
    return {
      vectors: input.map((text) => {
        const v = Array(vectorDimension).fill(0);
        if (!this.corrupt) v[/白塔|旧约|秘密|越界/.test(text) ? 0 : 1] = 1;
        return v;
      }),
      tokens: input.length,
    };
  }
  pause() {
    const started = deferred(),
      finish = deferred();
    this.delay = async () => {
      started.resolve();
      await finish.promise;
    };
    return {
      started: started.promise,
      release: () => {
        this.delay = undefined;
        finish.resolve();
      },
    };
  }
}
test("S5-U07 书内复用、跨书与跨版本隔离、重建、删除级联及项目包不携带授权", async (t) => {
  const model = new Local();
  const { call, p, write, workspace, books } = await library(t, model);
  await write("白塔");
  await write("白塔");
  const index = async (id: string) => {
    await call("changeVectors", id, "enable");
    await workspace.vectors.idle();
    const status = await call("getVectorStatus", id);
    assert.equal(status.state, "ready", status.message);
    return status;
  };
  assert.equal((await index(p)).cached, 1);
  assert.deepEqual(model.calls, [["白塔"]]);
  assert.equal((await index(p)).cached, 2);
  const other = await call("importPackage", await call("projectPackage", p));
  assert.equal((await call("getVectorStatus", other)).enabled, false);
  assert.equal((await index(other)).cached, 1);
  model.version = "b".repeat(64);
  assert.match((await workspace.vectors.query(p, "旧约")).reason!, /版本/);
  assert.equal((await index(p)).cached, 1);
  books.sql.prepare("UPDATE embeddings SET version=0 WHERE project=?").run(p);
  assert.equal((await index(p)).cached, 1);
  assert.equal(model.calls.length, 4);
  await call("deleteProject", other);
  for (const table of ["vector_jobs", "embeddings"])
    assert.equal(books.sql.prepare("SELECT * FROM " + table + " WHERE project=?").get(other), undefined);
  assert.equal((await call("getVectorStatus", p)).bytes, 8192);
});
test("S5-U08 改稿期间旧批次晚到，旧来源立即失效，后台只发布新内容", async (t) => {
  const model = new Local();
  const { call, p, v, write, workspace } = await library(t, model);
  const chapter = await write("白塔");
  await call("changeVectors", p, "enable");
  await workspace.vectors.idle();
  const waiting = model.pause();
  model.version = "c".repeat(64);
  await call("changeVectors", p, "rebuild");
  await waiting.started;
  const amended = await write("新稿", v, chapter);
  assert.equal((await workspace.vectors.query(p, "旧约")).mode, "full");
  waiting.release();
  await workspace.vectors.idle();
  assert.equal((await call("getVectorStatus", p)).state, "ready");
  assert.deepEqual((await call("lookupMemory", p, "旧约", undefined, "hybrid")).items, []);
  assert.equal((await call("lookupMemory", p, "新稿", undefined, "hybrid")).items[0].revision, amended.revision);
});
test("S5-U09 新代尚缺 1%，旧代可查，模型换版或残缺时禁止发布", async (t) => {
  const model = new Local();
  const { call, p, write, workspace, books } = await library(t, model);
  await write("白塔");
  await call("changeVectors", p, "enable");
  await workspace.vectors.idle();
  const old = (await call("getVectorStatus", p)).generation;
  books.sql
    .prepare("UPDATE vector_jobs SET state='building',pending='other',total=100,done=99 WHERE project=?")
    .run(p);
  assert.equal((await workspace.vectors.query(p, "旧约")).generation, old);
  model.version = "d".repeat(64);
  assert.match((await workspace.vectors.query(p, "旧约")).reason!, /版本/);
  await workspace.vectors.resume();
  assert.equal((await call("getVectorStatus", p)).state, "cancelled");
  model.corrupt = true;
  await call("changeVectors", p, "rebuild");
  await workspace.vectors.idle();
  const status = await call("getVectorStatus", p);
  assert.equal(status.state, "failed");
  assert.match(status.message!, /范数/);
  assert.equal(status.generation, old);
  model.version = "a".repeat(64);
  model.corrupt = false;
  assert.equal((await workspace.vectors.query(p, "旧约")).generation, old);
});
test("S5-U10 默认关闭零探测，限额、断开、超时降级，取消和清除不修改正文", async (t) => {
  const model = new Local();
  const { call, p, write, workspace } = await library(t, model);
  const chapter = await write("白塔下的承诺");
  const lookup = () => call("lookupMemory", p, "白塔", undefined, "hybrid");
  assert.equal((await lookup()).items.length, 1);
  assert.equal(model.probes, 0);
  const wait = model.pause();
  await call("changeVectors", p, "enable");
  await wait.started;
  await call("changeVectors", p, "cancel");
  wait.release();
  await workspace.vectors.idle();
  assert.equal((await call("getVectorStatus", p)).state, "cancelled");
  assert.equal((await call("getVectorStatus", p)).bytes, 0);
  await call("changeVectors", p, "rebuild");
  await workspace.vectors.idle();
  for (const error of ["超额", "断网", "响应超时"]) {
    model.error = error;
    const result = await lookup();
    assert.equal(result.reason, error);
    assert.equal(result.mode, "full");
    assert.equal(result.items.length, 1);
  }
  model.error = "";
  const hold = model.pause();
  const pending = lookup();
  await hold.started;
  await call("changeVectors", p, "disable");
  hold.release();
  assert.equal((await pending).mode, "full");
  const probes = model.probes;
  assert.equal((await lookup()).mode, "full");
  assert.equal(model.probes, probes);
  assert.ok((await call("getVectorStatus", p)).bytes);
  assert.equal((await call("changeVectors", p, "clear")).bytes, 0);
  assert.equal((await call("getChapter", chapter.id))!.contentHash, chapter.contentHash);
});
test("S5-U03/12 作者全书查找，生成只用获批引文，排除同段秘密与未来内容并复核预览", async (t) => {
  const model = new Local();
  const { call, p, volume, write, workspace, plan } = await library(t, model);
  const a = await write("白塔下的承诺。\n秘密不可见");
  const h = await write("秘密隐藏");
  const fact = await call("reviewMemory", p, {
    status: "confirmed",
    data: { ...example(a, "曾相遇"), subject: "旅人", kind: "event" },
  });
  await call("reviewMemory", p, {
    status: "confirmed",
    data: {
      ...example(h, "秘密"),
      subject: "路人",
      public: false,
      kind: "event",
      learned: [{ who: "他人", chapter: h.id }],
    },
  });
  const v = await volume("中篇"),
    target = await write("今夜", v),
    future = await write("越界", v);
  await plan(target);
  await call("reviewMemory", p, {
    status: "confirmed",
    data: { ...example(future, "越界"), subject: "仆人", kind: "event" },
  });
  await call("changeVectors", p, "enable");
  await workspace.vectors.idle();
  const opts = { targetId: target.id };
  const text = "雪色高楼旁的旧约";
  const full = await call("buildLocalContextPack", p, v, text, 32000, { ...opts, retrieval: "full" });
  assert.doesNotMatch(renderContext(full), /白塔/);
  const pack = await call("buildLocalContextPack", p, v, text, 32000, opts);
  assert.deepEqual(pack.memory!.trace?.added, [fact.id]);
  assert.deepEqual(
    pack.memory!.trace?.ranked.map((r) => r.id),
    [fact.id],
  );
  assert.match(renderContext(pack), /白塔/);
  assert.doesNotMatch(renderContext(pack), /秘密|越界/);
  assert.equal(full.tokenBudget, pack.tokenBudget);
  const author = await call("lookupMemory", p, text, undefined, "hybrid");
  assert.ok(author.items.some((h) => h.content.includes("秘密")));
  const tiny = await call("buildLocalContextPack", p, v, text, 200, opts);
  assert.ok(tiny.blockingWarnings.some((s) => s.includes("预算")));
  const input = {
    projectId: p,
    volumeId: v,
    chapterId: target.id,
    targetId: target.id,
    title: target.title,
    userIdea: text,
    contextPackId: pack.id,
    contextPackText: renderContext(pack),
  };
  await call("preflightChapter", input);
  await call("changeVectors", p, "disable");
  await assert.rejects(call("preflightChapter", input));
});
test("S5-U06/10 锁定本机模型，拒绝云标签、限额与编码中途换版", async (t) => {
  const signal = new AbortController().signal;
  const model = new Local();
  model.delay = async () => {
    model.version = "e".repeat(64);
  };
  await assert.rejects(encode(model, ["a"], model.version, signal), /版本/);
  const fake = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(new URL(url).origin, "http://127.0.0.1:11434");
    assert.equal(init.redirect, "error");
    return Response.json({
      models: [{ name: "qwen3-embedding:0.6b", digest: model.version, remote_host: "cloud" }],
    });
  });
  await assert.rejects(ollama.digest(signal), /缺少/);
  fake.mock.mockImplementation(async () => new Response("", { status: 429 }));
  await assert.rejects(ollama.embed(["测试"], signal), /繁忙/);
});
test("S5 SQLite 2→当前 旧快照可读，正文、全文和证据保留，损坏清单重启后拒用", async (t) => {
  const { call, p, write, workspace, books } = await library(t, new Local());
  const a = await write("白塔");
  await call("reviewMemory", p, { status: "confirmed", data: example(a) });
  await call("changeVectors", p, "enable");
  await workspace.vectors.idle();
  books.sql.exec("DELETE FROM embeddings");
  await workspace.vectors.resume();
  assert.equal((await call("getVectorStatus", p)).state, "failed");
  assert.equal((await workspace.vectors.query(p, "旧约")).mode, "full");
  const dir = await mkdtemp(join(tmpdir(), "s5-version-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  books.sql.prepare("VACUUM INTO ?").run(join(dir, "library.sqlite"));
  const copy = new BookDatabase(dir);
  for (const row of copy.sql
    .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND (name LIKE 'vector_%' OR name LIKE 'setting_%')")
    .all())
    copy.sql.exec("DROP TRIGGER " + row.name);
  copy.sql.exec("DROP TABLE setting_fts;DROP TABLE setting_passages;DROP TABLE setting_rules;DROP TABLE setting_preferences;DROP TABLE embeddings;DROP TABLE vector_jobs;PRAGMA user_version=2");
  await copy.close();
  const current = new BookDatabase(dir);
  const path = join(dir, "backups", (await readdir(join(dir, "backups")))[0]);
  const old = new BookDatabase(dir, path);
  try {
    assert.equal(old.sql.prepare("PRAGMA user_version").get()?.user_version, 2);
    for (const table of ["chapters", "passages", "evidence", "fact_versions"])
      assert.deepEqual(
        current.sql.prepare("SELECT * FROM " + table).all(),
        old.sql.prepare("SELECT * FROM " + table).all(),
      );
  } finally {
    await old.close();
    await current.close();
  }
});

test("S5-U09 真实分批构建缺最后一条时不发布，补齐后原子切换并删除旧代", async (t) => {
  const model = new Local();
  const { workspace, p, write, call, books } = await library(t, model);
  for (let i = 0; i < 97; i++) await write("白塔下第" + i + "次聚会");
  const wait = model.pause(),
    pause = model.delay!;
  model.delay = async () => {
    if (model.calls.length === 9) await pause();
  };
  await call("changeVectors", p, "enable");
  await wait.started;
  try {
    const status = await call("getVectorStatus", p);
    assert.equal(status.total, 97);
    assert.equal(status.done, 96);
    assert.equal(status.generation, undefined);
    assert.equal((await workspace.vectors.query(p, "旧约")).mode, "full");
    assert.equal((await call("lookupMemory", p, "白塔", undefined, "hybrid")).mode, "full");
  } finally {
    wait.release();
  }
  await workspace.vectors.idle();
  const old = await call("getVectorStatus", p);
  assert.equal(old.state, "ready");
  assert.equal((await workspace.vectors.query(p, "旧约")).hits.length, 20);
  await call("changeVectors", p, "rebuild");
  await workspace.vectors.idle();
  const next = await call("getVectorStatus", p);
  assert.equal(next.state, "ready");
  assert.notEqual(next.generation, old.generation);
  assert.equal(next.cached, 97);
  assert.equal(books.sql.prepare("SELECT COUNT(*) n FROM embeddings").get()!.n, 97);
});

test("S5-U08/10 预览过程中更换视角，结果按最新权限回退，禁引原句只用获批短叙述", async (t) => {
  const model = new Local();
  const { workspace, p, call, plan, volume, write } = await library(t, model);
  const a = await write("秘密原句");
  const v = await volume("下卷"),
    b = await write("本章", v);
  const first = await plan(b);
  const f = await call("reviewMemory", p, {
    status: "confirmed",
    data: {
      ...example(a, "白塔"),
      kind: "event",
      includeQuote: false,
      public: false,
      learned: [{ who: "雨生", chapter: a.id }],
    },
  });
  await call("changeVectors", p, "enable");
  await workspace.vectors.idle();
  const preview = () => call("buildLocalContextPack", p, v, "旧约", 32000, { targetId: b.id });
  const ok = await preview();
  assert.equal(ok.memory!.trace!.ranked[0].id, f.id);
  assert.match(renderContext(ok), /白塔/);
  assert.doesNotMatch(renderContext(ok), /秘密原句/);
  const wait = model.pause();
  const pending = preview();
  await wait.started;
  try {
    await call("upsertChapterPlan", p, { ...first, pointOfView: "旁观者" }, first.revision);
  } finally {
    wait.release();
  }
  const changed = await pending;
  assert.equal(changed.memory!.trace!.mode, "full");
  assert.doesNotMatch(renderContext(changed), /白塔|秘密原句/);
  const n = model.calls.length;
  await preview();
  assert.equal(model.calls.length, n);
});

test("S5-U10 查询并发限额、超长文本和索引清除不会多发请求", async (t) => {
  const model = new Local();
  const { workspace, p, call, write } = await library(t, model);
  await write("白塔");
  await call("changeVectors", p, "enable");
  await workspace.vectors.idle();
  const wait = model.pause();
  const a = workspace.vectors.query(p, "旧约"),
    b = workspace.vectors.query(p, "旧约");
  await wait.started;
  try {
    assert.match((await workspace.vectors.query(p, "旧约")).reason!, /繁忙/);
    assert.match((await workspace.vectors.query(p, "旧约".repeat(3000))).reason!, /过长/);
    await call("changeVectors", p, "clear");
  } finally {
    wait.release();
  }
  assert.equal((await a).mode, "full");
  assert.equal((await b).mode, "full");
  assert.equal(model.calls.length, 3);
  assert.equal((await call("getVectorStatus", p)).bytes, 0);
});

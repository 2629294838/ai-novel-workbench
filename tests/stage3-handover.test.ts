import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { library } from "./memoryHarness.ts";
import { db } from "../apps/service/sqlite.ts";
import { hashText } from "../src/lib/contentHash.ts";

async function writing(t: TestContext) {
  const { p, v, call, plan, workspace } = await library(t);
  const input = {
    projectId: p,
    volumeId: v,
    targetId: randomUUID(),
    title: "夜班",
    userIdea: "送信",
    content: "沈舟接过邮袋。",
    expectedRevision: 0,
    contextPackText: "",
    removedSectionIds: [],
  };
  const chapter = await call("saveChapter", input);
  const ready = await plan(chapter);
  const finalize = () =>
    call("finalizeChapter", p, chapter.id, { ...chapter, planRevision: ready.revision, review: false });
  const tasks = () => call("listPostAdoptionTasks", p, chapter.id);
  const [task] = await tasks();
  const get = () => call("getChapter", chapter.id);
  return { p, input, chapter, call, task, tasks, workspace, get, finalize };
}

test("定稿、重复定稿及未改动保存保留待执行交接，不重复写版本", async (t) => {
  const { input, chapter, call, task, tasks, get, finalize, p } = await writing(t);
  const result = await finalize();
  const final = result.chapter;
  assert.equal(final.revision, chapter.revision + 1);
  await call("finalizeChapter", p, chapter.id, {
    ...final,
    planRevision: result.plan.revision,
    review: false,
  });
  await call("saveChapter", { ...input, expectedRevision: final.revision });
  assert.deepEqual(await get(), final);
  assert.equal((await call("listVersionsByChapter", chapter.id)).length, 2);
  const remaining = await tasks();
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].id, task.id);
  assert.equal(remaining[0].status, "pending");
  assert.equal(remaining[0].sourceRevision, final.revision);
  assert.deepEqual(await call("listPostAdoptionTasks", randomUUID(), chapter.id), []);
  await assert.rejects(call("saveChapter", { ...input, expectedRevision: chapter.revision }), /正文已更新/);
});

test("章节列表只展示有效交接，返修、归档及跨书查询不能继承旧状态", async (t) => {
  const { call, p, input, chapter } = await writing(t);
  const first = async () => (await call("listChapterRows", p))[0];
  assert.equal((await first()).memory, "missing");
  const withMemory = await call("saveChapter", {
    ...input,
    expectedRevision: chapter.revision,
    memory: { content: "手工交接", sourceHash: chapter.contentHash },
  });
  const row = await first();
  assert.equal(row.memory, "valid");
  assert.ok(!("content" in row));
  assert.deepEqual(await call("listChapterRows", randomUUID()), []);
  const docId = withMemory.memoryDocumentId!;
  const doc = (await call("getDocument", docId))!;
  await call("updateDocument", docId, { status: "archived" }, doc.revision);
  assert.equal((await first()).memory, "stale");
  const resumed = await call("saveChapter", {
    ...input,
    expectedRevision: withMemory.revision,
    memory: { content: "核对后交接", sourceHash: chapter.contentHash },
  });
  assert.equal((await first()).memory, "valid");
  await call("saveChapter", {
    ...input,
    expectedRevision: resumed.revision,
    content: "沈舟把邮袋还了回去。",
  });
  assert.equal((await first()).memory, "stale");
});

test("定稿保留待核对的请求标识，已结束任务不恢复", async (t) => {
  const { task, tasks, workspace, finalize } = await writing(t);
  const old = { ...task, id: randomUUID(), status: "stale" as const };
  const attemptId = randomUUID();
  await workspace.run(() =>
    workspace.books.transact(async () => {
      await db.postAdoptionTasks.add(old);
      await db.postAdoptionTasks.update(task.id, {
        attemptId,
        attempts: 1,
        status: "verify",
        dispatched: true,
      });
    }),
  );
  const { chapter } = await finalize();
  const rows = await tasks();
  assert.deepEqual(
    rows.find((r) => r.id === old.id),
    old,
  );
  assert.deepEqual(
    rows.find((r) => r.id === task.id),
    {
      ...task,
      attemptId,
      attempts: 1,
      status: "verify",
      dispatched: true,
      sourceRevision: chapter.revision,
      updatedAt: chapter.updatedAt,
    },
  );
});

for (const action of ["定稿", "改稿", "手写交接", "改后改回"] as const) {
  test("章后请求已经派发，" + action + "期间的迟到结果只能写入有效来源", { timeout: 8000 }, async (t) => {
    const { p, chapter, task, tasks, call, workspace, input, get, finalize } = await writing(t);
    const config = await workspace.providers.save(randomUUID(), {
      name: "临时测试",
      baseUrl: "http://127.0.0.1:1/v1",
      apiKey: "test-only",
      model: "mock",
      temperature: 0.5,
      maxTokens: 4000,
      contextWindow: 32000,
      supportsStreaming: false,
      storage: "session",
    });
    let sent!: () => void;
    let allow!: () => void;
    const dispatched = new Promise<void>((resolve) => {
      sent = resolve;
    });
    const released = new Promise<void>((resolve) => {
      allow = resolve;
    });
    const upstream = t.mock.method(globalThis, "fetch", async () => {
      sent();
      await released;
      return Response.json({
        choices: [{ message: { content: "来自旧请求的总结" }, finish_reason: "stop" }],
      });
    });
    const result = call("runChapterMemoryTask", config, p, task.id);
    try {
      await Promise.race([dispatched, result.then(() => assert.fail("未发出请求"))]);
      assert.equal((await tasks())[0].dispatched, true);
      await finalize();
      const next = { ...input, expectedRevision: chapter.revision + 1 };
      if (action === "改稿" || action === "改后改回") {
        const edit = await call("saveChapter", { ...next, content: "沈舟没有接过邮袋。" });
        if (action === "改后改回") await call("saveChapter", { ...input, expectedRevision: edit.revision });
      }
      if (action === "手写交接")
        await call("saveChapter", {
          ...next,
          memory: { content: "作者手写", sourceHash: hashText(input.content) },
        });
    } finally {
      allow();
    }
    if (action === "定稿") {
      const doc = await result;
      assert.equal(doc.sourceRefs?.[0].revision, chapter.revision + 1);
      assert.equal(doc.id, (await get())?.memoryDocumentId);
      assert.equal((await tasks())[0].status, "succeeded");
      const data = await call("projectPackage", p);
      assert.equal(data.contextSnapshots[0].sources[0].revision, chapter.revision);
    } else {
      await assert.rejects(result, /任务已过期/);
      assert.equal((await tasks()).find((row) => row.id === task.id)?.status, "stale");
      const current = await get();
      if (action === "手写交接")
        assert.equal((await call("getDocument", current!.memoryDocumentId!))?.content, "作者手写");
      else assert.equal(current?.memoryDocumentId, undefined);
    }
    assert.equal(upstream.mock.callCount(), 1);
  });
}

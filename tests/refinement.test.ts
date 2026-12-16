import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { library } from "./memoryHarness.ts";
import {
  anchorFor,
  applyEdits,
  editModes,
  selectedRange,
  type Manuscript,
  type Point,
  type RefTarget,
} from "../src/features/production/refinement.ts";
import type { RefinementRequest } from "../src/features/production/refinementCommands.ts";
import { renderContext } from "../src/features/production/contextPreflight.ts";

const sentence = "雨停了。";
const body = sentence + "\r\n她提起灯。🪷\r\n" + sentence + "\r\n渡船靠岸。";
function span(text: string, quote: string, first = false) {
  const start = first ? text.indexOf(quote) : text.lastIndexOf(quote);
  assert.ok(start >= 0);
  return { start, end: start + quote.length, quote };
}
const request = (quote = sentence, text = body): RefinementRequest => ({
  type: "selection",
  mode: "润色",
  range: span(text, quote),
  instruction: "",
});
const ref = (runId: string, id = "P1", revision = 0) => ({ runId, id, revision });
function edit(quote: string, replacement: string, mode: Point["mode"] = "替换") {
  return {
    runId: "run",
    point: { id: "P1", mode, instruction: "", anchor: anchorFor(body, span(body, quote)) },
    replacement,
  };
}
test("B01 以 UTF-16 选择第二处同句，CRLF、字素及组合音标保持完整", () => {
  const normalized = body.replaceAll("\r\n", "\n");
  const dom = span(normalized, sentence);
  const r = selectedRange(body, dom.start, dom.end);
  assert.deepEqual(r, span(body, sentence));
  assert.equal(anchorFor(body, r).paragraph, 3);
  assert.equal(
    applyEdits(body, [edit(sentence, "檐角还在滴水。")]).output,
    sentence + "\r\n她提起灯。🪷\r\n檐角还在滴水。\r\n渡船靠岸。",
  );
  for (const glyph of ["🪷", "👩🏽‍💻", "e\u0301", "🇨🇳", "👨‍👩‍👦"]) {
    assert.equal(anchorFor(glyph, span(glyph, glyph)).quote, glyph);
    for (let i = 1; i < glyph.length; i++)
      assert.throws(() => anchorFor(glyph, { start: 0, end: i, quote: glyph.slice(0, i) }), /切开/);
  }
  for (const [start, end] of [
    [1, 0],
    [-2, 1],
    [2, 2],
    [0, body.length + 1],
    [0, 2.1],
  ])
    assert.throws(() => anchorFor(body, { start, end, quote: body.slice(start, end) }));
  assert.throws(() => anchorFor(body, { ...r, quote: "风停了。" }));
});
test("B02 全部模式保留非选区，插写禁止重复下一动作，重叠与无效替换整体拒绝", () => {
  for (const mode of editModes) {
    const item = edit(sentence, "灯影一晃。", mode);
    const next = applyEdits(body, [item]);
    assert.equal(
      next.output,
      body.slice(0, mode === "插写" ? item.point.anchor.end : item.point.anchor.start) +
        "灯影一晃。\r\n渡船靠岸。",
    );
  }
  for (const bad of ["", "\udc00", " ", sentence]) assert.throws(() => applyEdits(body, [edit(sentence, bad)]));
  assert.throws(() => applyEdits(body, [edit(sentence, "渡船靠岸。", "插写")]), /后文/);
  assert.throws(() => applyEdits(body, [edit(sentence, "a"), edit("停了", "b")]), /重叠/);
  const moved = edit(sentence, "c");
  moved.point.anchor.right = "无";
  assert.throws(() => applyEdits(body, [moved]), /移动/);
});
async function fixture(t: TestContext, text = body) {
  const data = await library(t);
  const { call, p, workspace, write } = data;
  const ch = await write(text);
  const providers = workspace.providers;
  const save = (model: string) =>
    providers.save(crypto.randomUUID(), {
      model,
      name: model,
      baseUrl: "http://127.0.0.1:1/v1",
      apiKey: "mock",
      storage: "session",
      temperature: 0.3,
      maxTokens: 6000,
      contextWindow: 32000,
      supportsStreaming: false,
    });
  const writer = await save("writer"),
    polish = await save("polish"),
    reviewer = await save("reviewer");
  const route = await providers.savePlan(crypto.randomUUID(), {
    name: "分工",
    expectedVersion: 0,
    defaultId: writer.id,
    overrides: { chapter_review: reviewer.id, chapter_refine: polish.id },
  });
  await providers.select("plan", route.id, providers.library().revision);
  const calls: { model: string; messages: { content: string }[] }[] = [];
  const response = { bad: false };
  t.mock.method(globalThis, "fetch", async (_: unknown, init: RequestInit) => {
    const req = JSON.parse(String(init.body));
    calls.push(req);
    const sys = req.messages[0].content;
    let content = body;
    if (req.model !== "writer") {
      const { points, goals } = JSON.parse(req.messages[1].content);
      content = JSON.stringify(
        !points
          ? {
              covered: [1],
              items: goals.map(({ id }: { id: string }) => ({
                id,
                verdict: "证据不足",
                paragraph: 1,
                quote: sentence,
                time: "本章",
                subject: "雨生",
                reason: "推测寄信人是SECRET_REVIEW",
              })),
              style: [],
            }
          : sys.includes("复查编辑")
            ? {
                checks: points.map(({ id }: { id: string }) => ({ id, verdict: "已解决", reason: "衔接合理" })),
                additional: [
                  { quote: points[0].selection, reason: "可以更简练" },
                  { quote: "没有这句话", reason: "无效" },
                ],
              }
            : {
                suggestions: points.map(({ id }: { id: string }) => ({
                  id,
                  text: id === "P1" ? "天晴。" : "岸边的木桩动了。",
                  reason: "减少重复",
                })),
              },
      );
    }
    if (response.bad) content = '{"suggestions":[{"id":"P9","text":"X","reason":"编号错误"}]}';
    return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
  });
  const target = { projectId: p, targetId: ch.id };
  const desk = (input: RefTarget = target) => call("getRefinementDesk", input);
  const base = (await desk()).base;
  async function submit(req: RefinementRequest, source: Manuscript = base) {
    const info = await call("previewRefinement", source, req);
    const runId = await call("prepareRefinement", source, req, info.token);
    for (let i = 0; i < 150; i++) {
      const row = (await desk({ ...target, candidateId: source.candidateId })).tasks.find(
        (r) => r.run.id === runId,
      );
      if (row && row.run.status !== "running") {
        assert.equal(row.run.status, "succeeded", row.run.errorMessage);
        assert.equal(calls.at(-1)!.messages[1].content, info.content);
        assert.equal(calls.at(-1)!.messages[0].content, info.system);
        assert.equal(calls.at(-1)!.model, info.model);
        return row;
      }
      await sleep(10);
    }
    throw Error("精修未完成");
  }
  return { ...data, ch, base, desk, submit, calls, response, target, writer };
}
test("B03 批注暂存、启停、重定位、版本竞争和删除，不改章节与阅读稿", async (t) => {
  const { call, base, p, ch, desk } = await fixture(t);
  const [note] = await call("changeRefinementNote", base, {
    action: "create",
    range: span(body, sentence),
    text: "批注一",
    draft: true,
  });
  const change = {
    action: "update" as const,
    id: note.id,
    revision: 1,
    text: "缩短",
    enabled: false,
    draft: false,
  };
  const input = (revision: number) =>
    call("previewRefinement", base, { type: "notes", notes: [{ id: note.id, revision }] });
  await assert.rejects(input(1), /批注/);
  await call("changeRefinementNote", base, change);
  await assert.rejects(input(2), /停用/);
  await assert.rejects(call("changeRefinementNote", base, change), /变化/);
  await call("changeRefinementNote", base, {
    ...change,
    enabled: true,
    revision: 2,
    range: span(body, sentence, true),
  });
  assert.equal((await desk()).notes[0].anchor.start, 0);
  assert.match((await input(3)).content, /缩短/);
  const chapter = await call("getChapter", ch.id);
  assert.equal(chapter?.revision, ch.revision);
  assert.equal(chapter?.wordCount, ch.wordCount);
  const reading = await call("manuscriptData", p);
  assert.equal(reading.chapters[0].content, body);
  assert.doesNotMatch(JSON.stringify(reading), /缩短|批注一/);
  await call("changeRefinementNote", base, { action: "delete", id: note.id, revision: 3 });
  assert.deepEqual((await desk()).notes, []);
  await assert.rejects(input(3));
});
test("B03 保存建议与单处重做，拒绝可恢复，错误编号不采纳，移除保留原始记录", async (t) => {
  const { call, submit, desk, base, response, calls } = await fixture(t);
  const { run } = await submit(request());
  const decide = (revision: number, rejected = false) =>
    call("changeRefinement", base, {
      action: "decision",
      reference: ref(run.id, "P1", revision),
      selected: !rejected,
      rejected,
      edited: "天色亮了。",
    });
  await decide(0, true);
  await assert.rejects(decide(0), /变化/);
  await decide(1);
  assert.equal((await desk()).tasks[0].run.decisions?.P1.edited, "天色亮了。");
  const redo = { type: "redo" as const, reference: ref(run.id, "P1", 2) };
  response.bad = true;
  assert.match((await submit(redo)).outcome!.error!, /编号/);
  assert.equal((await desk()).tasks.find((t) => t.run.id === run.id)!.run.decisions?.P1.rejected, false);
  response.bad = false;
  await submit(redo);
  const tasks = (await desk()).tasks;
  assert.equal(tasks.find((t) => t.run.id === run.id)!.run.decisions?.P1.rejected, true);
  await call("changeRefinement", base, { action: "dismiss", runs: tasks.map((t) => t.run.id) });
  assert.equal((await desk()).tasks.length, 0);
  assert.equal(calls.length, 3);
  assert.ok((await call("projectPackage", base.projectId)).productionRuns?.find((r) => r.id === run.id));
});
test("B04 双窗口任一建议或基线过期、跨书、重叠与中途写入失败均不产生部分副本", async (t) => {
  const { base, p, v, ch, call, submit, write, books, desk } = await fixture(t);
  const one = await submit(request()),
    two = await submit(request("渡船靠岸。")),
    overlap = await submit(request("停了"));
  const refs = [ref(one.run.id), ref(two.run.id)];
  const apply = (references = refs) => call("changeRefinement", base, { action: "apply", references });
  await assert.rejects(apply([refs[0], ref(overlap.run.id)]), /重叠/);
  await assert.rejects(call("getRefinementDesk", { projectId: "other", targetId: ch.id }), /归属/);
  await call("changeRefinement", base, {
    action: "decision",
    reference: refs[1],
    edited: "靠岸。",
    selected: true,
  });
  await assert.rejects(apply(), /变化/);
  refs[1].revision++;
  books.sql.exec(
    "CREATE TEMP TRIGGER fail_last BEFORE UPDATE ON candidates BEGIN SELECT RAISE(ABORT,'abort changes'); END",
  );
  await assert.rejects(apply(), /abort changes/);
  books.sql.exec("DROP TRIGGER fail_last");
  assert.equal((await desk()).tasks.find((r) => r.run.id === one.run.id)?.run.decisions, undefined);
  assert.ok(!(await call("getLatestPendingCandidate", p, ch.id)));
  const info = await call("previewRefinement", base, request());
  await write(body + "后记", v, ch);
  await assert.rejects(apply(), /版本/);
  await assert.rejects(call("prepareRefinement", base, request(), info.token), /版本/);
  assert.ok((await desk()).tasks.every((t) => t.stale));
  assert.equal((await call("projectPackage", p)).adoptionReceipts?.length, 0);
});
test("B04 B05 手写稿两处变长与缩短、定向复查、整组撤销，重新精修后独立采纳与恢复", async (t) => {
  const { ch, p, write, call, base, submit, desk, calls, target } = await fixture(t);
  const later = await write("第二章。");
  const one = await call("changeRefinementNote", base, {
    action: "create",
    range: span(body, sentence),
    text: "删掉雨声",
    draft: false,
  });
  const notes = await call("changeRefinementNote", base, {
    action: "create",
    range: span(body, "渡船靠岸。"),
    text: "加上木桩",
    draft: false,
  });
  assert.equal(one.length, 1);
  const task = await submit({ type: "notes", notes: notes.map(({ id, revision }) => ({ id, revision })) });
  assert.equal(calls[0].model, "polish");
  const apply = async () =>
    call("changeRefinement", base, { action: "apply", references: [ref(task.run.id, "P2"), ref(task.run.id)] });
  const c = await apply();
  assert.ok(c);
  assert.equal(c.content, body);
  assert.equal(c.edit?.content, sentence + "\r\n她提起灯。🪷\r\n天晴。\r\n岸边的木桩动了。");
  const d = await desk({ ...target, candidateId: c.id });
  assert.equal(d.warning, "");
  assert.equal(d.applied?.length, 2);
  assert.equal(d.applied![1].after.start, c.edit?.content.indexOf("岸边"));
  const checked = await submit({ type: "recheck", ids: ["1"] }, d.base);
  assert.equal(calls[1].model, "reviewer");
  assert.equal(JSON.parse(calls[1].messages[1].content).points.length, 1);
  assert.ok(!calls[1].messages[1].content.includes("删掉雨声"));
  assert.equal(checked.outcome?.checks?.[0].verdict, "已解决");
  assert.equal(checked.outcome?.additional?.length, 1);
  assert.equal((await call("getChapter", ch.id))?.content, body);
  assert.equal(await call("changeRefinement", d.base, { action: "undo" }), null);
  assert.ok(!(await call("getLatestPendingCandidate", p, ch.id)));
  const next = await submit(request());
  const candidate = await call("changeRefinement", base, { action: "apply", references: [ref(next.run.id)] });
  assert.ok(candidate);
  const adopted = await call("adoptChapterCandidate", p, candidate.id, 1);
  assert.equal(adopted.chapter.revision, ch.revision + 1);
  assert.equal(adopted.chapter.content, candidate.edit?.content);
  assert.equal((await call("adoptChapterCandidate", p, candidate.id, 1)).receipt.id, adopted.receipt.id);
  assert.equal((await call("getChapter", later.id))?.reviewStatus, "needs_review");
  assert.equal(calls.length, 3);
  const versions = await call("listVersionsByChapter", ch.id);
  const old = versions.filter((v) => v.reason === "pre_adoption");
  assert.equal(old.length, 1);
  const restored = await call("restoreVersion", p, ch.id, old[0].id, adopted.chapter.revision);
  assert.equal(restored.content, body);
  assert.equal(restored.revision, ch.revision + 2);
  assert.ok((await call("listVersionsByChapter", ch.id)).some((v) => v.content === adopted.chapter.content));
});

test("B02 B03 审稿项合并、忽略后拒绝、切开保密词仍无泄露，既不发送推理也不发送秘密答案", async (t) => {
  const text = sentence + "寄信人是HIDDEN_KEY。";
  const { ch, plan, target, call, base, submit, calls } = await fixture(t, text);
  await plan(ch, "雨生", "HIDDEN_KEY");
  const r = await call("getChapterReviews", target);
  const runId = await call("prepareChapterReview", target, r.preview!.token);
  for (let i = 0; i < 100; i++) {
    const row = (await call("getChapterReviews", target)).reports[0];
    if (row?.result) break;
    await sleep(10);
  }
  const report = (await call("getChapterReviews", target)).reports[0];
  assert.ok(report.result, report.error);
  const rows = report.result.findings.filter((f) => f.quote === sentence);
  assert.ok(rows.length >= 2);
  const req = { type: "review" as const, runId, ids: rows.slice(0, 2).map((f) => f.id) };
  const result = await submit(req);
  assert.equal(result.task.points.length, 1);
  const forbidden = report.result.findings.find((f) => f.kind === "禁写")!;
  assert.ok(forbidden);
  await submit({ type: "review", runId, ids: [forbidden.id] });
  await submit(request("DEN_K", text));
  for (const call of calls.slice(1)) {
    const data = call.messages[1].content;
    assert.doesNotMatch(data, /SECRET_REVIEW|HIDDEN|DEN_K|HID|EY/);
    assert.match(data, /〔保密〕/);
  }
  await call("changeChapterReview", target, runId, { action: "ignored", id: req.ids[1] });
  await assert.rejects(
    call("changeRefinement", base, { action: "apply", references: [ref(result.run.id)] }),
    /忽略/,
  );
  await assert.rejects(call("previewRefinement", base, req), /忽略/);
  const desk = await call("getRefinementDesk", target);
  assert.deepEqual(desk.tasks.find((task) => task.run.id === result.run.id)?.inactive, ["P1"]);
});
test("B04 生成候选先手改、再精修、撤销恢复到手改版，禁止覆盖撤销后的新文字", async (t) => {
  const { call, p, v, target, ch, desk, plan, submit } = await fixture(t);
  await plan(ch);
  const pack = await call("buildLocalContextPack", p, v, "渡河", 32000, {
    targetId: ch.id,
    reservedOutputTokens: 6500,
  });
  await call("prepareChapter", {
    ...target,
    volumeId: v,
    chapterId: ch.id,
    title: ch.title,
    userIdea: "渡河",
    contextPackId: pack.id,
    contextPackText: renderContext(pack),
    config: {} as never,
  });
  for (let i = 0; i < 100 && !(await call("getLatestPendingCandidate", p, ch.id)); i++) await sleep(10);
  const candidate = await call("getLatestPendingCandidate", p, ch.id);
  assert.ok(candidate);
  const input = { ...target, candidateId: candidate.id };
  const manual = body + "她没有回头。";
  await call("saveCandidateEdit", p, candidate.id, manual, { sessionId: "manual", revision: 0, sequence: 1 });
  const d = await desk(input);
  assert.equal(d.warning, "");
  const result = await submit(request(sentence, manual), d.base);
  await call("changeRefinement", d.base, { action: "apply", references: [ref(result.run.id)] });
  const after = (await desk(input)).base;
  const restored = await call("changeRefinement", after, { action: "undo" });
  assert.equal(restored?.edit?.content, manual);
  assert.equal(restored?.content, body);
  assert.equal(restored?.edit?.revision, after.revision + 1);
  await assert.rejects(call("changeRefinement", after, { action: "undo" }));
  const fresh = (await desk(input)).base;
  const change = await submit(request(sentence, manual), fresh);
  const revised = await call("changeRefinement", fresh, { action: "apply", references: [ref(change.run.id)] });
  const stamped = (await desk(input)).base;
  await call("saveCandidateEdit", p, candidate.id, revised!.edit!.content + "后记", {
    sessionId: "author",
    revision: stamped.revision,
    sequence: 1,
  });
  await assert.rejects(call("changeRefinement", stamped, { action: "undo" }), /已变化/);
  await assert.rejects(call("adoptChapterCandidate", p, candidate.id, stamped.revision), /编辑版本/);
  const adopted = await call("adoptChapterCandidate", p, candidate.id, stamped.revision + 1);
  assert.ok(adopted.chapter.content.endsWith("后记"));
});
test("B04 项目包保留批注、改稿与旧意见，导入后不能凭旧证据写入", async (t) => {
  const { call, ch, p, base, submit, desk, target } = await fixture(t);
  await call("changeRefinementNote", base, {
    action: "create",
    range: span(body, sentence),
    draft: false,
    text: "换个说法",
  });
  const change = await submit(request());
  const c = await call("changeRefinement", base, { action: "apply", references: [ref(change.run.id)] });
  const copy = await call("importPackage", await call("projectPackage", p));
  const book = await call("projectPackage", copy);
  const imported = { projectId: copy, targetId: book.chapters[0].id };
  const original = await desk(imported);
  assert.equal(original.notes[0].base.projectId, copy);
  assert.equal(original.tasks[0].stale, true);
  assert.equal(original.tasks[0].task.imported, true);
  const pending = await call("getLatestPendingCandidate", copy, imported.targetId);
  assert.equal(pending?.edit?.content, c?.edit?.content);
  await assert.rejects(call("adoptChapterCandidate", copy, pending!.id, 1));
  assert.equal((await call("getChapter", ch.id))?.content, body);
  assert.equal((await desk({ ...target, candidateId: c!.id })).warning, "");
});
test("B04 预览后变更模型不发请求，应用后取材改变禁止正式采纳", async (t) => {
  const { plan, workspace, ch, call, base, p, submit, calls, writer } = await fixture(t);
  const saved = await plan(ch);
  const preview = await call("previewRefinement", base, request());
  const providers = workspace.providers;
  await providers.select("single", writer.id, providers.library().revision);
  await assert.rejects(call("prepareRefinement", base, request(), preview.token), /重新预览/);
  assert.equal(calls.length, 0);
  const route = await providers.savePlan(crypto.randomUUID(), {
    name: "精修",
    expectedVersion: 0,
    defaultId: writer.id,
    overrides: {},
  });
  await providers.select("plan", route.id, providers.library().revision);
  assert.equal((await call("previewRefinement", base, request())).model, "writer");
  await providers.savePlan(route.id, {
    name: "新分工",
    expectedVersion: 1,
    defaultId: writer.id,
    overrides: { chapter_refine: providers.library().profiles.find((m) => m.model === "polish")!.id },
  });
  const run = await submit(request());
  const c = await call("changeRefinement", base, { action: "apply", references: [ref(run.run.id)] });
  await call("upsertChapterPlan", p, { ...saved, conflict: "船太窄" }, saved.revision);
  await assert.rejects(call("adoptChapterCandidate", p, c!.id, 1));
  assert.equal((await call("getChapter", ch.id))?.content, body);
});

test("B04 采纳前重验已采用建议与原批注，编辑过期不写正式稿，允许整组撤销", async (t) => {
  const { call, base, ch, target, p, submit, desk } = await fixture(t);
  const [note] = await call("changeRefinementNote", base, {
    action: "create",
    range: span(body, sentence),
    text: "删掉重复",
    draft: false,
  });
  const result = await submit({ type: "notes", notes: [{ id: note.id, revision: 1 }] });
  const candidate = await call("changeRefinement", base, { action: "apply", references: [ref(result.run.id)] });
  const c = { ...target, candidateId: candidate!.id };
  await call("changeRefinementNote", base, {
    action: "update",
    id: note.id,
    revision: 1,
    enabled: true,
    draft: false,
    text: "调整语气",
  });
  const data = await desk(c);
  assert.match(data.warning, /批注/);
  await assert.rejects(call("previewRefinement", data.base, { type: "recheck", ids: ["0"] }), /批注/);
  assert.equal(await call("changeRefinement", data.base, { action: "undo" }), null);
  assert.equal((await call("getChapter", ch.id))?.content, body);
  assert.deepEqual((await desk()).tasks[0].inactive, ["P1"]);
  assert.equal((await call("projectPackage", p)).adoptionReceipts?.length, 0);
});
test("B04 候选编辑副本与已应用结果的指纹不符，采纳失败，不生成回执", async (t) => {
  const { call, base, ch, p, submit, books } = await fixture(t);
  const result = await submit(request());
  const candidate = await call("changeRefinement", base, { action: "apply", references: [ref(result.run.id)] });
  books.sql
    .prepare("UPDATE candidates SET payload=json_set(payload,'$.edit.content','异常副本') WHERE id=?")
    .run(candidate!.id);
  await assert.rejects(call("adoptChapterCandidate", p, candidate!.id, 1));
  assert.equal((await call("getChapter", ch.id))?.content, body);
  assert.equal((await call("projectPackage", p)).adoptionReceipts?.length, 0);
});

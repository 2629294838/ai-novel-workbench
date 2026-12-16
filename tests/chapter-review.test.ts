import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { library, example } from "./memoryHarness.ts";
import { writingBudget, writingMode } from "../src/domain/chapterWriting.ts";
import {
  readReview,
  splitManuscript,
  reviewMessages,
  type ReviewBasis,
} from "../src/features/production/reviewEvidence.ts";
import { renderContext } from "../src/features/production/contextPreflight.ts";
import { redact } from "../src/features/memory/context.ts";
import { hashText } from "../src/lib/contentHash.ts";

const goal = "将原信交给阿梨";
const delivery = "沈舟将原信交给阿梨。";
function evidence(text = delivery): ReviewBasis {
  return {
    targetId: "chapter",
    revision: 1,
    hash: hashText(text),
    planRevision: 1,
    planId: "plan",
    planHash: "p",
    order: 1,
    pov: "沈舟",
    knowledgeRevision: 1,
    orderRevision: 1,
    visibility: "v",
    material: "s",
    goals: [{ id: "M1", kind: "必发生", text: goal }],
    paragraphs: splitManuscript(text, (s) => s),
    forbidden: [],
    background: [],
    words: 1500,
  };
}
function item(quote = delivery, verdict = "完成", id = "M1") {
  return { id, verdict, paragraph: 1, quote, subject: "沈舟", time: "本章", reason: "动作和后果" };
}
const output = (items: unknown[], covered = [1], style: unknown[] = []) =>
  JSON.stringify({ covered, items, style });

test("A01 预留量不超过模型限制，首章与跨卷按全书章序区分", () => {
  assert.equal(writingBudget().words, 3000);
  assert.equal(writingBudget(1500).output, 3512);
  assert.equal(writingBudget(1500, 1000).output, 1000);
  assert.equal(writingBudget(1500, 1000).limited, true);
  assert.equal(writingMode(false, 1), "opening");
  assert.equal(writingMode(false, 2), "continuation");
  assert.equal(writingMode(true, 1), "revision");
});

test("A01 SQLite 旧计划、三个字段的修订指纹、项目包、非法字数和过期取材", async (t) => {
  const { call, write, plan, p, v } = await library(t);
  const ch = await write(delivery);
  let current = await plan(ch);
  const pack = await call("buildLocalContextPack", p, v, "投信", 32000, { targetId: ch.id });
  for (const patch of [{ startState: "沈舟持原信" }, { endState: "阿梨持信" }, { expectedWordCount: 1500 }]) {
    const next = await call("upsertChapterPlan", p, { ...current, ...patch }, current.revision);
    assert.notEqual(next.contentHash, current.contentHash);
    assert.equal(next.revision, current.revision + 1);
    current = next;
  }
  const input = {
    projectId: p,
    chapterId: ch.id,
    targetId: ch.id,
    title: ch.title,
    volumeId: v,
    userIdea: "投信",
    contextPackText: renderContext(pack),
    contextPackId: pack.id,
  };
  await assert.rejects(call("preflightChapter", input));
  for (const expectedWordCount of [0, -2, 1.5, Infinity]) {
    await assert.rejects(call("upsertChapterPlan", p, { ...current, expectedWordCount }), /目标字数/);
  }
  const backup = await call("projectPackage", p);
  const imported = await call("importPackage", structuredClone(backup));
  const copy = (await call("projectPackage", imported)).chapterPlans[0];
  assert.equal(copy.startState, "沈舟持原信");
  assert.equal(copy.endState, "阿梨持信");
  assert.equal(copy.expectedWordCount, 1500);
  backup.chapterPlans[0].expectedWordCount = 0;
  await assert.rejects(call("importPackage", structuredClone(backup)), /字段无效/);
  delete backup.chapterPlans[0].expectedWordCount;
  delete backup.chapterPlans[0].startState;
  delete backup.chapterPlans[0].endState;
  const old = await call("importPackage", backup);
  assert.equal((await call("projectPackage", old)).chapterPlans[0].expectedWordCount, 3000);
});

for (const [text, answer, expected] of [
  [delivery, "完成", "完成"],
  ["沈舟说：“天亮就把原信交给阿梨。”", "完成", "证据不足"],
  ["沈舟把原信交给阿青。", "完成", "证据不足"],
  ["沈舟把原信交给阿青。", "明确未完成", "明确未完成"],
  ["沈舟拒绝把原信交给阿梨。", "明确未完成", "明确未完成"],
  ["沈舟决定推迟，把原信压回书里。", "明确未完成", "明确未完成"],
  ["沈舟仰望星空。", "证据不足", "证据不足"],
])
  test("A03 交信核对 · " + text + " → " + answer, () => {
    const parsed = readReview(evidence(text), output([item(text, answer)]));
    assert.equal(parsed.findings[0].verdict, expected);
  });

test("A04 主体、时点、逐字引文、覆盖与重复片段的校验", () => {
  for (const patch of [
    { quote: "伪造" },
    { time: "非本章" },
    { subject: "阿青" },
    { paragraph: 2 },
    { subject: "" },
  ]) {
    assert.equal(readReview(evidence(), output([{ ...item(), ...patch }])).findings[0].verdict, "证据不足");
  }
  const repeated = readReview(evidence(delivery.repeat(2)), output([item()]));
  assert.equal(repeated.findings[0].start, undefined);
  const excerpt = readReview(evidence(delivery + "\n第二段"), output([item()]));
  assert.equal(excerpt.full, false);
  assert.equal(excerpt.findings[0].verdict, "证据不足");
  assert.equal(
    readReview(evidence(), output([item()], [1], [{ quote: "伪造", paragraph: 1, reason: "误报" }])).findings
      .length,
    1,
  );
});
test("A04 缺项、重号、错号、越界和模型输出格式错误均拒绝", () => {
  for (const raw of [
    output([]),
    output([item(), item()]),
    output([{ ...item(), id: "M2" }]),
    output([item()], [0]),
    output([item()], [1, 1]),
    output([item()], [2]),
    output([item(delivery, "推进")]),
    "无效输出",
  ]) {
    assert.throws(() => readReview(evidence(), raw));
  }
});
test("A04 原句 UTF-16 定位、伏笔与文风分列，禁写项只比对真实原句", () => {
  const text = "🌙夜已深。\r\n\n" + delivery;
  const basis = evidence(text);
  basis.goals.push({ id: "T1", text: "投信", kind: "伏笔" });
  basis.forbidden = ["SECRET", "夜已深"];
  assert.doesNotMatch(JSON.stringify(reviewMessages(basis)), /SECRET/);
  const parsed = readReview(
    basis,
    output(
      [
        { ...item(), paragraph: 2 },
        { ...item(delivery, "回收提议", "T1"), paragraph: 2 },
      ],
      [1, 2],
      [{ paragraph: 1, quote: "🌙夜已深。", reason: "意象" }],
    ),
  );
  const first = parsed.findings[0];
  assert.equal(text.slice(first.start, first.end), delivery);
  assert.deepEqual(
    parsed.findings.map((f) => f.kind),
    ["必发生", "伏笔", "禁写", "文风"],
  );
  assert.equal(parsed.findings[2].quote, "夜已深");
});

async function fixture(t: TestContext) {
  const data = await library(t);
  const { workspace, call, p, write, plan } = data;
  const providers = workspace.providers;
  const save = (model: string) =>
    providers.save(crypto.randomUUID(), {
      model,
      name: model,
      baseUrl: "http://127.0.0.1:1/v1",
      apiKey: "mock",
      storage: "session",
      temperature: 0.2,
      maxTokens: 10000,
      contextWindow: 32000,
      supportsStreaming: false,
    });
  const writer = await save("writer"),
    reviewer = await save("reviewer");
  const route = await providers.savePlan(crypto.randomUUID(), {
    name: "旧方案",
    expectedVersion: 0,
    defaultId: writer.id,
    overrides: {},
  });
  await providers.select("plan", route.id, providers.library().revision);
  assert.equal(providers.resolve("chapter_review")!.model, "writer");
  await providers.savePlan(route.id, {
    name: "审稿",
    expectedVersion: 1,
    defaultId: writer.id,
    overrides: { chapter_review: reviewer.id },
  });
  const calls: { model: string; max_tokens: number; messages: { content: string }[] }[] = [];
  t.mock.method(globalThis, "fetch", async (_: unknown, init: RequestInit) => {
    const req = JSON.parse(String(init.body));
    calls.push(req);
    const content =
      req.model === "writer"
        ? delivery
        : output(
            JSON.parse(req.messages[1].content).goals.map((g: { id: string }) => item(delivery, "完成", g.id)),
          );
    return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
  });
  const ch = await write(delivery);
  const base = await plan(ch);
  const saved = await call("upsertChapterPlan", p, {
    ...base,
    expectedWordCount: 1500,
    startState: "沈舟持原信",
    endState: "阿梨收到信",
    mustHappen: [goal],
  });
  const target = { projectId: p, targetId: ch.id };
  const submit = async (input = target) => {
    const desk = await call("getChapterReviews", input);
    assert.ok(desk.preview, desk.warning);
    const run = await call("prepareChapterReview", input, desk.preview.token);
    for (let i = 0; i < 100; i++) {
      const result = (await call("getChapterReviews", input)).reports.find((r) => r.run.id === run);
      if (result && result.run.status !== "running") {
        assert.equal(result.run.status, "succeeded", result.error);
        assert.ok(result.result, result.error);
        return result;
      }
      await sleep(10);
    }
    throw new Error("审稿超时");
  };
  return { ...data, target, submit, ch, saved, calls };
}
test("A02 实际回改消息和预算取持久计划，候选编辑使原报告失效", async (t) => {
  const { call, p, v, target, ch, calls, submit } = await fixture(t);
  const pack = await call("buildLocalContextPack", p, v, "送信", 32000, {
    targetId: ch.id,
    reservedOutputTokens: 3512,
  });
  await call("prepareChapter", {
    ...target,
    volumeId: v,
    chapterId: ch.id,
    title: ch.title,
    userIdea: "送信",
    contextPackId: pack.id,
    contextPackText: renderContext(pack),
    expectedWordCount: 9999,
    config: {} as never,
  });
  for (let i = 0; i < 100 && !(await call("getLatestPendingCandidate", p, ch.id)); i++) await sleep(10);
  const candidate = await call("getLatestPendingCandidate", p, ch.id);
  assert.ok(candidate);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].max_tokens, 3512);
  assert.match(calls[0].messages[0].content, /回改已有章节/);
  assert.match(calls[0].messages[1].content, /目标字数：1500/);
  assert.match(calls[0].messages[1].content, /沈舟持原信/);
  const input = { ...target, candidateId: candidate.id };
  await call("saveCandidateEdit", p, candidate.id, delivery + "\n雨停了。", {
    sessionId: "a",
    revision: 0,
    sequence: 1,
  });
  const result = await submit(input);
  assert.equal(result.revision, 1);
  assert.equal(result.stale, false);
  assert.match(calls[1].messages[1].content, /雨停了/);
  await call("saveCandidateEdit", p, candidate.id, delivery, { sessionId: "a", revision: 1, sequence: 2 });
  assert.equal((await call("getChapterReviews", input)).reports[0].stale, true);
  assert.equal((await call("getChapter", ch.id))!.revision, ch.revision);
  assert.equal(calls.length, 2);
});
test("A05 主动发起、独立预设、读写隔离、标记恢复、过期只读、删除和导入隔离", async (t) => {
  const { call, target, ch, p, calls, submit, saved } = await fixture(t);
  const before = await call("getChapterReviews", target);
  assert.equal(calls.length, 0);
  const result = await submit();
  assert.equal(calls[0].model, "reviewer");
  assert.equal(result.stale, false);
  const run = result.run.id;
  for (const action of ["ignored", "intentional", "restore"] as const) {
    await call("changeChapterReview", target, run, { id: "M1", action });
    const row = (await call("getChapterReviews", target)).reports[0];
    assert.equal(row.run.reviewMarks?.M1, action === "restore" ? undefined : action);
  }
  await assert.rejects(call("changeChapterReview", { ...target, projectId: "other" }, run, { action: "delete" }));
  const backup = await call("projectPackage", p);
  assert.equal(backup.candidates.length, 0);
  const stored = backup.runArtifacts.find((a) => a.runId === run)?.chapterReview?.result?.findings[0];
  assert.equal(stored?.start, 0);
  assert.equal(stored?.end, delivery.length);
  assert.equal(backup.chapters[0].content, delivery);
  assert.equal(backup.chapters[0].revision, ch.revision);
  const other = await call("importPackage", backup);
  const copy = (await call("projectPackage", other)).chapters[0];
  assert.equal((await call("getChapterReviews", { projectId: other, targetId: copy.id })).reports[0].stale, true);
  await call("upsertChapterPlan", p, { ...saved, endState: "退信" });
  assert.equal((await call("getChapterReviews", target)).reports[0].stale, true);
  await assert.rejects(call("prepareChapterReview", target, before.preview!.token), /变化/);
  await assert.rejects(call("changeChapterReview", target, run, { action: "ignored", id: "M1" }), /依据/);
  await call("changeChapterReview", target, run, { action: "delete" });
  assert.equal((await call("getChapterReviews", target)).reports.length, 0);
  assert.equal(calls.length, 1);
});
test("A05 缺计划阻断，未来知识无外发，记忆和正文更新使报告只读", async (t) => {
  const { call, p, v, target, ch, calls, submit, write } = await fixture(t);
  const next = await write("尚未发生的暗号");
  await call("reviewMemory", p, {
    status: "confirmed",
    data: { ...example(next, "尚未发生的暗号"), pinned: true },
  });
  assert.equal((await call("getChapterReviews", { projectId: p, targetId: next.id })).preview, undefined);
  await submit();
  assert.doesNotMatch(JSON.stringify(calls), /尚未发生的暗号/);
  await call("reviewMemory", p, { status: "confirmed", data: { ...example(next, "第二条"), kind: "event" } });
  assert.equal((await call("getChapterReviews", target)).reports[0].stale, true);
  await submit();
  await write("返修", v, ch);
  assert.ok((await call("getChapterReviews", target)).reports.every((r) => r.stale));
});

test("A04 明确禁写只做本机匹配，遮蔽后不声称完整覆盖", async (t) => {
  const { call, p, plan, write } = await library(t);
  const text = "沈舟见到了沈家家主。";
  const ch = await write(text);
  const current = await plan(ch);
  const update = await call("upsertChapterPlan", p, {
    ...current,
    forbiddenReveals: ["禁止提前揭示沈家家主", "未出现的身份"],
  });
  const basis = evidence(text);
  basis.forbidden = update.forbiddenReveals;
  basis.paragraphs = splitManuscript(text, (line) => redact(line, update));
  assert.doesNotMatch(JSON.stringify(reviewMessages(basis)), /沈家家主|未出现的身份/);
  const result = readReview(basis, output([item(text)]));
  assert.equal(result.full, false);
  assert.equal(result.findings[0].verdict, "证据不足");
  assert.equal(result.findings.length, 2);
  assert.equal(result.findings[1].quote, "沈家家主");
});
test("A05 预设切换后旧提交失效，窗口不足和无模型均无上游调用", async (t) => {
  const { call, target, workspace, calls } = await fixture(t);
  const providers = workspace.providers;
  const previous = await call("getChapterReviews", target);
  const tiny = await providers.save(crypto.randomUUID(), {
    model: "tiny",
    name: "tiny",
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "mock",
    storage: "session",
    temperature: 0.2,
    maxTokens: 400,
    contextWindow: 480,
    supportsStreaming: false,
  });
  await providers.select("single", tiny.id, providers.library().revision);
  await assert.rejects(call("prepareChapterReview", target, previous.preview!.token), /已变化/);
  const desk = await call("getChapterReviews", target);
  assert.match(desk.preview!.warning, /窗口/);
  await assert.rejects(call("prepareChapterReview", target, desk.preview!.token), /窗口/);
  await providers.select("single", null, providers.library().revision);
  const disabled = await call("getChapterReviews", target);
  assert.match(disabled.preview!.warning, /审稿模型/);
  await assert.rejects(call("prepareChapterReview", target, disabled.preview!.token), /审稿模型/);
  assert.equal(calls.length, 0);
});
test("A04 同一引文在两段出现时只定位指定段，不在段内猜测位置", () => {
  const basis = evidence(delivery + "\n\n" + delivery);
  const second = readReview(basis, output([{ ...item(), paragraph: 2 }], [1, 2])).findings[0];
  assert.equal(second.start, delivery.length + 2);
  assert.equal(second.end, 2 * delivery.length + 2);
  assert.equal(
    readReview(evidence("沈舟把抄件交给阿梨。"), output([item("沈舟把抄件交给阿梨。")])).findings[0].verdict,
    "证据不足",
  );
});

test("A01～A05 三卷先规划，再写三章、跨卷核对、导出副本与回改首章", async (t) => {
  const { call, p, v, volume } = await library(t);
  const ids = [v, await volume("雾渡"), await volume("灯塔")];
  const contents = ["沈舟接过原信。", "沈舟将原信藏入怀里。", delivery];
  const plans = [];
  for (const [index, volumeId] of ids.entries()) {
    const text = contents[index];
    plans.push(
      await call("upsertChapterPlan", p, {
        chapterId: crypto.randomUUID(),
        volumeId,
        title: "原信" + (index + 1),
        objective: text,
        conflict: "河水上涨",
        pointOfView: "沈舟",
        mustHappen: [text],
        endingHook: "岸上有灯",
        acceptanceCriteria: [],
        forbiddenReveals: [],
        status: "ready",
        startState: contents[index - 1],
        endState: text,
        expectedWordCount: 1500,
      }),
    );
  }
  assert.equal((await call("manuscriptData", p)).chapters.length, 0);
  for (const [index, plan] of plans.entries()) {
    const { volumeId, chapterId: targetId, title } = plan;
    const userIdea = contents[index];
    await call("setActiveVolume", p, volumeId!);
    const pack = await call("buildLocalContextPack", p, volumeId, userIdea, 32000, {
      targetId,
      reservedOutputTokens: 3512,
    });
    const base = {
      projectId: p,
      targetId,
      volumeId,
      title,
      userIdea,
      contextPackId: pack.id,
      contextPackText: renderContext(pack),
    };
    const preview = await call("preflightChapter", base);
    assert.equal(preview.mode, index === 0 ? "opening" : "continuation");
    if (index < 2) assert.doesNotMatch(preview.text, /沈舟把原信交给阿梨/);
    await call("saveChapter", { ...base, expectedRevision: 0, content: userIdea, removedSectionIds: [] });
    const review = await call("getChapterReviews", { projectId: p, targetId });
    assert.equal(review.preview?.order, index + 1);
  }
  const copy = await call("importPackage", await call("projectPackage", p));
  const manuscript = await call("manuscriptData", copy);
  assert.equal(manuscript.volumes.length, 3);
  assert.equal(manuscript.chapters.length, 3);
  const first = manuscript.chapters.find((c) => c.content === contents[0])!;
  const plan = await call("getChapterPlan", first.id);
  assert.equal(plan?.expectedWordCount, 1500);
  await call("saveChapter", {
    projectId: copy,
    targetId: first.id,
    volumeId: first.volumeId,
    title: first.title,
    userIdea: "接信",
    content: "沈舟接住封口完好的原信。",
    expectedRevision: first.revision,
    contextPackText: "",
    removedSectionIds: [],
  });
  const after = await call("manuscriptData", copy);
  assert.equal(after.chapters.filter((c) => c.id !== first.id && c.reviewStatus === "needs_review").length, 2);
  assert.equal((await call("getChapter", plans[0].chapterId))?.content, contents[0]);
});

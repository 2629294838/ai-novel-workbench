import {guidance} from "../studio/rules.ts";
import { verifyRefinements } from "./refinementSource.ts";
import { z } from "zod";
import { db } from "#workbench-db";
import { hashText } from "../../lib/contentHash.ts";
import { identify } from "../memory/timeline.ts";
import { reading, redactor } from "../memory/context.ts";
import { getEngine } from "../storage/engine.ts";
import { isChapterPlanReady } from "../workbench/chapterPlanStore.ts";
import { preflightAdoption, renderContext } from "./contextPreflight.ts";
import { freezeRun, freezeTables, recoverable } from "./gatewayRun.ts";
import type { ProductionRun, SourceRevisionRef } from "./productionTypes.ts";
import {
  freezeGoals,
  readReview,
  reviewMessages,
  splitManuscript,
  type ReviewBasis,
  type ReviewMark,
} from "./reviewEvidence.ts";
import { assertSourcesCurrent } from "./sourceValidation.ts";
import { assertMessagesFitContextWindow } from "../ai/aiClient.ts";

const key = z.string().min(1).max(256);
const targetSchema = z.strictObject({ projectId: key, targetId: key, candidateId: key.optional() });
export type ReviewTarget = z.infer<typeof targetSchema>;
const changeSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("delete") }),
  z.strictObject({ action: z.enum(["ignored", "intentional", "restore"]), id: key }),
]);

async function currentBasis({ projectId, targetId, candidateId }: ReviewTarget) {
  const candidate = candidateId ? await db.candidates.get(candidateId) : undefined;
  const chapter = await db.chapters.get(targetId);
  if (
    (chapter && chapter.projectId !== projectId) ||
    (candidateId &&
      (!candidate ||
        candidate.projectId !== projectId ||
        candidate.targetId !== targetId ||
        candidate.status !== "pending"))
  )
    throw new Error("稿件归属或状态已变，请重新打开本章。");
  const text = candidate ? (candidate.edit?.content ?? candidate.content) : chapter?.content;
  if (!text?.trim()) throw new Error("请先保存正文或生成候选稿。");
  const volumeId = candidate ? candidate.volumeId : chapter?.volumeId;
  const view = await reading(projectId, volumeId, targetId);
  const { plan, t, state, visible, hidden } = view;
  if (!plan || !isChapterPlanReady(plan) || plan.title !== (candidate?.title ?? chapter?.title))
    throw new Error("请确认本章计划与标题，再核对正文。");
  if (!t || view.settings.blocking.length) throw new Error("章序或资料授权存在冲突，请先核实取材。");
  const sources: SourceRevisionRef[] = [
    {
      sourceType: "chapter_plan",
      sourceId: plan.id,
      revision: plan.revision,
      contentHash: plan.contentHash,
      title: "本章执行计划",
    },
  ];
  if (candidate) await verifyRefinements(candidate);
  if (candidate && !candidate.fromManuscript) {
    const original = await db.contextSnapshots.get(candidate.contextSnapshotId);
    const pack = candidate.contextPackId && (await db.contextPacks.get(candidate.contextPackId));
    if (
      !original ||
      original.projectId !== projectId ||
      original.targetId !== targetId ||
      !pack ||
      original.contextPackId !== pack.id ||
      candidate.baseRevision !== (chapter?.revision ?? 0) ||
      candidate.baseContentHash !== (chapter?.contentHash ?? hashText(""))
    )
      throw new Error("候选基线已变化，请先核对版本。");
    await preflightAdoption({
      ...candidate,
      chapterId: chapter?.id,
      contextPackText: original.manualContextText ?? renderContext(pack, original.removedSectionIds),
      removedSectionIds: original.removedSectionIds,
      manualContextConfirmed: true,
    });
    sources.push(...original.sources.filter((s) => s.sourceType !== "chapter_plan"));
  } else if (chapter) {
    sources.push({
      sourceType: "chapter",
      sourceId: chapter.id,
      revision: chapter.revision,
      contentHash: chapter.contentHash,
      title: "正式正文",
    });
  }
  await assertSourcesCurrent(projectId, sources);
  const mask = redactor(plan, hidden);
  const paragraphs = splitManuscript(text, mask);
  const permitted = view.eligible.filter((f) => identify(f.subject, state.entities) === f.entityId);
  const threads = permitted.filter(
    (f) =>
      f.kind === "thread" &&
      (!f.resolved || view.order.get(f.resolved)! >= t) &&
      (f.pinned || (f.due && view.order.get(f.due)! <= t) || text.includes(f.subject)),
  );
  const facts = [
    ...permitted.filter((f) => f.kind !== "thread" && (f.pinned || text.includes(f.subject))),
    ...view.manual.filter((f) => identify(f.subject, state.entities) && text.includes(f.subject)),
  ];
  const background = [
    plan.startState && "开场状态 · " + plan.startState,
    "冲突 · " + plan.conflict,
    ...facts.map((f) => [f.subject, f.predicate, f.value].join(" · ")),
  ]
    .filter((s): s is string => !!s)
    .map(mask);
  const basis: ReviewBasis = {
    guidance:guidance(projectId,"review",mask),
    targetId,
    candidateId,
    volumeId,
    revision: candidate ? (candidate.edit?.revision ?? 0) : chapter!.revision,
    hash: hashText(text),
    planId: plan.id,
    planRevision: plan.revision,
    planHash: plan.contentHash,
    order: t,
    pov: mask(view.pov || "未指定"),
    knowledgeRevision: state.knowledgeRevision,
    orderRevision: state.orderRevision,
    visibility: hashText(JSON.stringify(visible)),
    material: hashText(
      JSON.stringify([
        sources,
        view.volume?.revision,
        facts.map((f) => [f.id, f.revision]),
        threads.map((f) => [f.id, f.revision]),
      ]),
    ),
    goals: freezeGoals(
      plan,
      mask,
      threads.map((f) => [f.subject, f.predicate, f.value].join(" · ")),
    ),
    paragraphs,
    forbidden: plan.forbiddenReveals,
    background,
    words: plan.expectedWordCount ?? 3000,
  };
  return { basis, sources };
}

function binding(basis: ReviewBasis) {
  return hashText(JSON.stringify(basis));
}
function preview(basis: ReviewBasis) {
  const config = getEngine?.().profile("chapter_review");
  const messages = reviewMessages(basis);
  const token = hashText(JSON.stringify([binding(basis), config?.id, config?.version]));
  let warning = "";
  let input = 0;
  try {
    if (!config) throw new Error("请在 AI 配置中选择可用的审稿模型。");
    input = assertMessagesFitContextWindow(config, messages);
  } catch (error) {
    warning = error instanceof Error ? error.message : "无法核对模型预算。";
  }
  return {
    token,
    hash: basis.hash,
    planRevision: basis.planRevision,
    revision: basis.revision,
    model: config?.model,
    warning,
    input,
    output: config?.maxTokens,
    masked: basis.paragraphs.some((p) => p.sent !== p.text),
    count: basis.paragraphs.length,
    pov: basis.pov,
    goals: basis.goals.length,
    targets: basis.goals,
    background: basis.background,
    order: basis.order,
  };
}

export async function prepareChapterReview(target: ReviewTarget, token: string) {
  target = targetSchema.parse(target);
  const engine = getEngine?.();
  if (!engine) throw new Error("本机服务不支持单章审稿。");
  const frozen = await db.transaction("rw", [...freezeTables, db.candidates, db.contextPacks], async () => {
    const { basis, sources } = await currentBasis(target);
    const info = preview(basis);
    if (info.token !== token) throw new Error("稿件、计划、取材或模型已变化，请重新核对。");
    const config = engine.profile("chapter_review");
    if (!config || info.warning) throw new Error(info.warning);
    const pending = await db.productionRuns
      .where("targetId")
      .equals(target.targetId)
      .filter((r) => r.projectId === target.projectId && r.kind === "chapter_review" && recoverable(r))
      .first();
    if (pending) throw new Error("已有审稿在执行或待核实，请查看生成记录。");
    return freezeRun({
      projectId: target.projectId,
      targetId: target.targetId,
      config,
      kind: "chapter_review",
      messages: reviewMessages(basis),
      sources,
      review: basis,
    });
  });
  await engine.start(frozen);
  return frozen.run.id;
}

async function report(run: ProductionRun, current?: ReviewBasis) {
  const snapshot = await db.contextSnapshots.get(run.contextSnapshotId);
  const basis = snapshot?.review;
  if (!basis || snapshot.projectId !== run.projectId || snapshot.targetId !== run.targetId) return;
  const stale = !current || !!basis.imported || binding(current) !== binding(basis);
  const summary = {
    run,
    stale,
    hash: basis.hash,
    revision: basis.revision,
    candidateId: basis.candidateId,
    planRevision: basis.planRevision,
    count: basis.paragraphs.length,
    order: basis.order,
    pov: basis.pov,
    knowledge: basis.knowledgeRevision,
    background: basis.background,
    sources: snapshot.sources,
  };
  let result: ReturnType<typeof readReview> | undefined;
  let error = run.status === "cancelled" ? "已停止审稿，未采用结论。" : run.errorMessage;
  if (run.status === "succeeded") {
    const artifact = await db.runArtifacts.get(run.artifactId);
    try {
      if (!artifact || artifact.isPartial || artifact.projectId !== run.projectId || artifact.runId !== run.id)
        throw new Error("审稿输出不完整。");
      if (artifact.chapterReview && !basis.imported) {
        result = artifact.chapterReview.result;
        error = artifact.chapterReview.error;
      } else result = readReview(basis, artifact.content);
    } catch (e) {
      error = e instanceof Error ? e.message : "审稿解析失败。";
    }
  }
  return { ...summary, result, error };
}

export async function getChapterReviews(target: ReviewTarget) {
  target = targetSchema.parse(target);
  let current: ReviewBasis | undefined;
  let warning = "";
  try {
    current = (await currentBasis(target)).basis;
  } catch (e) {
    warning = e instanceof Error ? e.message : "审稿基线不可用。";
  }
  const runs = await db.productionRuns
    .where("targetId")
    .equals(target.targetId)
    .filter((r) => r.projectId === target.projectId && r.kind === "chapter_review" && !r.reviewDeleted)
    .reverse()
    .sortBy("createdAt");
  const reports = (await Promise.all(runs.map((r) => report(r, current)))).filter((r) => !!r);
  return { warning, preview: current && preview(current), reports };
}

export async function changeChapterReview(
  target: ReviewTarget,
  runId: string,
  change: z.infer<typeof changeSchema>,
) {
  target = targetSchema.parse(target);
  change = changeSchema.parse(change);
  const run = await db.productionRuns.get(key.parse(runId));
  if (
    !run ||
    run.projectId !== target.projectId ||
    run.targetId !== target.targetId ||
    run.kind !== "chapter_review" ||
    run.reviewDeleted ||
    recoverable(run)
  )
    throw new Error("审稿记录不可操作。");
  if (change.action === "delete") {
    const artifact = await db.runArtifacts.get(run.artifactId);
    if (artifact?.runId === run.id && artifact.projectId === target.projectId)
      await db.runArtifacts.update(artifact.id, { chapterReview: undefined });
    await db.productionRuns.update(runId, { reviewDeleted: true, reviewMarks: {} });
    return;
  }
  const review = await report(run, (await currentBasis(target)).basis);
  if (!review || review.stale || !review.result?.findings.some((f) => f.id === change.id))
    throw new Error("审稿依据已变化或条目不存在，请重新核对。");
  const marks: Record<string, ReviewMark> = { ...run.reviewMarks };
  if (change.action === "restore") delete marks[change.id];
  else marks[change.id] = change.action;
  await db.productionRuns.update(runId, { reviewMarks: marks });
}

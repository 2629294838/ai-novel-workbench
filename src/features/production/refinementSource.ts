import { db } from "#workbench-db";
import { hashText } from "../../lib/contentHash.ts";
import { reading, redactor, shieldManuscript } from "../memory/context.ts";
import { assertVolumeWritable } from "../workbench/volumeStore.ts";
import { preflightAdoption, renderContext } from "./contextPreflight.ts";
import { assertSourcesCurrent } from "./sourceValidation.ts";
import type { ChapterCandidate, SourceRevisionRef } from "./productionTypes.ts";
import {
  applyEdits,
  refTarget,
  sameManuscript,
  type Manuscript,
  type RefTarget,
  type Point,
  type Note,
} from "./refinement.ts";

export function evidenceStamp(v: Awaited<ReturnType<typeof reading>>) {
  return hashText(
    JSON.stringify([
      v.t,
      v.pov,
      v.state.knowledgeRevision,
      v.state.orderRevision,
      v.visible,
      v.hidden,
      v.volume?.revision,
      v.plan?.id,
      v.plan?.revision,
      v.plan?.contentHash,
      v.target?.revision,
      v.target?.contentHash,
    ]),
  );
}
export async function originCurrent(base: Manuscript, point: Point, notes: Note[]) {
  if (
    point.note &&
    !notes.some(
      (n) =>
        n.id === point.note?.id &&
        n.revision === point.note.revision &&
        n.enabled &&
        !n.draft &&
        sameManuscript(n.base, base),
    )
  )
    return false;
  if (point.report) {
    const report = await db.productionRuns.get(point.report.runId);
    if (
      !report ||
      report.kind !== "chapter_review" ||
      report.reviewDeleted ||
      report.status !== "succeeded" ||
      report.targetId !== base.targetId ||
      report.projectId !== base.projectId
    )
      return false;
    const basis = (await db.contextSnapshots.get(report.contextSnapshotId))?.review;
    if (
      !basis ||
      basis.imported ||
      basis.candidateId !== base.candidateId ||
      basis.revision !== base.revision ||
      basis.hash !== base.hash ||
      basis.targetId !== base.targetId
    )
      return false;
    const artifact = await db.runArtifacts.get(report.artifactId);
    const findings = artifact?.chapterReview?.result?.findings;
    if (artifact?.runId !== report.id || artifact.projectId !== base.projectId || !findings) return false;
    return [point.report, ...(point.related ?? [])].every(
      ({ id, runId }) =>
        runId === report.id &&
        !report.reviewMarks?.[id] &&
        findings.some(
          (f) =>
            f.id === id &&
            f.start === point.anchor.start &&
            f.end === point.anchor.end &&
            f.quote === point.anchor.quote,
        ),
    );
  }
  return true;
}

export async function verifyRefinements(candidate: ChapterCandidate) {
  if (!candidate.revisions?.length && !candidate.fromManuscript) return;
  const { projectId, targetId, volumeId } = candidate;
  const view = await reading(projectId, volumeId, targetId);
  const material = evidenceStamp(view);
  if (!view.t || view.settings.blocking.length) throw new Error("时序或授权已变化。");
  if (candidate.fromManuscript) {
    const snapshot = await db.contextSnapshots.get(candidate.contextSnapshotId);
    const base = snapshot?.refinement?.base;
    if (
      !base ||
      snapshot?.projectId !== projectId ||
      snapshot.targetId !== targetId ||
      base.projectId !== projectId ||
      base.targetId !== targetId ||
      base.candidateId ||
      !view.target ||
      base.revision !== view.target.revision ||
      base.hash !== view.target.contentHash ||
      candidate.content !== view.target.content ||
      !candidate.revisions?.length
    )
      throw new Error("局部候选缺少有效的正式稿基线。");
  }
  const last = candidate.revisions?.at(-1);
  if (
    last &&
    (!candidate.edit ||
      candidate.edit.revision < last.revision ||
      (candidate.edit.revision === last.revision && hashText(candidate.edit.content) !== last.afterHash))
  )
    throw new Error("候选编辑副本与精修结果不符。");
  for (const batch of candidate.revisions ?? []) {
    if (batch.material !== material) throw new Error("局部精修依据已变化，请重新核对。");
    const { output, items } = applyEdits(batch.before, batch.items);
    if (
      hashText(output) !== batch.afterHash ||
      items.some((item, i) => JSON.stringify(item.after) !== JSON.stringify(batch.items[i].after))
    )
      throw new Error("精修区间无法重建。");
    for (const item of items) {
      const run = await db.productionRuns.get(item.runId);
      const snapshot = run && (await db.contextSnapshots.get(run.contextSnapshotId));
      const task = snapshot?.refinement;
      const point = task?.points.find((p) => p.id === item.point.id);
      const artifact = run && (await db.runArtifacts.get(run.artifactId));
      const suggestion = artifact?.refinement?.suggestions?.find((s) => s.id === item.point.id);
      const decision = run?.decisions?.[item.point.id];
      if (
        !run ||
        !suggestion ||
        !decision?.applied ||
        decision.rejected ||
        artifact?.runId !== run.id ||
        artifact.projectId !== projectId ||
        artifact.isPartial ||
        (decision.edited ?? suggestion.text) !== item.replacement ||
        run.status !== "succeeded" ||
        run.kind !== "chapter_refine" ||
        run.projectId !== projectId ||
        run.targetId !== targetId ||
        snapshot?.projectId !== projectId ||
        snapshot.targetId !== targetId ||
        task?.imported ||
        !task ||
        !sameManuscript(task.base, batch.base) ||
        task.base.hash !== hashText(batch.before) ||
        task.material !== material ||
        (task.base.candidateId ? task.base.candidateId !== candidate.id : !candidate.fromManuscript) ||
        !point ||
        JSON.stringify(point) !== JSON.stringify(item.point)
      )
        throw new Error("精修记录已失效。");
      const notes = task.base.candidateId ? candidate.notes : view.target?.notes;
      if (!(await originCurrent(task.base, item.point, notes ?? [])))
        throw new Error("精修所用的批注或审稿意见已变化，请重新核对。");
      await assertSourcesCurrent(projectId, snapshot.sources);
    }
  }
}
export async function loadManuscript(target: RefTarget) {
  const { projectId, targetId, candidateId } = refTarget.parse(target);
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
    throw new Error("稿件归属或状态已变，请刷新。");
  const text = candidate ? (candidate.edit?.content ?? candidate.content) : chapter?.content;
  if (!text?.trim()) throw new Error("请先保存正式稿或生成候选稿。");
  const base: Manuscript = {
    projectId,
    targetId,
    candidateId,
    hash: hashText(text),
    revision: candidate ? (candidate.edit?.revision ?? 0) : chapter!.revision,
  };
  const volumeId = candidate ? candidate.volumeId : chapter?.volumeId;
  return { base, chapter, candidate, volumeId, text, notes: (candidate ?? chapter)!.notes ?? [] };
}
export async function refinementSource(target: RefTarget, expected?: Manuscript) {
  const doc = await loadManuscript(target);
  const { chapter, candidate, volumeId, base } = doc;
  const { projectId, targetId } = base;
  if (expected && !sameManuscript(base, expected)) throw new Error("稿件版本已变化，请重新选择。");
  await assertVolumeWritable(projectId, volumeId);
  const view = await reading(projectId, volumeId, targetId);
  if (!view.t || view.settings.blocking.length) throw new Error("章序或资料授权冲突，请先核实。");
  const sources: SourceRevisionRef[] = [];
  if (candidate) {
    const snapshot = await db.contextSnapshots.get(candidate.contextSnapshotId);
    if (
      !snapshot ||
      snapshot.projectId !== projectId ||
      snapshot.targetId !== targetId ||
      candidate.baseRevision !== (chapter?.revision ?? 0) ||
      candidate.baseContentHash !== (chapter?.contentHash ?? hashText(""))
    )
      throw new Error("候选基线已变化，请重新核对。");
    if (!candidate.fromManuscript) {
      const pack = candidate.contextPackId && (await db.contextPacks.get(candidate.contextPackId));
      if (!pack || snapshot.contextPackId !== pack.id) throw new Error("取材快照缺失。");
      await preflightAdoption({
        ...candidate,
        chapterId: chapter?.id,
        contextPackText: snapshot.manualContextText ?? renderContext(pack, snapshot.removedSectionIds),
        removedSectionIds: snapshot.removedSectionIds,
        manualContextConfirmed: true,
      });
    }
    await verifyRefinements(candidate);
    sources.push(...snapshot.sources);
  } else if (chapter) {
    sources.push({
      sourceType: "chapter",
      sourceId: chapter.id,
      revision: chapter.revision,
      contentHash: chapter.contentHash,
      title: "正式正文",
    });
    if (view.plan && view.plan.status !== "draft")
      sources.push({
        sourceType: "chapter_plan",
        sourceId: view.plan.id,
        revision: view.plan.revision,
        contentHash: view.plan.contentHash,
        title: "本章计划",
      });
  }
  await assertSourcesCurrent(projectId, sources);
  return {
    ...doc,
    material: evidenceStamp(view),
    sources,
    shield: (text: string) => shieldManuscript(text, view.plan, view.hidden),
    mask: redactor(view.plan, view.hidden),
    pov: view.pov,
  };
}

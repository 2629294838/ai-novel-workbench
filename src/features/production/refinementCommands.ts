import {guidance} from "../studio/rules.ts";
import { z } from "zod";
import { db } from "#workbench-db";
import { getEngine } from "../storage/engine.ts";
import { generateId } from "../../lib/id.ts";
import { hashText } from "../../lib/contentHash.ts";
import { assertVolumeWritable } from "../workbench/volumeStore.ts";
import { assertMessagesFitContextWindow } from "../ai/aiClient.ts";
import { freezeRun, freezeTables, recoverable } from "./gatewayRun.ts";
import { getChapterReviews } from "./chapterReview.ts";
import { loadManuscript, refinementSource, originCurrent } from "./refinementSource.ts";
import {
  anchorFor,
  applyEdits,
  editModes,
  key,
  manuscript,
  unshield,
  ordered,
  range,
  refinementMessages,
  refTarget,
  sameManuscript,
  verifyAnchor,
  type Decision,
  type Manuscript,
  type Note,
  type Point,
  type Reference,
  type Refinement,
  type RefTarget,
} from "./refinement.ts";
import type { ChapterCandidate, ProductionRun } from "./productionTypes.ts";
import { assertSourcesCurrent } from "./sourceValidation.ts";

const instruction = z.string().trim().max(4000);
const stamp = z.int().nonnegative();
const noteRef = z.strictObject({ id: key, revision: stamp });
const reference = noteRef.extend({ runId: key });
const noteSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("create"), range, text: instruction.min(1), draft: z.boolean() }),
  noteRef.extend({
    action: z.literal("update"),
    text: instruction.min(1),
    draft: z.boolean(),
    enabled: z.boolean(),
    range: range.optional(),
  }),
  noteRef.extend({ action: z.literal("delete") }),
]);
const request = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("selection"), mode: z.enum(editModes), range, instruction }),
  z.strictObject({ type: z.literal("notes"), notes: z.array(noteRef).min(1).max(50) }),
  z.strictObject({ type: z.literal("review"), runId: key, ids: z.array(key).min(1).max(50) }),
  z.strictObject({ type: z.literal("redo"), reference }),
  z.strictObject({ type: z.literal("recheck"), ids: z.array(key).min(1).max(50) }),
]);
export type RefinementRequest = z.infer<typeof request>;
const mutation = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("decision"),
    reference,
    selected: z.boolean(),
    edited: z.string().max(100000).optional(),
    rejected: z.boolean().optional(),
  }),
  z.strictObject({ action: z.literal("dismiss"), runs: z.array(key).min(1) }),
  z.strictObject({ action: z.literal("apply"), references: z.array(reference).min(1).max(50) }),
  z.strictObject({ action: z.literal("undo") }),
]);
export type RevisionChange = z.infer<typeof mutation>;
function scope({ projectId, targetId, candidateId }: RefTarget) {
  return { projectId, targetId, candidateId };
}
type Source = Awaited<ReturnType<typeof refinementSource>>;

export async function changeRefinementNote(base: Manuscript, change: z.infer<typeof noteSchema>) {
  base = manuscript.parse(base);
  change = noteSchema.parse(change);
  const doc = await loadManuscript(scope(base));
  if (!sameManuscript(doc.base, base)) throw new Error("稿件已变化，请重新定位。");
  await assertVolumeWritable(base.projectId, doc.volumeId);
  const notes = doc.notes.slice();
  if (change.action === "create") {
    notes.push({
      base,
      id: generateId(),
      revision: 1,
      text: change.text,
      anchor: anchorFor(doc.text, change.range),
      enabled: true,
      draft: change.draft,
    });
  } else {
    const i = notes.findIndex((n) => n.id === change.id && n.revision === change.revision);
    if (i < 0) throw new Error("批注已变化，请刷新核对。");
    const old = notes[i];
    if (change.action === "delete") notes.splice(i, 1);
    else
      notes[i] = {
        ...old,
        revision: old.revision + 1,
        text: change.text,
        draft: change.draft,
        enabled: change.enabled,
        ...(change.range ? { base, anchor: anchorFor(doc.text, change.range) } : {}),
      };
  }
  if (doc.candidate) await db.candidates.update(doc.candidate.id, { notes });
  else await db.chapters.update(base.targetId, { notes });
  return notes;
}
function requireNote(notes: Note[], base: Manuscript, ref: { id: string; revision: number }) {
  const n = notes.find((row) => row.id === ref.id && row.revision === ref.revision);
  if (!n || !n.enabled || n.draft || !sameManuscript(n.base, base))
    throw new Error("批注已变化、停用或需要重新定位。");
  return n;
}
function decision(run: ProductionRun, id: string): Decision {
  return run.decisions?.[id] ?? { revision: 0, selected: true };
}
function bound(run: ProductionRun | undefined, base: RefTarget) {
  return (
    !!run &&
    run.projectId === base.projectId &&
    run.targetId === base.targetId &&
    (run.kind === "chapter_refine" || run.kind === "chapter_review") &&
    !run.refinementHidden
  );
}
async function fetchTask(run: ProductionRun) {
  const snapshot = await db.contextSnapshots.get(run.contextSnapshotId);
  const task = snapshot?.refinement;
  if (!task || snapshot.projectId !== run.projectId || snapshot.targetId !== run.targetId) return;
  const artifact = await db.runArtifacts.get(run.artifactId);
  if (!artifact || artifact.projectId !== run.projectId || artifact.runId !== run.id) return;
  const outcome = run.status === "succeeded" && !artifact.isPartial ? artifact.refinement : undefined;
  return { snapshot, task, outcome, partial: run.status === "running" ? artifact.content : "" };
}
async function reviewPoints(doc: Source, runId: string, ids: string[]): Promise<Point[]> {
  const reports = await getChapterReviews(scope(doc.base));
  const report = reports.reports.find((r) => r.run.id === runId);
  if (!report?.result || report.stale) throw new Error("审稿已失效，请重新核对。");
  return ids.map((id) => {
    const f = report.result?.findings.find((f) => f.id === id);
    if (!f?.quote || f.start === undefined || f.end === undefined || report.run.reviewMarks?.[id])
      throw new Error("请选有原句且未忽略的审稿项。");
    // Never reuse free-form reviewer reasoning or the author's secret list as writing instructions.
    const instruction =
      f.kind === "禁写"
        ? "删除提前揭露的细节，不透露隐藏答案。"
        : f.kind === "文风"
          ? "润色措辞，保持叙事视角和已发生的事实。"
          : "在选段内核实并体现本章要求：" + doc.mask(f.text);
    return {
      id: "",
      mode: "替换",
      instruction,
      report: { runId, id },
      anchor: anchorFor(doc.text, { start: f.start, end: f.end, quote: f.quote }),
    };
  });
}
async function obtain(doc: Source, ref: Reference, allowRejected = false) {
  const run = await db.productionRuns.get(ref.runId);
  if (!run || !bound(run, doc.base)) throw new Error("找不到本章建议。");
  const data = await fetchTask(run);
  const point = data?.task.points.find((p) => p.id === ref.id);
  const row = data?.outcome?.suggestions?.find((s) => s.id === ref.id);
  if (
    !data ||
    !point ||
    !row ||
    data.task.recheck ||
    data.task.imported ||
    data.task.material !== doc.material ||
    !sameManuscript(doc.base, data.task.base)
  )
    throw new Error("稿件版本或取材已变化，请重新定位。");
  const state = decision(run, ref.id);
  if (state.revision !== ref.revision || state.applied || (!allowRejected && state.rejected))
    throw new Error("建议已变化，请刷新核对。");
  await assertSourcesCurrent(doc.base.projectId, data.snapshot.sources);
  verifyAnchor(doc.text, point.anchor);
  if (point.note) requireNote(doc.notes, doc.base, point.note);
  if (point.report)
    await reviewPoints(doc, point.report.runId, [point.report.id, ...(point.related ?? []).map((p) => p.id)]);
  return { point, run, state, replacement: state.edited ?? row.text };
}

async function prepare(base: Manuscript, req: RefinementRequest) {
  const doc = await refinementSource(scope(base), base);
  let points: Point[];
  switch (req.type) {
    case "selection":
      if (req.mode === "自定义" && !req.instruction) throw new Error("请填写自定义指导。");
      points = [{ id: "", anchor: anchorFor(doc.text, req.range), instruction: req.instruction, mode: req.mode }];
      break;
    case "notes":
      points = req.notes.map((ref) => {
        const n = requireNote(doc.notes, base, ref);
        return { id: "", anchor: n.anchor, mode: "替换", instruction: n.text, note: ref };
      });
      break;
    case "review":
      points = await reviewPoints(doc, req.runId, req.ids);
      break;
    case "redo": {
      const { point } = await obtain(doc, req.reference);
      points = [{ ...point, redo: req.reference }];
      break;
    }
    case "recheck": {
      const batch = doc.candidate?.revisions?.at(-1);
      if (!batch || batch.revision !== base.revision || batch.afterHash !== base.hash)
        throw new Error("精修后稿件已变，请重新核对。");
      const prior = doc.shield(batch.before);
      points = req.ids.map((id) => {
        const item = batch.items[Number(id)];
        if (!item) throw new Error("复查目标无效。");
        return {
          id: "",
          mode: item.point.mode,
          anchor: item.after,
          instruction:
            doc.mask(item.point.instruction || item.point.mode) +
            "。原选段：" +
            unshield(prior.slice(item.point.anchor.start, item.point.anchor.end)),
        };
      });
      break;
    }
  }
  // One paragraph can have multiple review findings. Merge only identical ranges.
  if (req.type === "review") {
    const merged = new Map<string, Point>();
    for (const point of points) {
      const id = point.anchor.start + "-" + point.anchor.end;
      const prior = merged.get(id);
      if (prior) {
        prior.instruction += "\n" + point.instruction;
        prior.related = [...(prior.related ?? []), point.report!];
      } else merged.set(id, point);
    }
    points = [...merged.values()];
  }
  const task: Refinement = {
    base,
    material: doc.material,
    recheck: req.type === "recheck",
    points: ordered(doc.text, points).map((p, i) => ({ ...p, id: "P" + (i + 1) })),
  };
  const kind: "chapter_review" | "chapter_refine" = task.recheck ? "chapter_review" : "chapter_refine";
  const config = getEngine?.().profile(kind);
  if (!config) throw new Error("请先在 AI 配置中启用对应模型。");
  const messages = refinementMessages(task, doc.mask, doc.pov, doc.shield(doc.text));
  messages[0].content+=guidance(base.projectId,"refine",doc.mask);
  const input = assertMessagesFitContextWindow(config, messages);
  const token = hashText(JSON.stringify([task, messages, config.id, config.version]));
  return {
    spec: { ...scope(base), kind, config, messages, refinement: task, sources: doc.sources },
    info: {
      token,
      model: config.model,
      input,
      output: config.maxTokens,
      content: messages[1].content,
      system: messages[0].content,
    },
  };
}
export async function previewRefinement(base: Manuscript, req: RefinementRequest) {
  return (await prepare(manuscript.parse(base), request.parse(req))).info;
}
export async function prepareRefinement(base: Manuscript, req: RefinementRequest, token: string) {
  base = manuscript.parse(base);
  req = request.parse(req);
  const engine = getEngine?.();
  if (!engine) throw new Error("请更新本机服务。");
  const frozen = await db.transaction("rw", [...freezeTables, db.candidates, db.contextPacks], async () => {
    const { spec, info } = await prepare(base, req);
    if (info.token !== token) throw new Error("稿件、来源或模型已变化，请重新预览。");
    const running = await db.productionRuns
      .where("targetId")
      .equals(base.targetId)
      .filter((r) => bound(r, base) && recoverable(r))
      .first();
    if (running) throw new Error("本章有正在执行或待核实的任务，请先查看生成记录。");
    return freezeRun(spec);
  });
  await engine.start(frozen);
  return frozen.run.id;
}
export async function getRefinementDesk(target: RefTarget) {
  target = refTarget.parse(target);
  const doc = await loadManuscript(target);
  let warning = "",
    material = "";
  try {
    material = (await refinementSource(target)).material;
  } catch (e) {
    warning = e instanceof Error ? e.message : "无法核对精修依据。";
  }
  const runs = await db.productionRuns
    .where("targetId")
    .equals(target.targetId)
    .filter((r) => !!bound(r, target))
    .reverse()
    .sortBy("createdAt");
  const tasks = [];
  for (const run of runs) {
    const data = await fetchTask(run);
    if (!data) continue;
    const { task, outcome, partial } = data;
    if (task.base.candidateId !== target.candidateId && !(doc.candidate?.fromManuscript && !task.base.candidateId))
      continue;
    const stale = !!task.imported || !sameManuscript(task.base, doc.base) || task.material !== material;
    const inactive: string[] = [];
    if (!stale)
      for (const point of task.points) {
        if (!(await originCurrent(doc.base, point, doc.notes))) inactive.push(point.id);
      }
    tasks.push({ run, task, outcome, partial, stale, inactive });
  }
  const last = doc.candidate?.revisions?.at(-1);
  const applied =
    last && last.afterHash === doc.base.hash && last.revision === doc.base.revision ? last.items : undefined;
  return { base: doc.base, notes: doc.notes, tasks, warning, applied };
}

async function updateDecision(runId: string, id: string, state: Decision) {
  const run = await db.productionRuns.get(runId);
  if (!run) throw new Error("操作已失效。");
  await db.productionRuns.update(run.id, {
    decisions: { ...run.decisions, [id]: { ...state, revision: state.revision + 1 } },
  });
}
export async function changeRefinement(
  base: Manuscript,
  change: RevisionChange,
): Promise<ChapterCandidate | null | undefined> {
  base = manuscript.parse(base);
  change = mutation.parse(change);
  const target = scope(base);
  if (change.action === "dismiss") {
    for (const id of change.runs) {
      const run = await db.productionRuns.get(id);
      if (!run || !bound(run, target) || recoverable(run)) throw new Error("记录已失效或仍在运行。");
      const data = await fetchTask(run);
      if (!data || data.task.base.candidateId !== base.candidateId) throw new Error("精修稿件不符。");
      await db.productionRuns.update(id, { refinementHidden: true });
    }
    return;
  }
  if (change.action === "undo") {
    const { candidate, base: latest, volumeId } = await loadManuscript(target);
    await assertVolumeWritable(base.projectId, volumeId);
    const history = candidate?.revisions?.slice() ?? [];
    const batch = history.pop();
    if (
      !candidate ||
      !batch ||
      !sameManuscript(base, latest) ||
      batch.revision !== base.revision ||
      batch.afterHash !== base.hash
    )
      throw new Error("候选已变化，不能覆盖后续修改。");
    if (candidate.fromManuscript && !history.length) {
      // This is the one undo that can return to the same version. Restore its choices
      // only while the saved chapter still matches that original baseline.
      const chapter = await db.chapters.get(base.targetId);
      if (chapter?.revision === batch.base.revision && chapter.contentHash === batch.base.hash) {
        for (const item of batch.items) {
          const run = await db.productionRuns.get(item.runId);
          const choice = run?.decisions?.[item.point.id];
          if (run && bound(run, base) && choice?.applied)
            await updateDecision(run.id, item.point.id, { ...choice, applied: false, selected: true });
        }
      }
      await db.candidates.update(candidate.id, { status: "rejected", updatedAt: new Date().toISOString() });
      return null;
    }
    const previous = history.at(-1);
    if (previous && previous.afterHash === hashText(batch.before)) previous.revision = base.revision + 1;
    return saveEdited(candidate, batch.before, history);
  }
  const doc = await refinementSource(target, base);
  if (change.action === "decision") {
    const { run, state } = await obtain(doc, change.reference, true);
    await updateDecision(run.id, change.reference.id, {
      ...state,
      selected: change.selected,
      rejected: change.rejected,
      edited: change.edited ?? state.edited,
    });
    return;
  }
  const edits = [];
  for (const ref of change.references) {
    const { point, run, state, replacement } = await obtain(doc, ref);
    if (!state.selected) throw new Error("建议已取消勾选，请核对。");
    edits.push({ point, runId: run.id, replacement, state });
  }
  const { output, items } = applyEdits(doc.text, edits);
  let candidate = doc.candidate;
  if (!candidate) {
    const chapter = doc.chapter!;
    const existing = await db.candidates
      .where("targetId")
      .equals(base.targetId)
      .filter((row) => row.projectId === base.projectId && row.status === "pending")
      .first();
    if (existing) throw new Error("已有待处理候选，请切换到候选稿或先处理该候选。");
    const origin = await db.productionRuns.get(items[0].runId);
    const now = new Date().toISOString();
    candidate = {
      id: generateId(),
      projectId: base.projectId,
      targetId: base.targetId,
      volumeId: doc.volumeId,
      version: 1,
      status: "pending",
      operation: "replace",
      runId: origin!.id,
      contextSnapshotId: origin!.contextSnapshotId,
      fromManuscript: true,
      content: doc.text,
      candidateContentHash: base.hash,
      baseRevision: base.revision,
      baseContentHash: base.hash,
      title: chapter.title,
      userIdea: chapter.userIdea,
      contextPackId: chapter.contextPackId,
      createdAt: now,
      updatedAt: now,
    };
    await db.candidates.add(candidate);
    await db.productionRuns.update(origin!.id, { candidateId: candidate.id });
  }
  for (const edit of edits)
    await updateDecision(edit.runId, edit.point.id, { ...edit.state, applied: true, selected: false });
  const batch = {
    base,
    before: doc.text,
    items,
    material: doc.material,
    afterHash: hashText(output),
    revision: (candidate.edit?.revision ?? 0) + 1,
  };
  return saveEdited(candidate, output, [...(candidate.revisions ?? []), batch]);
}
async function saveEdited(candidate: ChapterCandidate, content: string, revisions: ChapterCandidate["revisions"]) {
  const edit = { sessionId: generateId(), revision: (candidate.edit?.revision ?? 0) + 1, sequence: 1, content };
  await db.candidates.update(candidate.id, { edit, revisions, updatedAt: new Date().toISOString() });
  return (await db.candidates.get(candidate.id))!;
}

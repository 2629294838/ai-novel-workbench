import {optionalStore} from "../studio/store.ts";
import { planExtensions } from "../../domain/chapterWriting.ts";
import { assertVolumeWritable } from "./volumeStore.ts";
import { revisionFields } from "../../domain/writingRules.ts";
import { hashText } from "../../lib/contentHash.ts";
import { generateId } from "../../lib/id.ts";
import { db } from "#workbench-db";
import type { ChapterPlan } from "./workbenchTypes.ts";

export type ChapterPlanInput = Pick<
  ChapterPlan,
  | "chapterId"
  | "volumeId"
  | "title"
  | "startState"
  | "endState"
  | "expectedWordCount"
  | "objective"
  | "conflict"
  | "pointOfView"
  | "mustHappen"
  | "forbiddenReveals"
  | "endingHook"
  | "acceptanceCriteria"
  | "status"
>;

function planContent(input: Pick<ChapterPlanInput, keyof Omit<ChapterPlanInput, "chapterId" | "volumeId">>): string {
  return JSON.stringify({
    title: input.title.trim(),
    startState: input.startState?.trim() || undefined,
    endState: input.endState?.trim() || undefined,
    expectedWordCount: input.expectedWordCount === 3000 ? undefined : input.expectedWordCount,
    objective: input.objective.trim(),
    conflict: input.conflict.trim(),
    pointOfView: input.pointOfView.trim(),
    mustHappen: input.mustHappen.map((item) => item.trim()).filter(Boolean),
    forbiddenReveals: input.forbiddenReveals.map((item) => item.trim()).filter(Boolean),
    endingHook: input.endingHook.trim(),
    acceptanceCriteria: input.acceptanceCriteria.map((item) => item.trim()).filter(Boolean),
    status: input.status,
  });
}

export function isChapterPlanReady(plan: ChapterPlan | undefined): boolean {
  return Boolean(
    plan &&
      plan.status !== "draft" &&
      plan.objective.trim() &&
      plan.conflict.trim() &&
      plan.mustHappen.some(Boolean) &&
      plan.endingHook.trim()
  );
}

export function formatChapterPlan(plan: ChapterPlan): string {
  return [
    `# 本章执行计划：${plan.title || "未命名章节"}`,
    ...(plan.startState ? ["- 开场状态（已有，勿重演）：" + plan.startState] : []),
    ...(plan.endState ? ["- 结束状态（本章应达）：" + plan.endState] : []),
    `- 章节目标：${plan.objective || "未设定"}`,
    `- 核心冲突：${plan.conflict || "未设定"}`,
    `- 叙事视角：${plan.pointOfView || "未设定"}`,
    `- 必须发生：${plan.mustHappen.length ? plan.mustHappen.join("；") : "未设定"}`,
    `- 禁止提前揭示：${plan.forbiddenReveals.length ? "严格保密，未获授权的信息一律不猜测、不揭示" : "无"}`,
    `- 结尾钩子：${plan.endingHook || "未设定"}`,
    `- 验收标准：${plan.acceptanceCriteria.length ? plan.acceptanceCriteria.join("；") : "未设定"}`,
  ].join("\n");
}

export async function getChapterPlan(chapterId: string): Promise<ChapterPlan | undefined> {
  return db.chapterPlans.where("chapterId").equals(chapterId).first();
}

export async function upsertChapterPlan(
  projectId: string,
  input: ChapterPlanInput,
  expectedRevision?: number
): Promise<ChapterPlan> {
  return db.transaction("rw", [db.chapterPlans, db.volumes, db.chapters], async () => {
    await assertVolumeWritable(projectId, input.volumeId);
    const chapter = await db.chapters.get(input.chapterId);
    if (chapter && (chapter.projectId !== projectId || chapter.volumeId !== input.volumeId))
      throw new Error("计划与章节所属作品或卷不一致。");
    const existing = await db.chapterPlans.where("chapterId").equals(input.chapterId).first();
    if (existing && existing.projectId !== projectId) {
      throw new Error("章节计划不属于当前作品");
    }
    if (expectedRevision !== undefined && (existing?.revision ?? 0) !== expectedRevision) {
      throw new Error("章节计划已在其他位置修改，请刷新后重试。");
    }
    const now = new Date().toISOString();
    if (!planExtensions.safeParse(input).success) throw new Error("开场、结束状态需为文本，目标字数需为 1 到 1000000 的整数。");
    const normalized = {
      chapterId: input.chapterId,
      volumeId: input.volumeId,
      status: input.status,
      title: input.title.trim(),
      startState: input.startState?.trim() || undefined,
      endState: input.endState?.trim() || undefined,
      expectedWordCount: input.expectedWordCount ?? 3000,
      objective: input.objective.trim(),
      conflict: input.conflict.trim(),
      pointOfView: input.pointOfView.trim(),
      mustHappen: input.mustHappen.map((item) => item.trim()).filter(Boolean),
      forbiddenReveals: input.forbiddenReveals.map((item) => item.trim()).filter(Boolean),
      endingHook: input.endingHook.trim(),
      acceptanceCriteria: input.acceptanceCriteria.map((item) => item.trim()).filter(Boolean),
    };
    const next: ChapterPlan = {
      id: existing?.id ?? generateId(),
      version: existing?.version ?? 1,
      projectId,
      ...normalized,
      ...revisionFields(existing, hashText(planContent(normalized))),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    if (next.status !== "draft" && !isChapterPlanReady(next)) {
      throw new Error("请填写章节目标、核心冲突、必须发生和结尾钩子。");
    }
    await db.chapterPlans.put(next);
    return next;
  });
}

export async function completeChapterPlan(chapterId: string): Promise<void> {
  const plan = await getChapterPlan(chapterId);
  if (!plan || plan.status === "completed") return;
  await upsertChapterPlan(plan.projectId, { ...plan, status: "completed" }, plan.revision);
}

export async function deleteChapterPlan(projectId: string, chapterId: string, planId: string, revision: number) {
  await db.transaction("rw", [db.chapterPlans, db.chapters, db.volumes], async () => {
    const plan = await getChapterPlan(chapterId);
    if (!plan || plan.id !== planId || plan.projectId !== projectId || plan.revision !== revision)
      throw new Error("计划已变化，请刷新后核对。");
    await assertVolumeWritable(projectId, plan.volumeId);
    const chapter = await db.chapters.get(chapterId);
    if (chapter && chapter.projectId !== projectId) throw new Error("计划与作品不匹配。");
    if (chapter?.status === "final") throw new Error("定稿章节需要保留计划，请先保存修订稿。");
    if(optionalStore()?.list("thread",projectId).some(row=>(row as {target?:string}).target===chapterId))throw Error("此计划含伏笔排期，请先在卷章规划重新安排。");
    await db.chapterPlans.delete(plan.id);
    optionalStore()?.remove("scenes",projectId,chapterId);
  });
}

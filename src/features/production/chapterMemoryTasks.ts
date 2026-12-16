import { generateId } from "../../lib/id.ts";
import type { Chapter } from "../workbench/workbenchTypes.ts";
import { db } from "#workbench-db";
import type { PostAdoptionTask } from "./productionTypes.ts";

/**
 * 为当前正文版本保留且只保留一个章节记忆任务。
 * 调用方应处于包含 postAdoptionTasks 的写事务中，以便正文和交接任务一起提交。
 */
export async function ensureChapterMemoryTask(
  projectId: string,
  chapter: Chapter,
  now = new Date().toISOString()
): Promise<PostAdoptionTask | undefined> {
  if (!chapter.content.trim()) return undefined;
  const tasks = await db.postAdoptionTasks
    .where("chapterId")
    .equals(chapter.id)
    .filter((task) => task.projectId === projectId && task.kind === "chapter_memory")
    .toArray();
  const current = tasks.find(
    (task) =>
      task.sourceRevision === chapter.revision && task.sourceContentHash === chapter.contentHash &&
      task.status !== "stale" && (task.status !== "succeeded" || task.outputDocumentId === chapter.memoryDocumentId)
  );

  await Promise.all(
    tasks
      .filter(
        (task) =>
          task.id !== current?.id && ["pending", "running", "failed", "verify"].includes(task.status)
      )
      .map((task) =>
        db.postAdoptionTasks.update(task.id, {
          status: "stale",
          errorMessage: "正文已更新，需基于最新版本重新生成章节记忆",
          updatedAt: now,
        })
      )
  );

  if (current) return current;
  const task: PostAdoptionTask = {
    id: generateId(),
    version: 1,
    projectId,
    chapterId: chapter.id,
    kind: "chapter_memory",
    status: "pending",
    sourceRevision: chapter.revision,
    sourceContentHash: chapter.contentHash,
    attempts: 0,
    createdAt: now,
    updatedAt: now,
  };
  await db.postAdoptionTasks.add(task);
  return task;
}

/** 将作者在同一正文版本上确认的手工记忆与待处理任务对齐。 */
export async function completeChapterMemoryTask(
  projectId: string,
  chapter: Chapter,
  outputDocumentId: string,
  now = new Date().toISOString()
): Promise<void> {
  const task = await ensureChapterMemoryTask(projectId, chapter, now);
  if (!task) return;
  await db.postAdoptionTasks.update(task.id, {
    status: "succeeded",
    outputDocumentId,
    errorMessage: undefined,
    updatedAt: now,
  });
}

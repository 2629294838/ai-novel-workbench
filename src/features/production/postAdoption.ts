import { mayCommit } from "../../domain/jobLease.ts";
import { taskState, validMemory } from "../../domain/writingRules.ts";
import type { AIProviderConfig } from "../ai/aiTypes.ts";
import { runText, UncertainRun } from "./gatewayRun.ts";
import { AIError } from "../ai/aiClient.ts";
import { chapterMemoryPrompt } from "../ai/prompts.ts";
import { db } from "#workbench-db";
import { generateId } from "../../lib/id.ts";
import { hashText } from "../../lib/contentHash.ts";
import type { NovelDocument } from "../documents/documentTypes.ts";
import type { Chapter } from "../workbench/workbenchTypes.ts";
import type { PostAdoptionTask } from "./productionTypes.ts";
import { invalidateDerivedDocuments } from "./dependencyInvalidation.ts";

export class StalePostAdoptionTaskError extends Error {
  constructor() {
    super("章节已变化，原章后任务已过期，请基于当前正文重新创建任务。");
    this.name = "StalePostAdoptionTaskError";
  }
}

const LEASE_MS = 90_000;

export async function finishUncertainTask(projectId: string, taskId: string, attemptId?: string) {
  await db.transaction("rw", db.postAdoptionTasks, async () => {
    const task = await db.postAdoptionTasks.get(taskId);
    if (!task || task.projectId !== projectId || taskState(task) !== "verify" || task.attemptId !== attemptId)
      throw new Error("任务状态已变化，请刷新记录。");
    await db.postAdoptionTasks.update(taskId, {
      status: "stale", leaseUntil: undefined,
      errorMessage: "作者核对后结束，未重发。若缺少有效记忆，请回工作台总结并保存。",
      updatedAt: new Date().toISOString(),
    });
  });
}

export async function runChapterMemoryTask(
  config: AIProviderConfig,
  projectId: string,
  taskId: string,
  verifiedRetry?: { attemptId?: string },
  automatic = false
): Promise<NovelDocument> {
  const claimed = await db.transaction(
    "rw",
    [db.postAdoptionTasks, db.chapters, db.documents],
    async () => {
      const task = await db.postAdoptionTasks.get(taskId);
      if (!task || task.projectId !== projectId) throw new Error("章后任务不存在");
      const state = taskState(task);
      if (automatic && (!task.automatic || state !== "pending")) throw new Error("自动任务已处理。");
      if (state === "stale") throw new StalePostAdoptionTaskError();
      if (state === "verify" && (!verifiedRetry || verifiedRetry.attemptId !== task.attemptId))
        throw new Error("上次请求可能已发送，请先核对再决定是否重试。");
      if (verifiedRetry && state !== "verify") throw new Error("核对期间任务已变化。");
      const chapter = await db.chapters.get(task.chapterId);
      if (
        !chapter ||
        chapter.projectId !== projectId ||
        chapter.revision !== task.sourceRevision || chapter.contentHash !== task.sourceContentHash
      ) {
        await db.postAdoptionTasks.update(task.id, {
          status: "stale",
          errorMessage: "来源章节已变化",
          updatedAt: new Date().toISOString(),
        });
        return undefined;
      }
      if (task.status === "succeeded" && task.outputDocumentId) {
        const output = await db.documents.get(task.outputDocumentId);
        if (output && validMemory(output, chapter)) {
          return { task, chapter, output };
        }
      }
      if (state === "running") {
        throw new Error("章节记忆任务正在其他页面执行，请稍后查看结果。");
      }
      const now = new Date().toISOString();
      const nextTask = {
        ...task,
        status: "running" as const,
        attempts: task.attempts + 1,
        attemptId: generateId(),
        leaseUntil: Date.now() + LEASE_MS,
        dispatched: false,
        errorMessage: undefined,
        updatedAt: now,
      };
      await db.postAdoptionTasks.put(nextTask);
      return { task: nextTask, chapter };
    }
  );
  if (!claimed) throw new StalePostAdoptionTaskError();
  if ("output" in claimed && claimed.output) return claimed.output;
  const { task, chapter } = claimed;

  const owns = (latest?: PostAdoptionTask) => latest && mayCommit({
    running: latest.status === "running", attempt: latest.attemptId ?? "", until: latest.leaseUntil ?? 0,
    currentSource: latest.projectId === projectId && latest.chapterId === chapter.id &&
      latest.sourceContentHash === task.sourceContentHash,
    dispatch: latest.dispatched === false ? "not_sent" : "sent",
  }, task.attemptId!, Date.now());
  // 定稿事务可同步推进任务的修订。仍须核对任务租约、最新修订和发送时的原文。
  const sameSource = (latest: PostAdoptionTask, source: Chapter) =>
    source.projectId === projectId && source.revision === latest.sourceRevision &&
    source.contentHash === task.sourceContentHash && source.content === chapter.content &&
    source.globalNumber === chapter.globalNumber && source.volumeId === chapter.volumeId &&
    source.volumeNumber === chapter.volumeNumber && source.title === chapter.title;
  const markDispatch = async () => db.transaction("rw", [db.postAdoptionTasks, db.chapters], async () => {
    const latest = await db.postAdoptionTasks.get(task.id);
    const source = await db.chapters.get(chapter.id);
    if (!latest || !owns(latest) || !source || !sameSource(latest, source))
      throw new AIError("任务已过期，请刷新核对。");
    await db.postAdoptionTasks.update(task.id, {
      dispatched: true, leaseUntil: Date.now() + LEASE_MS, updatedAt: new Date().toISOString(),
    });
    return [{ sourceType: "chapter" as const, sourceId: source.id, revision: source.revision,
      title: source.title, contentHash: source.contentHash }];
  });
  const heartbeat = setInterval(() => { void markDispatch().catch(() => clearInterval(heartbeat)); }, LEASE_MS / 3);
  try {
    const content = await runText({
      config, projectId, targetId: chapter.id, logicalRunId: task.id, attemptId: task.attemptId,
      kind: "chapter_summary", messages: chapterMemoryPrompt(chapter.content, chapter.globalNumber),
    }, markDispatch);
    if (!content.trim()) throw new Error("模型没有返回章节记忆");

    const committed = await db.transaction(
      "rw",
      [db.postAdoptionTasks, db.chapters, db.documents],
      async () => {
        const currentTask = await db.postAdoptionTasks.get(task.id);
        if (!owns(currentTask)) return undefined;
        const currentChapter = await db.chapters.get(chapter.id);
        if (
          !currentTask ||
          !currentChapter ||
          !sameSource(currentTask, currentChapter)
        ) {
          if (currentTask) {
            await db.postAdoptionTasks.update(task.id, {
              status: "stale",
              errorMessage: "生成期间来源章节发生变化",
              updatedAt: new Date().toISOString(),
            });
          }
          return undefined;
        }

        const now = new Date().toISOString();
        const sourceRefs: NovelDocument["sourceRefs"] = [
          {
            sourceType: "chapter",
            sourceId: currentChapter.id,
            revision: currentChapter.revision,
            contentHash: currentChapter.contentHash,
          },
        ];
        let memory = currentChapter.memoryDocumentId
          ? await db.documents.get(currentChapter.memoryDocumentId)
          : undefined;
        if (memory && memory.projectId === projectId && memory.type === "chapter_memory" &&
            memory.volumeId === currentChapter.volumeId && memory.status !== "archived") {
          const wasChanged = memory.content !== content;
          memory = {
            ...memory,
            revision: memory.revision + 1,
            content,
            contentHash: hashText(content),
            sourceRefs,
            stale: false,
            updatedAt: now,
          };
          await db.documents.put(memory);
          if (wasChanged) {
            await invalidateDerivedDocuments(
              projectId,
              [{ sourceType: "document", sourceId: memory.id }],
              now
            );
          }
        } else {
          memory = {
            id: generateId(),
            version: 1,
            revision: 1,
            contentHash: hashText(content),
            projectId,
            volumeId: currentChapter.volumeId,
            title: `${currentChapter.title} - 章节记忆`,
            type: "chapter_memory",
            tags: [],
            priority: "high",
            status: "draft",
            content,
            sourceRefs,
            stale: false,
            createdAt: now,
            updatedAt: now,
          };
          await db.documents.add(memory);
          await db.chapters.put({
            ...currentChapter,
            memoryDocumentId: memory.id,
            updatedAt: now,
          });
        }
        await db.postAdoptionTasks.update(task.id, {
          status: "succeeded",
          leaseUntil: undefined,
          outputDocumentId: memory.id,
          errorMessage: undefined,
          updatedAt: now,
        });
        return memory;
      }
    );
    if (!committed) throw new StalePostAdoptionTaskError();
    return committed;
  } catch (error) {
    if (!(error instanceof StalePostAdoptionTaskError)) {
      await db.transaction("rw", db.postAdoptionTasks, async () => {
        if (!owns(await db.postAdoptionTasks.get(task.id))) return;
        await db.postAdoptionTasks.update(task.id, {
          status: error instanceof UncertainRun || !(error instanceof AIError || error instanceof DOMException)
            ? "verify" : "failed", leaseUntil: undefined,
          errorMessage: error instanceof Error ? error.message : "请求结果未知，请核对。",
          updatedAt: new Date().toISOString(),
        });
      });
    }
    throw error;
  } finally {
    clearInterval(heartbeat);
  }
}

export async function listPostAdoptionTasks(
  projectId: string, chapterId?: string
): Promise<PostAdoptionTask[]> {
  const tasks = await db.postAdoptionTasks
    .where(chapterId ? "chapterId" : "projectId")
    .equals(chapterId ?? projectId)
    .filter(task => task.projectId === projectId)
    .reverse()
    .sortBy("createdAt");
  return tasks.map(task => ({ ...task, status: taskState(task) }));
}

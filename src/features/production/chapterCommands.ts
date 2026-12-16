import { finalIssue } from "../../domain/writingRules.ts";
import { generateId } from "../../lib/id.ts";
import { createDocument, getDocument, updateDocument } from "../documents/documentStore.ts";
import { db } from "#workbench-db";
import { createChapterGroup, getChapterGroupByChapterId, updateChapterGroup } from "../workbench/chapterGroupStore.ts";
import { completeChapterPlan, getChapterPlan, isChapterPlanReady, upsertChapterPlan } from "../workbench/chapterPlanStore.ts";
import { createChapter, getChapterInProject, linkChapterMemoryDocument, updateChapter } from "../workbench/chapterStore.ts";
import { createVersion, getVersion } from "../workbench/chapterVersionStore.ts";
import { assertVolumeWritable } from "../workbench/volumeStore.ts";
import type { Chapter, ChapterPlanForm } from "../workbench/workbenchTypes.ts";
import { completeChapterMemoryTask } from "./chapterMemoryTasks.ts";
import { clearDraft } from "../../lib/autoDraft.ts";

type SaveInput = {
  projectId: string;
  targetId: string;
  expectedRevision: number;
  volumeId?: string;
  title: string;
  content: string;
  userIdea: string;
  contextPackId?: string;
  contextPackText: string;
  removedSectionIds: string[];
  draftRevision?: number;
  pendingPlan?: ChapterPlanForm;
  planRevision?: number;
  memory?: { content: string; sourceHash: string };
};

const writeTables = [db.chapters, db.chapterGroups, db.chapterVersions, db.documents,
  db.volumes, db.postAdoptionTasks, db.workspaceDrafts, db.projects, db.chapterPlans];

async function syncGroup(chapter: Chapter, context?: Pick<SaveInput, "contextPackText" | "removedSectionIds">) {
  const group = await getChapterGroupByChapterId(chapter.id);
  const fields = {
    volumeId: chapter.volumeId, title: chapter.title, chapterTitle: chapter.title,
    content: chapter.content, userIdea: chapter.userIdea, ...context,
  };
  if (group) await updateChapterGroup(group.id, fields);
  else {
    const created = await createChapterGroup(chapter.projectId, {
      chapterId: chapter.id, contextPackText: "", removedSectionIds: [], ...fields,
    });
    chapter.chapterGroupId = created.id;
    await db.chapters.update(chapter.id, { chapterGroupId: created.id });
  }
}

async function saveMemory(chapter: Chapter, content: string) {
  const sourceRefs = [{ sourceType: "chapter" as const, sourceId: chapter.id,
    revision: chapter.revision, contentHash: chapter.contentHash }];
  const old = chapter.memoryDocumentId ? await getDocument(chapter.memoryDocumentId) : undefined;
  const memory = old && old.projectId === chapter.projectId && old.volumeId === chapter.volumeId
    && old.type === "chapter_memory" && old.status !== "archived"
    ? await updateDocument(old.id, { content, sourceRefs, stale: false })
    : await createDocument(chapter.projectId, {
        title: `${chapter.title} - 章节记忆`, type: "chapter_memory", volumeId: chapter.volumeId,
        priority: "high", content, sourceRefs,
      });
  await completeChapterMemoryTask(chapter.projectId, chapter, memory.id);
  return linkChapterMemoryDocument(chapter.id, memory.id);
}

export async function saveChapter(input: SaveInput) {
  return db.transaction("rw", writeTables, async () => {
    const { projectId, targetId, expectedRevision, volumeId, content, userIdea, memory } = input;
    if (!content.trim() || !targetId || !await db.projects.get(projectId)) throw new Error("缺少作品或正文。");
    const current = await getChapterInProject(projectId, targetId);
    if ((current?.revision ?? 0) !== expectedRevision || (current && current.volumeId !== volumeId)) {
      throw new Error("正式正文已更新，请另存编辑副本并重新核对。");
    }
    const fields = { title: input.title.trim() || "未命名章节", content, userIdea, volumeId };
    if (current && (content !== current.content || fields.title !== current.title)) {
      const previous = await db.chapterVersions.where("chapterId").equals(targetId)
        .filter(version => version.content === current.content && version.title === current.title).first();
      if (!previous) await createVersion(targetId, current.content, current.title, "pre_save");
    }
    // 重复保存只需同步编辑区和清理草稿。保持定稿状态、记忆任务及修订号。
    const unchanged = current && current.content === content && current.title === fields.title &&
      current.userIdea === userIdea && !input.pendingPlan && !memory;
    let chapter: Chapter;
    if (unchanged) {
      await assertVolumeWritable(projectId, volumeId);
      chapter = current;
    } else {
      chapter = current
        ? await updateChapter(targetId, { ...fields, status: "revised" }, expectedRevision)
        : await createChapter(projectId, { id: targetId, ...fields, contextPackId: input.contextPackId });
    }
    if (input.pendingPlan) {
      await upsertChapterPlan(projectId, {
        ...input.pendingPlan, chapterId: targetId, volumeId, title: chapter.title, status: "draft",
      }, input.planRevision ?? 0);
    }
    if (memory?.content.trim() && memory.sourceHash === chapter.contentHash) {
      chapter = await saveMemory(chapter, memory.content);
    }
    if (!unchanged) await createVersion(chapter.id, content, chapter.title, "manual_save");
    await syncGroup(chapter, { contextPackText: input.contextPackText, removedSectionIds: input.removedSectionIds });
    if (input.draftRevision !== undefined)
      await clearDraft(projectId, current?.id, volumeId, input.draftRevision,targetId);
    return chapter;
  });
}

export async function restoreVersion(projectId: string, chapterId: string, versionId: string,
  expectedRevision: number, draftRevision?: number) {
  return db.transaction("rw", writeTables, async () => {
    const current = await getChapterInProject(projectId, chapterId);
    const version = await getVersion(versionId);
    if (!current || version?.chapterId !== chapterId) throw new Error("找不到本章版本。");
    await createVersion(chapterId, current.content, current.title, "rollback");
    const chapter = await updateChapter(chapterId, {
      title: version.title, content: version.content, status: "revised",
    }, expectedRevision);
    await syncGroup(chapter);
    if (draftRevision !== undefined) await clearDraft(projectId, chapterId, current.volumeId, draftRevision);
    return chapter;
  });
}

export async function finalizeChapter(projectId: string, chapterId: string, seen: Parameters<typeof finalIssue>[1]) {
  return db.transaction("rw", [db.chapters, db.chapterVersions, db.chapterPlans, db.volumes, db.postAdoptionTasks], async () => {
    const current = await getChapterInProject(projectId, chapterId);
    if (!current) throw new Error("章节不存在。");
    await assertVolumeWritable(projectId, current.volumeId);
    const plan = await getChapterPlan(chapterId);
    const issue = finalIssue({ ...current, planRevision: plan?.revision, review: current.reviewStatus === "needs_review" }, seen);
    if (issue) throw new Error(issue);
    if (!plan || plan.projectId !== projectId || plan.volumeId !== current.volumeId ||
        !isChapterPlanReady(plan) || plan.title !== current.title) throw new Error("请重新确认当前标题下的章节计划。");
    if (current.status === "final" && plan.status === "completed") return { chapter: current, plan };
    const now = new Date().toISOString();
    const chapter = { ...current, revision: current.revision + 1, status: "final" as const, updatedAt: now };
    await db.chapters.put(chapter);
    // 定稿只变状态。仅延续这一版正文的未结束任务，保留派发记录和租约。
    await db.postAdoptionTasks.where("chapterId").equals(chapterId)
      .filter(task => task.projectId === projectId && task.sourceRevision === current.revision &&
        task.sourceContentHash === current.contentHash && task.status !== "succeeded" && task.status !== "stale")
      .modify({ sourceRevision: chapter.revision, updatedAt: now });
    await completeChapterPlan(chapterId);
    const completed = await getChapterPlan(chapterId);
    if (completed?.status !== "completed") throw new Error("计划未完成。");
    await db.chapterVersions.add({
      id: generateId(), reason: "finalized", chapterId, title: chapter.title, content: chapter.content,
      chapterRevision: chapter.revision, contentHash: chapter.contentHash, planRevision: completed.revision, createdAt: now,
    });
    return { chapter, plan: completed };
  });
}

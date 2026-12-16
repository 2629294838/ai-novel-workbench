import {retainDeleted} from "../studio/trash.ts";
import { taskState, validMemory } from "../../domain/writingRules.ts";
import { db } from "#workbench-db";
import { generateId } from "../../lib/id.ts";
import type { Chapter } from "./workbenchTypes.ts";
import { countWords, hashText } from "../../lib/contentHash.ts";
import { invalidateDerivedDocuments } from "../production/dependencyInvalidation.ts";
import { ensureChapterMemoryTask } from "../production/chapterMemoryTasks.ts";
import { assertVolumeWritable, invalidateVolumeSummary } from "./volumeStore.ts";

export class ChapterConflictError extends Error {
  constructor(message = "章节已在其他位置发生变化，请刷新后重试。") {
    super(message);
    this.name = "ChapterConflictError";
  }
}

export async function createChapter(
  projectId: string,
  data: {
    id?: string;
    volumeId?: string;
    title?: string;
    userIdea: string;
    content?: string;
    contextPackId?: string;
    chapterGroupId?: string;
    status?: "draft" | "revised";
    memoryDocumentId?: string;
  }
): Promise<Chapter> {
  return db.transaction("rw", [db.chapters, db.postAdoptionTasks, db.volumes, db.documents], async () => {
    await assertVolumeWritable(projectId, data.volumeId);
    const projectChapters = await db.chapters
      .where("projectId")
      .equals(projectId)
      .toArray();
    const globalNumber =
      projectChapters.reduce((max, c) => Math.max(max, c.globalNumber), 0) + 1;

    let volumeNumber = 1;
    if (data.volumeId) {
      const volumeChapters = projectChapters.filter(
        (c) => c.volumeId === data.volumeId
      );
      volumeNumber =
        volumeChapters.reduce((max, c) => Math.max(max, c.volumeNumber), 0) + 1;
    }

    const now = new Date().toISOString();
    const chapter: Chapter = {
      id: data.id ?? generateId(),
      version: 1,
      revision: 1,
      contentHash: hashText(data.content ?? ""),
      wordCount: countWords(data.content ?? ""),
      projectId,
      volumeId: data.volumeId,
      chapterGroupId: data.chapterGroupId,
      globalNumber,
      volumeNumber,
      title: data.title ?? `第 ${globalNumber} 章`,
      content: data.content ?? "",
      userIdea: data.userIdea,
      contextPackId: data.contextPackId,
      memoryDocumentId: data.memoryDocumentId,
      status: data.status === "revised" ? "revised" : "draft",
      reviewStatus: "clear",
      reviewReasons: [],
      createdAt: now,
      updatedAt: now,
    };
    await db.chapters.add(chapter);
    await invalidateVolumeSummary(projectId, chapter.volumeId);
    await ensureChapterMemoryTask(projectId, chapter, now);
    return chapter;
  });
}

export async function listChaptersByProject(
  projectId: string
): Promise<Chapter[]> {
  return db.chapters
    .where("projectId")
    .equals(projectId)
    .reverse()
    .sortBy("globalNumber");
}

export async function listChaptersByVolume(
  volumeId: string
): Promise<Chapter[]> {
  return db.chapters
    .where("volumeId")
    .equals(volumeId)
    .reverse()
    .sortBy("volumeNumber");
}

export async function getChapter(id: string): Promise<Chapter | undefined> {
  return db.chapters.get(id);
}

export async function getChapterInProject(
  projectId: string,
  id: string
): Promise<Chapter | undefined> {
  const chapter = await db.chapters.get(id);
  return chapter?.projectId === projectId ? chapter : undefined;
}

export async function updateChapter(
  id: string,
  changes: Partial<
    Omit<
      Chapter,
      | "id"
      | "version"
      | "revision"
      | "contentHash"
      | "wordCount"
      | "createdAt"
      | "projectId"
    >
  >,
  expectedRevision?: number
): Promise<Chapter> {
  return db.transaction(
    "rw",
    [db.chapters, db.documents, db.postAdoptionTasks, db.volumes],
    async () => {
      const current = await db.chapters.get(id);
      if (!current) throw new Error("章节不存在");
      await assertVolumeWritable(current.projectId, current.volumeId);
      if ("volumeId" in changes && changes.volumeId !== current.volumeId) {
        await assertVolumeWritable(current.projectId, changes.volumeId);
      }
      if (changes.status === "final") throw new Error("请使用定稿流程。");
      if (
        expectedRevision !== undefined &&
        current.revision !== expectedRevision
      ) {
        throw new ChapterConflictError();
      }

      const content = changes.content ?? current.content;
      const changed = content !== current.content || (changes.title !== undefined && changes.title !== current.title);
      const next: Chapter = {
        ...current,
        ...changes,
        status: changes.status ?? (changed ? "revised" : current.status),
        revision: current.revision + 1,
        contentHash: hashText(content),
        wordCount: countWords(content),
        updatedAt: new Date().toISOString(),
      };
      await db.chapters.put(next);
      if (changes.content !== undefined && content !== current.content) {
        const roots: Array<{ sourceType: "chapter" | "document"; sourceId: string }> = [
          { sourceType: "chapter", sourceId: current.id },
        ];
        if (current.memoryDocumentId) {
          roots.push({ sourceType: "document" as const, sourceId: current.memoryDocumentId });
        }
        await invalidateDerivedDocuments(current.projectId, roots, next.updatedAt);
        await invalidateVolumeSummary(current.projectId, current.volumeId);
        await ensureChapterMemoryTask(current.projectId, next, next.updatedAt);
        await markDownstreamChaptersForReview(
          current.projectId,
          current,
          `第 ${current.globalNumber} 章正文已修改`,
          next.updatedAt
        );
      }
      return next;
    }
  );
}

/** 记忆指针是正文的派生关系，不应为了关联它而伪造一次正文修订。 */
export async function linkChapterMemoryDocument(
  chapterId: string,
  memoryDocumentId: string
): Promise<Chapter> {
  return db.transaction("rw", db.chapters, async () => {
    const chapter = await db.chapters.get(chapterId);
    if (!chapter) throw new Error("章节不存在");
    if (chapter.memoryDocumentId === memoryDocumentId) return chapter;
    const next = {
      ...chapter,
      memoryDocumentId,
      updatedAt: new Date().toISOString(),
    };
    await db.chapters.put(next);
    return next;
  });
}

export async function deleteChapter(id: string, projectId?: string, expectedRevision?: number): Promise<void> {
  const chapter = await db.chapters.get(id);
  if (!chapter) return;
  const now = new Date().toISOString();
  await db.transaction(
    "rw",
    [
      db.chapters,
      db.chapterGroups,
      db.chapterVersions,
      db.documents,
      db.productionRuns,
      db.candidates,
      db.postAdoptionTasks,
      db.workspaceDrafts,
      db.chapterPlans,
      db.storyFacts,
      db.volumes,
    ],
    async () => {
      const latest = await db.chapters.get(id);
      if (!latest || latest.revision !== (expectedRevision ?? chapter.revision) ||
          (projectId && latest.projectId !== projectId)) throw new ChapterConflictError();
      if (await db.productionRuns.where("targetId").equals(id).filter(r => ["queued", "running", "verify"].includes(r.status)).first() ||
          await db.postAdoptionTasks.where("chapterId").equals(id).filter(t => ["running", "verify"].includes(taskState(t))).first())
        throw new Error("请在生成记录中处理运行中或待核对的请求，再删除章节。");
      await assertVolumeWritable(chapter.projectId, latest.volumeId);
      await retainDeleted(latest,now);
      await flagAmbiguousFacts(latest, latest.volumeNumber);
      await invalidateVolumeSummary(latest.projectId, latest.volumeId);
      await db.chapters.delete(id);
      await db.chapterGroups.where("chapterId").equals(id).delete();
      await db.chapterVersions.where("chapterId").equals(id).delete();
      if (chapter.memoryDocumentId) {
        await invalidateDerivedDocuments(chapter.projectId, [
          { sourceType: "chapter", sourceId: chapter.id },
          { sourceType: "document", sourceId: chapter.memoryDocumentId },
        ], now);
        await db.documents.update(chapter.memoryDocumentId, {
          status: "archived",
          stale: true,
          updatedAt: now,
        });
      } else {
        await invalidateDerivedDocuments(
          chapter.projectId,
          [{ sourceType: "chapter", sourceId: chapter.id }],
          now
        );
      }
      const pendingCandidates = await db.candidates
        .where("targetId")
        .equals(id)
        .filter((candidate) => candidate.status === "pending")
        .primaryKeys();
      await Promise.all(
        pendingCandidates.map((candidateId) =>
          db.candidates.update(candidateId, { status: "stale", updatedAt: now })
        )
      );
      await db.postAdoptionTasks.where("chapterId").equals(id).modify({
        status: "stale",
        errorMessage: "来源章节已删除",
        updatedAt: now,
      });
      await markDownstreamChaptersForReview(
        chapter.projectId,
        chapter,
        `第 ${chapter.globalNumber} 章已删除`,
        now
      );
      await db.workspaceDrafts.delete(`${chapter.projectId}:${id}`);
      await db.chapterPlans.where("chapterId").equals(id).delete();
    }
  );
}

export async function countChaptersByVolume(volumeId: string): Promise<number> {
  return db.chapters.where("volumeId").equals(volumeId).count();
}

export async function countChaptersWithMemoryByVolume(volumeId: string): Promise<number> {
  const chapters = await db.chapters.where("volumeId").equals(volumeId).toArray();
  const memoryIds = chapters.flatMap((chapter) =>
    chapter.memoryDocumentId ? [chapter.memoryDocumentId] : []
  );
  if (memoryIds.length === 0) return 0;
  const documents = await db.documents.bulkGet(memoryIds);
  const owners = new Map(chapters.map(c => [c.memoryDocumentId, c]));
  return documents.filter(d => validMemory(d, owners.get(d?.id))).length;
}

/** 将早期修改的影响显式交给作者复核，而不是静默假设后文仍然成立。 */
export function downstreamChapters(source: Chapter, chapters: Chapter[], volumes: {id:string;number:number}[]) {
  const volumeNumbers = new Map(volumes.map((volume) => [volume.id, volume.number]));
  const sourceVolumeNumber = source.volumeId ? volumeNumbers.get(source.volumeId) : undefined;
  const isAfterSource = (chapter: Chapter) => {
    if (chapter.id === source.id) return false;
    if (sourceVolumeNumber === undefined || !source.volumeId) {
      return chapter.globalNumber > source.globalNumber;
    }
    const chapterVolumeNumber = chapter.volumeId ? volumeNumbers.get(chapter.volumeId) : undefined;
    if (chapterVolumeNumber === undefined) return false;
    return (
      chapterVolumeNumber > sourceVolumeNumber ||
      (chapterVolumeNumber === sourceVolumeNumber &&
        chapter.volumeNumber > source.volumeNumber)
    );
  };
  return chapters.filter(isAfterSource);
}

export async function markDownstreamChaptersForReview(
  projectId: string,
  source: Chapter,
  reason: string,
  now = new Date().toISOString()
): Promise<void> {
  const [chapters, volumes] = await Promise.all([
    db.chapters.where("projectId").equals(projectId).toArray(),
    db.volumes.where("projectId").equals(projectId).toArray(),
  ]);
  const downstream = downstreamChapters(source, chapters, volumes);
  await Promise.all(
    downstream.map((chapter) => {
      const reasons = [...new Set([...(chapter.reviewReasons ?? []), reason])];
      return db.chapters.update(chapter.id, {
        reviewStatus: "needs_review",
        reviewReasons: reasons,
        updatedAt: now,
      });
    })
  );
}

export async function clearChapterReview(chapterId: string, revision: number, reasons: string[]) {
  await db.transaction("rw", [db.chapters, db.volumes], async () => {
    const current = await db.chapters.get(chapterId);
    if (!current || current.revision !== revision || JSON.stringify(reasons) !== JSON.stringify(current.reviewReasons ?? []))
      throw new ChapterConflictError("复核内容已更新，请刷新后重新核对。");
    await assertVolumeWritable(current.projectId, current.volumeId);
    await db.chapters.update(chapterId, {
      reviewStatus: "clear", reviewReasons: [], updatedAt: new Date().toISOString(),
    });
  });
}

async function flagAmbiguousFacts(chapter: Chapter, from: number) {
  const volume = chapter.volumeId ? await db.volumes.get(chapter.volumeId) : undefined;
  if (!volume) return;
  await db.storyFacts.where("projectId").equals(chapter.projectId)
    .filter(f => f.sourceChapterId === chapter.id ||
      (f.effectiveVolumeNumber === volume.number && f.effectiveChapterNumber >= from))
    .modify(f => { f.needsReview = true; f.revision++; f.updatedAt = new Date().toISOString(); });
}

export async function markChaptersAfterStoryPoint(
  projectId: string,
  effectiveVolumeNumber: number,
  effectiveChapterNumber: number,
  reason: string,
  now = new Date().toISOString()
): Promise<void> {
  const [chapters, volumes] = await Promise.all([
    db.chapters.where("projectId").equals(projectId).toArray(),
    db.volumes.where("projectId").equals(projectId).toArray(),
  ]);
  const volumeNumbers = new Map(volumes.map((volume) => [volume.id, volume.number]));
  await Promise.all(
    chapters
      .filter((chapter) => {
        const chapterVolumeNumber = chapter.volumeId
          ? volumeNumbers.get(chapter.volumeId)
          : undefined;
        return (
          chapterVolumeNumber !== undefined &&
          (chapterVolumeNumber > effectiveVolumeNumber ||
            (chapterVolumeNumber === effectiveVolumeNumber &&
              chapter.volumeNumber > effectiveChapterNumber))
        );
      })
      .map((chapter) =>
        db.chapters.update(chapter.id, {
          reviewStatus: "needs_review",
          reviewReasons: [...new Set([...(chapter.reviewReasons ?? []), reason])],
          updatedAt: now,
        })
      )
  );
}

/** 同卷调序时交换卷内/全书显示编号，并废弃受影响章节的待采纳候选。 */
export async function moveChapterWithinVolume(
  projectId: string,
  chapterId: string,
  direction: "up" | "down"
): Promise<void> {
  await db.transaction("rw", [db.chapters, db.volumes, db.candidates, db.storyFacts, db.documents], async () => {
    const chapter = await db.chapters.get(chapterId);
    if (!chapter || chapter.projectId !== projectId || !chapter.volumeId) {
      throw new Error("只能调整已归属卷的章节顺序");
    }
    await assertVolumeWritable(projectId, chapter.volumeId);
    const peers = (await db.chapters.where("volumeId").equals(chapter.volumeId).toArray())
      .filter((item) => item.projectId === projectId)
      .sort((left, right) => left.volumeNumber - right.volumeNumber);
    const index = peers.findIndex((item) => item.id === chapterId);
    const nextIndex = direction === "up" ? index - 1 : index + 1;
    if (index < 0 || nextIndex < 0 || nextIndex >= peers.length) return;
    const start = peers[Math.min(index, nextIndex)];
    await flagAmbiguousFacts(chapter, start.volumeNumber);
    await markDownstreamChaptersForReview(projectId, start, "前文顺序已调整，请核对事实生效点");
    await invalidateVolumeSummary(projectId, chapter.volumeId);
    // 交换既有编号，保留删章留下的空位，避免重写其他卷（包括已关闭卷）。
    const changedIds = [peers[index].id, peers[nextIndex].id];
    const now = new Date().toISOString();
    for (const [item, slot] of [[peers[index], peers[nextIndex]], [peers[nextIndex], peers[index]]]) {
      const latest = await db.chapters.get(item.id);
      await db.chapters.update(item.id, {
        volumeNumber: slot.volumeNumber, globalNumber: slot.globalNumber,
        revision: item.revision + 1,
        reviewStatus: "needs_review",
        reviewReasons: [...new Set([...(latest?.reviewReasons ?? []), "章节顺序已调整"])],
        updatedAt: now,
      });
    }
    await db.candidates.where("projectId").equals(projectId)
      .filter(candidate => candidate.status === "pending" && changedIds.includes(candidate.targetId))
      .modify({ status: "stale", updatedAt: now });
  });
}

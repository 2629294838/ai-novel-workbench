import { verifyRefinements } from "./refinementSource.ts";
import { getEngine } from "../storage/engine.ts";
import { db } from "#workbench-db";
import { generateId } from "../../lib/id.ts";
import { preflightAdoption, renderContext } from "./contextPreflight.ts";
import { clearDraft } from "../../lib/autoDraft.ts";
import { countWords, hashText } from "../../lib/contentHash.ts";
import type { AdoptionReceipt } from "./productionTypes.ts";
import type { Chapter } from "../workbench/workbenchTypes.ts";
import type { ChapterVersion } from "../workbench/chapterVersionTypes.ts";
import { invalidateDerivedDocuments } from "./dependencyInvalidation.ts";
import { ensureChapterMemoryTask } from "./chapterMemoryTasks.ts";
import { findInvalidSource } from "./sourceValidation.ts";
import { markDownstreamChaptersForReview } from "../workbench/chapterStore.ts";
import { assertVolumeWritable, invalidateVolumeSummary } from "../workbench/volumeStore.ts";

export class CandidateConflictError extends Error {
  constructor(message = "正文或生成依据已变化，请核对并重新构建上下文。") {
    super(message);
    this.name = "CandidateConflictError";
  }
}

export async function adoptChapterCandidate(
  projectId: string,
  candidateId: string,
  editRevision = 0,
  draftRevision?: number
): Promise<{ receipt: AdoptionReceipt; chapter: Chapter }> {
  const result = await db.transaction(
    "rw",
    [
      db.candidates,
      db.productionRuns,
      db.runArtifacts,
      db.adoptionReceipts,
      db.chapters,
      db.chapterVersions,
      db.chapterGroups,
      db.documents,
      db.postAdoptionTasks,
      db.contextSnapshots,
      db.contextPacks,
      db.workspaceDrafts,
      db.volumes,
      db.chapterPlans,
      db.storyFacts,
    ],
    async () => {
      const existingReceipt = await db.adoptionReceipts
        .where("candidateId")
        .equals(candidateId)
        .first();
      if (existingReceipt) {
        const adoptedChapter = await db.chapters.get(existingReceipt.targetId);
        if (!adoptedChapter || adoptedChapter.projectId !== projectId) {
          throw new Error("采纳回执指向的章节不存在");
        }
        return { receipt: existingReceipt, chapter: adoptedChapter, conflict: false };
      }

      const candidate = await db.candidates.get(candidateId);
      if (!candidate || candidate.projectId !== projectId) throw new Error("候选稿不存在");
      if (candidate.status !== "pending") throw new Error("候选稿已处理");
      if ((candidate.edit?.revision ?? 0) !== editRevision) throw new Error("候选编辑版本已变化，请刷新核对。");
      const originalCandidate = { ...candidate };
      candidate.content = candidate.edit?.content ?? candidate.content;
      if (!candidate.content.trim()) throw new Error("候选稿不能为空。");
      candidate.candidateContentHash = hashText(candidate.content);
      await assertVolumeWritable(projectId, candidate.volumeId);

      const snapshot = await db.contextSnapshots.get(candidate.contextSnapshotId);
      if (!snapshot || snapshot.projectId !== projectId) {
        throw new Error("候选稿缺少可验证的上下文快照，不能直接采纳。");
      }
      const pack = snapshot.contextPackId ? await db.contextPacks.get(snapshot.contextPackId) : undefined;
      const removedSectionIds = snapshot.removedSectionIds ?? [];
      const contextPackText = snapshot.manualContextText ?? (pack ? renderContext(pack, removedSectionIds) : "");
      let invalid = snapshot.targetId !== candidate.targetId || (!candidate.fromManuscript && snapshot.contextPackId !== candidate.contextPackId);
      try {
        await verifyRefinements(originalCandidate);
        if(!candidate.fromManuscript) await preflightAdoption({
          ...candidate, chapterId: candidate.operation === "replace" ? candidate.targetId : undefined,
          contextPackText, removedSectionIds, manualContextConfirmed: snapshot.manualContextText !== undefined,
        });
      } catch {
        invalid = true;
      }
      if (invalid || await findInvalidSource(projectId, snapshot.sources)) {
        await db.candidates.update(candidate.id, {
          status: "stale",
          updatedAt: new Date().toISOString(),
        });
        return { receipt: undefined, chapter: undefined, conflict: true };
      }

      const current = await db.chapters.get(candidate.targetId);
      if (candidate.operation === "replace") {
        if (
          !current ||
          current.projectId !== projectId ||
          current.revision !== candidate.baseRevision ||
          current.contentHash !== candidate.baseContentHash
        ) {
          await db.candidates.update(candidate.id, {
            status: "stale",
            updatedAt: new Date().toISOString(),
          });
          return { receipt: undefined, chapter: undefined, conflict: true };
        }
      } else if (current) {
        await db.candidates.update(candidate.id, {
          status: "stale",
          updatedAt: new Date().toISOString(),
        });
        return { receipt: undefined, chapter: undefined, conflict: true };
      }

      const now = new Date().toISOString();
      let chapter: Chapter;
      let fromRevision = 0;
      if (current) {
        fromRevision = current.revision;
        const previousVersion: ChapterVersion = {
          id: generateId(),
          chapterId: current.id,
          content: current.content,
          title: current.title,
          reason: "pre_adoption", chapterRevision: current.revision, contentHash: current.contentHash,
          createdAt: now,
        };
        await db.chapterVersions.add(previousVersion);
        chapter = {
          ...current,
          volumeId: candidate.volumeId,
          title: candidate.title,
          content: candidate.content,
          userIdea: candidate.userIdea,
          contextPackId: candidate.contextPackId,
          status: "revised",
          revision: current.revision + 1,
          contentHash: candidate.candidateContentHash,
          wordCount: countWords(candidate.content),
          updatedAt: now,
        };
        await db.chapters.put(chapter);
        if (current.content !== candidate.content) {
          const roots: Array<{ sourceType: "chapter" | "document"; sourceId: string }> = [
            { sourceType: "chapter", sourceId: current.id },
          ];
          if (current.memoryDocumentId) {
            roots.push({ sourceType: "document" as const, sourceId: current.memoryDocumentId });
          }
          await invalidateDerivedDocuments(projectId, roots, now);
          await markDownstreamChaptersForReview(
            projectId,
            current,
            `第 ${current.globalNumber} 章已采纳新版本`,
            now
          );
        }
      } else {
        const projectChapters = await db.chapters
          .where("projectId")
          .equals(projectId)
          .toArray();
        const globalNumber =
          projectChapters.reduce((maximum, item) => Math.max(maximum, item.globalNumber), 0) + 1;
        const volumeNumber = candidate.volumeId
          ? projectChapters
              .filter((item) => item.volumeId === candidate.volumeId)
              .reduce((maximum, item) => Math.max(maximum, item.volumeNumber), 0) + 1
          : 1;
        chapter = {
          id: candidate.targetId,
          version: 1,
          revision: 1,
          contentHash: candidate.candidateContentHash,
          wordCount: countWords(candidate.content),
          projectId,
          volumeId: candidate.volumeId,
          globalNumber,
          volumeNumber,
          title: candidate.title || `第 ${globalNumber} 章`,
          content: candidate.content,
          userIdea: candidate.userIdea,
          contextPackId: candidate.contextPackId,
          status: "draft",
          createdAt: now,
          updatedAt: now,
        };
        await db.chapters.add(chapter);
        await db.chapterVersions.add({
          id: generateId(),
          chapterId: chapter.id,
          content: chapter.content,
          title: chapter.title,
          reason: "candidate_adoption", chapterRevision: chapter.revision, contentHash: chapter.contentHash,
          createdAt: now,
        });
      }

      const group = await db.chapterGroups.where("chapterId").equals(chapter.id).first();
      if (group) {
        await db.chapterGroups.update(group.id, {
          volumeId: chapter.volumeId,
          ...(candidate.fromManuscript ? {} : {contextPackText, removedSectionIds}),
          title: chapter.title,
          chapterTitle: chapter.title,
          content: chapter.content,
          userIdea: chapter.userIdea,
          updatedAt: now,
        });
      } else {
        const groupId = generateId();
        await db.chapterGroups.add({
          id: groupId,
          version: 1,
          projectId,
          volumeId: chapter.volumeId,
          chapterId: chapter.id,
          title: chapter.title,
          content: chapter.content,
          chapterTitle: chapter.title,
          userIdea: chapter.userIdea,
          contextPackText, removedSectionIds,
          createdAt: now,
          updatedAt: now,
        });
        chapter.chapterGroupId = groupId;
        await db.chapters.put(chapter);
      }

      if (current?.content !== chapter.content) await invalidateVolumeSummary(projectId, chapter.volumeId);
      const postAdoptionTask = await ensureChapterMemoryTask(projectId, chapter, now);
      if (!candidate.revisions?.length && postAdoptionTask?.status === "pending" && getEngine?.().profile("chapter_summary"))
        await db.postAdoptionTasks.update(postAdoptionTask.id, { automatic: true });
      const receipt: AdoptionReceipt = {
        id: generateId(),
        version: 1,
        projectId,
        candidateId: candidate.id,
        targetId: chapter.id,
        fromRevision,
        toRevision: chapter.revision,
        postAdoptionTaskIds: postAdoptionTask ? [postAdoptionTask.id] : [],
        adoptedAt: now,
      };
      if (draftRevision !== undefined) await clearDraft(projectId, current?.id, chapter.volumeId, draftRevision,chapter.id);
      await db.adoptionReceipts.add(receipt);
      await db.candidates.update(candidate.id, { status: "adopted", updatedAt: now });
      return { receipt, chapter, conflict: false };
    }
  );

  if (result.conflict || !result.receipt || !result.chapter) {
    throw new CandidateConflictError();
  }
  return { receipt: result.receipt, chapter: result.chapter };
}

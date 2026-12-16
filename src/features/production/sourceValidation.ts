import { db } from "#workbench-db";
import type { SourceRevisionRef } from "./productionTypes.ts";

/** 返回第一条失效来源；调用方决定是阻断生成还是把候选标为 stale。 */
export async function findInvalidSource(
  projectId: string,
  sources: SourceRevisionRef[]
): Promise<string | undefined> {
  for (const source of sources) {
    if (source.sourceType === "manual_context") continue;
    if (source.sourceType === "document") {
      const document = await db.documents.get(source.sourceId);
      if (
        !document ||
        document.projectId !== projectId ||
        document.revision !== source.revision ||
        document.contentHash !== source.contentHash ||
        document.stale ||
        document.status === "archived"
      ) {
        return source.title || "一份资料";
      }
      continue;
    }
    if (source.sourceType === "volume") {
      const volume = await db.volumes.get(source.sourceId);
      if (!volume || volume.projectId !== projectId || volume.revision !== source.revision) {
        return source.title || "本卷计划";
      }
      continue;
    }
    if (source.sourceType === "chapter") {
      const chapter = await db.chapters.get(source.sourceId);
      if (
        !chapter ||
        chapter.projectId !== projectId ||
        chapter.revision !== source.revision ||
        chapter.contentHash !== source.contentHash
      ) {
        return source.title || "一章正文";
      }
      continue;
    }
    if (source.sourceType === "chapter_plan") {
      const plan = await db.chapterPlans.get(source.sourceId);
      if (
        !plan ||
        plan.projectId !== projectId ||
        plan.revision !== source.revision ||
        plan.contentHash !== source.contentHash ||
        plan.status === "draft"
      ) {
        return source.title || "章节计划";
      }
      continue;
    }
    if (source.sourceType === "story_fact") {
      const fact = await db.storyFacts.get(source.sourceId);
      if (
        !fact ||
        fact.projectId !== projectId ||
        fact.revision !== source.revision ||
        fact.contentHash !== source.contentHash ||
        fact.needsReview || fact.status !== "confirmed"
      ) {
        return source.title || "一条事实";
      }
    }
  }
  return undefined;
}

export async function assertSourcesCurrent(
  projectId: string,
  sources: SourceRevisionRef[]
): Promise<void> {
  const invalid = await findInvalidSource(projectId, sources);
  if (invalid) throw new Error(`生成依据「${invalid}」已变化，请重新构建上下文后再生成。`);
}

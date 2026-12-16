import { db } from "#workbench-db";
import { generateId } from "../../lib/id.ts";
import type { ChapterGroup } from "./workbenchTypes.ts";

export async function createChapterGroup(
  projectId: string,
  data: {
    chapterId: string;
    volumeId?: string;
    title: string;
    content: string;
    chapterTitle: string;
    userIdea: string;
    contextPackText: string;
    removedSectionIds: string[];
  }
): Promise<ChapterGroup> {
  const now = new Date().toISOString();
  const group: ChapterGroup = {
    id: generateId(),
    version: 1,
    projectId,
    volumeId: data.volumeId,
    chapterId: data.chapterId,
    title: data.title,
    content: data.content,
    chapterTitle: data.chapterTitle,
    userIdea: data.userIdea,
    contextPackText: data.contextPackText,
    removedSectionIds: data.removedSectionIds,
    createdAt: now,
    updatedAt: now,
  };
  await db.chapterGroups.add(group);
  return group;
}

export async function getChapterGroupByChapterId(
  chapterId: string
): Promise<ChapterGroup | undefined> {
  return db.chapterGroups.where("chapterId").equals(chapterId).first();
}

export async function updateChapterGroup(
  id: string,
  changes: Partial<Omit<ChapterGroup, "id" | "version" | "createdAt" | "projectId" | "chapterId">>
): Promise<void> {
  await db.chapterGroups.update(id, {
    ...changes,
    updatedAt: new Date().toISOString(),
  });
}

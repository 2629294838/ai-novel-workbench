import { getEngine } from "../storage/engine.ts";
import { hashText } from "../../lib/contentHash.ts";
import { db } from "#workbench-db";
import { generateId } from "../../lib/id.ts";
import type { ChapterVersion } from "./chapterVersionTypes.ts";

const MAX_VERSIONS_PER_CHAPTER = 20;

export async function createVersion(
  chapterId: string,
  content: string,
  title: string,
  reason: ChapterVersion["reason"]
): Promise<ChapterVersion> {
  const version: ChapterVersion = {
    id: generateId(),
    chapterId,
    content,
    title,
    reason,
    createdAt: new Date().toISOString(),
  };
  if (getEngine) {
    const chapter = await db.chapters.get(chapterId);
    version.contentHash = hashText(content);
    if (chapter?.content === content && chapter.title === title) version.chapterRevision = chapter.revision;
    await db.chapterVersions.add(version);
    return version;
  }
  await db.chapterVersions.add(version);

  const all = await db.chapterVersions
    .where("chapterId")
    .equals(chapterId)
    .sortBy("createdAt");
  const ordinary = all.filter(item => item.reason !== "finalized" && item.reason !== "conflict");
  if (ordinary.length > MAX_VERSIONS_PER_CHAPTER) {
    const toDelete = ordinary
      .slice(0, ordinary.length - MAX_VERSIONS_PER_CHAPTER)
      .map((item) => item.id);
    await db.chapterVersions.bulkDelete(toDelete);
  }

  return version;
}

export async function listVersionsByChapter(
  chapterId: string
): Promise<ChapterVersion[]> {
  return db.chapterVersions
    .where("chapterId")
    .equals(chapterId)
    .reverse()
    .sortBy("createdAt");
}

export async function getVersion(
  id: string
): Promise<ChapterVersion | undefined> {
  return db.chapterVersions.get(id);
}

export async function deleteChapterVersion(projectId: string, chapterId: string, versionId: string) {
  await db.transaction("rw", [db.chapters, db.chapterVersions], async () => {
    const chapter = await db.chapters.get(chapterId);
    const version = await db.chapterVersions.get(versionId);
    if (!chapter || chapter.projectId !== projectId || !version || version.chapterId !== chapterId)
      throw new Error("版本已变化，请核对后重试。");
    await db.chapterVersions.delete(versionId);
  });
}

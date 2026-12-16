import { revisionFields } from "../../domain/writingRules.ts";
import { hashText } from "../../lib/contentHash.ts";
import { generateId } from "../../lib/id.ts";
import { db } from "#workbench-db";
import { markChaptersAfterStoryPoint } from "../workbench/chapterStore.ts";
import type { StoryFact, StoryFactStatus } from "./storyTypes.ts";

export type StoryFactInput = Pick<
  StoryFact,
  | "volumeId"
  | "effectiveVolumeNumber"
  | "effectiveChapterNumber"
  | "kind"
  | "subject"
  | "predicate"
  | "value"
  | "knownBy"
  | "visibility"
  | "status"
  | "sourceChapterId"
  | "sourceContentHash"
  | "notes"
>;

function factContent(input: StoryFactInput): string {
  return JSON.stringify({
    effectiveVolumeNumber: input.effectiveVolumeNumber,
    effectiveChapterNumber: input.effectiveChapterNumber,
    kind: input.kind,
    subject: input.subject.trim(),
    predicate: input.predicate.trim(),
    value: input.value.trim(),
    visibility:input.visibility,
    knownBy: input.knownBy.map((item) => item.trim()).filter(Boolean),
    status: input.status,
    notes: input.notes?.trim() ?? "",
  });
}

export function formatStoryFact(fact: StoryFact): string {
  const knowledge = fact.knownBy.length ? `；知情者：${fact.knownBy.join("、")}` : "";
  return `[${fact.kind}] ${fact.subject} ${fact.predicate} ${fact.value}${knowledge}`;
}

export async function listStoryFacts(projectId: string): Promise<StoryFact[]> {
  return db.storyFacts.where("projectId").equals(projectId).reverse().sortBy("updatedAt");
}

export async function upsertStoryFact(
  projectId: string,
  input: StoryFactInput,
  id?: string,
  expectedRevision?: number
): Promise<StoryFact> {
  return db.transaction("rw", [db.storyFacts, db.chapters, db.volumes], async () => {
    if (input.volumeId && (await db.volumes.get(input.volumeId))?.projectId !== projectId)
      throw new Error("事实所属卷已删除或不属于当前作品。");
    const existing = id ? await db.storyFacts.get(id) : undefined;
    if (existing && existing.projectId !== projectId) throw new Error("事实不属于当前作品");
    if (expectedRevision !== undefined && existing?.revision !== expectedRevision) {
      throw new Error("事实已在其他位置修改，请刷新后重试。");
    }
    if (!input.subject.trim() || !input.predicate.trim() || !input.value.trim()) {
      throw new Error("请完整填写事实的主体、关系和内容。");
    }
    const now = new Date().toISOString();
    const anchor = input.visibility ? (await db.chapters.where("projectId").equals(projectId).toArray())
      .find(c => c.volumeId === input.volumeId && c.volumeNumber === input.effectiveChapterNumber) : undefined;
    if (input.visibility && !anchor) throw new Error("请指定已保存的生效章节，再设置正文可见性。");
    const normalized: StoryFactInput = {
      volumeId: input.volumeId,
      kind: input.kind,
      status: input.status,
      sourceChapterId: input.sourceChapterId,
      sourceContentHash: input.sourceContentHash,
      effectiveVolumeNumber: Math.max(1, Math.floor(input.effectiveVolumeNumber || 1)),
      effectiveChapterNumber: Math.max(1, Math.floor(input.effectiveChapterNumber || 1)),
      subject: input.subject.trim(),
      predicate: input.predicate.trim(),
      value: input.value.trim(),
      visibility:input.visibility,
      knownBy: input.knownBy.map((item) => item.trim()).filter(Boolean),
      notes: input.notes?.trim() || undefined,
    };
    const next: StoryFact = {
      id: existing?.id ?? generateId(),
      version: existing?.version ?? 1,
      projectId,
      ...normalized,
      afterChapterId: anchor?.id,
      ...revisionFields(existing, hashText(factContent(normalized))),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    await db.storyFacts.put(next);
    const changed = !existing || existing.needsReview || existing.contentHash !== next.contentHash;
    if (changed && (existing?.status === "confirmed" || next.status === "confirmed")) {
      // 生效点向后移动时，旧位置到新位置之间的章节也失去了此前注入的事实。
      // 因此从旧/新两者中较早的时间点开始复核，而不是只看新位置。
      const previousPoint = existing?.status === "confirmed"
        ? {
            volume: existing.effectiveVolumeNumber,
            chapter: existing.effectiveChapterNumber,
          }
        : undefined;
      const nextPoint = next.status === "confirmed"
        ? {
            volume: next.effectiveVolumeNumber,
            chapter: next.effectiveChapterNumber,
          }
        : undefined;
      const earliestPoint = previousPoint && nextPoint
        ? previousPoint.volume < nextPoint.volume ||
          (previousPoint.volume === nextPoint.volume && previousPoint.chapter <= nextPoint.chapter)
          ? previousPoint
          : nextPoint
        : previousPoint ?? nextPoint;
      if (!earliestPoint) return next;
      await markChaptersAfterStoryPoint(
        projectId,
        earliestPoint.volume,
        earliestPoint.chapter,
        `事实账本「${next.subject} ${next.predicate}」已更新`,
        now
      );
    }
    return next;
  });
}

export async function setStoryFactStatus(
  projectId: string,
  id: string,
  status: StoryFactStatus
): Promise<StoryFact> {
  const fact = await db.storyFacts.get(id);
  if (!fact || fact.projectId !== projectId) throw new Error("事实不存在");
  return upsertStoryFact(projectId, { ...fact, status }, id, fact.revision);
}

export async function deleteStoryFact(projectId: string, id: string): Promise<void> {
  const fact = await db.storyFacts.get(id);
  if (!fact || fact.projectId !== projectId) return;
  await db.transaction("rw", [db.storyFacts, db.chapters, db.volumes], async () => {
    await db.storyFacts.delete(id);
    if (fact.status === "confirmed") {
      await markChaptersAfterStoryPoint(
        projectId,
        fact.effectiveVolumeNumber,
        fact.effectiveChapterNumber,
        `事实账本「${fact.subject} ${fact.predicate}」已删除`
      );
    }
  });
}

import { orderedChapters } from "./readingCopy.ts";
import { db } from "#workbench-db";
import { id, requireBook, stamp } from "./store.ts";
import { trash } from "./trash.ts";
import { repository } from "../memory/port.ts";
import { chronology, timeIssue, conflicts, identify } from "../memory/timeline.ts";
import { exceptions, proof } from "./continuity.ts";
import { readSchedule, detachSchedule } from "./schedule.ts";
import { assertVolumeWritable, invalidateVolumeSummary } from "../workbench/volumeStore.ts";
import { createChapter, markDownstreamChaptersForReview } from "../workbench/chapterStore.ts";
import { ensureChapterMemoryTask } from "../production/chapterMemoryTasks.ts";
import { outlines, boards } from "./planning.ts";
export async function getDelivery(p: string) {
  const project = await requireBook(p);
  const [volumes, chapters, documents, plans] = await Promise.all([
    db.volumes.where("projectId").equals(p).sortBy("number"),
    db.chapters.where("projectId").equals(p).toArray(),
    db.documents.where("projectId").equals(p).toArray(),
    db.chapterPlans.where("projectId").equals(p).toArray(),
  ]);
  const order = chronology(chapters, volumes);
  const { facts, orderRevision, entities } = repository().load(p);
  const conflictsSet = conflicts(facts, order),
    schedule = readSchedule(p);
  const issues: { chapter: string; label: string; quote: string; exception?: string }[] = [];
  for (const f of facts) {
    if (["archived", "rejected"].includes(f.status)) continue;
    const slot = schedule.get(f.id);
    if (slot?.archived) continue;
    const source = (f.sourceType === "chapter" ? chapters : documents).find((c) => c.id === f.sourceId);
    const saved = exceptions.get(p, f.id);
    const exception = saved?.basis === proof(f, orderRevision) ? saved.reason : undefined;
    const add = (label: string, chapter = f.after) =>
      issues.push({ chapter, label: f.subject + " · " + label, quote: f.quote, exception });
    if (
      f.stale ||
      source?.contentHash !== f.sourceHash ||
      source.revision !== f.sourceRevision ||
      source.status === "archived" ||
      ("stale" in source && source.stale)
    )
      add("引用证据已失效");
    const time = timeIssue(f, order);
    if (time || f.issue) add(time || f.issue!);
    if (f.status === "conflict" || conflictsSet.has(f.id))
      add(f.kind === "item" ? "物品归属重叠" : "人物状态有冲突");
    if (f.status !== "confirmed") add("尚未核准");
    if (
      f.kind === "knowledge" &&
      !f.public &&
      (!f.reader || !f.learned.length || f.learned.some((k) => !identify(k.who, entities)))
    )
      add("核对读者与人物知情范围");
    if (f.kind === "thread") {
      const closed = slot?.closed;
      const evidence = chapters.find((c) => c.id === closed?.chapter);
      const valid =
        closed &&
        evidence?.revision === closed.revision &&
        evidence.contentHash === closed.hash &&
        order.has(evidence.id);
      if (closed && !valid) add("回收证据已失效");
      const target = slot ? slot.target : f.due;
      if (!f.resolved && !valid)
        add(
          target && order.has(target) ? "已到回收章，尚未确认" : "未回收",
          target && order.has(target) ? target : f.after,
        );
    }
  }
  const rows = await Promise.all(
    orderedChapters(chapters, volumes).map(async (c) => {
      if (c.reviewStatus === "needs_review")
        issues.push({ chapter: c.id, label: "正文待复核", quote: c.reviewReasons?.join("、") ?? "" });
      if (!plans.some((a) => a.chapterId === c.id && a.status !== "draft"))
        issues.push({ chapter: c.id, label: "尚无确认计划", quote: "" });
      const versions = await db.chapterVersions.where("chapterId").equals(c.id).toArray();
      return {
        id: c.id,
        title: c.title,
        content: c.content,
        status: c.status,
        reviewStatus: c.reviewStatus,
        volumeId: c.volumeId,
        volume: c.volume,
        versions,
        number: c.number,
      };
    }),
  );
  const deleted = trash.list(p).map(({ time, key, chapter, versions, plan, draft }) => ({
    time,
    key,
    title: chapter.title,
    content: chapter.content,
    versions: versions.length,
    plan: !!plan,
    draft: !!draft,
  }));
  return {
    title: project.title,
    rows,
    issues,
    volumes: volumes.filter((v) => v.status !== "archived").map(({ id, title }) => ({ id, title })),
    deleted,
    stamp: stamp(rows.map((c) => [c.id, c.content, c.status, c.reviewStatus])),
  };
}
export async function copyVersion(p: string, chapter: string, version: string) {
  await requireBook(p);
  const c = await db.chapters.get(id.parse(chapter)),
    v = await db.chapterVersions.get(id.parse(version));
  if (c?.projectId !== p || v?.chapterId !== chapter) throw Error("所选版本不属于本章。");
  const owner = c.volumeId ? await db.volumes.get(c.volumeId) : undefined;
  await createChapter(p, {
    volumeId: owner?.projectId === p && ["active", "planned"].includes(owner.status) ? owner.id : undefined,
    title: v.title + " · 旧版副本",
    content: v.content,
    userIdea: "",
  });
  return getDelivery(p);
}
export async function restoreDeleted(p: string, key: string, copy = false) {
  await requireBook(p);
  const d = trash.get(p, id.parse(key));
  if (!d || d.chapter.projectId !== p) throw Error("回收记录已失效。");
  const c = d.chapter;
  if (copy === true) {
    const v = await db.volumes.get(c.volumeId ?? "");
    await createChapter(p, {
      volumeId: v?.projectId === p && ["active", "planned"].includes(v.status) ? v.id : undefined,
      title: c.title + " · 恢复副本",
      content: c.content,
      userIdea: c.userIdea,
    });
    return getDelivery(p);
  }
  await assertVolumeWritable(p, c.volumeId);
  if (
    (await db.chapters.get(c.id)) ||
    (await db.chapterPlans.where("chapterId").equals(c.id).first()) ||
    (await db.workspaceDrafts.get(p + ":" + c.id))
  )
    throw Error("原编号已被使用，请恢复为副本。");
  const now = new Date().toISOString();
  const peers = await db.chapters.where("projectId").equals(p).toArray();
  const moveGlobal = peers.some((x) => x.globalNumber === c.globalNumber);
  const moveVolume = peers.some((x) => x.volumeId === c.volumeId && x.volumeNumber === c.volumeNumber);
  for (const x of peers) {
    const g = moveGlobal && x.globalNumber >= c.globalNumber;
    const v = moveVolume && x.volumeId === c.volumeId && x.volumeNumber >= c.volumeNumber;
    if (g || v)
      await db.chapters.update(x.id, {
        globalNumber: x.globalNumber + Number(g),
        volumeNumber: x.volumeNumber + Number(v),
      });
  }
  const restored = {
    ...c,
    revision: c.revision + 1,
    updatedAt: now,
    reviewStatus: "needs_review" as const,
    reviewReasons: ["从回收站恢复，需核对记忆和章序"],
    memoryDocumentId: undefined,
  };
  await db.chapters.add(restored);
  if (d.groups.length) await db.chapterGroups.bulkAdd(d.groups);
  if (d.versions.length) await db.chapterVersions.bulkAdd(d.versions);
  if (d.plan) await db.chapterPlans.add(d.plan);
  if (d.draft) await db.workspaceDrafts.add({ ...d.draft, baseRevision: restored.revision });
  await ensureChapterMemoryTask(p, restored, now);
  await markDownstreamChaptersForReview(p, restored, "前章从回收站恢复", now);
  await invalidateVolumeSummary(p, c.volumeId);
  trash.remove(p, key);
  return getDelivery(p);
}
export async function purgeDeleted(p: string, key: string, typed: string) {
  await requireBook(p);
  const d = trash.get(p, id.parse(key));
  if (!d || typed !== d.chapter.title) throw Error("请逐字输入要彻底删除的章名。");
  const c = d.chapter;
  if (!(await db.chapters.get(c.id)) && !(await db.chapterPlans.where("chapterId").equals(c.id).first())) {
    detachSchedule(p, c.id);
    outlines.remove(p, c.id);
    const b = c.volumeId ? boards.get(p, c.volumeId) : undefined;
    if (b && b.cards.some((r) => r.target === c.id))
      boards.save(p, { ...b, version: b.version + 1, cards: b.cards.filter((r) => r.target !== c.id) }, b.volume);
  }
  trash.remove(p, key);
  return getDelivery(p);
}

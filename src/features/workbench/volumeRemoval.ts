import {settings} from "../memory/settingCommands.ts";
import {optionalStore} from "../studio/store.ts";
import {detachSchedule} from "../studio/schedule.ts";
import { db } from "#workbench-db";
import { taskState } from "../../domain/writingRules.ts";
import { hashText } from "../../lib/contentHash.ts";
import { invalidateDerivedDocuments } from "../production/dependencyInvalidation.ts";
import { markChaptersAfterStoryPoint } from "./chapterStore.ts";
import { assertVolumeWritable, listVolumes } from "./volumeStore.ts";

const tables = [
  db.projects, db.volumes, db.chapters, db.chapterGroups, db.chapterVersions, db.chapterPlans,
  db.workspaceDrafts, db.volumePlanningSessions, db.documents, db.storyFacts,
  db.postAdoptionTasks, db.productionRuns, db.candidates,
];

async function contents(projectId: string, volumeId: string) {
  const volume = await db.volumes.get(volumeId);
  if (!volume || volume.projectId !== projectId) throw new Error("该卷不存在或不属于当前作品。");
  await assertVolumeWritable(projectId, volumeId);
  const [chapters, plans, docs, sessions, drafts, groups, candidates, tasks, runs] = await Promise.all([
    db.chapters.where("volumeId").equals(volumeId).toArray(),
    db.chapterPlans.where("volumeId").equals(volumeId).toArray(),
    db.documents.where("volumeId").equals(volumeId).toArray(),
    db.volumePlanningSessions.where("volumeId").equals(volumeId).toArray(),
    db.workspaceDrafts.where("projectId").equals(projectId).toArray(),
    db.chapterGroups.where("projectId").equals(projectId).toArray(),
    db.candidates.where("projectId").equals(projectId).toArray(),
    db.postAdoptionTasks.where("projectId").equals(projectId).toArray(),
    db.productionRuns.where("projectId").equals(projectId).toArray(),
  ]);
  if ([...chapters, ...plans, ...docs, ...sessions].some(row => row.projectId !== projectId))
    throw new Error("本卷存在跨作品引用，请先核对。");
  const ids = new Set(chapters.map(ch => ch.id));
  const targets = new Set([...ids, ...plans.map(plan => plan.chapterId), volumeId]);
  const related = drafts.filter(d => d.volumeId === volumeId || !!d.chapterId && ids.has(d.chapterId));
  for (const draft of related) if (draft.targetChapterId) targets.add(draft.targetChapterId);
  const jobs = tasks.filter(task => ids.has(task.chapterId));
  if (runs.some(run => (targets.has(run.targetId) || run.seed?.volumeId === volumeId) &&
        ["queued", "running", "verify"].includes(run.status)) ||
      jobs.some(task => ["running", "verify"].includes(taskState(task))))
    throw new Error("本卷有运行中或待核对的请求。请先在生成记录中处理。");
  const history = ids.size ? await db.chapterVersions.where("chapterId").anyOf([...ids]).primaryKeys() : [];
  const batch = {
    volume, history, chapters, plans, docs, sessions, drafts: related, jobs,
    future:optionalStore()?.get("board",projectId,volumeId),
    scenes:[...targets].map(id=>optionalStore()?.get("scenes",projectId,id)),
    references:settings()?.list(projectId).rules.filter(r=>r.ownerVolume===volumeId||r.scopeVolume===volumeId||[r.target,r.after,r.until].some(id=>id&&targets.has(id)))??[],
    groups: groups.filter(g => g.volumeId === volumeId || ids.has(g.chapterId)),
    pending: candidates.filter(c => (c.volumeId === volumeId || targets.has(c.targetId)) && c.status === "pending"),
  };
  return { ...batch, stamp: hashText(JSON.stringify(batch)) };
}

export async function getVolumeRemoval(projectId: string, volumeId: string) {
  return db.transaction("r", tables, async () => {
    const batch = await contents(projectId, volumeId);
    return {
      stamp: batch.stamp, title: batch.volume.title, chapters: batch.chapters.length, versions: batch.history.length,
      documents: batch.docs.length, plans: batch.plans.length, drafts: batch.drafts.length,
      messages: batch.sessions.reduce((total, s) => total + s.messages.length, 0),
      candidates: batch.pending.length,references:batch.references.length,
    };
  });
}

export async function deleteVolume(projectId: string, volumeId: string, stamp: string) {
  return db.transaction("rw", tables, async () => {
    const batch = await contents(projectId, volumeId);
    if (batch.stamp !== stamp) throw new Error("本卷内容已变化，请重新核对删除范围。");
    const { volume, chapters, plans, docs, sessions, drafts, groups, pending, jobs } = batch;
    const now = new Date().toISOString();
    const ids = new Set(chapters.map(ch => ch.id));
    await invalidateDerivedDocuments(projectId, [
      { sourceType: "volume", sourceId: volumeId },
      ...docs.map(d => ({ sourceType: "document" as const, sourceId: d.id })),
      ...chapters.map(ch => ({ sourceType: "chapter" as const, sourceId: ch.id })),
    ], now);
    // Historical inputs, adoption receipts and the fact ledger remain traceable.
    const affected = await db.storyFacts.where("projectId").equals(projectId).filter(f =>
      f.volumeId === volumeId || f.effectiveVolumeNumber === volume.number ||
      !!f.sourceChapterId && ids.has(f.sourceChapterId)).toArray();
    for (const fact of affected) {
      await db.storyFacts.update(fact.id, {
        volumeId: fact.volumeId === volumeId ? undefined : fact.volumeId,
        needsReview: true, revision: fact.revision + 1, updatedAt: now,
      });
    }
    if (chapters.length || affected.length)
      await markChaptersAfterStoryPoint(projectId, volume.number, 0, `第 ${volume.number} 卷已删除，请核对衔接`, now);
    for (const candidate of pending)
      await db.candidates.update(candidate.id, { status: "stale", updatedAt: now });
    await db.chapterVersions.bulkDelete(batch.history);
    await db.chapterGroups.bulkDelete(groups.map(g => g.id));
    await db.chapterPlans.bulkDelete(plans.map(p => p.id));
    await db.workspaceDrafts.bulkDelete(drafts.map(d => d.id));
    await db.postAdoptionTasks.bulkDelete(jobs.map(t => t.id));
    await db.documents.bulkDelete(docs.map(d => d.id));
    await db.volumePlanningSessions.bulkDelete(sessions.map(s => s.id));
    const port=optionalStore();
    if(port){
      port.remove("board",projectId,volumeId);
      for(const session of sessions)port.remove("summary",projectId,session.id);
      for(const target of new Set([...ids,...plans.map(a=>a.chapterId)])){
        port.remove("scenes",projectId,target);
        detachSchedule(projectId,target);
      }
    }
    await db.chapters.bulkDelete([...ids]);
    await db.volumes.delete(volumeId);
    const project = await db.projects.get(projectId);
    if (project?.activeVolumeId === volumeId) {
      const remaining = await listVolumes(projectId);
      const next = remaining.find(v => v.status === "active") ?? remaining.find(v => v.status === "planned") ?? remaining.at(-1);
      await db.projects.update(projectId, { activeVolumeId: next?.id, updatedAt: now });
    }
  });
}

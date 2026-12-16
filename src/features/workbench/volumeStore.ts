import { closingIssue, planChanged, validMemory } from "../../domain/writingRules.ts";
import { db } from "#workbench-db";
import { generateId } from "../../lib/id.ts";
import type { Volume } from "./workbenchTypes.ts";
import { createDocument } from "../documents/documentStore.ts";
import { invalidateDerivedDocuments } from "../production/dependencyInvalidation.ts";

export async function createVolume(
  projectId: string,
  data: {
    title: string;
    goal?: string;
    settingScope?: string;
    timeScope?: string;
    mainConflict?: string;
  }
): Promise<Volume> {
  const volumes = await db.volumes
    .where("projectId")
    .equals(projectId)
    .toArray();
  const maxNumber = volumes.reduce((max, v) => Math.max(max, v.number), 0);
  const now = new Date().toISOString();

  const volume: Volume = {
    id: generateId(),
    version: 1,
    revision: 1,
    projectId,
    number: maxNumber + 1,
    title: data.title,
    status: "planned",
    goal: data.goal ?? "",
    settingScope: data.settingScope,
    timeScope: data.timeScope,
    mainConflict: data.mainConflict,
    keyCharacters: [],
    keyLocations: [],
    createdAt: now,
    updatedAt: now,
  };

  await db.transaction("rw", [db.projects, db.volumes, db.documents], async () => {
    await db.volumes.add(volume);
    const current = await db.projects.get(projectId);
    if (!current?.activeVolumeId) await db.projects.update(projectId, { activeVolumeId: volume.id, updatedAt: now });

    // Seed volume documents
    const outline = await createDocument(projectId, {
      title: `${data.title} - 大纲`,
      type: "volume_outline",
      volumeId: volume.id,
      priority: "high",
    });
    await createDocument(projectId, {
      title: `${data.title} - 目标`,
      type: "arc",
      volumeId: volume.id,
      priority: "high",
    });
    await createDocument(projectId, {
      title: `${data.title} - 待处理伏笔`,
      type: "unresolved_thread",
      volumeId: volume.id,
      priority: "medium",
    });
    // Link outline document back to volume
    volume.outlineDocumentId = outline.id;
    await db.volumes.update(volume.id, { outlineDocumentId: outline.id });
  });

  return volume;
}

export async function listVolumes(projectId: string): Promise<Volume[]> {
  return db.volumes
    .where("projectId")
    .equals(projectId)
    .sortBy("number");
}

export async function getVolume(id: string): Promise<Volume | undefined> {
  return db.volumes.get(id);
}

/** 结卷/归档卷不可再悄悄写入正文；重新打开后才允许返修。 */
export async function assertVolumeWritable(
  projectId: string,
  volumeId: string | undefined
): Promise<void> {
  if (!volumeId) return;
  const volume = await db.volumes.get(volumeId);
  if (!volume || volume.projectId !== projectId) throw new Error("章节所属卷不存在或不属于当前作品");
  if (volume.status === "closing" || volume.status === "completed" || volume.status === "archived") {
    throw new Error("本卷已进入结卷或关闭状态，请先在卷管理中重新打开后再修改正文。");
  }
}

export async function getActiveVolume(projectId: string): Promise<Volume | undefined> {
  const project = await db.projects.get(projectId);
  if (project?.activeVolumeId) {
    const selected = await db.volumes.get(project.activeVolumeId);
    if (selected?.projectId === projectId) {
      if (selected.status === "planned") {
        const writing = await db.volumes.where("projectId").equals(projectId).filter(v => v.status === "active").first();
        if (writing) return writing;
      }
      return selected;
    }
  }
  const volumes = await listVolumes(projectId);
  return volumes.find((volume) => volume.status === "active") ?? volumes.at(-1);
}

export async function updateVolume(
  id: string,
  changes: Partial<
    Omit<Volume, "status" | "id" | "version" | "revision" | "createdAt" | "projectId">
  >,
  expectedRevision?: number
): Promise<Volume> {
  return db.transaction("rw", [db.volumes, db.documents], async () => {
    const current = await db.volumes.get(id);
    if (!current) throw new Error("卷不存在");
    if (expectedRevision !== undefined && current.revision !== expectedRevision) {
      throw new Error("本卷已在其他位置发生变化，请刷新后重试。");
    }
    const now = new Date().toISOString();
    const next = { ...current, ...changes, id: current.id, projectId: current.projectId,
      revision: current.revision, status: current.status, updatedAt: now };
    if (planChanged(current, next)) {
      await assertVolumeWritable(current.projectId, id);
      next.revision = (current.revision ?? 1) + 1;
      await invalidateDerivedDocuments(current.projectId, [{ sourceType: "volume", sourceId: current.id }], now);
    }
    await db.volumes.put(next);
    return next;
  });
}

export async function setActiveVolume(
  projectId: string,
  volumeId: string
): Promise<void> {
  await db.transaction("rw", [db.projects, db.volumes], async () => {
    const now = new Date().toISOString();
    const volume = await db.volumes.get(volumeId);
    if (!volume || volume.projectId !== projectId) throw new Error("卷不存在或不属于当前项目");
    if (volume.status === "completed" || volume.status === "archived" || volume.status === "closing") {
      throw new Error("本卷正在结卷或已经关闭；请先重新打开后再继续创作。");
    }
    await db.volumes.where("projectId").equals(projectId)
      .filter(other => other.id !== volumeId && other.status === "active")
      .modify({ status: "planned", updatedAt: now });
    await db.volumes.update(volumeId, { status: "active", updatedAt: now });
    await db.projects.update(projectId, { activeVolumeId: volumeId, updatedAt: now });
  });
}

/** 章节集合或顺序变化无法仅靠已有文档的 sourceRefs 检出。 */
export async function invalidateVolumeSummary(projectId: string, volumeId?: string) {
  if (!volumeId) return;
  const volume = await db.volumes.get(volumeId);
  if (!volume?.summaryDocumentId || volume.projectId !== projectId) return;
  const doc = await db.documents.get(volume.summaryDocumentId);
  if (!doc || doc.projectId !== projectId || doc.volumeId !== volumeId || doc.type !== "volume_summary") return;
  await db.documents.update(doc.id, { stale: true, updatedAt: new Date().toISOString() });
  await invalidateDerivedDocuments(projectId, [{ sourceType: "document", sourceId: doc.id }]);
}

/** 用于结卷和生成卷总结前的显式质量门槛。 */
export async function getVolumeCompletionIssues(
  volumeId: string,
  options: { requireConfirmedSummary?: boolean } = {}
): Promise<string[]> {
  const volume = await db.volumes.get(volumeId);
  if (!volume) return ["卷不存在"];
  const [chapters, documents, tasks, chapterPlans] = await Promise.all([
    db.chapters.where("volumeId").equals(volumeId).toArray(),
    db.documents.where("volumeId").equals(volumeId).toArray(),
    db.postAdoptionTasks.where("projectId").equals(volume.projectId).toArray(),
    db.chapterPlans.where("projectId").equals(volume.projectId).toArray(),
  ]);
  const plansByChapterId = new Map(
    chapterPlans.map((plan) => [plan.chapterId, plan])
  );
  const issues: string[] = [];
  const outline = volume.outlineDocumentId
    ? documents.find((document) => document.id === volume.outlineDocumentId)
    : documents.find((document) => document.type === "volume_outline");
  if (!volume.goal.trim()) issues.push("尚未填写本卷目标");
  if (!outline?.content.trim() || outline.projectId !== volume.projectId || outline.type !== "volume_outline" || outline.stale || outline.status === "archived") {
    issues.push("卷大纲尚未填写或来源已过期");
  }
  if (chapters.length === 0) issues.push("本卷还没有正式章节");

  for (const chapter of chapters) {
    const memory = chapter.memoryDocumentId
      ? documents.find((document) => document.id === chapter.memoryDocumentId)
      : undefined;
    const plan = plansByChapterId.get(chapter.id);
    const issue = closingIssue(chapter.status === "final", validMemory(memory, chapter),
      plan?.status === "completed" && plan.volumeId === volume.id, chapter.reviewStatus === "needs_review");
    if (issue) issues.push(`第 ${chapter.volumeNumber} 章${issue}`);
  }

  const outstandingTasks = tasks.filter(
    (task) =>
      chapters.some((chapter) => chapter.id === task.chapterId) &&
      (task.status === "pending" || task.status === "running" || task.status === "failed" || task.status === "verify")
  );
  for (const task of outstandingTasks) {
    const chapter = chapters.find(c => c.id === task.chapterId);
    issues.push(`第 ${chapter?.volumeNumber} 章记忆任务尚未完成，请在生成记录中处理`);
  }
  if (options.requireConfirmedSummary) {
    const summary = volume.summaryDocumentId
      ? documents.find((document) => document.id === volume.summaryDocumentId)
      : undefined;
    if (
      !summary?.content.trim() ||
      summary.type !== "volume_summary" || summary.projectId !== volume.projectId || summary.stale ||
      summary.status !== "confirmed"
    ) {
      issues.push("尚未确认有效的卷总结与跨卷交接信息");
    }
  }
  return issues;
}

async function transitionVolume(volumeId: string, status: "closing" | "completed") {
  return db.transaction("rw", [db.volumes, db.chapters, db.documents, db.chapterPlans, db.postAdoptionTasks], async () => {
    const volume = await db.volumes.get(volumeId);
    const finishing = status === "completed";
    if (!volume || volume.status !== (finishing ? "closing" : "active"))
      throw new Error(finishing ? "请先进入结卷检查。" : "请先开始本卷创作。");
    const issues = await getVolumeCompletionIssues(volumeId, { requireConfirmedSummary: finishing });
    if (issues.length) throw new Error(`暂不能${finishing ? "完成本卷" : "进入结卷"}：${issues.join("；")}`);
    const next = { ...volume, status, updatedAt: new Date().toISOString() };
    await db.volumes.put(next);
    return next;
  });
}

export const beginVolumeClosing = (volumeId: string) => transitionVolume(volumeId, "closing");
export const completeVolume = (volumeId: string) => transitionVolume(volumeId, "completed");

export async function confirmVolumeSummary(volumeId: string, summaryId: string, revision: number) {
  await db.transaction("rw", [db.volumes, db.documents], async () => {
    const volume = await db.volumes.get(volumeId);
    const summary = await db.documents.get(summaryId);
    if (!volume || volume.summaryDocumentId !== summaryId || !summary || summary.revision !== revision ||
        summary.type !== "volume_summary" || summary.volumeId !== volume.id || summary.projectId !== volume.projectId ||
        !summary.content.trim() || summary.status === "archived" || summary.stale)
      throw new Error("卷总结无效或已更新，请重新核对。");
    await db.documents.update(summaryId, { status: "confirmed", revision: revision + 1, updatedAt: new Date().toISOString() });
  });
}

export async function reopenVolume(projectId: string, volumeId: string): Promise<void> {
  await db.transaction("rw", [db.projects, db.volumes], async () => {
    const volume = await db.volumes.get(volumeId);
    if (!volume || volume.projectId !== projectId) throw new Error("卷不存在或不属于当前项目");
    const now = new Date().toISOString();
    await db.volumes.where("projectId").equals(projectId)
      .filter(other => other.id !== volumeId && other.status === "active")
      .modify({ status: "planned", updatedAt: now });
    await db.volumes.update(volumeId, { status: "active", updatedAt: now });
    await db.projects.update(projectId, { activeVolumeId: volumeId, updatedAt: now });
  });
}

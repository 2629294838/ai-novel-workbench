import { finalStates } from "../memory/volume.ts";
import { db } from "#workbench-db";
import { getVolumeCompletionIssues, updateVolume } from "./volumeStore.ts";
import { createDocument, getDocument, updateDocument } from "../documents/documentStore.ts";
import { generateVolumeSummary } from "../ai/aiBusiness.ts";
import type { Volume } from "./workbenchTypes.ts";
import type { AIProviderConfig } from "../ai/aiTypes.ts";
import type { NovelDocument } from "../documents/documentTypes.ts";

export async function saveVolumeSummary(config: AIProviderConfig, projectId: string, activeVolume: Volume, summaryDoc?: NovelDocument) {
  if (activeVolume.projectId !== projectId) throw new Error("卷不属于当前作品。");
  const order = await db.chapters.where("volumeId").equals(activeVolume.id).sortBy("volumeNumber");
  const summary = await generateVolumeSummary(config, projectId, activeVolume.id);
  await db.transaction("rw", [db.documents, db.volumes, db.chapters, db.chapterPlans, db.postAdoptionTasks], async () => {
    const latest = await db.volumes.get(activeVolume.id);
    const currentOrder = await db.chapters.where("volumeId").equals(activeVolume.id).sortBy("volumeNumber");
    if (order.length !== currentOrder.length || order.some((c, i) =>
      c.id !== currentOrder[i].id || c.revision !== currentOrder[i].revision ||
      c.memoryDocumentId !== currentOrder[i].memoryDocumentId))
      throw new Error("生成期间章节或记忆已发生变化，请重新生成。");
    const issues = await getVolumeCompletionIssues(activeVolume.id);
    if (issues.length || latest?.status !== activeVolume.status || latest.revision !== activeVolume.revision ||
        latest.summaryDocumentId !== activeVolume.summaryDocumentId)
      throw new Error("生成期间卷或章节已变化，请重新核对。");
    if (summary.memoryRefs) {
      const current=await finalStates(projectId,activeVolume.id);
      if (summary.memoryRefs.length!==current.length || current.some(f=>!summary.memoryRefs?.some(r=>r.id===f.id && r.revision===f.revision)))
        throw new Error("生成期间已确认记忆发生变化，请重新生成。");
    }
    for (const source of summary.sourceRefs) {
      const current = await db.documents.get(source.sourceId);
      if (
        !current ||
        current.projectId !== projectId ||
        current.revision !== source.revision ||
        current.contentHash !== source.contentHash ||
        current.stale ||
        current.status === "archived"
      ) {
        throw new Error("卷总结生成期间资料已变化，请重新生成以保证来源一致。");
      }
    }
    const existingSummary = activeVolume.summaryDocumentId
      ? await getDocument(activeVolume.summaryDocumentId)
      : undefined;
    if (existingSummary && (existingSummary.id !== summaryDoc?.id || existingSummary.revision !== summaryDoc.revision))
      throw new Error("卷总结已更新，请刷新核对。");
    const doc = existingSummary
      ? await updateDocument(existingSummary.id, {
          status: "draft",
          content: summary.content,
          sourceRefs: summary.sourceRefs,
          memoryRefs: summary.memoryRefs,
          stale: false,
        })
      : await createDocument(projectId, {
          title: `${activeVolume.title} - 卷总结`,
          type: "volume_summary",
          volumeId: activeVolume.id,
          priority: "high",
          status: "draft",
          content: summary.content,
          sourceRefs: summary.sourceRefs,
          memoryRefs: summary.memoryRefs,
          stale: false,
        });
    await updateVolume(activeVolume.id, { summaryDocumentId: doc.id });
  });
}

import { db } from "#workbench-db";
import { continueVolumePlanningConversation, generateVolumePlanningDraft } from "../ai/aiBusiness.ts";
import type { AIProviderConfig } from "../ai/aiTypes.ts";
import { listDocumentsByProject } from "../documents/documentStore.ts";
import { appendVolumePlanningMessage, saveVolumePlanningDraft } from "./volumePlanningStore.ts";

// The request can finish after its tab closes. A newer turn, draft change or
// cleared conversation must not be overwritten by a delayed reply.
export async function completePlanning(config: AIProviderConfig, projectId: string, volumeId: string,
  lastMessageId: string, kind: "reply" | "draft") {
  const session = await db.volumePlanningSessions.where("volumeId").equals(volumeId).first();
  const last = session?.messages.at(-1);
  const volume = await db.volumes.get(volumeId);
  if (!session || session.projectId !== projectId || !last || last.id !== lastMessageId ||
      !volume || volume.projectId !== projectId || (kind === "reply" && last.role !== "user"))
    throw new Error("卷策划会话已变化，请刷新核对。");
  const docs = await listDocumentsByProject(projectId);
  const result = kind === "draft"
    ? await generateVolumePlanningDraft(config, projectId, volume, docs, session.messages)
    : await continueVolumePlanningConversation(config, projectId, volume, docs, session.messages.slice(0, -1), last.content);
  return db.transaction("rw", [db.volumePlanningSessions, db.volumes], async () => {
    const current = await db.volumePlanningSessions.get(session.id);
    if (!current || current.messages.at(-1)?.id !== lastMessageId || current.updatedAt !== session.updatedAt)
      throw new Error("卷策划会话已更新，本次输出已保留在生成记录。");
    return typeof result === "string"
      ? appendVolumePlanningMessage(projectId, volumeId, { role: "assistant", content: result })
      : saveVolumePlanningDraft(projectId, volumeId, result.draft, result.sourceRefs);
  });
}

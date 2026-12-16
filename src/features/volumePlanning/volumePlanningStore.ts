import { assertVolumeWritable } from "../workbench/volumeStore.ts";
import { generateId } from "../../lib/id.ts";
import { db } from "#workbench-db";
import type { VolumePlanningDraft } from "../ai/aiSchemas.ts";
import type { NovelDocument } from "../documents/documentTypes.ts";
import type { Volume } from "../workbench/workbenchTypes.ts";
import { hashText } from "../../lib/contentHash.ts";
import { invalidateDerivedDocuments } from "../production/dependencyInvalidation.ts";
import type {
  VolumePlanningMessage,
  VolumePlanningSession,
} from "./volumePlanningTypes.ts";

function changedAt(session: VolumePlanningSession) {
  // Multiple local edits can land within a millisecond.
  return new Date(Math.max(Date.now(), (Date.parse(session.updatedAt) || 0) + 1)).toISOString();
}

async function getOrCreateInTransaction(
  projectId: string,
  volumeId: string
): Promise<VolumePlanningSession> {
  if ((await db.volumes.get(volumeId))?.projectId !== projectId)
    throw new Error("卷已删除或不属于当前作品。");
  const existing = await db.volumePlanningSessions.where("volumeId").equals(volumeId).first();
  if (existing) {
    if (existing.projectId !== projectId) throw new Error("卷策划会话不属于当前项目");
    return existing;
  }
  const now = new Date().toISOString();
  const session: VolumePlanningSession = {
    id: generateId(),
    version: 1,
    projectId,
    volumeId,
    messages: [],
    createdAt: now,
    updatedAt: now,
  };
  await db.volumePlanningSessions.add(session);
  return session;
}

export async function getVolumePlanningSession(
  projectId: string,
  volumeId: string
): Promise<VolumePlanningSession> {
  // Both adapters serialize writes inside this transaction, including first use.
  return db.transaction("rw", [db.volumePlanningSessions, db.volumes], () =>
    getOrCreateInTransaction(projectId, volumeId)
  );
}

export async function appendVolumePlanningMessage(
  projectId: string,
  volumeId: string,
  data: Pick<VolumePlanningMessage, "role" | "content">
): Promise<VolumePlanningSession> {
  return db.transaction("rw", [db.volumePlanningSessions, db.volumes], async () => {
    const session = await getOrCreateInTransaction(projectId, volumeId);
    const message: VolumePlanningMessage = {
      id: generateId(),
      role: data.role,
      content: data.content,
      createdAt: changedAt(session),
    };
    const next: VolumePlanningSession = {
      ...session,
      messages: [...session.messages, message],
      updatedAt: message.createdAt,
    };
    await db.volumePlanningSessions.put(next);
    return next;
  });
}

export async function saveVolumePlanningDraft(
  projectId: string,
  volumeId: string,
  draft: VolumePlanningDraft,
  draftSourceRefs?: VolumePlanningSession["draftSourceRefs"],
  expectedUpdate?: string
): Promise<VolumePlanningSession> {
  return db.transaction("rw", [db.volumePlanningSessions, db.volumes], async () => {
    const session = await getOrCreateInTransaction(projectId, volumeId);
    if (expectedUpdate !== undefined && session.updatedAt !== expectedUpdate)
      throw new Error("策划草案已变化，请另存文字并刷新核对。");
    const next: VolumePlanningSession = {
      ...session,
      draft,
      draftSourceRefs: draftSourceRefs ?? session.draftSourceRefs,
      adoptedAt: undefined,
      adoptedVolumeRevision: undefined,
      updatedAt: changedAt(session),
    };
    await db.volumePlanningSessions.put(next);
    return next;
  });
}

type SessionChange =
  | { action: "edit"; messageId: string; content: string }
  | { action: "delete"; messageId: string }
  | { action: "clearDraft" | "clearAll" };

export async function changeVolumePlanningSession(
  projectId: string, volumeId: string, expectedUpdate: string, change: SessionChange
): Promise<VolumePlanningSession> {
  return db.transaction("rw", [db.volumePlanningSessions, db.volumes], async () => {
    const session = await getOrCreateInTransaction(projectId, volumeId);
    if (session.updatedAt !== expectedUpdate) throw new Error("策划会话已变化，请刷新后核对。");
    const next = { ...session, updatedAt: changedAt(session) };
    if (change.action === "clearDraft" || change.action === "clearAll") {
      if (change.action === "clearAll") next.messages = [];
      delete next.draft;
      delete next.draftSourceRefs;
      delete next.adoptedAt;
      delete next.adoptedVolumeRevision;
    } else if (change.action === "edit" || change.action === "delete") {
      const index = next.messages.findIndex(m => m.id === change.messageId);
      if (index < 0) throw new Error("找不到当前消息，请刷新后核对。");
      const message = next.messages[index];
      next.messages = [...next.messages];
      if (change.action === "edit") {
        const content = change.content.trim();
        if (!content) throw new Error("消息内容不能为空。");
        next.messages[index] = { ...message, content };
      } else next.messages.splice(index, 1);
    } else throw new Error("未知的策划会话操作。");
    await db.volumePlanningSessions.put(next);
    return next;
  });
}

export async function clearVolumePlanningSession(projectId: string, volumeId: string) {
  const session = await getVolumePlanningSession(projectId, volumeId);
  return changeVolumePlanningSession(projectId, volumeId, session.updatedAt, { action: "clearAll" });
}

/**
 * 把一份确认后的草案原子写入正式卷计划、卷大纲和会话采纳记录。
 * 组件不再分别更新三处数据，因此不会出现“字段已更新而大纲没写入”的半提交。
 */
export async function adoptVolumePlanningDraft(
  projectId: string,
  volumeId: string,
  draft: VolumePlanningDraft,
  sourceRefs: NonNullable<NovelDocument["sourceRefs"]> = [],
  expectedUpdate?: string
): Promise<{ volume: Volume; session: VolumePlanningSession }> {
  return db.transaction(
    "rw",
    [db.volumes, db.documents, db.volumePlanningSessions],
    async () => {
      const volume = await db.volumes.get(volumeId);
      if (!volume || volume.projectId !== projectId) throw new Error("卷不存在或不属于当前项目");
      const session = await getOrCreateInTransaction(projectId, volumeId);
      if (expectedUpdate !== undefined && session.updatedAt !== expectedUpdate)
        throw new Error("策划草案已变化，请重新核对后写入。");
      const now = new Date().toISOString();
      for (const source of sourceRefs) {
        if (source.sourceType === "document") {
          const current = await db.documents.get(source.sourceId);
          if (
            !current ||
            current.projectId !== projectId ||
            current.revision !== source.revision ||
            current.contentHash !== source.contentHash ||
            current.stale ||
            current.status === "archived"
          ) {
            throw new Error(`策划依据「${source.sourceId}」已变化，请重新提炼草案后再写入。`);
          }
        } else if (source.sourceType === "volume") {
          const current = await db.volumes.get(source.sourceId);
          if (!current || current.projectId !== projectId || current.revision !== source.revision) {
            throw new Error("卷资料已经修改，请重新提炼草案后再写入。");
          }
        }
      }
      await assertVolumeWritable(projectId, volumeId);
      const invalidated = new Set(await invalidateDerivedDocuments(
        projectId, [{ sourceType: "volume", sourceId: volume.id }], now
      ));
      let outlineDocumentId = volume.outlineDocumentId;

      if (draft.outline.trim()) {
        const existingOutline = outlineDocumentId
          ? await db.documents.get(outlineDocumentId)
          : await db.documents
              .where("volumeId")
              .equals(volumeId)
              .filter((document) => document.type === "volume_outline")
              .first();
        if (existingOutline) {
          if (existingOutline.projectId !== projectId || existingOutline.volumeId !== volumeId || existingOutline.type !== "volume_outline")
            throw new Error("卷大纲引用无效。");
          if (existingOutline.content !== draft.outline) {
            const downstream = await invalidateDerivedDocuments(
              projectId, [{ sourceType: "document", sourceId: existingOutline.id }], now
            );
            downstream.forEach(id => invalidated.add(id));
          }
        }
        // 旧卷、旧卷纲及其派生资料仍记录在会话中，避免新卷纲反向依赖旧输出。
        const effectiveSources = sourceRefs.filter(source =>
          source.sourceId !== existingOutline?.id && source.sourceId !== volume.id && !invalidated.has(source.sourceId)
        );
        if (existingOutline) {
          await db.documents.put({
            ...existingOutline,
            content: draft.outline,
            contentHash: hashText(draft.outline),
            revision: existingOutline.revision + 1,
            sourceRefs: effectiveSources,
            stale: false,
            updatedAt: now,
          });
          outlineDocumentId = existingOutline.id;
        } else {
          outlineDocumentId = generateId();
          await db.documents.add({
            id: outlineDocumentId,
            version: 1,
            revision: 1,
            contentHash: hashText(draft.outline),
            projectId,
            volumeId,
            title: `${volume.title} - 大纲`,
            type: "volume_outline",
            tags: [],
            priority: "high",
            status: "draft",
            content: draft.outline,
            sourceRefs: effectiveSources,
            stale: false,
            createdAt: now,
            updatedAt: now,
          });
        }
      }

      const nextVolume: Volume = {
        ...volume,
        goal: draft.goal.trim() || volume.goal,
        settingScope: draft.settingScope.trim() || volume.settingScope,
        timeScope: draft.timeScope.trim() || volume.timeScope,
        mainConflict: draft.mainConflict.trim() || volume.mainConflict,
        keyCharacters: draft.keyCharacters.length ? draft.keyCharacters : volume.keyCharacters,
        keyLocations: draft.keyLocations.length ? draft.keyLocations : volume.keyLocations,
        outlineDocumentId,
        revision: (volume.revision ?? 1) + 1,
        updatedAt: now,
      };
      await db.volumes.put(nextVolume);
      const nextSession: VolumePlanningSession = {
        ...session,
        draft,
        draftSourceRefs: sourceRefs,
        adoptedAt: now,
        adoptedVolumeRevision: nextVolume.revision,
        updatedAt: changedAt(session),
      };
      await db.volumePlanningSessions.put(nextSession);
      return { volume: nextVolume, session: nextSession };
    }
  );
}

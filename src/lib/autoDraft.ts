import { db } from "#workbench-db";
import type { WorkspaceDraft } from "../features/production/productionTypes.ts";
import { editDecision, type EditStamp } from "../domain/writingRules.ts";
import { generateId } from "./id.ts";

export type DraftData = Omit<WorkspaceDraft, "id" | "version" | "projectId" | "updatedAt"> & { timestamp: number };

const draftId = (projectId: string, chapterId?: string, volumeId?: string,planned?:string) =>
  planned ? projectId+":plan:"+planned :
  `${projectId}:${chapterId ?? `new:${volumeId ?? "unassigned"}`}`;
const legacyKey = (projectId: string, chapterId?: string) =>
  `ai_novel_wb_draft_${projectId}_${chapterId ?? "new"}`;

export async function saveDraft(projectId: string, draft: DraftData, stamp: EditStamp) {
  const id = draftId(projectId, draft.chapterId, draft.volumeId,draft.planned?draft.targetChapterId:undefined);
  const revision = await db.transaction("rw", [db.workspaceDrafts, db.chapters, db.projects, db.volumes], async () => {
    if (!await db.projects.get(projectId)) throw new Error("作品已删除，请另存。");
    const current = await db.workspaceDrafts.get(id);
    const target = draft.chapterId ?? draft.targetChapterId;
    const chapter = target ? await db.chapters.get(target) : undefined;
    if (draft.volumeId && (await db.volumes.get(draft.volumeId))?.projectId !== projectId)
      throw new Error("卷已删除或不属于当前作品，请另存文字。");
    if ((draft.chapterId && !chapter) || (chapter && (chapter.projectId !== projectId ||
        (draft.volumeId && chapter.volumeId !== draft.volumeId))) ||
        (draft.chapterId && draft.targetChapterId && draft.chapterId !== draft.targetChapterId))
      throw new Error("章节已删除或归属发生变化，请另存文字。");
    const decision = editDecision(current?.stamp, stamp.sessionId, stamp.sequence, stamp.revision);
    if (decision === "ignore") return current!.stamp!.revision;
    const { timestamp, ...fields } = draft;
    const updatedAt = new Date(timestamp).toISOString();
    const conflict = decision === "conflict" || (draft.baseRevision !== undefined && draft.baseRevision !== (chapter?.revision ?? 0));
    const recovery = [...(current?.recovery ?? [])];
    // 旧版副本与正式稿分叉时，作者继续编辑新版也应能找回旧稿。
    if (current && current.baseRevision !== undefined && current.baseRevision !== draft.baseRevision &&
        current.chapterContent !== chapter?.content && current.chapterContent !== draft.chapterContent) {
      recovery.push({ chapterTitle: current.chapterTitle, chapterContent: current.chapterContent,
        userIdea: current.userIdea, updatedAt: current.updatedAt });
    }
    const next = { ...stamp, revision: stamp.revision + 1 };
    if (conflict && current) {
      const { chapterTitle, chapterContent, userIdea } = draft;
      const others = recovery.filter(r => r.sessionId !== stamp.sessionId);
      await db.workspaceDrafts.update(id, {
        recovery: [...others, { chapterTitle, chapterContent, userIdea, updatedAt, sessionId: stamp.sessionId }],
      });
    } else {
      await db.workspaceDrafts.put({
        ...fields, id, projectId, updatedAt, version: 2, stamp: next, recovery,
      });
    }
    return conflict ? undefined : next.revision;
  });
  if (revision === undefined) throw new Error("另一页已更新，冲突副本已保留。请另存后刷新核对。");
  return revision;
}

export async function loadDraft(
  projectId: string,
  chapterId?: string,
  volumeId?: string,
  planned?:string
): Promise<DraftData | null> {
  const stored = await db.workspaceDrafts.get(draftId(projectId, chapterId, volumeId,planned));
  if(planned&&!stored)return null;
  if (stored) {
    return { ...stored, timestamp: Date.parse(stored.updatedAt) };
  }

  try {
    if (typeof window === "undefined") return null;
    const raw = localStorage.getItem(legacyKey(projectId, chapterId));
    if (!raw) return null;
    const legacy = JSON.parse(raw) as DraftData;
    // 老版本的新章草稿没有卷归属。仅在作者打开当前卷时迁移一次，避免继续串卷。
    const migrated = { ...legacy, volumeId: chapterId ? undefined : volumeId };
    await saveDraft(projectId, migrated, { sessionId: generateId(), sequence: 1, revision: 0 });
    localStorage.removeItem(legacyKey(projectId, chapterId));
    return loadDraft(projectId, chapterId, volumeId);
  } catch {
    return null;
  }
}

/** 正式写入事务内清理本页副本，其他窗口保留的冲突稿随章节入历史。 */
export async function clearDraft(projectId: string, chapterId: string | undefined, volumeId: string | undefined,
  expectedRevision: number, targetId?:string) {
  const planned=!chapterId&&targetId?await db.workspaceDrafts.get(draftId(projectId,undefined,volumeId,targetId)):undefined;
  const id = planned?.id??draftId(projectId, chapterId, volumeId);
  const draft = await db.workspaceDrafts.get(id);
  if (!chapterId&&targetId&&draft?.targetChapterId&&draft.targetChapterId!==targetId){if(!expectedRevision)return;throw Error("其他新章有未保存编辑。");}
  if ((draft?.stamp?.revision ?? 0) !== expectedRevision) throw new Error("编辑副本已在其他页面更新，请另存后刷新。");
  if (!draft) return;
  const target = chapterId ?? draft.targetChapterId;
  if (target) {
    const chapter = await db.chapters.get(target);
    const recoveries = [...(draft.recovery ?? [])];
    if (chapterId && draft.baseRevision !== undefined && chapter && draft.baseRevision < chapter.revision - 1 &&
        draft.chapterContent !== chapter.content) recoveries.push(draft);
    for (const other of recoveries) {
      await db.chapterVersions.add({
        id: generateId(), chapterId: target, reason: "conflict", title: other.chapterTitle,
        content: other.chapterContent, createdAt: other.updatedAt,
      });
    }
  }
  await db.workspaceDrafts.delete(id);
}

/** Author-initiated discard must not lose a newer edit or orphan an unfinished new chapter. */
export async function discardDraft(projectId: string, chapterId: string | undefined, volumeId: string | undefined,
  expectedRevision: number, expectedTime: number, planned?:string) {
  const id = draftId(projectId, chapterId, volumeId,planned);
  await db.transaction("rw", [db.workspaceDrafts, db.chapters, db.chapterVersions, db.chapterPlans,
    db.candidates, db.productionRuns], async () => {
    const draft = await db.workspaceDrafts.get(id);
    if (!draft || draft.projectId !== projectId || draft.chapterId !== chapterId ||
        Date.parse(draft.updatedAt) !== expectedTime || (draft.stamp?.revision ?? 0) !== expectedRevision)
      throw new Error("编辑副本已变化，请刷新核对。");
    if (chapterId) {
      if ((await db.chapters.get(chapterId))?.projectId !== projectId) throw new Error("章节已删除。");
      // Preserve other editors' conflict copies in chapter history.
      await clearDraft(projectId, chapterId, volumeId, expectedRevision);
      return;
    }
    if (draft.recovery?.length) throw new Error("新章有冲突副本，请先保存为正式章节以保留冲突历史。");
    if (draft.targetChapterId) {
      const target = draft.targetChapterId;
      if (!draft.planned&&await db.chapterPlans.where("chapterId").equals(target).first())
        throw new Error("新章已保存执行计划，请先删除计划再丢弃编辑副本。");
      if (await db.candidates.where("targetId").equals(target).filter(c => c.status === "pending").first() ||
          await db.productionRuns.where("targetId").equals(target).filter(r => ["running", "queued", "verify"].includes(r.status)).first())
        throw new Error("请先处理新章的候选稿或生成请求。");
    }
    await db.workspaceDrafts.delete(id);
  });
}

import { recovery } from "./jobLease.ts";
import type { Chapter, Volume } from "../features/workbench/workbenchTypes.ts";
import type { NovelDocument } from "../features/documents/documentTypes.ts";
import type { PostAdoptionTask } from "../features/production/productionTypes.ts";

type Target = { projectId: string; volumeId?: string; chapter: number };
type Memory = Target & {
  sourceId?: string; sourceHash?: string; currentHash?: string;
  stale?: boolean; archived: boolean; text: string;
};

export function eligible(m: Memory, target: Target): boolean {
  return m.projectId === target.projectId && m.volumeId === target.volumeId
    && Number.isInteger(m.chapter) && m.chapter > 0 && m.chapter < target.chapter
    && !!m.sourceId && !!m.currentHash && m.sourceHash === m.currentHash
    && !m.archived && !m.stale && !!m.text.trim();
}

type MemoryDocument = Pick<NovelDocument, "id" | "type" | "sourceRefs" | "projectId" | "volumeId" | "status" | "stale" | "content">;
type MemoryOwner = Pick<Chapter, "id" | "memoryDocumentId" | "projectId" | "volumeId" | "volumeNumber" | "contentHash">;
export function validMemory(doc: MemoryDocument | undefined, owner: MemoryOwner | undefined, before = Infinity) {
  if (!owner || !doc || doc.id !== owner.memoryDocumentId || doc.type !== "chapter_memory") return false;
  const sources = doc.sourceRefs?.filter(s => s.sourceType === "chapter");
  const source = sources?.[0];
  return sources?.length === 1 && source?.sourceId === owner.id && eligible({
    projectId: doc.projectId, volumeId: doc.volumeId, chapter: owner.volumeNumber,
    sourceId: source.sourceId, sourceHash: source.contentHash, currentHash: owner.contentHash,
    stale: doc.stale, archived: doc.status === "archived", text: doc.content,
  }, { projectId: owner.projectId, volumeId: owner.volumeId, chapter: before });
}

type FinalState = { revision: number; title: string; content: string; planRevision?: number; review: boolean };
export function finalIssue(actual: FinalState, seen: FinalState) {
  if (actual.review || seen.review) return "章节需要先复核。";
  if (actual.revision !== seen.revision) return "正文已更新，请重新核对。";
  if (!actual.planRevision || actual.planRevision !== seen.planRevision) return "请重新确认章节计划。";
  if (actual.content !== seen.content || !actual.content.trim() || actual.title !== seen.title)
    return "请先保存正文与标题再定稿。";
}

export type EditStamp = { revision: number; sessionId: string; sequence: number };
export function editDecision(previous: EditStamp | undefined, sessionId: string, sequence: number, base: number) {
  if (previous?.sessionId === sessionId && previous.sequence >= sequence) return "ignore";
  return (previous?.revision ?? 0) === base ? "write" : "conflict";
}

export function previewIssue(hasPack: boolean, changed: boolean, missingMemory: boolean) {
  if (!hasPack) return "缺少可验证的上下文包，请重新构建。";
  if (missingMemory) return "上一章缺少有效章节记忆，请先完成章后交接。";
  if (changed) return "生成依据已变化，请重新构建上下文包。";
}

export type Coverage = "kept" | "removed" | "budget" | "outside" | "stale" | "empty";
export function requiredIssue(term: string, matches: Coverage[]): string {
  if (matches.includes("kept")) return "";
  const reason = matches.includes("removed") ? "被移除" :
    matches.includes("budget") ? "超出预算" :
    matches.includes("empty") ? "内容为空" :
    matches.includes("stale") ? "已过期或归档" :
    matches.includes("outside") ? "不在可用范围内" : "不存在";
  return `必读资料「${term}」${reason}，请重新构建上下文或调整资料。`;
}

export function revisionFields(previous: {revision: number} | undefined, contentHash: string) {
  return { revision: (previous?.revision ?? 0) + 1, contentHash };
}

export function planChanged(a: Partial<Volume>, b: Partial<Volume>) {
  return (["number", "title", "goal", "timeScope", "settingScope", "mainConflict",
    "keyCharacters", "keyLocations", "outlineDocumentId"] as const)
    .some(key => JSON.stringify(a[key]) !== JSON.stringify(b[key]));
}

export function closingIssue(final: boolean, memory: boolean, completed: boolean, review: boolean) {
  if (review) return "仍在复核队列中";
  if (!final) return "尚未人工定稿";
  if (!completed) return "的执行计划尚未完成";
  if (!memory) return "缺少有效章节记忆";
}

export function taskState(task: Pick<PostAdoptionTask, "status" | "leaseUntil" | "dispatched">, now = Date.now()) {
  if (task.status !== "running") return task.status;
  const decision = recovery({ running: true, attempt: "", until: task.leaseUntil ?? 0, currentSource: true,
    dispatch: task.dispatched === false ? "not_sent" : task.dispatched ? "sent" : "unknown" }, now);
  return decision === "queue" ? "pending" : decision === "verify" ? "verify" : "running";
}

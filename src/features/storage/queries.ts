import { validMemory } from "../../domain/writingRules.ts";
import { listChaptersByProject } from "../workbench/chapterStore.ts";
import { db } from "#workbench-db";
import { getEngine } from "./engine.ts";
import type { Running } from "../production/gatewayRun.ts";

// 列表只返回所需字段。记忆指针可能仍指向上一次改稿前的交接。
export function listChapterRows(projectId: string) {
  return readChapterRows(projectId, listChaptersByProject, packDocuments);
}

export async function readChapterRows(projectId: string, readChapters: typeof listChaptersByProject,
  readDocuments: typeof packDocuments) {
  const chapters = await readChapters(projectId);
  const memories = await readDocuments(chapters.flatMap(c => c.memoryDocumentId ? [c.memoryDocumentId] : []));
  const byId = new Map(memories.map(doc => [doc?.id, doc]));
  return chapters.map(c => ({
    id: c.id, revision: c.revision, volumeId: c.volumeId, globalNumber: c.globalNumber,
    volumeNumber: c.volumeNumber, title: c.title, status: c.status, reviewStatus: c.reviewStatus,
    length: c.content.length, userIdea: c.userIdea?.slice(0, 100) ?? "", updatedAt: c.updatedAt,
    memory: !c.memoryDocumentId ? "missing" : validMemory(byId.get(c.memoryDocumentId), c) ? "valid" : "stale",
  }));
}

export async function getPack(id: string) { return db.contextPacks.get(id); }
export async function packDocuments(ids: string[]) { return db.documents.bulkGet(ids); }
export async function runningRequests(projectId: string) {
  return db.productionRuns.where("projectId").equals(projectId).filter(r => r.status === "running" && !!r.kind).toArray();
}
export async function readRun(id: string) { return db.productionRuns.get(id); }
export async function completedCandidate(run: Running) {
  const actual = await readRun(run.id);
  if (actual?.attemptId !== run.attemptId) throw new Error("执行记录已变化。");
  const latest = await getEngine!().wait(actual as Running);
  const candidate = latest.candidateId && await db.candidates.get(latest.candidateId);
  if (!candidate) throw new Error("未找到候选稿，请查看生成记录。");
  return candidate;
}

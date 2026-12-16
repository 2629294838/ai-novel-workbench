import { writingBudget } from "../../domain/chapterWriting.ts";
import { getEngine } from "../storage/engine.ts";
import { activeProfile } from "../ai/aiStore.ts";
import type { AIProviderConfig } from "../ai/aiTypes.ts";
import { executeFrozen, freezeRun, freezeTables } from "./gatewayRun.ts";
import { db } from "#workbench-db";
import { hashText } from "../../lib/contentHash.ts";
import type { ChapterCandidate, ContextSnapshot, ProductionRun, RunArtifact } from "./productionTypes.ts";
import { preflightChapter, type PreviewInput } from "./contextPreflight.ts";
import { editDecision, type EditStamp } from "../../domain/writingRules.ts";

export type GenerateChapterCandidateInput = PreviewInput & {
  config: AIProviderConfig;
  previewHash?:string;
  expectedWordCount?: number;
  signal?: AbortSignal;
  onChunk?: (chunk: string) => void;
};

export async function generateChapterCandidate(input: GenerateChapterCandidateInput): Promise<ChapterCandidate> {
  const frozen = await prepareChapter(input);
  const result = await executeFrozen(frozen, input);
  const candidate = result.candidateId && (await db.candidates.get(result.candidateId));
  if (!candidate) throw new Error("候选稿不存在，请检查生成记录。");
  return candidate;
}

export async function prepareChapter(input: GenerateChapterCandidateInput) {
  const config = await activeProfile("chapter_generation");
  const frozen = await db.transaction("rw", [...freezeTables, db.contextPacks], async () => {
    const { messages, sources, target, manual, memory, expectedWordCount } = await preflightChapter(input);
    if(input.previewHash&&input.previewHash!==hashText(JSON.stringify(messages)))throw Error("章计划、场景或指导内容已变化，请重新核对实际消息。");
    return freezeRun({
      config: { ...config, maxTokens: writingBudget(expectedWordCount, config.maxTokens).output },
      projectId: input.projectId,
      targetId: input.targetId,
      kind: "chapter_generation",
      messages,
      memory,
      sources,
      removedSectionIds: input.removedSectionIds,
      manualContextText: manual ? input.contextPackText : undefined,
      seed: {
        operation: target ? "replace" : "create",
        volumeId: input.volumeId ?? target?.volumeId,
        title: input.title?.trim() || target?.title || "未命名章节",
        userIdea: input.userIdea,
        contextPackId: input.contextPackId,
        baseRevision: target?.revision ?? 0,
        baseContentHash: target?.contentHash ?? hashText(""),
      },
    });
  });
  if (getEngine) {
    await getEngine().start(frozen);
    return { run: frozen.run };
  }
  return frozen;
}

export async function getLatestPendingCandidate(
  projectId: string,
  targetId: string,
): Promise<ChapterCandidate | undefined> {
  const candidates = await db.candidates
    .where("targetId")
    .equals(targetId)
    .filter((candidate) => candidate.projectId === projectId && candidate.status === "pending")
    .sortBy("createdAt");
  return candidates.at(-1);
}

export async function getCandidateInProject(
  projectId: string,
  candidateId: string,
): Promise<ChapterCandidate | undefined> {
  const candidate = await db.candidates.get(candidateId);
  return candidate?.projectId === projectId && candidate.status === "pending" ? candidate : undefined;
}

export async function rejectChapterCandidate(projectId: string, candidateId: string, editRevision = 0) {
  return db.transaction("rw", db.candidates, async () => {
    const candidate = await db.candidates.get(candidateId);
    if (
      candidate?.projectId !== projectId ||
      candidate.status !== "pending" ||
      (candidate.edit?.revision ?? 0) !== editRevision
    )
      throw new Error("候选稿已变化，请刷新核对。");
    await db.candidates.update(candidateId, { status: "rejected", updatedAt: new Date().toISOString() });
  });
}

export async function saveCandidateEdit(
  projectId: string,
  candidateId: string,
  content: string,
  stamp: EditStamp,
) {
  const result = await db.transaction("rw", db.candidates, async () => {
    const candidate = await db.candidates.get(candidateId);
    if (candidate?.projectId !== projectId || candidate.status !== "pending")
      throw new Error("候选稿已处理，请另存本页文字。");
    const decision = editDecision(candidate.edit, stamp.sessionId, stamp.sequence, stamp.revision);
    if (decision === "ignore") return candidate.edit!.revision;
    if (decision === "conflict") {
      const conflicts = (candidate.conflicts ?? []).filter((edit) => edit.sessionId !== stamp.sessionId);
      await db.candidates.update(candidateId, { conflicts: [...conflicts, { ...stamp, content }] });
      return undefined;
    }
    const edit = { ...stamp, revision: stamp.revision + 1, content };
    await db.candidates.update(candidateId, { edit, updatedAt: new Date().toISOString() });
    return edit.revision;
  });
  if (result === undefined) throw new Error("候选稿在另一页已更新，冲突副本已保留。请另存后刷新。");
  return result;
}

export type ProductionRunRecord = {
  run: ProductionRun;
  artifact?: RunArtifact;
  snapshot?: ContextSnapshot;
  candidate?: ChapterCandidate;
};

export async function listProductionRuns(
  projectId: string,
  view?: { limit: number; expandedId: string | null; archived?: boolean },
): Promise<ProductionRunRecord[]> {
  const runs = await db.productionRuns
    .where("projectId")
    .equals(projectId)
    .filter((run) => view?.archived === undefined || !!run.archived === view.archived)
    .reverse()
    .sortBy("createdAt");
  // 列表只需要运行元数据。长篇作品的快照按展开项读取。
  const visible = view ? runs.slice(0, view.limit) : runs;
  const artifacts = await db.runArtifacts.bulkGet(visible.map((run) => run.artifactId));
  return Promise.all(
    runs.map(async (run, index) => {
      const expanded = !view || view.expandedId === run.id;
      return {
        run,
        artifact: artifacts[index],
        snapshot: expanded ? await db.contextSnapshots.get(run.contextSnapshotId) : undefined,
        candidate: expanded && run.candidateId ? await db.candidates.get(run.candidateId) : undefined,
      };
    }),
  );
}

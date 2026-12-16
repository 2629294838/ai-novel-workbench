import {guidance} from "../studio/rules.ts";
import {optionalStore} from "../studio/store.ts";
import {getScenes,outlines} from "../studio/planning.ts";
import {reading,redactor} from "../memory/context.ts";
import { writingMode } from "../../domain/chapterWriting.ts";
import { chapterGenerationPrompt } from "../ai/prompts.ts";
import { memory as memoryStore } from "../memory/port.ts";
import { validateMemoryPack } from "../memory/context.ts";
import { previewIssue, requiredIssue, validMemory } from "../../domain/writingRules.ts";
import { hashText } from "../../lib/contentHash.ts";
import { db } from "#workbench-db";
import { selectFactsBeforeChapter } from "../storyControl/storyTypes.ts";
import { formatChapterPlan, getChapterPlan, isChapterPlanReady } from "../workbench/chapterPlanStore.ts";
import { assertVolumeWritable } from "../workbench/volumeStore.ts";
import type { ContextPack } from "../workbench/workbenchTypes.ts";
import { assertSourcesCurrent } from "./sourceValidation.ts";
import type { SourceRevisionRef } from "./productionTypes.ts";

export type PreviewInput = {
  projectId: string;
  volumeId?: string;
  targetId: string;
  chapterId?: string;
  title?: string;
  userIdea: string;
  contextPackId?: string;
  contextPackText: string;
  removedSectionIds?: string[];
  manualContextConfirmed?: boolean;
};

export function renderContext(pack: ContextPack, removed: string[] = []) {
  return pack.sections.filter(s => !removed.includes(s.id))
    .map(s => `## ${s.title}\n${s.content}`).join("\n\n");
}

export async function checkPreviousMemory(projectId: string, volumeId: string | undefined, targetId: string) {
  await assertVolumeWritable(projectId, volumeId);
  const peers = (await db.chapters.where("projectId").equals(projectId).toArray())
    .filter(c => c.volumeId === volumeId).sort((a, b) => a.volumeNumber - b.volumeNumber);
  const target = peers.find(c => c.id === targetId);
  const cutoff = target?.volumeNumber ?? ((peers.at(-1)?.volumeNumber ?? 0) + 1);
  const previous = peers.filter(c => c.volumeNumber < cutoff).at(-1);
  const memory = previous?.memoryDocumentId ? await db.documents.get(previous.memoryDocumentId) : undefined;
  if (previous && !validMemory(memory, previous, cutoff)) throw new Error(previewIssue(true, false, true));
  return { peers, target, cutoff, memory };
}

/** 预览、发起请求及采纳均从持久化快照重新核对目标和时间边界。 */
export async function preflightChapter(input: PreviewInput) {
  const result = await checkChapterContext(input,false);
  const mode = writingMode(!!result.target, result.position);
  const messages = chapterGenerationPrompt(result.text,result.safeIdea,result.expectedWordCount,mode);
  const scope=optionalStore()?await reading(input.projectId,input.volumeId,input.targetId):undefined;
  messages[0].content+=guidance(input.projectId,"writing",scope?redactor(scope.plan,scope.hidden):undefined,mode);
  if(scope&&outlines.get(input.projectId,input.targetId)?.enabled){
    const scenes=await getScenes(input.projectId,input.targetId);
    if(scenes.stale)throw Error("场景依据已变化，请重排场景或跳过。");
    const view=scope;
    messages[1].content+="\n已确认场景顺序（仅作写作参考）\n"+redactor(view.plan,view.hidden)(JSON.stringify(scenes.stored.items));
  }
  return { ...result, messages, mode };
}

// A completed candidate is backed by the frozen evidence, not the derived index.
// Recheck the original sources and permissions, without requiring a live encoder.
export async function preflightAdoption(input: PreviewInput) {
  return checkChapterContext(input,true);
}
async function checkChapterContext(input: PreviewInput,adoption:boolean) {
  const { projectId, volumeId, targetId, contextPackId, contextPackText, removedSectionIds = [] } = input;
  const pack = contextPackId ? await db.contextPacks.get(contextPackId) : undefined;
  const guard = pack?.guard;
  if (!pack || !guard || guard.targetId !== targetId || pack.projectId !== projectId || pack.volumeId !== volumeId)
    throw new Error(previewIssue(false, false, false));
  if (pack.blockingWarnings.length) throw new Error(pack.blockingWarnings.join("；"));
  if (memoryStore()) return validateMemoryPack(pack,input,renderContext(pack,removedSectionIds),adoption);
  const { peers, target, cutoff, memory } = await checkPreviousMemory(projectId, volumeId, targetId);
  const volume = volumeId ? await db.volumes.get(volumeId) : undefined;
  const plan = await getChapterPlan(targetId);
  if (!plan || plan.projectId !== projectId || plan.volumeId !== volumeId || !isChapterPlanReady(plan) ||
      plan.title !== (input.title?.trim() || "未命名章节")) throw new Error("请先确认本章执行计划与标题。");
  const facts = selectFactsBeforeChapter(await db.storyFacts.where("projectId").equals(projectId).toArray(), volume?.number, cutoff);
  const factIds = new Set(guard.confirmedFactIds);
  if (target?.id !== input.chapterId || (target?.revision ?? 0) !== guard.targetRevision ||
      pack.userIdea !== input.userIdea || volume?.revision !== guard.volumeRevision ||
      plan.id !== guard.planId || plan.revision !== guard.planRevision ||
      memory?.id !== guard.previousMemoryId || memory?.revision !== guard.previousMemoryRevision ||
      peers.length !== guard.order.length || peers.some((c, i) => guard.order[i] !== c.id) ||
      facts.length !== guard.confirmedFactIds.length || facts.some(f => !factIds.has(f.id)) ||
      removedSectionIds.some(id => !pack.sections.some(s => s.id === id)))
    throw new Error(previewIssue(true, true, false));

  const retained = pack.sections.filter(s => !removedSectionIds.includes(s.id));
  const ids = new Set(retained.flatMap(s => s.sourceDocumentIds));
  const manual = contextPackText !== renderContext(pack, removedSectionIds);
  if (manual && !input.manualContextConfirmed) throw new Error("请明确确认手改的上下文原文。");
  for (const term of pack.retrievalPlan?.mustInclude ?? []) {
    const documentIds = pack.requiredMatches?.find(m => m.term === term)?.documentIds ?? [];
    const kept = retained.some(s => s.sourceDocumentIds.some(id => documentIds.includes(id))
      && s.content.trim() && (!manual || contextPackText.includes(s.content)));
    if (!kept) throw new Error(requiredIssue(term, ["removed"]));
  }
  if (!contextPackText.trim()) throw new Error("上下文为空，请保留资料或重新构建。");
  const sources: SourceRevisionRef[] = (pack.sourceRefs ?? []).filter(ref =>
    ref.sourceType === "document" ? ids.has(ref.sourceId) :
      retained.some(s => !s.sourceDocumentIds.length && s.title === (ref.sourceType === "volume" ? "本卷正式计划" : "已确认事实账本"))
  );
  const refs = new Map(sources.filter(s => s.sourceType === "document").map(s => [s.sourceId, s]));
  const owners = new Map(peers.map(c => [c.memoryDocumentId, c]));
  for (const doc of await db.documents.bulkGet([...ids])) {
    if (!doc || !refs.has(doc.id) || doc.projectId !== projectId ||
        (doc.type === "chapter_memory" && !validMemory(doc, owners.get(doc.id), cutoff)))
      throw new Error(previewIssue(true, true, false));
    if (doc.type === "volume_summary") {
      const owner = doc.volumeId ? await db.volumes.get(doc.volumeId) : undefined;
      if (owner?.projectId !== projectId || owner.summaryDocumentId !== doc.id || doc.status !== "confirmed"
          || !volume || owner.number >= volume.number) throw new Error(previewIssue(true, true, false));
    }
  }
  if (retained.some(s => !s.sourceDocumentIds.length && s.title === "已确认事实账本")
      && sources.filter(s => s.sourceType === "story_fact").length !== facts.length)
    throw new Error(previewIssue(true, true, false));
  sources.push({ sourceType: "chapter_plan", sourceId: plan.id, revision: plan.revision,
    contentHash: plan.contentHash, title: "本章执行计划" });
  await assertSourcesCurrent(projectId, sources);
  const text = `${contextPackText}\n\n${formatChapterPlan(plan)}`;
  sources.push({ sourceType: "manual_context", sourceId: pack.id, revision: 1,
    contentHash: hashText(text), title: manual ? "作者确认的手改上下文" : "实际发送的上下文" });
  const priorVolumes = (await db.volumes.where("projectId").equals(projectId).toArray())
    .filter(v => v.status !== "archived" && v.number < (volume?.number ?? 0));
  const prior = volume && (await db.chapters.where("projectId").equals(projectId).toArray())
    .some(c => !c.volumeId || priorVolumes.some(v => v.id === c.volumeId));
  return { position: prior ? cutoff + 1 : cutoff, expectedWordCount: plan.expectedWordCount ?? 3000, text, sources, target, manual, safeIdea:input.userIdea, memory:undefined };
}

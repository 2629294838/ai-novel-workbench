import { memory } from "../memory/port.ts";
import { buildMemoryPack } from "../memory/context.ts";
import { requiredIssue, validMemory, type Coverage } from "../../domain/writingRules.ts";
import { getChapterPlan } from "./chapterPlanStore.ts";
import { db } from "#workbench-db";
import { generateId } from "../../lib/id.ts";
import type { ContextPack, Volume } from "./workbenchTypes.ts";
import type { ContextSection, NovelDocument } from "../documents/documentTypes.ts";
import type { RetrievalPlan } from "../ai/aiSchemas.ts";
import type { SourceRevisionRef } from "../production/productionTypes.ts";
import { estimateTokens } from "../../lib/estimateTokens.ts";
import {
  calculateContextTokenBudget,
  extractKeywords,
  selectRecentMemoryIds,
} from "./contextPolicy.ts";
import { formatStoryFact } from "../storyControl/storyFactStore.ts";
import { selectFactsBeforeChapter } from "../storyControl/storyTypes.ts";

export { extractKeywords } from "./contextPolicy.ts";

const FIXED_TYPES = new Set(["style_guide", "outline"]);
const CURRENT_VOLUME_TYPES = new Set(["volume_outline", "arc"]);

type ScoredDoc = {
  doc: NovelDocument;
  score: number;
  reasons: string[];
  required: boolean;
};

export type ContextBuildOptions = {
  adjustments?: import('../memory/settings.ts').Adjustments;
  retrieval?: "full"|"hybrid";
  retrievalPlan?: RetrievalPlan;
  reservedOutputTokens?: number;
  promptOverheadTokens?: number;
  /** 重写第 N 章时只允许把 N 章之前的记忆当作既有事实。 */
  targetChapterNumber?: number;
  targetId?: string;
};

export function formatVolumePlan(volume: Volume): string {
  return [
    `# 第 ${volume.number} 卷《${volume.title}》正式计划`,
    `- 本卷目标：${volume.goal.trim() || "未设定"}`,
    `- 设定范围：${volume.settingScope?.trim() || "未设定"}`,
    `- 时间范围：${volume.timeScope?.trim() || "未设定"}`,
    `- 核心冲突：${volume.mainConflict?.trim() || "未设定"}`,
    `- 关键人物：${volume.keyCharacters.join("、") || "未设定"}`,
    `- 关键地点：${volume.keyLocations.join("、") || "未设定"}`,
  ].join("\n");
}

function hasVolumePlan(volume: Volume): boolean {
  return Boolean(
    volume.goal.trim() ||
      volume.settingScope?.trim() ||
      volume.timeScope?.trim() ||
      volume.mainConflict?.trim() ||
      volume.keyCharacters.length ||
      volume.keyLocations.length
  );
}

function textMatches(doc: NovelDocument, terms: string[]): boolean {
  if (terms.length === 0) return false;
  const searchable = `${doc.title}\n${doc.tags.join(" ")}\n${doc.content}`;
  return terms.some((term) => searchable.includes(term));
}

/**
 * 中文作者常会输入一整句想法而没有空格。这里仅用二到四字片段匹配资料标题和标签，
 * 不直接全文召回，避免“任意两个常用字”把无关资料全部塞入上下文。
 */
function extractTitleHints(text: string): string[] {
  const hints = new Set<string>();
  for (const segment of text.match(/[一-鿿]{2,}/g) ?? []) {
    for (let length = 2; length <= Math.min(4, segment.length); length += 1) {
      for (let index = 0; index <= segment.length - length; index += 1) {
        hints.add(segment.slice(index, index + length));
      }
    }
  }
  return [...hints];
}

function titleOrTagMatches(doc: NovelDocument, hints: string[]): boolean {
  if (hints.length === 0) return false;
  const identity = `${doc.title}\n${doc.tags.join(" ")}`;
  return hints.some((hint) => identity.includes(hint));
}

function extractNgrams(text: string, n = 2): string[] {
  const cleaned = text.replace(/[\s\p{P}\p{S}]/gu, "");
  if (cleaned.length < n) return [];
  return Array.from(
    { length: cleaned.length - n + 1 },
    (_, index) => cleaned.slice(index, index + n)
  );
}

function matchesContentNgram(idea: string, content: string): boolean {
  const ngrams = extractNgrams(idea);
  if (ngrams.length === 0) return false;
  const hits = ngrams.filter((ngram) => content.includes(ngram)).length;
  return hits >= Math.ceil(ngrams.length * 0.3);
}

function isEligible(
  doc: NovelDocument,
  volumeId: string | undefined,
  currentVolume: Volume | undefined,
  volumes: Map<string, Volume>,
  recentMemoryIds: Set<string>,
  keywords: string[],
  plan: RetrievalPlan | undefined
): boolean {
  if (doc.status === "archived") return false;
  if (doc.stale) return false;
  // 核心资料和本卷计划不能被一次检索建议静默排除；它们会走预算/覆盖校验。
  const isFixed = FIXED_TYPES.has(doc.type) || CURRENT_VOLUME_TYPES.has(doc.type);
  if (!isFixed && textMatches(doc, plan?.avoid ?? [])) return false;

  if (CURRENT_VOLUME_TYPES.has(doc.type)) {
    return !doc.volumeId || doc.volumeId === volumeId;
  }

  if (doc.type === "volume_summary") {
    if (!doc.volumeId || !currentVolume) return false;
    const sourceVolume = volumes.get(doc.volumeId);
    return doc.status === "confirmed" && sourceVolume?.summaryDocumentId === doc.id && sourceVolume.number < currentVolume.number;
  }

  if (doc.type === "chapter_memory") {
    if (doc.volumeId !== volumeId) return false;
    return recentMemoryIds.has(doc.id) || textMatches(doc, keywords) || textMatches(doc, plan?.mustInclude ?? []);
  }

  if (doc.volumeId && doc.volumeId !== volumeId) {
    const sourceVolume = volumes.get(doc.volumeId);
    if (!sourceVolume || !currentVolume || sourceVolume.number >= currentVolume.number) {
      return false;
    }
    return textMatches(doc, keywords) || textMatches(doc, plan?.mustInclude ?? []);
  }

  return true;
}

function scoreDocument(
  doc: NovelDocument,
  volumeId: string | undefined,
  recentMemoryIds: Set<string>,
  keywords: string[],
  titleHints: string[],
  plan: RetrievalPlan | undefined
): ScoredDoc {
  let score = 0;
  const reasons: string[] = [];
  const requiredByPlan = textMatches(doc, plan?.mustInclude ?? []);
  const fixed = FIXED_TYPES.has(doc.type) || CURRENT_VOLUME_TYPES.has(doc.type);

  if (fixed) {
    score += 100;
    reasons.push("核心资料");
  }
  if (requiredByPlan) {
    score += 120;
    reasons.push("检索计划要求");
  }
  if (plan?.neededTypes.includes(doc.type)) {
    score += 35;
    reasons.push("类型命中");
  }
  if (volumeId && doc.volumeId === volumeId) {
    score += 30;
    reasons.push("当前卷");
  }
  if (recentMemoryIds.has(doc.id)) {
    score += 45;
    reasons.push("最近三章记忆");
  }
  if (doc.type === "volume_summary") {
    score += 25;
    reasons.push("历史卷总结");
  }
  if (doc.type === "unresolved_thread") {
    score += 25;
    reasons.push("未解决线索");
  }
  if (doc.status === "confirmed") {
    score += 10;
    reasons.push("已确认");
  }

  const priorityScores = { low: 3, medium: 8, high: 15, critical: 25 };
  score += priorityScores[doc.priority];

  if (textMatches(doc, keywords)) {
    score += 30;
    reasons.push("关键词命中");
  } else if (keywords.length > 0 && matchesContentNgram(keywords.join(""), doc.content)) {
    score += 8;
    reasons.push("正文弱相关");
  }
  if (titleOrTagMatches(doc, titleHints)) {
    score += 18;
    reasons.push("中文标题/标签命中");
  }

  return { doc, score, reasons, required: fixed || requiredByPlan };
}

function docToSection(scored: ScoredDoc): ContextSection {
  const priority: ContextSection["priority"] =
    scored.score >= 80 ? "critical" : scored.score >= 35 ? "high" : "medium";
  return {
    id: generateId(),
    title: scored.doc.title,
    sourceDocumentIds: [scored.doc.id],
    priority,
    content: scored.doc.content,
    matchReasons: scored.reasons,
  };
}

export async function buildLocalContextPack(
  projectId: string,
  volumeId: string | undefined,
  userIdea: string,
  contextWindow = 128000,
  options: ContextBuildOptions = {}
): Promise<ContextPack> {
  if (memory()) return buildMemoryPack(projectId,volumeId,userIdea,contextWindow,options);
  return buildLegacyPack(projectId,volumeId,userIdea,contextWindow,options);
}

// Browser compatibility and offline comparisons only. Excluded from workspace commands.
export async function buildLegacyPack(
  projectId: string,
  volumeId: string | undefined,
  userIdea: string,
  contextWindow: number,
  options: ContextBuildOptions
): Promise<ContextPack> {
  const [allDocs, allVolumes, allChapters, postAdoptionTasks, allFacts, plan] = await Promise.all([
    db.documents.where("projectId").equals(projectId).toArray(),
    db.volumes.where("projectId").equals(projectId).toArray(),
    db.chapters.where("projectId").equals(projectId).toArray(),
    db.postAdoptionTasks.where("projectId").equals(projectId).toArray(),
    db.storyFacts.where("projectId").equals(projectId).toArray(),
    options.targetId ? getChapterPlan(options.targetId) : undefined,
  ]);
  const volumes = new Map(allVolumes.map((volume) => [volume.id, volume]));
  const currentVolume = volumeId ? volumes.get(volumeId) : undefined;
  const peers = allChapters.filter(c => c.volumeId === volumeId).sort((a, b) => a.volumeNumber - b.volumeNumber);
  const target = peers.find(c => c.id === options.targetId);
  const targetVolumeChapterNumber = target?.volumeNumber ?? options.targetChapterNumber ?? ((peers.at(-1)?.volumeNumber ?? 0) + 1);
  const owners = new Map(peers.map(c => [c.memoryDocumentId, c]));
  const previous = peers.filter(c => c.volumeNumber < targetVolumeChapterNumber).at(-1);
  const previousMemory = allDocs.find(d => d.id === previous?.memoryDocumentId);
  const validMemoryIds = new Set(allDocs
    .filter(d => d.type === "chapter_memory" && validMemory(d, owners.get(d.id), targetVolumeChapterNumber))
    .map(d => d.id));
  const recentMemoryIds = selectRecentMemoryIds(
    peers.filter(c => c.memoryDocumentId && validMemoryIds.has(c.memoryDocumentId)),
    volumeId,
    3,
    targetVolumeChapterNumber
  );
  const keywords = [
    ...new Set([
      ...extractKeywords(userIdea),
      ...(options.retrievalPlan?.keywords ?? []),
    ]),
  ];
  const titleHints = extractTitleHints(userIdea);
  const tokenBudget = calculateContextTokenBudget(
    contextWindow,
    options.reservedOutputTokens,
    options.promptOverheadTokens
  );

  const candidates = allDocs
    .filter(doc => doc.type !== "chapter_memory" || validMemoryIds.has(doc.id))
    .filter((doc) =>
      isEligible(
        doc,
        volumeId,
        currentVolume,
        volumes,
        recentMemoryIds,
        keywords,
        options.retrievalPlan
      )
    )
    .map((doc) =>
      scoreDocument(
        doc,
        volumeId,
        recentMemoryIds,
        keywords,
        titleHints,
        options.retrievalPlan
      )
    )
    .filter((item) => item.required || item.score >= 20)
    .sort((left, right) => {
      if (left.required !== right.required) return left.required ? -1 : 1;
      return right.score - left.score || right.doc.updatedAt.localeCompare(left.doc.updatedAt);
    });

  const sections: ContextSection[] = [];
  const selectedDocumentIds: string[] = [];
  const warnings: string[] = [];
  const blockingWarnings: string[] = [];
  const omitted: ContextPack["omitted"] = [];
  let estimatedTokens = 0;
  let volumePlanIncluded = false;
  const selectedFacts = selectFactsBeforeChapter(
    allFacts,
    currentVolume?.number,
    targetVolumeChapterNumber
  );
  let factLedgerIncluded = false;

  // 卷字段是正式计划，不依赖作者手工复制到卷大纲才能进入章节提示词。
  if (currentVolume) {
    if (!hasVolumePlan(currentVolume)) {
      warnings.push("本卷尚未确认目标、边界或冲突；本章将缺少卷级推进约束。");
    } else {
      const planContent = formatVolumePlan(currentVolume);
      const planTokens = estimateTokens(planContent);
      if (planTokens > tokenBudget) {
        blockingWarnings.push("本卷正式计划无法装入上下文预算。");
      } else {
        sections.push({
          id: generateId(),
          title: "本卷正式计划",
          sourceDocumentIds: [],
          priority: "critical",
          content: planContent,
          matchReasons: ["卷级目标、边界与冲突"],
        });
        estimatedTokens += planTokens;
        volumePlanIncluded = true;
      }
    }
  }

  // 事实账本独立于普通笔记：只注入目标章节之前、作者已经确认的事实，
  // 避免把“将来会发生”或“角色尚不知情”的信息泄漏进当前正文。
  if (selectedFacts.length > 0) {
    const factsContent = [
      `# 已确认事实账本（截至第 ${targetVolumeChapterNumber ?? "下一"} 章之前）`,
      ...selectedFacts.map((fact) => `- ${formatStoryFact(fact)}`),
    ].join("\n");
    const factTokens = estimateTokens(factsContent);
    if (estimatedTokens + factTokens > tokenBudget) {
      blockingWarnings.push("已确认事实账本无法装入上下文预算，请缩减事实或提高模型窗口。");
    } else {
      sections.push({
        id: generateId(),
        title: "已确认事实账本",
        sourceDocumentIds: [],
        priority: "critical",
        content: factsContent,
        matchReasons: ["时间边界内的确认事实", "人物知情范围"],
      });
      estimatedTokens += factTokens;
      factLedgerIncluded = true;
    }
  }

  for (const candidate of candidates) {
    if (!candidate.doc.content.trim()) continue;
    const documentTokens = estimateTokens(candidate.doc.content);
    if (estimatedTokens + documentTokens > tokenBudget) {
      const reason = candidate.required
        ? "必需资料超出上下文硬预算"
        : "超出上下文硬预算";
      omitted.push({ documentId: candidate.doc.id, title: candidate.doc.title, reason });
      if (FIXED_TYPES.has(candidate.doc.type) || CURRENT_VOLUME_TYPES.has(candidate.doc.type)) {
        blockingWarnings.push(`必需资料「${candidate.doc.title}」无法装入上下文预算。`);
      }
      continue;
    }
    sections.push(docToSection(candidate));
    selectedDocumentIds.push(candidate.doc.id);
    estimatedTokens += documentTokens;
  }

  if (omitted.length > 0) {
    warnings.push(`已有 ${omitted.length} 份资料因预算或检索范围未被注入。`);
  }
  const staleCount = allDocs.filter((document) => document.stale).length;
  if (staleCount > 0) {
    warnings.push(`已排除 ${staleCount} 份来源过期的派生资料，请重新生成后再使用。`);
  }
  if (sections.length === 0) {
    warnings.push("没有找到可用资料，将仅依据本章想法生成。若这不是预期，请先补充资料库。");
  }

  const requiredMatches = (options.retrievalPlan?.mustInclude ?? []).map(term => {
    const matches = allDocs.filter(d => textMatches(d, [term]));
    const states = matches.map((d): Coverage => {
      if (d.stale || d.status === "archived") return "stale";
      if (d.type === "chapter_memory" && d.volumeId === volumeId &&
          (owners.get(d.id)?.volumeNumber ?? 0) < targetVolumeChapterNumber && !validMemoryIds.has(d.id)) return "stale";
      if (!d.content.trim()) return "empty";
      if (selectedDocumentIds.includes(d.id)) return "kept";
      if (omitted.some(o => o.documentId === d.id)) return "budget";
      return "outside";
    });
    const issue = requiredIssue(term, states);
    if (issue) blockingWarnings.push(issue);
    return { term, documentIds: matches.filter((_, i) => states[i] === "kept").map(d => d.id) };
  });

  if (previous && !validMemory(previousMemory, previous, targetVolumeChapterNumber)) {
    const task = postAdoptionTasks.find(t => t.chapterId === previous.id && t.sourceContentHash === previous.contentHash && t.status !== "stale");
    blockingWarnings.push(`第 ${previous.volumeNumber} 章缺少有效章节记忆，请先完成章后交接（${task?.status ?? "无任务"}）。`);
  }

  const pack: ContextPack = {
    id: generateId(),
    projectId,
    volumeId,
    chapterRequestId: generateId(),
    requiredMatches,
    guard: options.targetId ? {
      targetId: options.targetId,
      targetRevision: target?.revision ?? 0,
      order: peers.map(c => c.id),
      volumeRevision: currentVolume?.revision,
      planId: plan?.id, planRevision: plan?.revision,
      confirmedFactIds: selectedFacts.map(f => f.id),
      previousMemoryId: previousMemory?.id,
      previousMemoryRevision: previousMemory?.revision,
    } : undefined,
    userIdea,
    selectedDocumentIds,
    sourceRefs: [
      ...(currentVolume && volumePlanIncluded
        ? [
            {
              sourceType: "volume" as const,
              sourceId: currentVolume.id,
              revision: currentVolume.revision ?? 1,
              contentHash: String(currentVolume.revision ?? 1),
              title: `第 ${currentVolume.number} 卷《${currentVolume.title}》正式计划`,
            },
          ]
        : []),
      ...(factLedgerIncluded
        ? selectedFacts.map((fact): SourceRevisionRef => ({
            sourceType: "story_fact",
            sourceId: fact.id,
            revision: fact.revision,
            contentHash: fact.contentHash,
            title: `${fact.subject} ${fact.predicate}`,
          }))
        : []),
      ...selectedDocumentIds.flatMap((id): SourceRevisionRef[] => {
        const document = allDocs.find((item) => item.id === id);
        return document
          ? [
              {
                sourceType: "document",
                sourceId: document.id,
                revision: document.revision,
                contentHash: document.contentHash,
                title: document.title,
              },
            ]
          : [];
      }),
    ],
    sections,
    warnings,
    blockingWarnings,
    omitted,
    estimatedTokens,
    tokenBudget,
    retrievalPlan: options.retrievalPlan,
    createdAt: new Date().toISOString(),
  };
  await db.contextPacks.add(pack);
  return pack;
}

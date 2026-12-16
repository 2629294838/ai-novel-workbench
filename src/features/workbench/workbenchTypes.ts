export type Volume = {
  id: string;
  version: number;
  /** 正式卷计划的乐观并发版本；旧项目会在数据库迁移中补为 1。 */
  revision: number;
  projectId: string;
  number: number;
  title: string;
  status: "planned" | "active" | "closing" | "completed" | "archived";
  goal: string;
  settingScope?: string;
  timeScope?: string;
  mainConflict?: string;
  keyCharacters: string[];
  keyLocations: string[];
  startChapterNumber?: number;
  endChapterNumber?: number;
  outlineDocumentId?: string;
  summaryDocumentId?: string;
  createdAt: string;
  updatedAt: string;
};

export type Chapter = {
  notes?:import("../production/refinement.ts").Note[];
  id: string;
  version: number;
  revision: number;
  contentHash: string;
  wordCount: number;
  projectId: string;
  volumeId?: string;
  chapterGroupId?: string;
  globalNumber: number;
  volumeNumber: number;
  title: string;
  content: string;
  userIdea: string;
  contextPackId?: string;
  memoryDocumentId?: string;
  referencedCharacterIds?: string[];
  referencedForeshadowingIds?: string[];
  referencedDocumentIds?: string[];
  status: "draft" | "revised" | "final";
  /** 早期正文、事实或顺序变化后，后续章节需要作者重新确认。 */
  reviewStatus?: "clear" | "needs_review";
  reviewReasons?: string[];
  createdAt: string;
  updatedAt: string;
};

/**
 * 章节生成前的作者承诺。它和正文分开存储，避免把“本章要做什么”埋在一段临时想法里。
 * 新章节也会预分配 chapterId，因此候选稿、计划和后续正式章节始终指向同一目标。
 */
export type ChapterPlan = {
  id: string;
  version: number;
  revision: number;
  projectId: string;
  chapterId: string;
  volumeId?: string;
  title: string;
  startState?: string;
  endState?: string;
  expectedWordCount?: number;
  objective: string;
  conflict: string;
  pointOfView: string;
  mustHappen: string[];
  forbiddenReveals: string[];
  endingHook: string;
  acceptanceCriteria: string[];
  status: "draft" | "ready" | "completed";
  contentHash: string;
  createdAt: string;
  updatedAt: string;
};

export type ChapterGroup = {
  id: string;
  version: number;
  projectId: string;
  volumeId?: string;
  chapterId: string;
  title: string;
  content: string;
  chapterTitle: string;
  userIdea: string;
  contextPackText: string;
  removedSectionIds: string[];
  createdAt: string;
  updatedAt: string;
};

export type ContextPack = {
  memory?: {
    trace?: import("../memory/vectorTypes.ts").Trace;
    knowledgeRevision:number; orderRevision:number; visible:string[]; pov:string;
    budget: ReturnType<typeof import("../../domain/factVisibility.ts").contextBudget>;
    omitted: { documentId:string; title:string; reason:string }[];
    adjustments?: import('../memory/settings.ts').Adjustments;
    selections: { settingKey?:string; ruleId?:string; permission?:number; hash?:string; scope?:string; fixed?:boolean; duplicates?:import('../memory/settings.ts').Evidence[]; sectionId:string; factId?:string; revision?:number; sourceId?:string; paragraph?:string;
      start?:number; end?:number; required:boolean; tokens:number; reason:string }[];
  };
  id: string;
  projectId: string;
  volumeId?: string;
  chapterRequestId: string;
  guard?: {
    targetId: string;
    order: string[];
    targetRevision: number;
    volumeRevision?: number;
    previousMemoryId?: string;
    previousMemoryRevision?: number;
    planId?: string;
    planRevision?: number;
    confirmedFactIds: string[];
  };
  requiredMatches?: Array<{ term: string; documentIds: string[] }>;
  userIdea: string;
  selectedDocumentIds: string[];
  /** 构建上下文时冻结的来源，而不是生成时重新读取的“最新资料”。 */
  sourceRefs?: import("../production/productionTypes").SourceRevisionRef[];
  sections: import("../documents/documentTypes").ContextSection[];
  warnings: string[];
  blockingWarnings: string[];
  omitted: Array<{
    documentId: string;
    title: string;
    reason: string;
  }>;
  estimatedTokens: number;
  tokenBudget: number;
  retrievalPlan?: import("../ai/aiSchemas").RetrievalPlan;
  createdAt: string;
};

export type ChapterDraftRequest = {
  projectId: string;
  volumeId?: string;
  chapterTitle?: string;
  chapterNumber?: number;
  userIdea: string;
  expectedWordCount?: number;
  tone?: string;
  extraRequirements?: string;
};

export type RetrievalScoreInput = {
  isCore: boolean;
  isCurrentVolume: boolean;
  isPreviousVolumeSummary: boolean;
  isHistoricalChapterMemory: boolean;
  keywordScore: number;
  tagScore: number;
  priority: "low" | "medium" | "high" | "critical";
};

export type ChapterPlanForm = Pick<
  ChapterPlan,
  | "startState"
  | "endState"
  | "expectedWordCount"
  | "objective"
  | "conflict"
  | "pointOfView"
  | "mustHappen"
  | "forbiddenReveals"
  | "endingHook"
  | "acceptanceCriteria"
  | "status"
>;


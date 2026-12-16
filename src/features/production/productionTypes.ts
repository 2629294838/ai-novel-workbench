import type { Kind, ProfileId, Meter, ErrorCode } from "../../shared/gateway.ts";
import type { EditStamp } from "../../domain/writingRules.ts";
import type { ChatMessage } from "../ai/aiTypes.ts";

export type SourceRevisionRef = {
  sourceType:
    | "document"
    | "chapter"
    | "volume"
    | "chapter_plan"
    | "story_fact"
    | "manual_context";
  sourceId: string;
  revision: number;
  contentHash: string;
  title: string;
};

export type ContextSnapshot = {
  studio?: {operation:string;basis:string};
  refinement?:import("./refinement.ts").Refinement;
  review?: import("./reviewEvidence.ts").ReviewBasis;
  memory?: import("../workbench/workbenchTypes.ts").ContextPack["memory"];
  id: string;
  version: number;
  projectId: string;
  targetId: string;
  contextPackId?: string;
  removedSectionIds?: string[];
  manualContextText?: string;
  messages: ChatMessage[];
  sources: SourceRevisionRef[];
  estimatedInputTokens: number;
  createdAt: string;
};

export type ProductionRunStatus =
  | "verify"
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "truncated";

export type ProductionRun = {
  decisions?:Record<string,import("./refinement.ts").Decision>;
  refinementHidden?:boolean;
  reviewDeleted?: boolean;
  reviewMarks?: Record<string, import("./reviewEvidence.ts").ReviewMark>;
  archived?: boolean;
  id: string;
  version: number;
  projectId: string;
  targetId: string;
  operation: "chapter_generate" | Kind;
  kind?: Kind;
  logicalRunId?: string;
  attemptId?: string;
  seq?: number;
  meter?: Meter;
  errorCode?: ErrorCode;
  retryAfter?: number;
  providerId?: ProfileId;
  providerName?: string;
  providerVersion?: number;
  maxTokens?: number;
  seed?: Pick<ChapterCandidate, "title" | "userIdea" | "baseRevision" | "baseContentHash" | "volumeId" | "operation" | "contextPackId">;
  status: ProductionRunStatus;
  skillId: "chapter.generate" | Kind;
  skillVersion: string;
  model: string;
  contextSnapshotId: string;
  artifactId: string;
  candidateId?: string;
  finishReason?: string;
  errorMessage?: string;
  startedAt?: string;
  finishedAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type RunArtifact = {
  refinement?:import("./refinement.ts").Outcome;
  chapterReview?: { result?:ReturnType<typeof import("./reviewEvidence.ts").readReview>; error?:string };
  id: string;
  version: number;
  projectId: string;
  runId: string;
  kind: "stream_output";
  content: string;
  isPartial: boolean;
  createdAt: string;
  updatedAt: string;
};

export type ChapterCandidate = {
  fromManuscript?:boolean;
  notes?:import("./refinement.ts").Note[];
  revisions?:import("./refinement.ts").RevisionBatch[];
  id: string;
  version: number;
  projectId: string;
  targetId: string;
  runId: string;
  contextSnapshotId: string;
  operation: "create" | "replace";
  status: "pending" | "adopted" | "rejected" | "stale";
  volumeId?: string;
  title: string;
  userIdea: string;
  content: string;
  contextPackId?: string;
  baseRevision: number;
  baseContentHash: string;
  candidateContentHash: string;
  edit?: EditStamp & { content: string };
  conflicts?: Array<EditStamp & { content: string }>;
  createdAt: string;
  updatedAt: string;
};

export type AdoptionReceipt = {
  id: string;
  version: number;
  projectId: string;
  candidateId: string;
  targetId: string;
  fromRevision: number;
  toRevision: number;
  postAdoptionTaskIds?: string[];
  adoptedAt: string;
};

export type PostAdoptionTask = {
  archived?: boolean;
  id: string;
  version: number;
  projectId: string;
  chapterId: string;
  kind: "chapter_memory";
  status: "pending" | "running" | "succeeded" | "failed" | "stale" | "verify";
  attemptId?: string;
  leaseUntil?: number;
  dispatched?: boolean;
  automatic?: boolean;
  sourceRevision: number;
  sourceContentHash: string;
  attempts: number;
  outputDocumentId?: string;
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
};

export type WorkspaceDraft = {
  planned?:boolean;
  handover?: { content:string; sourceHash:string };
  id: string;
  version: number;
  projectId: string;
  chapterId?: string;
  /** 新章节生成/计划共同使用的预分配目标 ID。 */
  targetChapterId?: string;
  contextPackId?: string;
  planRevision?: number;
  pendingPlan?: import("../workbench/workbenchTypes").ChapterPlanForm;
  contextHash?: string;
  rawContextEdited?: boolean;
  baseRevision?: number;
  stamp?: EditStamp;
  recovery?: Array<Pick<WorkspaceDraft, "chapterContent" | "chapterTitle" | "userIdea" | "updatedAt"> & { sessionId?: string }>;
  /** 新章草稿必须归属到一个卷，避免切卷时把想法和正文带过去。 */
  volumeId?: string;
  chapterTitle: string;
  userIdea: string;
  chapterContent: string;
  contextPackText: string;
  removedSectionIds: string[];
  updatedAt: string;
};

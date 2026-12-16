import Dexie, { type EntityTable } from "dexie";
import type { NovelProject } from "../projects/projectTypes.ts";
import type { NovelDocument } from "../documents/documentTypes.ts";
import type { Volume, Chapter, ContextPack, ChapterGroup, ChapterPlan } from "../workbench/workbenchTypes.ts";
import type { LegacyProvider, GenerationRun } from "../ai/aiTypes.ts";
import type { ChapterVersion } from "../workbench/chapterVersionTypes.ts";
import type {
  AdoptionReceipt,
  ChapterCandidate,
  ContextSnapshot,
  ProductionRun,
  PostAdoptionTask,
  RunArtifact,
  WorkspaceDraft,
} from "../production/productionTypes.ts";
import type { VolumePlanningSession } from "../volumePlanning/volumePlanningTypes.ts";
import type { StoryFact } from "../storyControl/storyTypes.ts";
import { countWords, hashText } from "../../lib/contentHash.ts";

// 阶段一沿用 v6。候选编辑、副本基线、任务租约及定稿记录均使用既有仓库的可选字段。
// 无需重建索引或迁移原始正文。导入导出格式单独维护在 importProject / exportProject。
class NovelDB extends Dexie {
  projects!: EntityTable<NovelProject, "id">;
  volumes!: EntityTable<Volume, "id">;
  documents!: EntityTable<NovelDocument, "id">;
  chapters!: EntityTable<Chapter, "id">;
  chapterGroups!: EntityTable<ChapterGroup, "id">;
  chapterVersions!: EntityTable<ChapterVersion, "id">;
  contextPacks!: EntityTable<ContextPack, "id">;
  aiConfigs!: EntityTable<LegacyProvider, "id">;
  generationRuns!: EntityTable<GenerationRun, "id">;
  contextSnapshots!: EntityTable<ContextSnapshot, "id">;
  productionRuns!: EntityTable<ProductionRun, "id">;
  runArtifacts!: EntityTable<RunArtifact, "id">;
  candidates!: EntityTable<ChapterCandidate, "id">;
  adoptionReceipts!: EntityTable<AdoptionReceipt, "id">;
  workspaceDrafts!: EntityTable<WorkspaceDraft, "id">;
  postAdoptionTasks!: EntityTable<PostAdoptionTask, "id">;
  volumePlanningSessions!: EntityTable<VolumePlanningSession, "id">;
  chapterPlans!: EntityTable<ChapterPlan, "id">;
  storyFacts!: EntityTable<StoryFact, "id">;

  constructor() {
    super("ai_novel_workbench");
    this.version(1).stores({
      projects: "id, title, updatedAt",
      volumes: "id, projectId, number, status",
      documents: "id, projectId, volumeId, type, *tags, priority, status",
      chapters:
        "id, projectId, volumeId, globalNumber, volumeNumber, status",
      chapterGroups: "id, projectId, chapterId, volumeId, updatedAt",
      chapterVersions: "id, chapterId, createdAt",
      contextPacks: "id, projectId, volumeId, chapterRequestId",
      aiConfigs: "id, name, model",
      generationRuns: "id, projectId, kind, createdAt",
    });

    this.version(2)
      .stores({
        projects: "id, title, updatedAt",
        volumes: "id, projectId, number, status",
        documents:
          "id, projectId, volumeId, type, *tags, priority, status, revision, contentHash",
        chapters:
          "id, projectId, volumeId, globalNumber, volumeNumber, status, revision, contentHash",
        chapterGroups: "id, projectId, chapterId, volumeId, updatedAt",
        chapterVersions: "id, chapterId, createdAt",
        contextPacks: "id, projectId, volumeId, chapterRequestId, createdAt",
        aiConfigs: "id, name, model",
        generationRuns: "id, projectId, kind, createdAt",
        contextSnapshots: "id, projectId, targetId, createdAt",
        productionRuns:
          "id, projectId, targetId, status, skillId, createdAt, updatedAt",
        runArtifacts: "id, runId, projectId, kind, updatedAt",
        candidates: "id, projectId, targetId, runId, status, createdAt",
        adoptionReceipts: "id, projectId, &candidateId, targetId, adoptedAt",
        workspaceDrafts: "id, projectId, chapterId, updatedAt",
      })
      .upgrade(async (transaction) => {
        await transaction
          .table<NovelDocument, string>("documents")
          .toCollection()
          .modify((document) => {
            document.revision = document.revision ?? 1;
            document.contentHash = document.contentHash ?? hashText(document.content ?? "");
          });
        await transaction
          .table<Chapter, string>("chapters")
          .toCollection()
          .modify((chapter) => {
            chapter.revision = chapter.revision ?? 1;
            chapter.contentHash = chapter.contentHash ?? hashText(chapter.content ?? "");
            chapter.wordCount = chapter.wordCount ?? countWords(chapter.content ?? "");
          });
        await transaction
          .table<ContextPack, string>("contextPacks")
          .toCollection()
          .modify((pack) => {
            pack.blockingWarnings = pack.blockingWarnings ?? [];
            pack.omitted = pack.omitted ?? [];
            pack.estimatedTokens =
              pack.estimatedTokens ??
              pack.sections.reduce(
                (total, section) => total + Math.ceil(section.content.length / 2),
                0
              );
            pack.tokenBudget = pack.tokenBudget ?? 0;
          });
      });

    this.version(3).stores({
      postAdoptionTasks:
        "id, projectId, chapterId, kind, status, sourceContentHash, createdAt, updatedAt",
    });

    this.version(4).stores({
      volumePlanningSessions: "id, projectId, &volumeId, updatedAt",
    });

    this.version(5)
      .stores({
        projects: "id, title, updatedAt",
        volumes: "id, projectId, number, status, revision",
        documents:
          "id, projectId, volumeId, type, *tags, priority, status, revision, contentHash",
        chapters:
          "id, projectId, volumeId, globalNumber, volumeNumber, status, revision, contentHash",
        chapterGroups: "id, projectId, chapterId, volumeId, updatedAt",
        chapterVersions: "id, chapterId, createdAt",
        contextPacks: "id, projectId, volumeId, chapterRequestId, createdAt",
        aiConfigs: "id, name, model",
        generationRuns: "id, projectId, kind, createdAt",
        contextSnapshots: "id, projectId, targetId, createdAt",
        productionRuns:
          "id, projectId, targetId, status, skillId, createdAt, updatedAt",
        runArtifacts: "id, runId, projectId, kind, updatedAt",
        candidates: "id, projectId, targetId, runId, status, createdAt",
        adoptionReceipts: "id, projectId, &candidateId, targetId, adoptedAt",
        workspaceDrafts: "id, projectId, chapterId, volumeId, updatedAt",
        postAdoptionTasks:
          "id, projectId, chapterId, kind, status, sourceContentHash, createdAt, updatedAt",
        volumePlanningSessions: "id, projectId, &volumeId, updatedAt",
      })
      .upgrade(async (transaction) => {
        await transaction
          .table<Volume, string>("volumes")
          .toCollection()
          .modify((volume) => {
            volume.revision = volume.revision ?? 1;
          });
      });

    this.version(6)
      .stores({
        projects: "id, title, updatedAt",
        volumes: "id, projectId, number, status, revision",
        documents:
          "id, projectId, volumeId, type, *tags, priority, status, revision, contentHash",
        chapters:
          "id, projectId, volumeId, globalNumber, volumeNumber, status, reviewStatus, revision, contentHash",
        chapterGroups: "id, projectId, chapterId, volumeId, updatedAt",
        chapterVersions: "id, chapterId, createdAt",
        contextPacks: "id, projectId, volumeId, chapterRequestId, createdAt",
        aiConfigs: "id, name, model",
        generationRuns: "id, projectId, kind, createdAt",
        contextSnapshots: "id, projectId, targetId, createdAt",
        productionRuns:
          "id, projectId, targetId, status, skillId, createdAt, updatedAt",
        runArtifacts: "id, runId, projectId, kind, updatedAt",
        candidates: "id, projectId, targetId, runId, status, createdAt",
        adoptionReceipts: "id, projectId, &candidateId, targetId, adoptedAt",
        workspaceDrafts: "id, projectId, chapterId, volumeId, updatedAt",
        postAdoptionTasks:
          "id, projectId, chapterId, kind, status, sourceContentHash, createdAt, updatedAt",
        volumePlanningSessions: "id, projectId, &volumeId, updatedAt",
        chapterPlans: "id, projectId, &chapterId, volumeId, status, updatedAt",
        storyFacts:
          "id, projectId, volumeId, status, kind, effectiveVolumeNumber, effectiveChapterNumber, updatedAt",
      })
      .upgrade(async (transaction) => {
        await transaction
          .table<Chapter, string>("chapters")
          .toCollection()
          .modify((chapter) => {
            chapter.reviewStatus = chapter.reviewStatus ?? "clear";
            chapter.reviewReasons = chapter.reviewReasons ?? [];
          });
      });
  }
}

export const db = new NovelDB();

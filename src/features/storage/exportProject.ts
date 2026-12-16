import {manuscript,orderedChapters} from "../studio/readingCopy.ts";
import {studioArchive} from "../studio/archive.ts";
import { memory } from "../memory/port.ts";
import { settings } from "../memory/settingCommands.ts";
import { db } from "#workbench-db";
import type { NovelProject } from "../projects/projectTypes.ts";
import type { NovelDocument } from "../documents/documentTypes.ts";
import type {
  Volume,
  Chapter,
  ChapterGroup,
  ContextPack,
} from "../workbench/workbenchTypes.ts";
import type { ChapterVersion } from "../workbench/chapterVersionTypes.ts";
import type { GenerationRun } from "../ai/aiTypes.ts";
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
import type { ChapterPlan } from "../workbench/workbenchTypes.ts";
import { assistantPort, type ChatArchive } from "../../shared/assistant.ts";
import type { StoryFact } from "../storyControl/storyTypes.ts";

export type ExportData = {
  studio?: ReturnType<typeof studioArchive>;
  assistant?: ChatArchive;
  settings?: import("../memory/settings.ts").SettingsArchive;
  knowledge?: import("../memory/types.ts").Archive;
  version: number;
  exportedAt: string;
  project: NovelProject;
  volumes: Volume[];
  documents: NovelDocument[];
  chapters: Chapter[];
  chapterGroups: ChapterGroup[];
  chapterVersions: ChapterVersion[];
  contextPacks: ContextPack[];
  generationRuns: GenerationRun[];
  contextSnapshots: ContextSnapshot[];
  productionRuns: ProductionRun[];
  runArtifacts: RunArtifact[];
  candidates: ChapterCandidate[];
  adoptionReceipts: AdoptionReceipt[];
  workspaceDrafts: WorkspaceDraft[];
  postAdoptionTasks: PostAdoptionTask[];
  volumePlanningSessions: VolumePlanningSession[];
  chapterPlans: ChapterPlan[];
  storyFacts: StoryFact[];
};

export async function projectPackage(projectId: string): Promise<ExportData> {
  return db.transaction(
    "r",
    [
      db.projects,
      db.volumes,
      db.documents,
      db.chapters,
      db.chapterGroups,
      db.chapterVersions,
      db.contextPacks,
      db.generationRuns,
      db.contextSnapshots,
      db.productionRuns,
      db.runArtifacts,
      db.candidates,
      db.adoptionReceipts,
      db.workspaceDrafts,
      db.postAdoptionTasks,
      db.volumePlanningSessions,
      db.chapterPlans,
      db.storyFacts,
    ],
    async (): Promise<ExportData> => {
      const project = await db.projects.get(projectId);
      if (!project) throw new Error("项目不存在");
      const [
        volumes,
        documents,
        chapters,
        chapterGroups,
        chapterVersions,
        contextPacks,
        generationRuns,
        contextSnapshots,
        productionRuns,
        runArtifacts,
        candidates,
        adoptionReceipts,
        workspaceDrafts,
        postAdoptionTasks,
        volumePlanningSessions,
        chapterPlans,
        storyFacts,
      ] = await Promise.all([
        db.volumes.where("projectId").equals(projectId).toArray(),
        db.documents.where("projectId").equals(projectId).toArray(),
        db.chapters.where("projectId").equals(projectId).toArray(),
        db.chapterGroups.where("projectId").equals(projectId).toArray(),
        db.chapters
          .where("projectId")
          .equals(projectId)
          .primaryKeys()
          .then((chapterIds) =>
            chapterIds.length > 0
              ? db.chapterVersions.where("chapterId").anyOf(chapterIds).toArray()
              : []
          ),
        db.contextPacks.where("projectId").equals(projectId).toArray(),
        db.generationRuns.where("projectId").equals(projectId).toArray(),
        db.contextSnapshots.where("projectId").equals(projectId).toArray(),
        db.productionRuns.where("projectId").equals(projectId).toArray(),
        db.runArtifacts.where("projectId").equals(projectId).toArray(),
        db.candidates.where("projectId").equals(projectId).toArray(),
        db.adoptionReceipts.where("projectId").equals(projectId).toArray(),
        db.workspaceDrafts.where("projectId").equals(projectId).toArray(),
        db.postAdoptionTasks.where("projectId").equals(projectId).toArray(),
        db.volumePlanningSessions.where("projectId").equals(projectId).toArray(),
        db.chapterPlans.where("projectId").equals(projectId).toArray(),
        db.storyFacts.where("projectId").equals(projectId).toArray(),
      ]);
      return {
        version: 5,
        studio:studioArchive(projectId),
        assistant: assistantPort(db)?.export(projectId),
        settings: settings()?.export(projectId),
        knowledge: memory()?.export(projectId),
        exportedAt: new Date().toISOString(),
        project,
        volumes,
        documents,
        chapters,
        chapterGroups,
        chapterVersions,
        contextPacks,
        generationRuns,
        contextSnapshots,
        productionRuns,
        runArtifacts,
        candidates,
        adoptionReceipts,
        workspaceDrafts,
        postAdoptionTasks,
        volumePlanningSessions,
        chapterPlans,
        storyFacts,
      };
    }
  );

}

export function downloadPackage(data: ExportData) {
  const json = JSON.stringify(data, null, 2);
  const blob = new Blob([json], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${data.project.title}_export.json`;
  a.click();
  URL.revokeObjectURL(url);
}

/** 导出只包含正式章节的阅读稿，不混入候选、运行日志和项目内部引用。 */
export async function manuscriptData(projectId: string) {
  return db.transaction("r", [db.projects, db.volumes, db.chapters], async () => {
    const project = await db.projects.get(projectId);
    if (!project) throw new Error("项目不存在");
    const [volumes, chapters] = await Promise.all([
      db.volumes.where("projectId").equals(projectId).sortBy("number"),
      db.chapters.where("projectId").equals(projectId).toArray(),
    ]);
    return { project, volumes, chapters:chapters.map(chapter=>({...chapter,notes:undefined})) };
  });
}

export async function exportProject(projectId: string) {
  downloadPackage(await projectPackage(projectId));
}

export async function exportManuscript(
  projectId: string,
  format: "markdown" | "text" = "markdown"
): Promise<void> {
  downloadManuscript(await manuscriptData(projectId), format);
}

export function downloadManuscript(data: Awaited<ReturnType<typeof manuscriptData>>, format: "markdown" | "text") {
  const out=manuscript(data.project.title,orderedChapters(data.chapters,data.volumes),true);
  if(!out.chapters.length)throw Error("没有可导出的非空章节。");
  if((out.unfinished||out.pending)&&!confirm("将导出 "+out.chapters.length+" 章，包含 "+out.unfinished+" 章未定稿、"+out.pending+" 章待复核。若只要定稿，可到章节列表的审校与交付选择范围。继续下载？"))return;
  const extension = format === "markdown" ? "md" : "txt";
  const blob = new Blob([format==="markdown"?out.md:out.text], {
    type: format === "markdown" ? "text/markdown;charset=utf-8" : "text/plain;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${data.project.title}_阅读稿.${extension}`;
  anchor.click();
  URL.revokeObjectURL(url);
}

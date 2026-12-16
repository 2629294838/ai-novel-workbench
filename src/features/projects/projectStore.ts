import { getEngine } from "../storage/engine.ts";
import { taskState } from "../../domain/writingRules.ts";
import { db } from "#workbench-db";
import { generateId } from "../../lib/id.ts";
import type { NovelProject } from "./projectTypes.ts";
import { seedProjectDocuments } from "../documents/documentStore.ts";

export async function createProject(
  title: string,
  description?: string,
  genre?: string
): Promise<NovelProject> {
  const now = new Date().toISOString();
  const project: NovelProject = {
    id: generateId(),
    version: 1,
    title,
    description: description ?? "",
    genre,
    createdAt: now,
    updatedAt: now,
  };
  await db.projects.add(project);
  await seedProjectDocuments(project.id);
  return project;
}

export async function listProjects(): Promise<NovelProject[]> {
  return db.projects.orderBy("updatedAt").reverse().toArray();
}

export async function getProject(id: string): Promise<NovelProject | undefined> {
  return db.projects.get(id);
}

export async function updateProject(
  id: string,
  changes: Partial<Pick<NovelProject, "title" | "description" | "genre">>
): Promise<void> {
  await db.projects.update(id, {
    ...changes,
    updatedAt: new Date().toISOString(),
  });
}

export async function deleteProject(id: string): Promise<void> {
  await db.transaction(
    "rw",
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
    async () => {
      if (getEngine) {
        const unresolved = await db.productionRuns.where("projectId").equals(id)
          .filter(r => ["queued", "running", "verify"].includes(r.status)).first();
        const job = await db.postAdoptionTasks.where("projectId").equals(id)
          .filter(t => ["running", "verify"].includes(taskState(t))).first();
        if (unresolved || job) throw new Error("请在生成记录中处理运行中或待核对的请求，再删除作品。");
      }
      const chapterIds = await db.chapters.where("projectId").equals(id).primaryKeys();
      await db.projects.delete(id);
      await db.volumes.where("projectId").equals(id).delete();
      await db.documents.where("projectId").equals(id).delete();
      await db.chapters.where("projectId").equals(id).delete();
      await db.chapterGroups.where("projectId").equals(id).delete();
      if (chapterIds.length > 0) {
        await db.chapterVersions.where("chapterId").anyOf(chapterIds).delete();
      }
      await db.contextPacks.where("projectId").equals(id).delete();
      await db.generationRuns.where("projectId").equals(id).delete();
      await db.contextSnapshots.where("projectId").equals(id).delete();
      await db.productionRuns.where("projectId").equals(id).delete();
      await db.runArtifacts.where("projectId").equals(id).delete();
      await db.candidates.where("projectId").equals(id).delete();
      await db.adoptionReceipts.where("projectId").equals(id).delete();
      await db.workspaceDrafts.where("projectId").equals(id).delete();
      await db.postAdoptionTasks.where("projectId").equals(id).delete();
      await db.volumePlanningSessions.where("projectId").equals(id).delete();
      await db.chapterPlans.where("projectId").equals(id).delete();
      await db.storyFacts.where("projectId").equals(id).delete();
    }
  );
}

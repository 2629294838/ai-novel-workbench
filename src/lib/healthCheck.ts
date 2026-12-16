import { db } from "#workbench-db";
import { getActiveConfig } from "../features/ai/aiStore.ts";

export type HealthIssue = {
  key: string;
  severity: "error" | "warning" | "info";
  message: string;
};

export async function checkProjectHealth(
  projectId: string,
  activeVolumeId?: string
): Promise<HealthIssue[]> {
  const issues: HealthIssue[] = [];

  const config = await getActiveConfig();
  if (!config) {
    issues.push({
      key: "no_ai_config",
      severity: "info",
      message: "未配置 AI 接口：当前环境无法使用生成相关功能",
    });
  }

  const allDocs = await db.documents
    .where("projectId")
    .equals(projectId)
    .toArray();
  const [allFacts, allChapters] = await Promise.all([
    db.storyFacts.where("projectId").equals(projectId).toArray(),
    db.chapters.where("projectId").equals(projectId).toArray(),
  ]);

  if (
    !allDocs.some(
      (document) =>
        document.type === "outline" &&
        document.status !== "archived" &&
        !document.stale &&
        document.content.trim()
    )
  ) {
    issues.push({ key: "no_outline", severity: "error", message: "无全书大纲" });
  }

  if (activeVolumeId) {
    const volume = await db.volumes.get(activeVolumeId);
    if (volume) {
      const outline = volume.outlineDocumentId
        ? await db.documents.get(volume.outlineDocumentId)
        : undefined;
      if (!outline?.content.trim() || outline.stale || outline.status === "archived") {
        issues.push({
          key: "no_volume_outline",
          severity: "warning",
          message: "当前卷无卷大纲",
        });
      }
      if (!volume.goal.trim()) {
        issues.push({
          key: "no_volume_goal",
          severity: "warning",
          message: "当前卷无目标",
        });
      }
    }

    const chapters = await db.chapters
      .where("volumeId")
      .equals(activeVolumeId)
      .reverse()
      .sortBy("globalNumber");
    const recent = chapters.slice(0, 3);
    const memories = await db.documents.bulkGet(
      recent.flatMap((chapter) =>
        chapter.memoryDocumentId ? [chapter.memoryDocumentId] : []
      )
    );
    const validMemoryIds = new Set(
      memories
        .filter(
          (document) =>
            document?.content.trim() && !document.stale && document.status !== "archived"
        )
        .map((document) => document!.id)
    );
    const noMemory = recent.filter(
      (chapter) => !chapter.memoryDocumentId || !validMemoryIds.has(chapter.memoryDocumentId)
    );
    if (noMemory.length === recent.length && recent.length > 0) {
      issues.push({
        key: "no_recent_memory",
        severity: "warning",
        message: "最近 3 章无记忆",
      });
    }
  }

  const threads = allDocs.filter(
    (d) =>
      d.type === "unresolved_thread" &&
      d.status !== "archived" &&
      !d.stale &&
      d.content.trim()
  );
  if (threads.length > 5) {
    issues.push({
      key: "too_many_threads",
      severity: "info",
      message: `未解决线索 ${threads.length} 条`,
    });
  }

  const proposedFacts = allFacts.filter((fact) => fact.status === "proposed");
  if (proposedFacts.length > 0) {
    issues.push({
      key: "proposed_facts",
      severity: "info",
      message: "有 " + proposedFacts.length + " 条事实提案尚未确认，不会参与正文生成",
    });
  }

  const reviewNeeded = allChapters.filter((chapter) => chapter.reviewStatus === "needs_review");
  if (reviewNeeded.length > 0) {
    issues.push({
      key: "chapters_need_review",
      severity: "warning",
      message: "有 " + reviewNeeded.length + " 章因上游变化需要复核",
    });
  }

  return issues;
}

export function worstSeverity(
  issues: HealthIssue[]
): "error" | "warning" | "info" | "ok" {
  if (issues.some((i) => i.severity === "error")) return "error";
  if (issues.some((i) => i.severity === "warning")) return "warning";
  if (issues.some((i) => i.severity === "info")) return "info";
  return "ok";
}

import { db } from "#workbench-db";
import { taskState } from "../../domain/writingRules.ts";

// Keep the original request, result, idempotency key and adoption receipt together.
export async function setHistoryArchived(projectId: string, kind: "run" | "task", id: string, archived: boolean) {
  if (typeof archived !== "boolean") throw new Error("请选择归档或恢复。");
  await db.transaction("rw", [db.productionRuns, db.postAdoptionTasks, db.candidates], async () => {
    if (kind === "run") {
      const run = await db.productionRuns.get(id);
      if (!run || run.projectId !== projectId) throw new Error("运行记录不存在。");
      if (archived && ["queued", "running", "verify"].includes(run.status))
        throw new Error("请先在生成记录中处理未结束的请求。");
      if (archived && run.candidateId && (await db.candidates.get(run.candidateId))?.status === "pending")
        throw new Error("请先在工作台处理候选稿。");
      await db.productionRuns.update(id, { archived });
    } else if (kind === "task") {
      const task = await db.postAdoptionTasks.get(id);
      if (!task || task.projectId !== projectId) throw new Error("章后任务不存在。");
      if (archived && !["succeeded", "stale"].includes(taskState(task))) throw new Error("请先处理章后任务。");
      await db.postAdoptionTasks.update(id, { archived });
    } else throw new Error("无效的记录类型。");
  });
}

export async function endMemoryTask(projectId: string, id: string, updatedAt: string) {
  await db.transaction("rw", db.postAdoptionTasks, async () => {
    const task = await db.postAdoptionTasks.get(id);
    if (!task || task.projectId !== projectId || task.updatedAt !== updatedAt ||
        !["pending", "failed"].includes(taskState(task))) throw new Error("章后任务已变化，请刷新核对。");
    await db.postAdoptionTasks.update(id, { status: "stale", automatic: false, leaseUntil: undefined,
      errorMessage: "作者已结束任务，未补写记忆。", updatedAt: new Date().toISOString() });
  });
}

export async function deleteLegacyRun(projectId: string, id: string) {
  await db.transaction("rw", db.generationRuns, async () => {
    const run = await db.generationRuns.get(id);
    if (!run || run.projectId !== projectId) throw new Error("旧版调用记录不存在。");
    await db.generationRuns.delete(id);
  });
}

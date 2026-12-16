import { db } from "#workbench-db";

type DependencyRoot = {
  sourceType: "chapter" | "document" | "volume";
  sourceId: string;
};

/**
 * 将由指定来源推导出的资料递归标为过期。
 *
 * 资料之间的 sourceRefs 形成的是一张有向图：章节 → 章节记忆 → 卷总结。
 * 旧实现只失效第一跳，导致更新正文后旧卷总结还会被继续检索。
 * 这个函数可以在 Dexie 写事务中调用；它只改派生产物，不会自动改写后续正文。
 */
export async function invalidateDerivedDocuments(
  projectId: string,
  roots: DependencyRoot[],
  now = new Date().toISOString()
): Promise<string[]> {
  const documents = await db.documents.where("projectId").equals(projectId).toArray();
  const queue = [...roots];
  const visitedRoots = new Set<string>();
  const staleIds = new Set<string>();

  while (queue.length > 0) {
    const root = queue.shift()!;
    const rootKey = `${root.sourceType}:${root.sourceId}`;
    if (visitedRoots.has(rootKey)) continue;
    visitedRoots.add(rootKey);

    for (const document of documents) {
      if (
        staleIds.has(document.id) ||
        !document.sourceRefs?.some(
          (source) =>
            source.sourceType === root.sourceType && source.sourceId === root.sourceId
        )
      ) {
        continue;
      }
      staleIds.add(document.id);
      queue.push({ sourceType: "document", sourceId: document.id });
    }
  }

  if (staleIds.size > 0) {
    await Promise.all(
      [...staleIds].map((id) =>
        db.documents.update(id, {
          stale: true,
          updatedAt: now,
        })
      )
    );
  }
  return [...staleIds];
}

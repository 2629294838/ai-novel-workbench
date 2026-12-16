import { db } from "#workbench-db";
import { generateId } from "../../lib/id.ts";
import type { NovelDocument, DocumentType } from "./documentTypes.ts";
import { hashText } from "../../lib/contentHash.ts";
import { invalidateDerivedDocuments } from "../production/dependencyInvalidation.ts";

export async function createDocument(
  projectId: string,
  data: {
    title: string;
    type: DocumentType;
    volumeId?: string;
    tags?: string[];
    priority?: "low" | "medium" | "high" | "critical";
    status?: "draft" | "confirmed" | "archived";
    content?: string;
    sourceRefs?: NovelDocument["sourceRefs"];
    memoryRefs?: NovelDocument["memoryRefs"];
    stale?: boolean;
  }
): Promise<NovelDocument> {
  const now = new Date().toISOString();
  const doc: NovelDocument = {
    id: generateId(),
    version: 1,
    revision: 1,
    contentHash: hashText(data.content ?? ""),
    projectId,
    volumeId: data.volumeId,
    title: data.title,
    type: data.type,
    tags: data.tags ?? [],
    priority: data.priority ?? "medium",
    status: data.status ?? "draft",
    content: data.content ?? "",
    memoryRefs: data.memoryRefs,
    sourceRefs: data.sourceRefs,
    stale: data.stale ?? false,
    createdAt: now,
    updatedAt: now,
  };
  return db.transaction("rw", [db.documents, db.volumes], async () => {
    if (doc.volumeId && (await db.volumes.get(doc.volumeId))?.projectId !== projectId)
      throw new Error("资料所属卷已删除或不属于当前作品。");
    await db.documents.add(doc);
    return doc;
  });
}

export async function listDocumentsByProject(
  projectId: string
): Promise<NovelDocument[]> {
  return db.documents
    .where("projectId")
    .equals(projectId)
    .reverse()
    .sortBy("updatedAt");
}

export async function listDocumentsByVolume(
  volumeId: string
): Promise<NovelDocument[]> {
  return db.documents.where("volumeId").equals(volumeId).toArray();
}

export async function getDocument(id: string): Promise<NovelDocument | undefined> {
  return db.documents.get(id);
}

export async function updateDocument(
  id: string,
  changes: Partial<
    Omit<
      NovelDocument,
      "id" | "version" | "revision" | "contentHash" | "createdAt" | "projectId"
    >
  >,
  expectedRevision?: number
): Promise<NovelDocument> {
  return db.transaction("rw", [db.documents, db.volumes], async () => {
    const current = await db.documents.get(id);
    if (!current) throw new Error("资料不存在");
    if (changes.volumeId && (await db.volumes.get(changes.volumeId))?.projectId !== current.projectId)
      throw new Error("资料所属卷已删除或不属于当前作品。");
    if (expectedRevision !== undefined && current.revision !== expectedRevision)
      throw new Error("资料版本已变化，请保留本页文字并重新核对。");
    const content = changes.content ?? current.content;
    const next: NovelDocument = {
      ...current,
      ...changes,
      volumeId: Object.hasOwn(changes,"volumeId") ? changes.volumeId || undefined : current.volumeId,
      status: current.type === "volume_summary" && content !== current.content && changes.status !== "archived"
        ? "draft" : changes.status ?? current.status,
      revision: current.revision + 1,
      contentHash: hashText(content),
      updatedAt: new Date().toISOString(),
    };
    await db.documents.put(next);
    if (content !== current.content) {
      await invalidateDerivedDocuments(
        current.projectId,
        [{ sourceType: "document", sourceId: current.id }],
        next.updatedAt
      );
    }
    return next;
  });
}

export async function deleteDocument(id: string, projectId?: string, revision?: number): Promise<void> {
  const now = new Date().toISOString();
  await db.transaction("rw", [db.documents, db.volumes, db.chapters], async () => {
    const document = await db.documents.get(id);
    if (!document) return;
    if ((projectId && document.projectId !== projectId) || (revision !== undefined && document.revision !== revision))
      throw new Error("资料已变化，请重新核对后再删除。");
    await invalidateDerivedDocuments(
      document.projectId,
      [{ sourceType: "document", sourceId: document.id }],
      now
    );
    await db.documents.delete(id);
    const linkedChapters = await db.chapters
      .where("projectId")
      .equals(document.projectId)
      .filter((chapter) => chapter.memoryDocumentId === document.id)
      .toArray();
    await Promise.all(
      linkedChapters.map((chapter) =>
        db.chapters.update(chapter.id, {
          memoryDocumentId: undefined,
          updatedAt: now,
        })
      )
    );
    const linkedVolumes = await db.volumes
      .where("projectId")
      .equals(document.projectId)
      .filter(
        (volume) =>
          volume.outlineDocumentId === document.id || volume.summaryDocumentId === document.id
      )
      .toArray();
    await Promise.all(
      linkedVolumes.map((volume) =>
        db.volumes.update(volume.id, {
          ...(volume.outlineDocumentId === document.id
            ? { outlineDocumentId: undefined }
            : {}),
          ...(volume.summaryDocumentId === document.id
            ? { summaryDocumentId: undefined }
            : {}),
          revision: (volume.revision ?? 1) + Number(volume.outlineDocumentId === document.id),
          updatedAt: now,
        })
      )
    );
  });
}

export async function deleteDocumentsByProject(projectId: string): Promise<void> {
  await db.documents.where("projectId").equals(projectId).delete();
}

export async function deleteDocumentsByVolume(volumeId: string): Promise<void> {
  await db.documents.where("volumeId").equals(volumeId).delete();
}

export async function countUnresolvedThreadsByVolume(volumeId: string): Promise<number> {
  const docs = await db.documents.where("volumeId").equals(volumeId).toArray();
  return docs.filter(
    (d) =>
      d.type === "unresolved_thread" &&
      d.status !== "archived" &&
      !d.stale &&
      d.content.trim().length > 0
  ).length;
}

export async function seedProjectDocuments(projectId: string): Promise<void> {
  const seeds: { title: string; type: DocumentType; priority: "low" | "medium" | "high" | "critical"; tags: string[] }[] = [
    { title: "全书大纲", type: "outline", priority: "critical", tags: ["核心"] },
    { title: "世界观", type: "note", priority: "high", tags: ["世界"] },
    { title: "角色档案", type: "character", priority: "high", tags: [] },
    { title: "力量体系", type: "power_system", priority: "high", tags: [] },
    { title: "文风指南", type: "style_guide", priority: "high", tags: [] },
    { title: "伏笔与未解决线索", type: "foreshadowing", priority: "medium", tags: [] },
  ];
  for (const seed of seeds) {
    await createDocument(projectId, seed);
  }
}

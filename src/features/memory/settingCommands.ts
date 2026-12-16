import { db } from "#workbench-db";
import { updateDocument } from "../documents/documentStore.ts";
import { settingOperation, type SettingsPort, type SettingOperation, type Selection } from "./settings.ts";
import type { NovelDocument } from "../documents/documentTypes.ts";

export const settings = () => (db as unknown as { settings?: SettingsPort }).settings;
export async function getSettings(project: string) {
  const book = await db.projects.get(project);
  if (!book) throw new Error("作品不存在");
  const plans = (await db.chapterPlans.where("projectId").equals(project).toArray()).map(
    ({ chapterId, title, volumeId }) => ({ chapterId, title, volumeId }),
  );
  return { ...settings()!.list(project), title: book.title, plans };
}
export async function changeSettings(project: string, input: SettingOperation, confirmDrafts = false) {
  const op = settingOperation.parse(input);
  if (op.action === "save" && confirmDrafts === true) {
    const updated = new Map<string, number>();
    for (const item of op.items) {
      if (item.kind !== "document") continue;
      const doc = await db.documents.get(item.sourceId);
      if (!doc || doc.projectId !== project || item.revision !== (updated.get(doc.id) ?? doc.revision))
        throw new Error("资料已变化，请重试");
      if (doc.status === "draft") {
        updated.set(doc.id, doc.revision);
        item.revision = (await updateDocument(doc.id, { status: "confirmed" }, doc.revision)).revision;
      } else item.revision = doc.revision;
    }
  }
  settings()!.change(project, op);
  return getSettings(project);
}

export async function saveSettingDocument(project: string, doc: NovelDocument, purpose: Selection["purpose"]) {
  const current = await db.documents.get(doc.id);
  if (!current || current.projectId !== project || current.status === "archived")
    throw new Error("资料不存在或已归档");
  const saved = await updateDocument(
    doc.id,
    {
      title: doc.title,
      content: doc.content,
      tags: doc.tags,
      type: doc.type,
      priority: doc.priority,
      status: "confirmed",
      volumeId: doc.volumeId,
    },
    doc.revision,
  );
  const port = settings()!;
  const existing = port.list(project).rules.filter((r) => r.sourceId === doc.id && r.kind === "document");
  if (existing.length) throw new Error("本资料已有分段许可，请先保存资料再到正文引用中核对原许可");
  port.change(project, {
    action: "save",
    items: [{ kind: "document", sourceId: doc.id, revision: saved.revision, purpose, useLabels: true }],
  });
  return saved;
}

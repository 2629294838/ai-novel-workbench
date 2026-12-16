import { createHash, randomUUID } from "node:crypto";
import { db } from "./sqlite.ts";
import { createProject, updateProject } from "../../src/features/projects/projectStore.ts";
import { createDocument, updateDocument } from "../../src/features/documents/documentStore.ts";
import {
  createVolume,
  updateVolume,
  assertVolumeWritable,
} from "../../src/features/workbench/volumeStore.ts";
import { volumeFields, sourceText, type Field } from "../../src/features/memory/settings.ts";
import { repository } from "../../src/features/memory/port.ts";
import { settings } from "../../src/features/memory/settingCommands.ts";
import type { Volume } from "../../src/features/workbench/workbenchTypes.ts";
import type { DocumentType } from "../../src/features/documents/documentTypes.ts";
import type { VolumePlanningSession } from "../../src/features/volumePlanning/volumePlanningTypes.ts";
import { parseAIJson } from "../../src/lib/parseAIJson.ts";
import {
  materialLabels,
  extraction,
  type Choice,
  type Material,
  type Impact,
  type Proposal,
  type Thread,
  type ItemEdit,
  type Receipt,
} from "../../src/shared/assistant.ts";

export const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
export async function bookState(p?: string) {
  if (!p) return;
  const book = await db.projects.get(p);
  if (!book) throw new Error("作品不存在。");
  const documents = await db.documents.where("projectId").equals(p).toArray();
  const volumes = await db.volumes.where("projectId").equals(p).sortBy("number");
  const chapters = await db.chapters.where("projectId").equals(p).sortBy("globalNumber");
  const facts = await db.storyFacts.where("projectId").equals(p).toArray();
  const memory = repository().load(p);
  const base = digest([
    book,
    facts.map((f) => [f.id, f.revision, f.status, f.needsReview]),
    documents.map((d) => [d.id, d.revision, d.stale, d.status]),
    volumes.map((v) => [v.id, v.revision, v.status]),
    chapters.map((c) => [c.id, c.revision, c.reviewStatus, c.memoryDocumentId]),
    memory.knowledgeRevision,
    memory.orderRevision,
    settings()?.export(p),
  ]);
  return { book, documents, volumes, chapters, memory, facts, base };
}
export type Book = Awaited<ReturnType<typeof bookState>>;
const bookField = (k: Material): k is "title" | "genre" | "description" =>
  ["title", "genre", "description"].includes(k);
const volField = (k: Material): k is Field => Object.hasOwn(volumeFields, k);
const typeOf = (k: Material): DocumentType =>
  k === "world" || k === "background" ? "note" : (k as DocumentType);
function target(item: Choice, t: Thread, b: Book) {
  const k = item.kind;
  if (bookField(k)) {
    item.before = b?.book[k] ?? "";
    item.targetId = b?.book.id;
  } else if (k === "volume") {
    if (item.targetId) throw new Error("新卷不应覆盖已有卷。");
  } else if (volField(k)) {
    const v = b?.volumes.find((v) => v.id === (item.targetId ?? t.volumeId));
    if (!v || (t.volumeId && v.id !== t.volumeId)) throw new Error("请在对应的卷中整理本卷资料。");
    item.before = sourceText(v, k);
    item.revision = v.revision;
    item.targetId = v.id;
  } else {
    const docId =
      item.targetId ??
      (k === "volume_outline" ? b?.volumes.find((v) => v.id === t.volumeId)?.outlineDocumentId : undefined);
    const doc = docId
      ? b?.documents.find((d) => d.id === docId)
      : b?.documents.find((d) => d.title === item.label && d.type === typeOf(k) && !d.volumeId);
    if (
      (docId && !doc) ||
      (doc &&
        (doc.type !== typeOf(k) ||
          doc.stale ||
          doc.status === "archived" ||
          (t.volumeId && doc.volumeId && doc.volumeId !== t.volumeId)))
    )
      throw new Error("整理目标资料无效、已过期或归属不符。");
    if (doc) {
      item.targetId = doc.id;
      item.revision = doc.revision;
      item.before = doc.content;
      item.label = doc.title;
    }
  }
  return item;
}

export function makeProposal(
  raw: string,
  t: Thread,
  b: Book,
  allowed: Set<string>,
  sent: Set<string>,
): Proposal {
  const result = extraction.safeParse(parseAIJson(raw));
  if (!result.success) throw new Error("模型没有按要求给出带消息出处的资料，请重试或继续讨论。");
  const items: Choice[] = [],
    warnings: string[] = [];
  for (const r of result.data.items) {
    const m = t.messages.find((m) => m.id === r.messageId && !m.dismissed);
    if (!m || !sent.has(m.id) || !m.content.includes(r.quote))
      throw new Error("找不到整理内容对应的原话，已拦截本次草案。");
    if (r.targetId && bookField(r.kind) && r.targetId !== b?.book.id) throw new Error("作品编号不匹配。");
    if (r.targetId && !allowed.has(r.targetId)) throw new Error("模型引用了本次讨论范围以外的资料。");
    if (r.name && !t.messages.some((v) => sent.has(v.id) && !v.dismissed && v.content.includes(r.name!)))
      throw new Error("资料名称没有聊天依据。");
    const state = m.role === "assistant" && r.state === "confirmed" ? "suggested" : r.state;
    const item: Choice = {
      id: randomUUID(),
      kind: r.kind,
      label: materialLabels[r.kind] + (r.name ? " · " + r.name : ""),
      messageId: m.id,
      quote: r.quote,
      state,
      targetId: r.targetId,
      before: "",
      after: r.quote,
    };
    if (r.kind === "volume_outline" && !r.targetId && !t.volumeId) item.volumeName = r.name;
    if (state === "rejected" || state === "conflict" || state === "open") {
      items.push(item);
      continue;
    }
    target(item, t, b);
    if (item.targetId && item.before && !allowed.has(item.targetId))
      throw new Error("目标资料未加入此次讨论，请先在参考资料中勾选。");
    if (r.before) {
      if (
        !item.before.includes(r.before) ||
        item.before.indexOf(r.before) !== item.before.lastIndexOf(r.before)
      )
        throw new Error("原资料中没有唯一匹配的修改位置，请核对原句。");
      item.after = item.before.replace(r.before, () => r.quote);
    } else if (item.before && !bookField(r.kind) && !volField(r.kind)) {
      item.after = item.before + "\n" + r.quote;
    }
    items.push(item);
  }
  if (!items.length) warnings.push("尚未整理出有明确依据的内容，可以继续讨论。");
  return { id: randomUUID(), base: b?.base ?? "", items, warnings, impact: [] };
}

export function legacyProposal(s: VolumePlanningSession): Proposal | undefined {
  if (!s.draft || s.adoptedAt) return;
  const items: Choice[] = [];
  for (const [key, value] of Object.entries(s.draft)) {
    const kind = key === "outline" ? "volume_outline" : (key as Material);
    if (!volField(kind) && kind !== "volume_outline") continue;
    const after = Array.isArray(value) ? value.join("、") : value;
    if (!after?.trim()) continue;
    items.push({
      id: randomUUID(),
      kind,
      label: materialLabels[kind],
      state: "suggested",
      messageId: "legacy",
      origin: "legacy",
      quote: after,
      before: "",
      after,
    });
  }
  return {
    id: randomUUID(),
    items,
    base: "",
    warnings: ["旧版草案仅供查阅。缺少逐条出处，请重新提炼后再采纳。", ...s.draft.openQuestions],
    legacy: true,
    impact: [],
  };
}

export function selectItems(proposal: Proposal, edits?: ItemEdit[]) {
  if (!edits?.length) throw new Error("请选择需要写入的资料。");
  const seen = new Set<string>();
  const items = edits.map((e) => {
    const c = proposal.items.find((i) => i.id === e.id);
    if (!c || !["confirmed", "suggested"].includes(c.state)) throw new Error("请先在讨论中解决未定内容。");
    const key =
      (c.targetId && !volField(c.kind) && !bookField(c.kind) ? "document" : c.kind) +
      "|" +
      (c.targetId ?? (c.kind === "volume" ? e.after : c.kind === "volume_outline" ? c.volumeName : c.label));
    if (seen.has(key)) throw new Error("同一份资料有多种修改，请合并或只选择一项。");
    seen.add(key);
    if (c.kind === "title" && e.after.length > 256) throw new Error("书名过长。");
    return { ...c, after: e.after };
  });
  for (const item of items.filter((i) => i.kind === "volume_outline" && !i.targetId)) {
    const volumes = items.filter((v) => v.kind === "volume");
    if (!item.volumeName && volumes.length === 1) item.volumeName = volumes[0].after;
    if (!volumes.some((v) => v.after === item.volumeName))
      throw new Error("新卷纲必须同时选中对应的新卷，请核对卷名。");
  }
  return items;
}
export async function impacts(b: Book, choices: Choice[]): Promise<Impact[]> {
  if (!b) return [];
  const items = choices.filter((i) => ["confirmed", "suggested"].includes(i.state) && i.before !== i.after);
  if (!items.length) return [];
  const ids = new Set(items.flatMap((i) => (i.targetId ? [i.targetId] : [])));
  const terms = new Set<string>();
  for (const i of items) {
    if (!i.before || i.before === i.after) continue;
    for (const line of i.before.split(/\n|。/).map((l) => l.trim()))
      if (line.length > 1 && !i.after.includes(line)) terms.add(line);
    if (i.kind === "character") {
      const name = i.label.split(/ · |｜/).at(-1)!;
      if (name !== "角色档案" && name.length > 1) terms.add(name);
    }
  }
  const snaps = await db.contextSnapshots.where("projectId").equals(b.book.id).toArray();
  const used = new Set(
    snaps
      .filter(
        (s) =>
          s.sources.some((r) => ids.has(r.sourceId)) ||
          s.memory?.selections?.some((r) => ids.has(r.sourceId ?? "")),
      )
      .map((s) => s.targetId),
  );
  return b.chapters.flatMap((c) => {
    const reason = used.has(c.id)
      ? "生成时引用过资料"
      : c.referencedDocumentIds?.some((id) => ids.has(id))
        ? "已有资料关联"
        : [...terms].some((term) => c.content.includes(term))
          ? "正文命中修改前原句或人物名"
          : items.some(
                (i) =>
                  i.targetId &&
                  i.before !== i.after &&
                  (i.targetId === c.volumeId ||
                    (i.kind === "volume_outline" &&
                      b.volumes.some((v) => v.id === c.volumeId && v.outlineDocumentId === i.targetId))),
              )
            ? "所在卷计划调整"
            : undefined;
    return reason ? [{ id: c.id, number: c.globalNumber, title: c.title, revision: c.revision, reason }] : [];
  });
}
export async function applyMaterials(t: Thread, b: Book, items: Choice[], title?: string): Promise<Receipt> {
  const selectedName = items.find((i) => i.kind === "title")?.after;
  if (title && (b || selectedName)) throw new Error("请只填写一个作品名称。");
  const name = title?.trim() || selectedName;
  if (!b && !name) throw new Error("请填写作品名称。");
  const p = b?.book.id ?? (await createProject(name!)).id;
  const impact = await impacts(b, items);
  const docs = await db.documents.where("projectId").equals(p).toArray();
  const created = new Map<string, Volume>();
  for (const i of items.filter((i) => i.kind === "volume")) {
    const v = await createVolume(p, { title: i.after });
    i.targetId = v.id;
    created.set(i.after, v);
  }
  for (const item of items) {
    const k = item.kind;
    if (k === "volume") continue;
    if (bookField(k)) {
      await updateProject(p, { [k]: item.after });
      item.targetId = p;
      continue;
    }
    if (volField(k)) {
      const field =
        k === "keyLocations" || k === "keyCharacters"
          ? item.after
              .split(/[、,，\n]/)
              .map((v) => v.trim())
              .filter(Boolean)
          : item.after;
      await updateVolume(item.targetId!, { [k]: field });
      continue;
    }
    const newVolume = item.volumeName ? created.get(item.volumeName) : undefined;
    const id =
      item.targetId ??
      newVolume?.outlineDocumentId ??
      (!b ? docs.find((d) => d.title === item.label && d.type === typeOf(k))?.id : undefined);
    if (id) {
      const current = await db.documents.get(id);
      if (
        !current ||
        current.projectId !== p ||
        current.content !== item.before ||
        current.status === "archived" ||
        current.type !== typeOf(k)
      )
        throw new Error("资料已经变化，请重新整理。");
      await assertVolumeWritable(p, current.volumeId);
      const updated = await updateDocument(
        id,
        { content: item.after, status: "confirmed" },
        current.revision,
      );
      item.revision = updated.revision;
      item.targetId = id;
    } else {
      const doc = await createDocument(p, {
        type: typeOf(k),
        title: item.label,
        content: item.after,
        status: "confirmed",
      });
      item.targetId = doc.id;
      item.revision = doc.revision;
    }
  }
  for (const row of impact) {
    const c = await db.chapters.get(row.id);
    if (!c || c.projectId !== p || c.revision !== row.revision) throw new Error("相关章节已变化。");
    await db.chapters.update(c.id, {
      reviewStatus: "needs_review",
      reviewReasons: [...new Set([...(c.reviewReasons ?? []), "创作助手更新了关联资料，请复核"])],
      updatedAt: new Date().toISOString(),
    });
  }
  return {
    id: t.proposal!.id,
    thread: t.id,
    projectId: p,
    items,
    impact,
    createdAt: new Date().toISOString(),
  };
}

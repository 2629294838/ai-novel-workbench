import { db } from "#workbench-db";
import { z } from "zod";
import { id, line, requireBook, stamp } from "./store.ts";
import { createDocument, updateDocument } from "../documents/documentStore.ts";
import { getChapterPlan, upsertChapterPlan } from "../workbench/chapterPlanStore.ts";
export const selection = z.array(id).min(1).max(30);
const entry = z.object({
  chapter: id,
  quote: line.min(1),
  kind: z.enum(["character", "world", "volume", "plan"]),
  title: id,
  content: line.min(1),
});
export type Inference = z.infer<typeof entry>;
export async function getSources(p: string) {
  await requireBook(p);
  return (await db.chapters.where("projectId").equals(p).sortBy("globalNumber")).map(
    ({ id, globalNumber, title }) => ({ id, globalNumber, title }),
  );
}
export async function sources(p: string, ids: string[]) {
  const chapters = await db.chapters.bulkGet(selection.parse(ids));
  return chapters.map((c) => {
    if (!c || c.projectId !== p || !c.content.trim()) throw Error("请只选择本书非空章。");
    return { id: c.id, title: c.title, volume: c.volumeId, content: c.content, revision: c.revision };
  });
}
export async function getInferences(p: string, ids: string[], input: Inference[]) {
  const chapters = await sources(p, ids);
  const docs = await db.documents.where("projectId").equals(p).toArray();
  const rows = await Promise.all(
    z
      .array(entry)
      .min(1)
      .max(60)
      .parse(input)
      .map(async (r) => {
        const c = chapters.find((c) => c.id === r.chapter);
        if (!c || !c.content.includes(r.quote)) throw Error("缺少所选章节原句。");
        const doc = docs.find((d) =>
          r.kind === "volume"
            ? d.volumeId === c.volume && d.type === "volume_outline"
            : r.kind === "world"
              ? d.title === "世界观" && d.type === "note"
              : r.kind === "character" && d.type === "character" && d.title === r.title,
        );
        const plan = r.kind === "plan" ? await getChapterPlan(c.id) : undefined;
        if (plan && plan.projectId !== p) throw Error("章计划不属于本书。");
        const before = plan ? JSON.stringify(plan, null, 2) : (doc?.content ?? "");
        return {
          r,
          before,
          doc,
          plan,
          conflict: !!plan || !!before.trim() || (!!doc && doc.status !== "draft"),
          volume: c.volume,
          chapter: c.title,
          key:
            r.kind +
            ":" +
            (r.kind === "volume" ? c.volume : r.kind === "plan" ? c.id : r.kind === "world" ? "world" : r.title),
        };
      }),
  );
  return { rows, token: stamp([chapters, rows]) };
}
export async function applyInferences(
  p: string,
  ids: string[],
  input: Inference[],
  token: string,
  indexes: number[],
) {
  const d = await getInferences(p, ids, input);
  if (token !== d.token) throw Error("正文或资料已变化，请重新核对。");
  const seen = new Set<string>();
  for (const i of z
    .array(
      z
        .int()
        .nonnegative()
        .max(d.rows.length - 1),
    )
    .min(1)
    .parse(indexes)) {
    const { r, conflict, key, doc, volume, chapter } = d.rows[i];
    if (seen.has(key)) throw Error("同一资料有多份建议，请只选一份。");
    seen.add(key);
    if (conflict)
      await createDocument(p, {
        title: "待核对 · " + r.title,
        type: "note",
        volumeId: volume,
        content: r.content,
        status: "draft",
      });
    else if (r.kind === "plan")
      await upsertChapterPlan(
        p,
        {
          title: chapter,
          chapterId: r.chapter,
          volumeId: volume,
          status: "draft",
          objective: r.content,
          conflict: "",
          pointOfView: "",
          mustHappen: [],
          forbiddenReveals: [],
          endingHook: "",
          acceptanceCriteria: [],
        },
        0,
      );
    else if (doc) await updateDocument(doc.id, { content: r.content, status: "draft" }, doc.revision);
    else
      await createDocument(p, {
        title: r.kind === "world" ? "世界观" : r.title,
        type: r.kind === "volume" ? "volume_outline" : r.kind === "character" ? "character" : "note",
        volumeId: r.kind === "volume" ? volume : undefined,
        content: r.content,
        status: "draft",
      });
  }
  return seen.size;
}

import { z } from "zod";
import { db } from "#workbench-db";
import { collection, id, rev, current } from "./store.ts";
import { createProject } from "../projects/projectStore.ts";
import { createVolume } from "../workbench/volumeStore.ts";
import { ensureChapterMemoryTask } from "../production/chapterMemoryTasks.ts";
import { countWords, hashText } from "../../lib/contentHash.ts";
import { generateId } from "../../lib/id.ts";
import type { Chapter } from "../workbench/workbenchTypes.ts";
import { verify, type Part } from "./segments.ts";

const part = z.object({
  start: rev,
  end: rev,
  body: rev,
  title: id,
  kind: z.enum(["chapter", "loose", "volume"]),
  exclude: z.boolean(),
});
const draft = z.object({
  purpose: z.enum(["own", "reference"]),
  title: id,
  text: z.string().max(8000000),
  format: id,
  parts: z.array(part).min(1).max(10000),
  spine: z.array(z.string()).optional(),
  toc: z.array(z.string()).optional(),
  checked: z.boolean(),
});
export type ImportDraft = z.infer<typeof draft>;
type Batch = ImportDraft & { id: string; version: number; project?: string; published: boolean };
const batches = collection<Batch>("imports");
export async function fingerprint(text: string) {
  const sum = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(sum), (n) => n.toString(16).padStart(2, "0")).join("");
}
export async function getImports() {
  return batches
    .list("")
    .map(({ id, title, purpose, version, published, project, parts }) => ({
      id,
      title,
      purpose,
      version,
      published,
      project,
      count: parts.length,
    }));
}
export async function getImport(key: string) {
  const b = batches.get("", id.parse(key));
  if (!b) throw Error("批次已清理。");
  return b;
}
export async function saveImport(input: ImportDraft, version: number) {
  const data = draft.parse(input);
  verify(data.text, data.parts);
  const key = data.purpose + "-" + (await fingerprint(data.text));
  const saved = batches.get("", key);
  if (saved && version === 0) return { ...saved, existing: true };
  if (saved?.published) throw Error("已发布的批次不能重写。");
  current(saved?.version ?? 0, version);
  const batch = { ...data, id: key, version: version + 1, published: false };
  batches.save("", batch, key);
  return { ...(batch as Batch), existing: false };
}
export async function removeImport(key: string, version: number) {
  const b = await getImport(key);
  current(b.version, version);
  batches.remove("", key);
  return getImports();
}
function body(text: string, c: Part) {
  return text.slice(c.body, c.end);
}
export async function publishImport(key: string, version: number) {
  const b = await getImport(key);
  if (b.published) return b;
  current(b.version, version);
  verify(b.text, b.parts);
  if (b.spine?.length && !b.checked) throw Error("请先核对 EPUB 目录与正文顺序。");
  const rows = b.parts.filter((c) => !c.exclude);
  if (
    !rows.some((c) => c.kind !== "volume") ||
    rows.some((c, i) =>
      c.kind === "volume" ? !rows[i + 1] || rows[i + 1].kind === "volume" : !body(b.text, c).trim(),
    )
  )
    throw Error("有空章或空卷，请合并、排除或补齐归属。");
  if (b.purpose === "own") {
    const project = await createProject(b.title);
    let volume: string | undefined,
      globalNumber = 0,
      volumeNumber = 0;
    const now = new Date().toISOString();
    for (const row of rows) {
      if (row.kind === "volume" || !volume) {
        volumeNumber = 0;
        volume = (await createVolume(project.id, { title: row.kind === "volume" ? row.title : "原稿" })).id;
      }
      if (row.kind === "volume") continue;
      // New book, validated chapter order. Avoid loading the entire novel for each insert.
      const content = body(b.text, row);
      const chapter: Chapter = {
        id: generateId(),
        version: 1,
        revision: 1,
        projectId: project.id,
        volumeId: volume,
        title: row.title,
        content,
        userIdea: "",
        status: "draft",
        reviewStatus: "clear",
        reviewReasons: [],
        createdAt: now,
        updatedAt: now,
        globalNumber: ++globalNumber,
        volumeNumber: ++volumeNumber,
        contentHash: hashText(content),
        wordCount: countWords(content),
      };
      await db.chapters.add(chapter);
      await ensureChapterMemoryTask(project.id, chapter, now);
    }
    b.project = project.id;
  }
  b.published = true;
  b.version++;
  batches.save("", b, key);
  return b;
}

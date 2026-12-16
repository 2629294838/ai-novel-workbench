import { z } from "zod";
import { optionalStore, id, rev } from "./store.ts";
import { boards, boardSchema, outlines, outlineSchema, fields } from "./planning.ts";
import { exceptions, exception } from "./continuity.ts";
import { schedule, scheduleSchema } from "./schedule.ts";
import { rules, librarySchema, expand } from "./rules.ts";
import { trash } from "./trash.ts";
import { hashText, countWords } from "../../lib/contentHash.ts";
import { generateId } from "../../lib/id.ts";

export function studioArchive(p: string) {
  if (!optionalStore()) return;
  return {
    boards: boards.list(p),
    outlines: outlines.list(p),
    exceptions: exceptions.list(p),
    schedule: schedule.list(p),
    rules: rules.get(p),
    trash: trash.list(p),
  };
}
const text = z.string();
const fragment = z.object({ id, title: text, content: text, createdAt: text });
const deleted = z.object({
  time: text,
  chapter: fragment.extend({
    volumeId: id.optional(),
    volumeNumber: rev,
    globalNumber: rev,
    userIdea: text,
    status: z.enum(["draft", "revised", "final"]),
    revision: rev,
    updatedAt: text,
    chapterGroupId: id.optional(),
  }),
  versions: z.array(fragment),
  groups: z.array(fragment.extend({ updatedAt: text, chapterTitle: text, userIdea: text })),
  plan: fields.extend({ id, revision: rev, contentHash: text, createdAt: text, updatedAt: text }).optional(),
  draft: z.object({ chapterTitle: text, chapterContent: text, userIdea: text, updatedAt: text }).optional(),
});
const archive = z.object({
  boards: z.array(boardSchema),
  outlines: z.array(outlineSchema),
  exceptions: z.array(exception),
  schedule: z.array(scheduleSchema),
  rules: librarySchema.optional(),
  trash: z.array(deleted),
});
export function importStudio(p: string, input: unknown, map: (key: string) => string) {
  const d = archive.parse(input);
  const remap = (x?: string) => (x ? map(x) : undefined);
  for (const b of d.boards)
    boards.save(
      p,
      {
        ...b,
        volume: map(b.volume),
        cards: b.cards.map((c) => ({ ...c, target: map(c.target), basis: c.basis ? "imported" : undefined })),
        applied: [],
      },
      map(b.volume),
    );
  for (const a of d.outlines)
    outlines.save(p, { ...a, target: map(a.target), basis: "imported", enabled: false }, map(a.target));
  for (const x of d.exceptions) exceptions.save(p, { ...x, id: map(x.id), basis: "imported" }, map(x.id));
  for (const x of d.schedule) {
    const slot = (s: Pick<typeof x, "closed" | "target">) => ({
      target: remap(s.target),
      closed: s.closed ? { ...s.closed, chapter: map(s.closed.chapter), hash: "imported" } : undefined,
    });
    schedule.save(
      p,
      { ...x, ...slot(x), id: map(x.id), history: x.history.map((h) => ({ ...h, ...slot(h) })) },
      map(x.id),
    );
  }
  if (d.rules) for (const r of d.rules.items) expand(r);
  if (d.rules) rules.save(p, { ...d.rules, items: d.rules.items.map((r) => ({ ...r, enabled: false })) });
  // Rebuild deleted entries from plain text. Do not revive permissions, old requests or contexts.
  for (const x of d.trash) {
    const key = generateId(),
      c = x.chapter,
      chapterId = map(c.id),
      volumeId = remap(c.volumeId);
    const scope = { chapterId, volumeId, projectId: p, version: 1 };
    const empty = { contextPackText: "", removedSectionIds: [] };
    trash.save(
      p,
      {
        key,
        time: x.time,
        chapter: {
          ...c,
          id: chapterId,
          volumeId,
          projectId: p,
          version: 1,
          contentHash: hashText(c.content),
          wordCount: countWords(c.content),
          chapterGroupId: remap(c.chapterGroupId),
        },
        versions: x.versions.map((v) => ({ ...v, chapterId, id: map(v.id), reason: "manual_save" })),
        groups: x.groups.map((g) => ({ ...g, ...scope, ...empty, id: map(g.id) })),
        plan: x.plan && { ...x.plan, ...scope, id: map(x.plan.id), status: "draft" },
        draft: x.draft && { ...x.draft, ...scope, ...empty, id: p + ":" + chapterId, targetChapterId: chapterId },
      },
      key,
    );
  }
}

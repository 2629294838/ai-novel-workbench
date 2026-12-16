import { collection, optionalStore, requireBook, id, current, rev, line } from "./store.ts";
import { db } from "#workbench-db";
import { repository } from "../memory/port.ts";
import { z } from "zod";
import { getChapterPlan } from "../workbench/chapterPlanStore.ts";

const slot = z.object({
  target: id.optional(),
  condition: line,
  archived: z.boolean(),
  closed: z.object({ chapter: id, quote: line, hash: id, revision: rev }).optional(),
});
export const scheduleSchema = slot.extend({ id, version: rev, history: z.array(slot.extend({ time: id })) });
export type Schedule = z.infer<typeof scheduleSchema>;
export const schedule = collection<Schedule>("thread");
export function readSchedule(p: string) {
  return new Map((optionalStore() ? schedule.list(p) : []).map((s) => [s.id, s]));
}
export function record(p: string, previous: Schedule, next: z.infer<typeof slot>) {
  const { id, version, history, ...before } = previous;
  const item = {
    ...slot.parse(next),
    id,
    version: version + 1,
    history: [...history, { ...before, time: new Date().toISOString() }],
  };
  schedule.save(p, item, id);
  return item;
}
export async function changeSchedule(
  p: string,
  factId: string,
  version: number,
  action: "assign" | "archive" | "restore" | "close" | "undo",
  target?: string,
  condition = "",
  quote = "",
) {
  await requireBook(p);
  const f = repository()
    .load(p)
    .facts.find((f) => f.id === id.parse(factId) && f.kind === "thread" && f.status === "confirmed" && !f.stale);
  if (!f) throw Error("请先核准有效伏笔。");
  const s = schedule.get(p, f.id) ?? {
    id: f.id,
    target: f.due,
    condition: "",
    version: 0,
    history: [],
    archived: false,
  };
  current(s.version, version);
  let next: z.infer<typeof slot> = { ...s };
  if (action === "undo") {
    const last = s.history.at(-1);
    if (!last) throw Error("暂无更早的排期。");
    next = last;
  } else if (action === "assign") next = { target, condition: line.parse(condition), archived: false };
  else if (action === "close") {
    const c = await db.chapters.get(id.parse(target));
    const evidence = line.min(1).parse(quote);
    if (c?.projectId !== p || !c.content.includes(evidence) || !s.condition)
      throw Error("请先记录回收条件，并选择包含证据原句的章节。");
    next.closed = { chapter: c.id, quote: evidence, hash: c.contentHash, revision: c.revision };
  } else if (action === "archive" || action === "restore") next.archived = action === "archive";
  else throw Error("排期操作无效。");
  for (const dest of [next.target, next.closed?.chapter])
    if (dest) {
      const ch = await db.chapters.get(id.parse(dest));
      const plan = await getChapterPlan(dest);
      if ((ch ?? plan)?.projectId !== p) throw Error("目标章或未来计划不存在。");
      const first = await db.chapters.get(f.after);
      if (
        ch &&
        first &&
        (ch.volumeId === first.volumeId
          ? ch.volumeNumber < first.volumeNumber
          : ((await db.volumes.get(ch.volumeId ?? ""))?.number ?? 0) <
            ((await db.volumes.get(first.volumeId ?? ""))?.number ?? 0))
      )
        throw Error("不能安排到埋设之前。");
    }
  return record(p, s, next);
}
export function detachSchedule(p: string, target: string, reassign?: string) {
  for (const s of schedule.list(p)) if (s.target === target) record(p, s, { ...s, target: reassign });
}

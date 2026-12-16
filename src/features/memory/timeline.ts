import type { Entry, RecordVersion, Entity } from "./types.ts";
import type { Chapter, Volume } from "../workbench/workbenchTypes.ts";
import { exclusion } from "../../domain/factVisibility.ts";

export function chronology(
  chapters: Pick<Chapter, "id" | "volumeId" | "volumeNumber">[],
  volumes: Pick<Volume, "id" | "number" | "status">[],
) {
  const volumesById = new Map(volumes.filter((v) => v.status !== "archived").map((v) => [v.id, v.number]));
  const order = chapters
    .filter((c) => !c.volumeId || volumesById.has(c.volumeId))
    .sort(
      (a, b) =>
        (volumesById.get(a.volumeId!) ?? 0) - (volumesById.get(b.volumeId!) ?? 0) ||
        a.volumeNumber - b.volumeNumber ||
        a.id.localeCompare(b.id),
    );
  return new Map(order.map((c, i) => [c.id, i + 1]));
}
export function anchors(f: Entry) {
  return [f.after, f.until, f.reader, f.reveal, f.due, f.resolved, ...f.learned.map((k) => k.chapter)].filter(
    (v): v is string => !!v,
  );
}
export function timeIssue(f: Entry, order: Map<string, number>) {
  if (anchors(f).some((id) => !order.has(id))) return "缺少时间锚点";
  const after = order.get(f.after)!;
  if (
    anchors(f).some((id) => order.get(id)! < after) ||
    (f.until && order.get(f.until)! <= after) ||
    (f.sourceType === "chapter" && (!order.has(f.sourceId) || order.get(f.sourceId)! > after)) ||
    (f.reveal && f.resolved && order.get(f.reveal)! > order.get(f.resolved)!)
  )
    return "时间顺序矛盾";
}
export function overlapping(f: RecordVersion, g: RecordVersion, order: Map<string, number>) {
  return (
    f.id !== g.id &&
    f.entityId === g.entityId &&
    f.kind === g.kind &&
    f.value !== g.value &&
    (f.kind === "item" || (f.kind === "state" && f.predicate === g.predicate)) &&
    order.get(f.after)! < (order.get(g.until!) ?? Infinity) &&
    order.get(g.after)! < (order.get(f.until!) ?? Infinity)
  );
}

// Reordering can invalidate two previously disjoint intervals.
export function conflicts(facts: (RecordVersion & { stale: boolean })[], order: Map<string, number>) {
  const groups = new Map<string, RecordVersion[]>(),
    invalid = new Set<string>();
  for (const f of facts) {
    if (f.stale || f.status !== "confirmed" || !["state", "item"].includes(f.kind) || timeIssue(f, order))
      continue;
    const prior = groups.get(f.entityId) ?? [];
    for (const g of prior)
      if (overlapping(f, g, order)) {
        invalid.add(f.id);
        invalid.add(g.id);
      }
    prior.push(f);
    groups.set(f.entityId, prior);
  }
  return invalid;
}

export function identify(name: string, entities: Entity[]) {
  const matches = entities.filter((e) => e.id === name || e.name === name || e.aliases.includes(name));
  return matches.length > 1 ? "" : (matches[0]?.id ?? name);
}
export function reason(
  f: RecordVersion & { stale: boolean },
  order: Map<string, number>,
  target: number,
  pov: string,
  entities: Entity[],
) {
  const issue = timeIssue(f, order);
  if (issue || f.issue) return issue || f.issue;
  const learned = f.learned.map((k) => [identify(k.who, entities), order.get(k.chapter)] as const);
  return exclusion(
    {
      confirmed: f.status === "confirmed",
      current: !f.stale,
      after: order.get(f.after)!,
      untilAfter: order.get(f.until!),
      readerAfter: order.get(f.reader!),
      public: f.public,
      learnedAfter: Object.fromEntries(learned),
      revealAfter: order.get(f.reveal!),
      resolvedAfter: order.get(f.resolved!),
    },
    target,
    pov === "全知" ? pov : identify(pov, entities),
  );
}

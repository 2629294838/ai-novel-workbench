import { db } from "#workbench-db";
import { z } from "zod";
import { collection, requireBook, id, stamp, line } from "./store.ts";
import { repository } from "../memory/port.ts";
import { chronology, reason, conflicts, timeIssue } from "../memory/timeline.ts";
import { downstreamChapters } from "../workbench/chapterStore.ts";
import { readSchedule } from "./schedule.ts";
import { boards } from "./planning.ts";
import type { RecordVersion } from "../memory/types.ts";

export const exception = z.object({ id, basis: id, reason: line.min(1) });
export const exceptions = collection<z.infer<typeof exception>>("exception");
export function proof(f: RecordVersion, order: number) {
  return stamp([f.id, f.revision, f.sourceRevision, f.sourceHash, f.after, order]);
}
async function book(p: string) {
  await requireBook(p);
  const [volumes, chapters, plans, docs] = await Promise.all([
    db.volumes.where("projectId").equals(p).sortBy("number"),
    db.chapters.where("projectId").equals(p).toArray(),
    db.chapterPlans.where("projectId").equals(p).toArray(),
    db.documents.where("projectId").equals(p).toArray(),
  ]);
  const order = chronology(chapters, volumes);
  const written = chapters.filter((c) => order.has(c.id)).sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  const targets = volumes
    .filter((v) => v.status !== "archived")
    .flatMap((v) => {
      const ids = boards.get(p, v.id)?.cards.map((c) => c.target) ?? [];
      return plans
        .filter((a) => a.volumeId === v.id && !chapters.some((c) => c.id === a.chapterId))
        .sort((a, b) => (ids.indexOf(a.chapterId) + 1 || Infinity) - (ids.indexOf(b.chapterId) + 1 || Infinity))
        .map((a) => ({ id: a.chapterId, title: a.title, volume: v.title }));
    });
  return { volumes, chapters, written, plans, docs, order, targets, ...repository().load(p) };
}
export async function getContinuity(p: string, chapter?: string, pov = "author") {
  const b = await book(p);
  const { facts, entities, order, docs, targets, written } = b;
  const n = chapter ? order.get(chapter) : written.length;
  if (n === undefined) throw Error("时间点不在本书。");
  const invalid = conflicts(facts, order);
  const author = pov === "author";
  if (!author && pov !== "reader" && !entities.some((e) => e.id === pov)) throw Error("人物不属于本书。");
  function known(f: (typeof facts)[number], at: number) {
    const source =
      f.sourceType === "chapter"
        ? written.find((c) => c.id === f.sourceId)
        : docs.find((d) => d.id === f.sourceId);
    if (
      !source ||
      source.contentHash !== f.sourceHash ||
      ("stale" in source && source.stale) ||
      source.status === "archived" ||
      f.stale ||
      f.status !== "confirmed" ||
      f.issue ||
      timeIssue(f, order) ||
      invalid.has(f.id)
    )
      return false;
    if (
      (order.get(f.after) ?? Infinity) > at ||
      (f.sourceType === "chapter" && (order.get(f.sourceId) ?? Infinity) > at)
    )
      return false;
    if (author) return !f.until || order.get(f.until)! > at;
    return !reason(f, order, at + 1, pov === "reader" ? "全知" : pov, entities);
  }
  const visible = facts.filter((f) => known(f, n));
  const names = entities
    .map((e) => ({
      ...e,
      aliases: [...new Set(visible.filter((f) => f.entityId === e.id).flatMap((f) => f.aliases))],
    }))
    .filter((e) => visible.some((f) => f.entityId === e.id));
  const states = visible
    .map((f) => {
      const peers = names.filter(
        (e) => e.id !== f.entityId && (e.name === f.value || e.aliases.includes(f.value)),
      );
      const saved = exceptions.get(p, f.id);
      const basis = proof(f, b.orderRevision);
      return {
        id: f.id,
        entity: f.entityId,
        name: f.subject,
        predicate: f.predicate,
        value: f.value,
        chapter: f.after,
        at: order.get(f.after)!,
        kind: f.kind,
        quote: author || f.includeQuote ? f.quote : undefined,
        to: peers.length === 1 ? peers[0].id : undefined,
        basis,
        exception: author && saved?.basis === basis ? saved.reason : undefined,
      };
    })
    .sort((a, b) => a.at - b.at);
  const history = facts
    .filter(
      (f) =>
        !visible.includes(f) &&
        known(f, Math.min(n, f.until ? order.get(f.until)! - 1 : n, f.resolved ? order.get(f.resolved)! - 1 : n)),
    )
    .map((f) => ({
      id: f.id,
      at: order.get(f.after)!,
      name: f.subject,
      predicate: f.predicate,
      value: f.value,
      entity: f.entityId,
    }));
  const slots = readSchedule(p);
  const threads = author
    ? visible
        .filter((f) => f.kind === "thread")
        .map((f) => {
          const saved = slots.get(f.id);
          const target = saved ? saved.target : f.due;
          const due = target ? order.get(target) : undefined;
          const planned = targets.findIndex((c) => c.id === target);
          const closed = saved?.closed;
          const check =
            closed &&
            written.find(
              (c) => c.id === closed.chapter && c.contentHash === closed.hash && c.revision === closed.revision,
            );
          const resolved = (check && order.get(check.id)! <= n) || (f.resolved && order.get(f.resolved)! <= n);
          const status = saved?.archived
            ? "已归档"
            : resolved
              ? "已收束"
              : closed && !check
                ? "回收待复核"
                : due === n
                  ? "指定本章"
                  : due && due < n
                    ? "逾期"
                    : due === n + 1 || (n === written.length && planned === 0)
                      ? "到期"
                      : due || planned >= 0
                        ? "已排期"
                        : "未安排";
          return { fact: f, slot: saved, target, status };
        })
    : [];
  return {
    states,
    history,
    entities: names,
    choices: author ? entities : [],
    threads,
    targets: author ? targets : [],
    chapters: written.map((c) => ({ id: c.id, title: c.title })),
    profiles: author
      ? docs
          .filter((d) => d.type === "character" && d.status !== "archived" && d.content.trim())
          .map((d) => ({ id: d.id, title: d.title, content: d.content }))
      : [],
    pending: author
      ? facts.filter((f) => f.status === "pending" || f.status === "conflict" || invalid.has(f.id))
      : [],
  };
}
export async function changeException(p: string, fact: string, basis: string, text: string) {
  const b = await book(p);
  const f = b.facts.find((f) => f.id === fact && !f.stale && f.status === "confirmed");
  if (!f || proof(f, b.orderRevision) !== basis) throw Error("依据已过期。");
  if (!text.trim()) exceptions.remove(p, fact);
  else exceptions.save(p, exception.parse({ id: fact, basis, reason: text }), fact);
}
export async function getImpact(p: string, target: string, after: string) {
  const b = await book(p);
  const current = b.chapters.find((c) => c.id === target);
  if (!current) throw Error("找不到目标章。");
  const downstream = downstreamChapters(current, b.chapters, b.volumes);
  const facts = b.facts.filter(
    (f) =>
      f.status === "confirmed" &&
      (f.sourceId === target ||
        f.after === target ||
        f.sourceId === current.memoryDocumentId ||
        f.due === target ||
        f.learned.some((k) => k.chapter === target)),
  );
  const subjects = [...new Set(facts.map((f) => f.subject))];
  const schedules = readSchedule(p);
  const threads = b.facts.filter(
    (f) =>
      f.kind === "thread" &&
      (facts.includes(f) ||
        schedules.get(f.id)?.target === target ||
        schedules.get(f.id)?.closed?.chapter === target),
  );
  const plans = b.plans.filter(
    (a) => !b.chapters.some((c) => c.id === a.chapterId) && subjects.some((k) => JSON.stringify(a).includes(k)),
  );
  const summaries = b.docs.filter(
    (d) =>
      d.type === "volume_summary" &&
      (d.volumeId === current.volumeId || d.sourceRefs?.some((r) => r.sourceId === target)),
  );
  const before = current.content;
  let i = 0;
  while (i < before.length && before[i] === after[i]) i++;
  return {
    revision: current.revision,
    before: before.slice(Math.max(0, i - 50), i + 120),
    after: after.slice(Math.max(0, i - 50), i + 120),
    downstream: downstream.map((c) => c.title),
    subjects,
    changes: facts.map((f) => ({
      title: f.subject + " · " + f.predicate,
      was: f.value,
      retained: after.includes(f.quote),
    })),
    plans: plans.map((a) => a.title),
    threads: threads.map((f) => f.subject),
    summaries: summaries.map((d) => d.title),
  };
}

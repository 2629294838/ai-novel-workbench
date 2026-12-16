import { db } from "#workbench-db";
import type { Decision, Message, Thread } from "../../shared/assistant.ts";
import { stamp, collection, type RecordPort } from "./store.ts";
export type Highlight = { id: string; quote: string; state: "决定" | "待定" | "否决" };
export type Digest = { id: string; first: string; last: string; count: number; basis: string; items: Highlight[] };
export const summaries = collection<Digest>("summary");
export function activeDecisions(all: Decision[], threads: Pick<Thread, "id" | "messages">[]) {
  const byId = new Map(threads.map((t) => [t.id, t]));
  return all.filter((d) =>
    byId
      .get(d.thread)
      ?.messages.some((m) => m.id === d.messageId && !m.dismissed && m.content.includes(d.content)),
  );
}
export function conversation(
  messages: Message[],
  decisions: Decision[],
  proposals: NonNullable<Thread["proposal"]>["items"] = [],
) {
  const active = messages.filter((m) => !m.dismissed);
  const resolved = decisions.filter((d) =>
    active.some((m) => m.id === d.messageId && m.content.includes(d.content)),
  );
  const items: Highlight[] = [];
  for (const m of messages) {
    const approved = resolved.filter((d) => d.messageId === m.id);
    const records = proposals.filter((i) => i.messageId === m.id && m.content.includes(i.quote));
    if (m.dismissed) items.push({ id: m.id, quote: m.content, state: "否决" });
    else {
      for (const d of approved) items.push({ id: m.id, quote: d.content, state: "决定" });
      for (const r of records)
        if (!approved.some((d) => d.content === r.quote))
          items.push({ id: m.id, quote: r.quote, state: r.state === "rejected" ? "否决" : "待定" });
      if (!approved.length && !records.length && m.role === "user")
        items.push({ id: m.id, quote: m.content.slice(0, 180), state: "待定" });
    }
  }
  return { items, active, resolved };
}
export function digestFor(t: Thread, decisions: Decision[]) {
  const count = t.messages.length - 12;
  if (count < 4) return;
  const covered = t.messages.slice(0, count);
  const { items } = conversation(covered, decisions, t.proposal?.items);
  return {
    id: t.id,
    first: covered[0].id,
    last: covered.at(-1)!.id,
    count,
    basis: stamp([covered, decisions, t.proposal?.items]),
    items,
  };
}
export function compressedHistory(t: Thread, decisions: Decision[], history: Message[]) {
  const summary = digestFor(t, decisions);
  if (!summary) return { history };

  const keep = new Set(history.slice(summary.count).map((m) => m.id));
  const notes = summary.items.filter((x) => x.state !== "否决" && !keep.has(x.id) && !t.scope.omit.includes(x.id));
  return { history: history.slice(summary.count), summary, notes };
}
export async function planningTalk(p: string, v: string) {
  const session = await db.volumePlanningSessions
    .where("projectId")
    .equals(p)
    .filter((s) => s.volumeId === v)
    .first();
  const archive = (db as unknown as { studio: RecordPort }).studio;
  const thread = session ? (archive.get("dialogue", p, session.id) as Thread | undefined) : undefined;
  const messages: Message[] = session?.messages ?? [];
  const all = archive.list("decision", p) as Decision[];
  const allowed = all.filter((d) => !thread?.scope.omit.includes(d.id));
  const { items } = conversation(messages, allowed, thread?.proposal?.items);
  const others = new Set(allowed.filter((d) => d.thread !== session?.id).map((d) => d.thread));
  for (const key of others) {
    const t = archive.get("dialogue", p, key) as Thread | undefined;
    if (!t) continue;
    const linked = t.volumeId ? await db.volumePlanningSessions.get(key) : undefined;
    const source = linked?.projectId === p ? linked.messages : t.messages;
    for (const d of activeDecisions(
      allowed.filter((d) => d.thread === key),
      [{ id: key, messages: source }],
    )) {
      if (!items.some((i) => i.state === "决定" && i.quote === d.content))
        items.push({ id: d.messageId, quote: d.content, state: "决定" });
    }
  }
  return { items, thread: session?.id };
}

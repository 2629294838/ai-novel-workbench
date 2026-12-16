import { db } from "#workbench-db";
import { estimateTokens } from "../../lib/estimateTokens.ts";
import { chronology, conflicts, timeIssue } from "./timeline.ts";
import { memory } from "./port.ts";

export async function finalStates(project: string, volume: string) {
  const state = memory()?.load(project);
  if (!state) return [];
  const chapters = await db.chapters.where("projectId").equals(project).toArray();
  const order = chronology(chapters, await db.volumes.where("projectId").equals(project).toArray());
  const docs = new Map((await db.documents.where("projectId").equals(project).toArray()).map((d) => [d.id, d]));
  const end = Math.max(0, ...chapters.filter((c) => c.volumeId === volume).map((c) => order.get(c.id) ?? 0));
  const invalid = conflicts(state.facts, order);
  return state.facts
    .filter((f) => {
      if (f.sourceType === "chapter") return true;
      const doc = docs.get(f.sourceId);
      return (
        doc &&
        !doc.stale &&
        doc.status !== "archived" &&
        doc.revision === f.sourceRevision &&
        doc.type !== "volume_summary" &&
        (!doc.volumeId || doc.volumeId === volume)
      );
    })
    .filter(
      (f) =>
        !invalid.has(f.id) &&
        !f.stale &&
        f.status === "confirmed" &&
        !f.issue &&
        !timeIssue(f, order) &&
        ["item", "state", "thread", "knowledge"].includes(f.kind) &&
        order.get(f.after)! <= end &&
        (!f.until || order.get(f.until)! > end) &&
        (!f.resolved || order.get(f.resolved)! > end),
    )
    .map((f) => ({
      id: f.id,
      revision: f.revision,
      kind: f.kind,
      text: [f.subject, f.predicate, f.value].join(" · "),
    }));
}

export function summaryGroups(rows: string[], limit: number) {
  const out: string[] = [];
  let current = "",
    count = 0;
  for (const row of rows) {
    if (estimateTokens(row) > limit) throw new Error("单章交接过长，请精简记忆或增加卷总结模型窗口。");
    if (count >= 12 || estimateTokens(current + "\n" + row) > limit) {
      if (current) out.push(current);
      current = "";
      count = 0;
    }
    current += (count ? "\n\n" : "") + row;
    count++;
  }
  if (current) out.push(current);
  return out;
}

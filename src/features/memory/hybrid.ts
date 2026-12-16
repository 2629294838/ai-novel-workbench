import { db } from "#workbench-db";
import { getEngine } from "../storage/engine.ts";
import { searchMemory } from "./commands.ts";
import { repository } from "./port.ts";
import { reasonForRank, fallback, passageKey, type Semantic, type VectorAction } from "./vectorTypes.ts";
import { ranking, diverse } from "../../domain/hybridRanking.ts";
import type { Passage } from "./types.ts";

export async function getVectorStatus(project: string) {
  return { ...getEngine!().vectors.status(project), title: (await db.projects.get(project))!.title };
}
export async function changeVectors(project: string, action: VectorAction) {
  return getEngine!().vectors.change(project, action);
}
export type Lookup = {
  items: (Passage & { reason: string })[];
  mode: Semantic["mode"];
  reason?: string;
  elapsedMs: number;
};
// Whole-book passages are for the author only. The writer receives no passage IDs from the browser.
export async function lookupMemory(
  project: string,
  text: string,
  entity?: string,
  mode: Semantic["mode"] = "full",
): Promise<Lookup> {
  const port = getEngine!().vectors;
  const start = performance.now();
  const semantic =
    mode === "hybrid" && !entity
      ? await port.query(project, text)
      : fallback(entity && mode === "hybrid" ? "限定实体时只查对应原文" : undefined);
  return db.transaction("rw", db.chapters, async () => {
    const hits = await searchMemory(project, text, entity);
    const state = repository().load(project);
    const matches = state.entities.filter((e) => [e.name, ...e.aliases].includes(text));
    const scope = !!entity || (matches.length === 1 && matches[0].aliases.includes(text));
    const elapsed = () => Math.round(performance.now() - start);
    if (scope || semantic.mode === "full" || !port.current(project, semantic))
      return {
        mode: "full" as const,
        items: hits.map((h) => ({ ...h, reason: scope ? "实体与别名" : "中文全文" })),
        reason:
          semantic.reason ??
          (semantic.mode === "hybrid" ? (scope ? "唯一别名已锁定实体" : "索引已变化") : undefined),
        elapsedMs: elapsed(),
      };
    const raw = port.passages(
      project,
      semantic.hits.map((h) => h.id),
    );
    const key = (p: Passage) => passageKey(p.chapter, p.start);
    const map = new Map([...raw, ...hits].map((p) => [key(p), p]));
    const names = matches.map((e) => e.id);
    const named = state.facts.filter((f) => names.includes(f.entityId) && !f.issue && !f.stale);
    const ids = hits
      .filter((h) => named.some((f) => f.sourceId === h.chapter && h.start <= f.start! && h.end > f.start!))
      .map(key);
    const ranked = ranking([ids, hits.map(key), semantic.hits.map((h) => h.id)], new Set(map.keys()));
    const items = diverse(ranked, map).map((row) => ({
      ...map.get(row.id)!,
      reason: reasonForRank(row, semantic.hits.find((h) => h.id === row.id)?.similarity),
    }));
    return { items, mode: "hybrid" as const, elapsedMs: elapsed() };
  });
}

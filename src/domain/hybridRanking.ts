export type Route = "entity" | "text" | "semantic";
export type Rank = { id: string; score: number; ranks: Partial<Record<Route, number>> };
const channels: Route[] = ["entity", "text", "semantic"];
export function ranking(routes: string[][], allowed: ReadonlySet<string>) {
  const rows = new Map<string, Rank>();
  routes.forEach((list, i) => {
    let rank = 0;
    for (const id of new Set(list)) {
      if (!allowed.has(id)) continue;
      const row: Rank = rows.get(id) ?? { id, score: 0, ranks: {} };
      row.score += 1 / (60 + ++rank);
      row.ranks[channels[i]] = rank;
      rows.set(id, row);
      if (rank === 20) break;
    }
  });
  return [...rows.values()].sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
export function fuse(routes: string[][], allowed: ReadonlySet<string>, limit = 10) {
  return ranking(routes, allowed)
    .slice(0, Math.max(0, limit))
    .map((row) => row.id);
}

export type Span = { chapter: string; start: number; end: number };
export function diverse(rows: Rank[], spans: Map<string, Span>, maxPerChapter = 3) {
  const taken = new Map<string, Span[]>(),
    kept: Rank[] = [];
  for (const row of rows) {
    const span = spans.get(row.id);
    if (!span) continue;
    const prior = taken.get(span.chapter) ?? [];
    if (prior.length >= maxPerChapter || prior.some((s) => s.start < span.end && span.start < s.end)) continue;
    prior.push(span);
    taken.set(span.chapter, prior);
    kept.push(row);
    if (kept.length === 10) break;
  }
  return kept;
}
export function normalize(values: ArrayLike<number>, dimension: number) {
  if (!dimension || values.length !== dimension) throw new Error("向量维度不符");
  let squared = 0;
  for (let i = 0; i < dimension; i++) {
    if (!Number.isFinite(values[i])) throw new Error("向量包含非有限数值");
    squared += values[i] * values[i];
  }
  if (!squared || !Number.isFinite(squared)) throw new Error("向量范数无效");
  const norm = Math.sqrt(squared);
  return Float32Array.from(values, (v) => v / norm);
}
export function dot(query: Float32Array, block: Float32Array, start = 0) {
  if (!query.length || start < 0 || start + query.length > block.length) throw new Error("向量维度不符");
  let score = 0;
  for (let i = 0; i < query.length; i++) score += query[i] * block[start + i];
  return score;
}
export function coverage(groups: string[][], ids: string[]) {
  if (!groups.length) return undefined;
  const found = new Set(ids);
  return groups.filter((group) => group.some((id) => found.has(id))).length / groups.length;
}

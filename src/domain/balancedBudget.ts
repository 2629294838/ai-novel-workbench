// Benchmark-only policy. Mandatory evidence always wins, unused reservations are shared.
export function balanced<
  T extends { required: boolean; tokens: number; meta: { settingKey?: string; factId?: string } },
>(items: T[], available: number) {
  const kept = new Set(items.filter((i) => i.required));
  let used = Array.from(kept).reduce((sum, i) => sum + i.tokens, 0);
  const reserve = Math.max(0, (available - used) / 2);
  for (const key of ["settingKey", "factId"] as const) {
    let left = reserve;
    for (const i of items)
      if (!kept.has(i) && i.meta[key] && i.tokens <= left) {
        kept.add(i);
        left -= i.tokens;
        used += i.tokens;
      }
  }
  for (const i of items)
    if (!kept.has(i) && used + i.tokens <= available) {
      kept.add(i);
      used += i.tokens;
    }
  return {
    kept: items.filter((i) => kept.has(i)),
    skipped: items.filter((i) => !kept.has(i)),
    used,
    blocked: used > available,
  };
}

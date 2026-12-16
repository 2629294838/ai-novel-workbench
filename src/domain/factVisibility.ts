export type Timeline = {
  confirmed: boolean;
  current: boolean;
  after: number;
  untilAfter?: number;
  readerAfter?: number;
  learnedAfter: Record<string, number | undefined>;
  public?: boolean;
  revealAfter?: number;
  resolvedAfter?: number;
};

/** All positions refer to chapter endings in the current narrative order. */
export function exclusion(f: Timeline, chapter: number, pov: string): string | undefined {
  if (!f.current) return "来源或时间锚点待核验";
  if (!f.confirmed) return "尚未确认";
  if (!(f.after < chapter)) return "事件尚未发生";
  if (f.untilAfter !== undefined && chapter > f.untilAfter) return "状态已结束";
  if (f.resolvedAfter !== undefined && chapter > f.resolvedAfter) return "线索已回收";
  if (f.revealAfter !== undefined && chapter <= f.revealAfter) return "尚未允许揭示";
  if (f.readerAfter === undefined || !(f.readerAfter < chapter)) return "读者尚未知情";
  const learned = Object.hasOwn(f.learnedAfter, pov) ? f.learnedAfter[pov] : undefined;
  if (!f.public && pov !== "全知" && (!pov || learned === undefined || !(learned < chapter)))
    return "视角人物尚未知情或身份不明确";
}
export function visible(f: Timeline, chapter: number, pov: string) {
  return exclusion(f, chapter, pov) === undefined;
}

export function contextBudget(
  window: number,
  output = Math.min(6000, Math.floor(window / 4)),
  overhead = Math.min(3000, Math.floor(window / 10)),
) {
  const safety = Math.min(3000, Math.floor(window / 10));
  return { window, output, overhead, safety, available: Math.max(0, window - output - overhead - safety) };
}

export function allocate<T extends { required: boolean; tokens: number }>(items: T[], available: number) {
  const kept: T[] = [],
    skipped: T[] = [];
  let used = 0;
  for (const item of items.slice().sort((a, b) => Number(b.required) - Number(a.required))) {
    if (!item.required && item.tokens + used > available) skipped.push(item);
    else {
      kept.push(item);
      used += item.tokens;
    }
  }
  return { kept, skipped, used, blocked: used > available };
}

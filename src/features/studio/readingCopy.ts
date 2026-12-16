import { chronology } from "../memory/timeline.ts";
import type { Chapter, Volume } from "../workbench/workbenchTypes.ts";
export function orderedChapters(chapters: Chapter[], volumes: Volume[]) {
  const order = chronology(chapters, volumes);
  const names = new Map(
    volumes.map((v) => [
      v.id,
      /^第\s*[一二三四五六七八九十百千万零〇两\d]+\s*[卷部篇]/u.test(v.title)
        ? v.title
        : "第 " + v.number + " 卷：" + v.title,
    ]),
  );
  return chapters
    .filter((c) => order.has(c.id))
    .sort((a, b) => order.get(a.id)! - order.get(b.id)!)
    .map((c) => ({ ...c, volume: names.get(c.volumeId ?? "") ?? "未分卷", number: order.get(c.id)! }));
}
export type ManuscriptChapter = {
  title: string;
  number?: number;
  content: string;
  volumeId?: string;
  volume: string;
  status: string;
  reviewStatus?: string;
};
export function manuscript<T extends ManuscriptChapter>(title: string, rows: T[], all = false) {
  const chapters = rows.filter(
    (c) => c.content.trim() && (all || (c.status === "final" && c.reviewStatus !== "needs_review")),
  );
  const unfinished = chapters.filter((c) => c.status !== "final").length;
  const pending = chapters.filter((c) => c.reviewStatus === "needs_review").length;
  function label(c: T) {
    return !c.number ||
      /^第\s*[一二三四五六七八九十百千万零〇两\d]+\s*[章回节]|^(序章|楔子|前言|尾声|番外|后记|终章)/u.test(c.title)
      ? c.title
      : "第 " + c.number + " 章 " + c.title;
  }
  function render(markdown: boolean) {
    const blocks = [(markdown ? "# " : "") + title];
    chapters.forEach((c, i) => {
      if (!i || c.volumeId !== chapters[i - 1].volumeId) blocks.push((markdown ? "## " : "") + c.volume);
      blocks.push((markdown ? "### " : "") + label(c), c.content);
    });
    return blocks.join("\n\n");
  }
  const parts = chapters.map((c, i) => ({
    name: String(i + 1).padStart(4, "0") + ".md",
    body: "# " + label(c) + "\n\n" + c.content,
  }));
  return { chapters, unfinished, pending, parts, text: render(false), md: render(true) };
}

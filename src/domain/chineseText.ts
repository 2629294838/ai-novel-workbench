import { hashText } from "../lib/contentHash.ts";

export const chunkVersion = 1;
// Textarea selections count CRLF as one line break. Stored spans use the original UTF-16 offsets.
export function sourceOffset(text: string, offset: number) {
  for (let i = text.indexOf("\r\n"); i >= 0 && i < offset; i = text.indexOf("\r\n", i + 2)) offset++;
  return offset;
}

export function paragraphs(content: string) {
  return Array.from(content.matchAll(/[^\r\n]+/gu))
    .filter((match) => match[0].trim())
    .map((match, index) => ({
      id: "p" + (index + 1),
      text: match[0],
      start: match.index!,
      end: match.index! + match[0].length,
    }));
}

export function locate(content: string, paragraph: string, quote: string, offset?: number) {
  const p = paragraphs(content).find((item) => item.id === paragraph);
  if (!p) return { issue: "段落不存在" };
  const index = p.text.indexOf(quote);
  if (!quote.trim() || index < 0) return { issue: "指定段落没有这段引文" };
  if (offset === undefined && index !== p.text.lastIndexOf(quote)) return { issue: "引文重复，请指定段内起点" };
  const at = offset ?? index;
  if (at < 0 || p.text.slice(at, at + quote.length) !== quote) return { issue: "引文起点不符" };
  return { start: p.start + at, end: p.start + at + quote.length };
}

export function splitChapter(content: string) {
  const chunks: { start: number; end: number; ids: string[]; text: string; hash: string }[] = [];
  let start = 0,
    end = 0,
    ids: string[] = [];
  function flush() {
    if (!ids.length) return;
    const text = content.slice(start, end);
    chunks.push({ start, end, ids, text, hash: hashText(text) });
    ids = [];
  }
  for (const p of paragraphs(content)) {
    if (/^\s*(?:[*#＝=-]{3,}|第.{1,6}场)/u.test(p.text) || p.end - start > 600 || end - start >= 400) flush();
    let at = p.start;
    while (at < p.end) {
      if (!ids.length) start = at;
      ids.push(p.id);
      end = p.end;
      if (end - at > 600) {
        end = at + Math.min(500, Math.ceil((end - at) / 2));
        if (/[\uDC00-\uDFFF]/.test(content[end])) end--;
        flush();
      }
      at = end;
    }
  }
  flush();
  return chunks;
}

// unicode61 cannot split continuous Chinese. Keep bigrams for names and
// single characters for one-character queries, independently of the source.
export function terms(text: string, single = false) {
  const out = new Set<string>();
  for (const [word] of text.toLowerCase().matchAll(/\p{Script=Han}+|[\p{L}\p{N}]+/gu)) {
    if (!/^\p{Script=Han}/u.test(word)) {
      out.add(word);
      continue;
    }
    const chars = Array.from(word);
    for (let i = 0; i < chars.length; i++) {
      if (single || chars.length === 1) out.add(chars[i]);
      if (i) out.add(chars[i - 1] + chars[i]);
    }
  }
  return [...out];
}

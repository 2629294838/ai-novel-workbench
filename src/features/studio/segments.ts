export type Part = {
  start: number;
  end: number;
  body: number;
  kind: "chapter" | "volume" | "loose";
  title: string;
  exclude: boolean;
};
export function decode(bytes: Uint8Array) {
  const bom =
    bytes[0] === 255 && bytes[1] === 254
      ? "utf-16le"
      : bytes[0] === 254 && bytes[1] === 255
        ? "utf-16be"
        : bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191
          ? "utf-8"
          : "";
  for (const encoding of bom ? [bom] : ["utf-8", "gb18030"]) {
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
      if (!text.trim() || text.includes("\0")) continue;
      return {
        text,
        format:
          encoding.toUpperCase() +
          (bom ? " BOM" : "") +
          " · " +
          (text.includes("\r\n") ? "CRLF" : text.includes("\r") ? "CR" : "LF"),
      };
    } catch {
      continue;
    }
  }
  throw Error("文件为空或编码无法识别，请另存为 UTF-8。");
}
export function splitText(text: string) {
  const parts: Part[] = [];
  function add(start: number, end: number, kind: Part["kind"] = "loose", title = "未归属段落", body = start) {
    if (end > start) parts.push({ start, end, kind, title, body, exclude: false });
  }
  let pending: Part | undefined;
  let cursor = 0;
  for (const m of text.matchAll(/[^\n\r]+(?:\r\n?|\n|$)/g)) {
    const raw = m[0].trim(),
      title = raw.replace(/^#{1,6}\s+/, "");
    if (!title || title.length > 100) continue;
    const type = title.match(
      /^第\s*[〇零一二三四五六七八九十百千万两壹贰叁肆伍陆柒捌玖拾\d０-９]+\s*([卷部篇章回节])/u,
    )?.[1];
    const volume = type && "卷部篇".includes(type);
    if (
      !type &&
      !/^(?:序章|序言|序幕|序$|楔子|番外|后记|尾声|终章|跋$|前言|尾段|附录|未归属)/.test(title) &&
      title === raw
    )
      continue;
    const start = m.index!,
      end = start + m[0].length;
    if (pending) pending.end = start;
    else add(cursor, start);
    add(start, end, volume ? "volume" : /^(尾段|未归属)/.test(title) ? "loose" : "chapter", title, end);
    pending = volume ? undefined : parts.at(-1);
    cursor = end;
  }
  if (pending) pending.end = text.length;
  else add(cursor, text.length);
  return parts;
}
export function verify(text: string, parts: Part[]) {
  let at = 0;
  for (const i of parts) {
    if (
      i.start !== at ||
      i.end <= at ||
      i.body < at ||
      i.body > i.end ||
      i.end > text.length ||
      !i.title.trim() ||
      !Number.isInteger(i.end) ||
      !Number.isInteger(i.body) ||
      (i.kind === "volume" && text.slice(i.body, i.end).trim())
    )
      throw Error("分段有缺口、重叠或无标题，请核对原文。");
    if (/[\udc00-\udfff]/.test(text[i.end] ?? "") || /[\udc00-\udfff]/.test(text[i.body] ?? ""))
      throw Error("请在完整字符之间拆分。");
    at = i.end;
  }
  if (!text.trim() || at !== text.length) throw Error("原稿覆盖不完整。");
  return parts.reduce((n, x) => n + (x.exclude ? x.end - x.start : 0), 0);
}
export function partition(parts: Part[], index: number, cut?: number) {
  const a = parts[index],
    copy = parts.slice();
  if (cut !== undefined) {
    if (cut <= a.start || cut >= a.end) throw Error("请将光标放在段落内部。");
    copy.splice(
      index,
      1,
      { ...a, end: cut, body: a.body > cut ? a.start : a.body },
      { ...a, start: cut, body: cut, kind: "loose", title: "未归属段落" },
    );
  } else {
    const b = parts[index + 1];
    if (!b || a.exclude !== b.exclude || a.kind === "volume" || b.kind === "volume")
      throw Error("不能跨卷或跨排除范围合并。");
    copy.splice(index, 2, { ...a, end: b.end });
  }
  return copy;
}

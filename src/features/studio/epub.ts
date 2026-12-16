import { unzipSync, strFromU8 } from "fflate";
function xml(data?: Uint8Array) {
  if (!data) throw Error("EPUB 缺少正文或目录文件。");
  const text = strFromU8(data);
  if (/<!ENTITY/i.test(text)) throw Error("不支持外部实体。");
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.querySelector("parsererror")) throw Error("EPUB 目录或 XHTML 损坏。");
  return doc;
}
function path(href: string, root = "") {
  const url = new URL(href, "https://book.invalid/" + root);
  if (url.origin !== "https://book.invalid") throw Error("不读取外部文件。");
  return decodeURIComponent(url.pathname.slice(1));
}
export function epub(bytes: Uint8Array) {
  let size = 0,
    count = 0;
  const files = unzipSync(bytes, {
    filter: (f) => {
      if (!/\.(xml|opf|x?html?|ncx)$/i.test(f.name)) return false;
      size += f.originalSize;
      if (size > 24 * 1024 * 1024 || ++count > 4000 || f.originalSize > 5 * 1024 * 1024)
        throw Error("EPUB 解压后过大。");
      return true;
    },
  });
  const root = xml(files["META-INF/container.xml"]).querySelector("rootfile")?.getAttribute("full-path");
  if (!root) throw Error("缺少 OPF。");
  const opf = xml(files[path(root)]);
  const items = Array.from(opf.querySelectorAll("manifest item"));
  const href = (i: Element) => path(i.getAttribute("href")!, root);
  const chapters = Array.from(opf.querySelectorAll("spine itemref")).map((r) => {
    const item = items.find((i) => i.id === r.getAttribute("idref"));
    if (!item) throw Error("目录项目不完整。");
    const file = href(item),
      body = xml(files[file]).querySelector("body");
    if (!body) throw Error("无法读取正文 " + file);
    body.querySelectorAll("script,style,iframe,object,embed").forEach((e) => e.remove());
    body.querySelectorAll("p,li,div,br,h1,h2,h3,h4,section,article,tr").forEach((e) => e.append("\n"));
    return { file, text: body.textContent?.trim() ?? "" };
  });
  const nav =
    items.find((i) => i.getAttribute("properties")?.includes("nav")) ??
    items.find((i) => i.getAttribute("media-type") === "application/x-dtbncx+xml");
  const toc = nav
    ? Array.from(xml(files[href(nav)]).querySelectorAll("nav a,navPoint content")).map((e) =>
        path(e.getAttribute("href") ?? e.getAttribute("src") ?? "", href(nav)),
      )
    : [];
  const text = chapters.map((c) => c.text).join("\n\n");
  if (!text.trim()) throw Error("没有可读取的文字。");
  return { text, format: "EPUB · XHTML", toc, spine: chapters.map((c) => c.file + (c.text ? "" : " · 无文字")) };
}

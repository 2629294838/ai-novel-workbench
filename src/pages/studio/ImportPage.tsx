import { Icon } from "../../components/AppShell/Art";
import { useState, useRef } from "react";
import { Link, useLocation } from "react-router";
import { Frame, RequestButton } from "./Frame";
import { useStudio } from "./useStudio";
import { studio, type Result } from "../../features/studio/client";
import { decode, partition, splitText, verify, type Part } from "../../features/studio/segments";
import type { ImportDraft } from "../../features/studio/imports";
import s from "./Studio.module.css";
type Draft = ImportDraft & Partial<Pick<Result<"getImport">, "version" | "project" | "published" | "id">>;
const list = () => studio("getImports");
export default function ImportPage() {
  const { data, act, busy, error, message } = useStudio("", list);
  const [paste, write] = useState("");
  const from = useLocation().state?.fromProject;
  const [drag, setDrag] = useState(false);
  const [d, set] = useState<Draft>(),
    [i, focus] = useState(0),
    [purpose, mode] = useState<ImportDraft["purpose"]>("own");
  const source = useRef<HTMLTextAreaElement>(null);
  const item = d?.parts[i];
  function patch(values: Partial<Part>) {
    if (d) set({ ...d, parts: d.parts.map((p, n) => (i === n ? { ...p, ...values } : p)) });
  }
  function change(cut?: number) {
    if (d)
      void act(async () => {
        const parts = partition(d.parts, i, cut);
        verify(d.text, parts);
        set({ ...d, parts });
      });
  }
  function load(file?: File) {
    if (file)
      void act(async () => {
        if (!/\.(txt|md|epub)$/i.test(file.name)) throw Error("请选择 TXT、Markdown 或 EPUB 文件。");
        if (file.size > 24 * 1024 * 1024) throw Error("文件超过 24 MiB。");
        const bytes = new Uint8Array(await file.arrayBuffer());
        const upload = /\.epub$/i.test(file.name)
          ? (await import("../../features/studio/epub")).epub(bytes)
          : decode(bytes);
        if (upload.text.length > 8000000) throw Error("原稿超过 800 万个字符，请按卷导入。");
        const parts = splitText(upload.text);
        verify(upload.text, parts);
        set({ ...upload, parts, title: file.name.replace(/\.[^.]+$/, ""), purpose, checked: false });
        focus(0);
      });
  }
  function save(publish = false) {
    if (d)
      void act(
        async () => {
          const b = await studio("saveImport", d, d.version ?? 0);
          set(b);
          focus(0);
          if (publish) {
            if (b.existing) throw Error("已恢复相同来源的批次，请核对后再发布。");
            set(await studio("publishImport", b.id, b.version));
          }
          return list();
        },
        publish ? "发布完成" : "批次已暂存。同一来源会打开已保存的进度。",
      );
  }
  const skipped = d?.parts.reduce((n, x) => n + (x.exclude ? x.end - x.start : 0), 0) ?? 0;
  const names = new Set<string>(),
    duplicate = new Set<string>();
  d?.parts.forEach((x) => {
    if (names.has(x.title)) duplicate.add(x.title);
    names.add(x.title);
  });
  const fragment = d && item ? d.text.slice(item.start, item.end) : "";
  return (
    <Frame
      title="导入与交付"
      back={
        typeof from === "string" ? (
          <Link to={"/projects/" + encodeURIComponent(from) + "/delivery"} className={s.back}>
            返回审校
          </Link>
        ) : undefined
      }
    >
      <div className={s.heading}>
        <div>
          <h2>长文导入与核对</h2>
          <small>在本机拆分卷章并核对原文。暂存后可随时继续。</small>
        </div>
        <Link to="/projects#storage-panel">备份与恢复</Link>
      </div>
      <div className={s.bar}>
        {!d ? (
          <>
            <nav className={s.tabs} aria-label="导入用途">
              <button aria-pressed={purpose === "own"} onClick={() => mode("own")}>
                我的原稿
              </button>
              <button aria-pressed={purpose === "reference"} onClick={() => mode("reference")}>
                参考作品
              </button>
            </nav>
            <div className={s.grid}>
              <label
                className={s.drop}
                data-drag={drag}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDrag(true);
                }}
                onDragLeave={() => setDrag(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDrag(false);
                  if (!busy) load(e.dataTransfer.files[0]);
                }}
              >
                <Icon name="upload" size={30} />
                <strong>选择文件或拖放到这里</strong>
                <small>TXT、Markdown 或未加密的文字 EPUB · 24 MiB 以内</small>
                <input
                  aria-label="选择长文"
                  type="file"
                  disabled={busy}
                  accept=".txt,.md,.epub"
                  onChange={(e) => {
                    load(e.target.files?.[0]);
                    e.target.value = "";
                  }}
                />
              </label>
              <div>
                <textarea
                  aria-label="粘贴原文"
                  placeholder="也可以在这里粘贴原文，保留卷章标题和换行。"
                  rows={5}
                  value={paste}
                  onChange={(e) => write(e.target.value)}
                />
                <button
                  disabled={!paste.trim() || busy}
                  onClick={() => load(new File([paste], "未命名原稿.txt", { type: "text/plain" }))}
                >
                  预览拆章
                </button>
              </div>
            </div>
            <p className={s.bridge}>
              {purpose === "own"
                ? "核对后创建新作品，全部章节标为草稿。"
                : "参考区与作品库隔离，不参与记忆、检索或模型请求。"}{" "}
            </p>
          </>
        ) : (
          <div className={s.row}>
            <strong>{d.purpose === "own" ? "我的原稿" : "参考作品"}</strong>
            <input
              aria-label="书名"
              value={d.title}
              disabled={d.published}
              onChange={(e) => set({ ...d, title: e.target.value })}
            />
            {!d.published && (
              <>
                <button disabled={busy} onClick={() => save()}>
                  暂存批次
                </button>
                <button
                  className={s.primary}
                  disabled={busy || !d.title.trim() || (!!d.spine?.length && !d.checked)}
                  onClick={() => save(true)}
                >
                  {d.purpose === "own" ? "发布为新作品" : "存入参考区"}
                </button>
              </>
            )}
            {d.project && <Link to={"/projects/" + d.project + "/chapters"}>打开新作品</Link>}
            <button
              disabled={busy}
              onClick={() => {
                set(undefined);
                if (d.id) void act(list);
              }}
            >
              {d.published ? "关闭" : "取消并退出"}
            </button>
          </div>
        )}
        {error && <p role="alert">{error}</p>}
        {message && <p role="status">{message}</p>}
      </div>
      {!d ? (
        <section className={s.main}>
          <h2>暂存与导入记录</h2>
          {!data?.length && <p>暂存后可继续核对，重复打开同一原文会恢复进度。</p>}
          {data?.map((b) => (
            <article key={b.id}>
              <h3>{b.title}</h3>
              <small>
                {b.published ? (b.project ? "已发布" : "参考区") : "核对中"} · {b.count} 段 · {b.id.slice(0, 20)}
              </small>
              <div className={s.row}>
                <button
                  onClick={() =>
                    act(async () => {
                      set(await studio("getImport", b.id));
                      focus(0);
                    })
                  }
                >
                  {b.published ? "查看原文" : "继续核对"}
                </button>
                <button
                  className={s.danger}
                  onClick={() => {
                    if (confirm("删除此批次及暂存原文？已发布的正式作品将保留。"))
                      void act(() => studio("removeImport", b.id, b.version));
                  }}
                >
                  {b.published && !b.project ? "删除参考" : "清理批次"}
                </button>
              </div>
            </article>
          ))}
        </section>
      ) : (
        <section className={s.main}>
          <p className={s.bridge}>
            {d.format} · 共 {d.text.length} 字符 · 纳入 {d.text.length - skipped} · 排除 {skipped} · 已覆盖 100%
          </p>
          {d.spine && (
            <details open={!d.checked}>
              <summary>核对 EPUB 目录</summary>
              <div className={s.grid}>
                <div>
                  目录<pre>{d.toc?.join("\n") || "没有独立目录，请逐章核对"}</pre>
                </div>
                <div>
                  正文顺序<pre>{d.spine.join("\n")}</pre>
                </div>
              </div>
              <label>
                <input
                  type="checkbox"
                  checked={d.checked}
                  disabled={d.published}
                  onChange={() => set({ ...d, checked: !d.checked })}
                />
                已核对正文顺序与缺漏
              </label>
            </details>
          )}
          {item && (
            <div className={s.split}>
              <div className={s.card}>
                <h3>
                  原稿定位 · {item.start} 至 {item.end}
                </h3>
                <textarea
                  key={i}
                  className={s.reading}
                  aria-label="原文定位"
                  readOnly
                  rows={Math.min(14, Math.max(4, Math.ceil(fragment.length / 40)))}
                  ref={source}
                  value={fragment}
                />
                {!d.published && (
                  <div className={s.row}>
                    <button
                      onClick={() => {
                        const n = source.current!.selectionStart;
                        const offset =
                          fragment
                            .match(/\r\n?|\n|[^\r\n]/g)
                            ?.slice(0, n)
                            .join("").length ?? 0;
                        change(item.start + offset);
                      }}
                    >
                      在光标处拆分
                    </button>
                    <button disabled={!d.parts[i + 1]} onClick={() => change()}>
                      合并下一段
                    </button>
                  </div>
                )}
              </div>
              <aside className={s.card}>
                <h3>卷章结构 · {d.parts.length} 段</h3>
                {d.parts.some(
                  (c) => duplicate.has(c.title) || c.kind === "loose" || (c.kind !== "volume" && c.body === c.end),
                ) && (
                  <details>
                    <summary>优先核对同名、空章或未归属片段</summary>
                    <div className={s.row}>
                      {d.parts.map(
                        (c, n) =>
                          (duplicate.has(c.title) ||
                            c.kind === "loose" ||
                            (c.kind !== "volume" && c.body === c.end)) && (
                            <button key={c.start} onClick={() => focus(n)}>
                              第 {n + 1} 段 · {c.title}
                            </button>
                          ),
                      )}
                    </div>
                  </details>
                )}
                <div className={s.scroller}>
                  {d.parts.map((c, n) => (
                    <div className={s.listItem} key={c.start}>
                      <button aria-pressed={n === i} onClick={() => focus(n)}>
                        {n + 1} {c.title}
                        <small>
                          {c.exclude
                            ? "已排除"
                            : c.kind === "volume"
                              ? "卷标题"
                              : c.kind === "loose"
                                ? "未归属 · 单独成章"
                                : "正文"}
                          {duplicate.has(c.title) ? " · 同名" : ""}
                          {c.body === c.end && c.kind !== "volume" ? " · 空章" : ""}
                        </small>
                      </button>
                    </div>
                  ))}
                </div>
                {!d.published && (
                  <>
                    <label>
                      当前标题
                      <input value={item.title} onChange={(e) => patch({ title: e.target.value })} />
                    </label>
                    <div className={s.row}>
                      <button onClick={() => patch({ exclude: !item.exclude })}>
                        {item.exclude ? "恢复该段" : "排除该段"}
                      </button>
                      {item.kind !== "chapter" && (
                        <button onClick={() => patch({ kind: "chapter", body: item.start })}>整段作为正文</button>
                      )}
                    </div>
                  </>
                )}
              </aside>
            </div>
          )}
          {d.project && <Reverse p={d.project} />}
        </section>
      )}
    </Frame>
  );
}
export function Reverse({ p }: { p: string }) {
  const { data, error, message, busy, act } = useStudio(p, () => studio("getSources", p));
  const [ids, pick] = useState<string[]>([]),
    [items, show] = useState<Result<"getInferences">>(),
    [selected, choose] = useState<number[]>([]);
  return (
    <details>
      <summary>从原稿反推资料与章计划 · 可选</summary>
      <p>仅发送所选正文，确认后写入草稿。已有内容保留，选中冲突项将另存待核对笔记。</p>
      <div className={s.scroller}>
        {data?.map((c) => (
          <div key={c.id}>
            <label>
              <input
                type="checkbox"
                checked={ids.includes(c.id)}
                onChange={() => {
                  show(undefined);
                  pick(ids.includes(c.id) ? ids.filter((i) => i !== c.id) : [...ids, c.id]);
                }}
              />
              {c.globalNumber} · {c.title}
            </label>
          </div>
        ))}
      </div>
      <div className={s.row}>
        <RequestButton
          key={ids.join(",")}
          p={p}
          label={"反推所选 " + ids.length + " 章"}
          job={{ type: "reverse", ids }}
          disabled={!ids.length || busy}
          receive={(d) => {
            show(d.inferences);
            choose([]);
          }}
        />
      </div>
      {items?.rows.map(({ r, conflict, before, chapter }, i) => (
        <article key={i}>
          <label>
            <input
              type="checkbox"
              checked={selected.includes(i)}
              onChange={() => choose(selected.includes(i) ? selected.filter((n) => n !== i) : [...selected, i])}
            />
            {r.title} · {chapter} · {conflict ? "冲突，另存笔记" : "补空白"}
          </label>
          <blockquote>{r.quote}</blockquote>
          {before && <del>{before}</del>} <ins>{r.content}</ins>
        </article>
      ))}
      {items && (
        <div className={s.row}>
          <button
            disabled={busy || !selected.length}
            onClick={() =>
              act(async () => {
                await studio(
                  "applyInferences",
                  p,
                  ids,
                  items.rows.map((x) => x.r),
                  items.token,
                  selected,
                );
                show(undefined);
              }, "已写入所选草稿")
            }
          >
            确认写入草稿
          </button>
          <button onClick={() => show(undefined)}>丢弃提案</button>
        </div>
      )}
      {message || error}
    </details>
  );
}

import { matchingChapters } from "../components/AppShell/chapterLinks";
import { useRef, useState } from "react";
import { Link } from "react-router";
import { listChapterRows } from "../features/storage/client";
import { Icon } from "../components/AppShell/Art";
import { useBook } from "../components/AppShell/book";
import s from "./ChapterWorkbenchPage.module.css";

export default function ChapterJump({
  p,
  current,
  number,
  volume,
  volumeId,
  plan,
  disabled,
}: {
  p: string;
  current?: string;
  number?: number;
  volume: string;
  volumeId?: string;
  plan?: string;
  disabled: boolean;
}) {
  const { title } = useBook();
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [rows, set] = useState<Awaited<ReturnType<typeof listChapterRows>>>();
  const [q, query] = useState("");
  const [error, report] = useState("");
  const path = "/projects/" + p;
  async function open() {
    query("");
    report("");
    set(undefined);
    dialog.current?.showModal();
    search.current?.focus();
    try {
      set(await listChapterRows(p));
    } catch {
      report("暂时无法读取章目，请检查书库连接后重试。");
    }
  }
  const matches = rows && matchingChapters(rows, q);
  return (
    <div className={s.breadcrumb}>
      <Link to="/projects" title={title}>
        {title}
      </Link>
      {volumeId && (
        <>
          <Icon name="next" size={13} />
          <Link to={path + "/planning?volume=" + volumeId} title={volume}>
            {volume}
          </Link>
        </>
      )}
      <Icon name="next" size={13} />
      <button onClick={open} title="快速切章" aria-label="快速切章" disabled={disabled} aria-haspopup="dialog">
        {number ? "第 " + number + " 章" : plan ? "计划章节" : "新章节"}
        <Icon name="down" size={14} />
      </button>
      <dialog
        ref={dialog}
        className={s.picker}
        aria-label="快速切章"
        onClick={(e) => {
          if (e.target === e.currentTarget) dialog.current?.close();
        }}
      >
        <section>
          <header>
            <h2>快速切章</h2>
            <button aria-label="关闭切章" onClick={() => dialog.current?.close()}>
              <Icon name="close" />
            </button>
          </header>
          <input
            type="search"
            aria-label="查找章节"
            ref={search}
            placeholder="输入章名或章节序号"
            value={q}
            onChange={(e) => query(e.target.value)}
          />
          <div className={s.matches}>
            {matches?.map((row) => (
              <Link
                key={row.id}
                aria-current={row.id === current ? "page" : undefined}
                to={path + "/workbench?chapterId=" + row.id}
                onClick={() => dialog.current?.close()}
              >
                <span>{String(row.globalNumber).padStart(2, "0")}</span>
                {row.title}
                <small>
                  {row.reviewStatus === "needs_review" ? "待复核" : row.status === "final" ? "定稿" : "草稿"}
                </small>
              </Link>
            ))}
            {!matches?.length && (
              <p>{error || (!rows ? "正在读取章目…" : rows.length ? "没有匹配的章节" : "本书还没有章节")}</p>
            )}
          </div>
          <footer>
            <Link to={path + "/chapters"}>管理章节</Link>
            <Link onClick={() => dialog.current?.close()} to={path + "/workbench"}>
              <Icon name="plus" />
              当前卷新章
            </Link>
          </footer>
        </section>
      </dialog>
    </div>
  );
}

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { studio, type Result } from "../../features/studio/client";
import type { Job } from "../../features/studio/jobs";
import { cancelRun } from "../../features/storage/client";
import s from "./Studio.module.css";
import { Icon } from "../../components/AppShell/Art";
import MenuButton from "../../components/AppShell/MenuButton";
import { useBook, writingUrl } from "../../components/AppShell/book";

export function Frame({
  p,
  title,
  children,
  tabs,
  back,
}: {
  p?: string;
  title: string;
  children: ReactNode;
  tabs?: ReactNode;
  back?: ReactNode;
}) {
  const book = useBook();
  return (
    <div className={s.page}>
      <header>
        <MenuButton />
        <Link to="/projects">{(p && book.title) || "我的书架"}</Link>
        <Icon name="next" size={14} />
        <h1>{title}</h1>
        {back ??
          (p ? (
            <Link className={s.back} to={writingUrl(p)}>
              <Icon name="edit" />
              回到写作
            </Link>
          ) : (
            <Link className={s.back} to="/projects">
              <Icon name="book" />
              回到书架
            </Link>
          ))}
      </header>
      {tabs && (
        <nav className={s.tabs} aria-label={title + "分区"}>
          {tabs}
        </nav>
      )}
      <div className={s.content}>{children}</div>
    </div>
  );
}
function Preview({ children, close }: { children: ReactNode; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-label="核对请求"
      className={s.dialog}
      onCancel={close}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <section>{children}</section>
    </dialog>
  );
}
export function RequestButton({
  p,
  job,
  label,
  receive,
  disabled,
}: {
  p: string;
  job: Job;
  label: string;
  receive: (value: Result<"getJob">) => void | Promise<void>;
  disabled?: boolean;
}) {
  const [preview, setPreview] = useState<Result<"getJobPreview">>();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [run, setRun] = useState<Result<"startJob">>();
  const trigger = useRef<HTMLButtonElement>(null);
  function closePreview() {
    setPreview(undefined);
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  }
  const alive = useRef(true);
  const signature = JSON.stringify(job);
  const latest = useRef(signature);
  useEffect(() => {
    latest.current = signature;
  }, [signature]);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  async function perform() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (!preview) {
        setPreview(await studio("getJobPreview", p, job));
        return;
      }
      setPreview(undefined);
      const running = await studio("startJob", p, job, preview.token);
      setRun(running);
      while (alive.current) {
        const data = await studio("getJob", p, job, running.id);
        if (data.status === "verify") throw Error("结果待核实，请在生成记录查看。");
        if (data.status === "done") {
          if (latest.current !== signature) throw Error("当前输入已变化，结果仅保留在生成记录。");
          if (alive.current) await receive(data);
          return;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "请求失败，请到生成记录核对。");
    } finally {
      setRun(undefined);
      setBusy(false);
    }
  }
  return (
    <>
      <button ref={trigger} className={s.request} onClick={perform} disabled={busy || disabled}>
        <Icon name="spark" />
        {busy ? "处理中…" : label}
      </button>
      {error && <span role="alert">{error}</span>}
      {run && <button onClick={() => cancelRun(run).catch((e) => setError(e.message))}>停止请求</button>}
      {preview && (
        <Preview close={closePreview}>
          <h2>核对本次请求</h2>
          <p>
            {preview.model} · 1 次调用 · 预计输入 {preview.input} Token · 输出上限 {preview.output}
          </p>
          <details>
            <summary>系统指导</summary>
            <pre>{preview.messages[0].content}</pre>
          </details>
          <pre>{JSON.stringify(JSON.parse(preview.messages[1].content), null, 2)}</pre>
          <div className={s.row}>
            <button className={s.primary} disabled={busy || disabled} onClick={perform}>
              确认发送
            </button>
            <button autoFocus onClick={closePreview}>
              取消
            </button>
          </div>
        </Preview>
      )}
    </>
  );
}

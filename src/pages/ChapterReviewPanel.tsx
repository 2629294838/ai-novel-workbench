import {MarginMarks} from "./MarginMarks";
import { useEffect, useState, type RefObject } from "react";
import { Link } from "react-router";
import {
  getChapterReviews,
  prepareChapterReview,
  changeChapterReview,
  liveQuery,
  cancelRun,
} from "../features/storage/client";
import { watchConfig } from "../features/ai/aiStore";
import { recoverable } from "../features/production/gatewayRun";
import type { Finding } from "../features/production/reviewEvidence";
import styles from "./ChapterReviewPanel.module.css";

type Desk = Awaited<ReturnType<typeof getChapterReviews>>;
type Props = {
  areaRef: RefObject<HTMLTextAreaElement|null>;
  text:string;
  projectId: string;
  targetId: string;
  candidateId?: string;
  hash: string;
  planRevision?: number;
  chapterRevision: number;
  blocked: string;
  onClose: () => void;
  locate: (item: Finding) => void;
  open: boolean;
  refine?: (runId:string,ids:string[])=>void;
};

export function ChapterReviewPanel({
  areaRef,text,
  projectId,
  targetId,
  candidateId,
  hash,
  planRevision,
  chapterRevision,
  blocked,
  onClose,
  locate,
  open, refine,
}: Props) {
  const [picks,pick]=useState<Record<string,string[]>>({});
  const [desk, setDesk] = useState<Desk>();
  const [selection, select] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [refresh, reload] = useState(0);
  const target = { projectId, targetId, candidateId };

  useEffect(() => {
    if (!open) return;
    const subscription = liveQuery(async () => {
      try {
        return { desk: await getChapterReviews({ projectId, targetId, candidateId }), error: "" };
      } catch (e) {
        return { desk: undefined, error: e instanceof Error ? e.message : "无法读取审稿记录。" };
      }
    }).subscribe((data) => {
      setDesk(data.desk);
      if (data.error) setError(data.error);
    });
    const stop = watchConfig(() => reload((n) => n + 1));
    return () => {
      stop();
      subscription.unsubscribe();
    };
  }, [open, projectId, targetId, candidateId, refresh]);
  const ask = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : "审稿操作失败，请核实生成记录。");
    } finally {
      reload((n) => n + 1);
      setBusy(false);
    }
  };
  const preview = desk?.preview;
  const reports = desk?.reports ?? [];
  const running = reports.find((r) => recoverable(r.run))?.run;
  const selected = reports.find((r) => r.run.id === selection) ?? reports[0];
  const run = selected?.run;
  const chosen=run?(picks[run.id]??[]).filter(id=>!run.reviewMarks?.[id]):[];
  const mismatch =
    preview &&
    (preview.hash !== hash ||
      preview.planRevision !== planRevision ||
      (!candidateId && preview.revision !== chapterRevision));
  const disabled =
    blocked || desk?.warning || (mismatch ? "稿件或计划版本已变，请等候保存或刷新。" : preview?.warning);
  const stale = !!(blocked || mismatch || selected?.stale || selected?.hash !== hash);
  function mark(item: Finding, action: "restore" | "ignored" | "intentional") {
    if (run) void ask(() => changeChapterReview(target, run.id, { id: item.id, action }));
  }

  return (
    <aside hidden={!open} aria-label="本章审稿" className={styles.panel}>
      {open&&!stale&&selected?.result&&run&&<MarginMarks areaRef={areaRef}
        items={selected.result.findings.flatMap((f,i)=> f.start!==undefined&&f.quote&&!run.reviewMarks?.[f.id]&&text.slice(f.start,f.end)===f.quote?[{
          id:f.id,number:i+1,label:"查看审稿意见 "+(i+1),title:"第 "+f.paragraph+" 段 · "+f.verdict,
          offset:text.slice(0,f.start).replace(/\r\n?/g,"\n").length
        }]:[])}
        onLocate={id=>{
          const card=document.getElementById("review-"+id);
          card?.focus({preventScroll:true});
          card?.scrollIntoView({block:"nearest"});
        }}/>}
      <header>
        <strong>本章审稿</strong>
        <button aria-label="关闭审稿" onClick={onClose}>
          关闭 ×
        </button>
      </header>
      <div className={styles.scroll}>
        <section className={styles.scope}>
          <strong>
            {candidateId ? "AI 候选稿" : "正式正文"}
            {preview ? " · " + preview.count + " 段" : ""}
          </strong>
          {preview && (
            <>
              <p>
                {preview.model ?? "未选模型"} · 1 次调用 · {preview.goals} 项核对
              </p>
              <details>
                <summary>
                  本次依据 · 计划 v{preview.planRevision} · {preview.pov}
                </summary>
                <p>
                  全书第 {preview.order} 章 · 预计输入 {preview.input} Token，输出上限 {preview.output ?? "未配置"}
                </p>
                {preview.targets.map((g) => (
                  <p key={g.id}>
                    {g.id} · {g.kind} · {g.text}
                  </p>
                ))}
                {preview.background.map((line, i) => (
                  <p key={i}>{line}</p>
                ))}
              </details>
              <p>
                发送{preview.masked ? "遮蔽后的" : "所选稿件的"}
                正文、目标和可见依据。禁写词仅在本机比对。审稿不会修改稿件。
              </p>
            </>
          )}
          {disabled && <p role="status">{disabled}</p>}
          {running && recoverable(running) ? (
            <>
              <p role="status">
                {running.status === "verify" ? "执行情况待核实" : "正在核对，关闭面板后继续运行。"}
              </p>
              {running.status === "running" && (
                <button disabled={busy} onClick={() => void ask(() => cancelRun(running))}>
                  停止审稿
                </button>
              )}
            </>
          ) : (
            <button
              className={styles.primary}
              disabled={busy || !!disabled || !preview}
              onClick={() =>
                void ask(async () => {
                  if (preview) select(await prepareChapterReview(target, preview.token));
                })
              }
            >
              {busy ? "处理中…" : "核对本章"}
            </button>
          )}
          {error && <p role="alert">{error}</p>}
        </section>
        {run && selected ? (
          <>
            <select aria-label="审稿记录" value={run.id} onChange={(e) => select(e.target.value)}>
              {reports.map((r) => (
                <option value={r.run.id} key={r.run.id}>
                  {r.candidateId ? "候选" : "正式"} v{r.revision} · {new Date(r.run.createdAt).toLocaleString()}
                </option>
              ))}
            </select>
            {stale && (
              <p className={styles.stale}>仅供回看 · 稿件、计划或取材已变，或选中了其他版本。请重新核对。</p>
            )}
            {selected.error && <p role="alert">{selected.error}</p>}
            {!selected.result && !selected.error && !recoverable(run) && (
              <p>{run.status === "cancelled" ? "已停止审稿" : "审稿未完成"}，未采用结论。</p>
            )}
            {selected.result && (
              <>
                <details>
                  <summary>
                    {selected.result.full ? "已核对全文" : "部分覆盖"} · {selected.result.covered}/{selected.count}{" "}
                    段 · 查看依据
                  </summary>
                  <p>
                    {run.model} · 计划 v{selected.planRevision} · 记忆 v{selected.knowledge} · {selected.pov}
                  </p>
                  <p>
                    全书第 {selected.order} 章 · {selected.hash}
                  </p>
                  {selected.background.map((line, i) => (
                    <p key={i}>{line}</p>
                  ))}
                  {selected.sources.map((s, i) => (
                    <p key={i}>
                      {s.title} v{s.revision}
                    </p>
                  ))}
                </details>
                <p>原句定位只核实文字。人物、因果与时点仍请作者判断。</p>
                {refine && !stale && <button className={styles.primary} disabled={!chosen.length||busy} onClick={()=>refine(run.id,chosen)}>
                  预览局部精修 · {chosen.length} 项
                </button>}
                {["目标", "禁写", "伏笔", "文风"].map((group) => {
                  const items = selected.result!.findings.filter(
                    (f) => (["禁写", "伏笔", "文风"].includes(f.kind) ? f.kind : "目标") === group,
                  );
                  if (!items.length) return null;
                  return (
                    <section key={group}>
                      <h3>
                        {group} · {items.length}
                      </h3>
                      {items.map((f) => {
                        const markValue = run.reviewMarks?.[f.id];
                        return (
                          <article id={"review-"+f.id} tabIndex={-1} key={run.id + f.id} data-marked={!!markValue}>
                            <div>
                              {refine && !stale && !markValue && f.quote && <input type="checkbox" aria-label={"选中审稿项 "+f.id}
                                checked={chosen.includes(f.id)} onChange={e=>pick({...picks,[run.id]:e.target.checked?[...chosen,f.id]:chosen.filter(id=>id!==f.id)})}/>}
                              <span className={styles.number}>{selected.result!.findings.indexOf(f)+1}</span>
                              <b>
                                {f.id} ·{" "}
                                {markValue === "ignored"
                                  ? "已忽略"
                                  : markValue === "intentional"
                                    ? "有意安排"
                                    : f.verdict}
                              </b>{" "}
                              · {f.kind}
                            </div>
                            <strong>{f.text}</strong>
                            {f.quote && <blockquote>{f.quote}</blockquote>}
                            <p>{f.reason}</p>
                            <footer>
                              {f.quote && (
                                <button disabled={stale} onClick={() => locate(f)}>
                                  定位第 {f.paragraph} 段
                                </button>
                              )}
                              {markValue ? (
                                <button disabled={stale || busy} onClick={() => mark(f, "restore")}>
                                  恢复
                                </button>
                              ) : (
                                <>
                                  <button disabled={stale || busy} onClick={() => mark(f, "ignored")}>
                                    忽略
                                  </button>
                                  <button disabled={stale || busy} onClick={() => mark(f, "intentional")}>
                                    有意安排
                                  </button>
                                </>
                              )}
                            </footer>
                          </article>
                        );
                      })}
                    </section>
                  );
                })}
              </>
            )}
            {!recoverable(run) && (
              <button
                className={styles.remove}
                disabled={busy}
                onClick={() => {
                  if (confirm("删除此报告及作者标记？正文不变，生成记录仍保留原始请求与输出。"))
                    void ask(async () => {
                      await changeChapterReview(target, run.id, { action: "delete" });
                      select("");
                    });
                }}
              >
                删除报告
              </button>
            )}
          </>
        ) : (
          !error && <p>{desk ? "还没有审稿报告。" : "正在读取本章版本…"}</p>
        )}
        <Link to={"/projects/" + projectId + "/runs"}>查看生成记录 ↗</Link>
      </div>
    </aside>
  );
}

import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router";
import { strToU8, zipSync } from "fflate";
import { cancelRun, getChapterReviews, prepareChapterReview, readRun } from "../../features/storage/client";
import { studio, type Result } from "../../features/studio/client";
import { manuscript } from "../../features/studio/readingCopy";
import { Frame } from "./Frame";
import { useStudio } from "./useStudio";
import { Reverse } from "./ImportPage";
import s from "./Studio.module.css";
type Desk = Result<"getDelivery">;
type Review = Awaited<ReturnType<typeof getChapterReviews>>;
type Check = {
  status: string;
  note: string;
  preview?: Review["preview"];
  result?: Review["reports"][number]["result"];
};
function download(name: string, body: string | Uint8Array) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(
    new Blob([typeof body === "string" ? body : new Uint8Array(body)], {
      type: typeof body === "string" ? "text/plain;charset=utf-8" : "application/zip",
    }),
  );
  a.download = name.replace(/[/\\:*?"<>|]/g, "_");
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function Reading({ d, rows }: { d: Desk; rows: Desk["rows"] }) {
  const [all, choose] = useState(false),
    [format, select] = useState("txt");
  const out = manuscript(d.title, rows, all);
  return (
    <>
      <h2>阅读稿</h2>
      <div className={s.row}>
        <button aria-pressed={!all} onClick={() => choose(false)}>
          仅定稿
        </button>
        <button aria-pressed={all} onClick={() => choose(true)}>
          全部非空正式稿
        </button>
        <select value={format} aria-label="阅读稿格式" onChange={(e) => select(e.target.value)}>
          <option value="txt">合并 TXT</option>
          <option value="md">合并 Markdown</option>
          <option value="zip">分章 Markdown · ZIP</option>
        </select>
        <button
          className={s.primary}
          disabled={!out.chapters.length}
          onClick={() =>
            download(
              d.title + "_阅读稿." + format,
              format === "zip"
                ? zipSync(Object.fromEntries(out.parts.map((c) => [c.name, strToU8(c.body)])))
                : format === "txt"
                  ? out.text
                  : out.md,
            )
          }
        >
          下载阅读稿
        </button>
      </div>
      <p>
        共 {out.chapters.length} 章 · 未定稿 {out.unfinished} 章 · 待复核 {out.pending} 章 · 已排除{" "}
        {rows.length - out.chapters.length} 章
      </p>
      <small>仅定稿会排除待复核章节。只输出已保存的正文。作品管理中的项目包另含资料、版本与会话。</small>
      <details>
        <summary>排除清单</summary>
        {rows
          .filter((c) => !out.chapters.includes(c))
          .map((c) => (
            <p key={c.id}>
              {c.number} · {c.title} ·{" "}
              {!c.content.trim() ? "空章" : c.reviewStatus === "needs_review" ? "待复核" : "未定稿"}
            </p>
          ))}
      </details>
      <pre className={s.reading}>
        {format === "zip"
          ? out.parts.map((c) => c.name + "\n" + c.body).join("\n\n")
          : format === "txt"
            ? out.text
            : out.md}
      </pre>
    </>
  );
}
function status(d: Review): Check {
  const valid = d.reports.find((r) => !r.stale && r.result?.full);
  if (valid) return { status: "已检查", note: "覆盖全部段落，结论需人工核对", result: valid.result };
  const current = d.reports.find((r) => !r.stale);
  if (current && ["running", "verify", "queued"].includes(current.run.status))
    return { status: "待核对", note: "已有请求，请到生成记录核实。" };
  const warning = d.warning || d.preview?.warning;
  if (warning || !d.preview) return { status: "跳过", note: warning || "缺少审稿基线" };
  return {
    status: current?.error ? "失败" : current?.result ? "部分检查" : "待检查",
    note:
      current?.error || (current?.result ? "有遮蔽或未覆盖段落，请核对后决定是否重查" : "已准备，可选择是否发送"),
    preview: d.preview,
    result: current?.result,
  };
}
function Batch({ rows, p, issues }: { rows: Desk["rows"]; p: string; issues: Desk["issues"] }) {
  const [busy, setBusy] = useState(false),
    [checks, set] = useState<Record<string, Check>>({}),
    [skip, omit] = useState<string[]>([]),
    [error, warn] = useState("");
  const stop = useRef(false),
    run = useRef<string>("");
  useEffect(
    () => () => {
      stop.current = true;
    },
    [],
  );
  async function halt() {
    stop.current = true;
    if (run.current)
      try {
        const active = await readRun(run.current);
        if (active?.logicalRunId && active.attemptId && ["running", "queued"].includes(active.status))
          await cancelRun({ ...active, logicalRunId: active.logicalRunId, attemptId: active.attemptId });
      } catch {
        warn("停止请求未确认，请核对生成记录。");
      }
  }
  const pending = rows.filter((c) => !skip.includes(c.id) && checks[c.id]?.preview);
  async function work(send = false) {
    stop.current = false;
    setBusy(true);
    warn("");
    try {
      for (const c of send ? pending : rows) {
        if (stop.current) break;
        const target = { projectId: p, targetId: c.id };
        function mark(value: Check) {
          set((a) => ({ ...a, [c.id]: value }));
        }
        try {
          const current = status(await getChapterReviews(target));
          if (stop.current) break;
          if (!send || !current.preview) {
            mark(current);
            continue;
          }
          if (checks[c.id]?.preview?.token !== current.preview.token) {
            mark({ status: "跳过", note: "材料或模型已变化，请重新核对" });
            continue;
          }
          mark({ status: "审稿中", note: "等待本章结果" });
          run.current = await prepareChapterReview(target, current.preview.token);
          if (stop.current) await halt();
          for (;;) {
            const r = await readRun(run.current);
            if (!r || !["running", "queued"].includes(r.status)) break;
            if (stop.current) {
              await halt();
              break;
            }
            await new Promise((r) => setTimeout(r, 700));
          }
          mark(status(await getChapterReviews(target)));
        } catch (e) {
          mark({ status: "失败", note: e instanceof Error ? e.message : "请查看生成记录" });
        } finally {
          run.current = "";
        }
      }
    } finally {
      setBusy(false);
    }
  }
  const checked = rows.filter((c) => !skip.includes(c.id) && checks[c.id]?.status === "已检查").length;
  return (
    <>
      <h2>范围审校</h2>
      <p>本地检查时间、物品归属、知情记录、伏笔与证据。仅覆盖已有记录，不能证明全文无误。审校不会自动结卷。</p>
      {issues
        .filter((i) => !rows.some((c) => c.id === i.chapter))
        .map((x, i) => (
          <p key={i} className={s.warn}>
            范围外或失效锚点 · {x.label}
          </p>
        ))}
      <div className={s.row}>
        <button disabled={busy || !rows.length} onClick={() => work()}>
          核对审稿范围与用量
        </button>
        {busy ? (
          <button onClick={halt}>停止批次</button>
        ) : (
          !!pending.length && (
            <button className={s.primary} onClick={() => work(true)}>
              确认逐章审稿 · {pending.length} 次
            </button>
          )
        )}
      </div>
      <p>
        完整检查 {checked} / {rows.length} 章 · 跳过{" "}
        {rows.filter((c) => skip.includes(c.id) || checks[c.id]?.status === "跳过").length} 章 ·
        其余需核对。重新核对后只发送未完成章。
      </p>
      {error && <p role="alert">{error}</p>}
      {rows.map((c) => {
        const check = checks[c.id],
          info = check?.preview;
        return (
          <article key={c.id} className={s.reviewRow}>
            <div className={s.row}>
              <label>
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={!skip.includes(c.id)}
                  onChange={() => omit(skip.includes(c.id) ? skip.filter((x) => x !== c.id) : [...skip, c.id])}
                />
                {c.number} · {c.title}
              </label>
              <strong>{skip.includes(c.id) ? "跳过" : (check?.status ?? "待检查")}</strong>
              <Link to={"/projects/" + p + "/workbench?chapterId=" + c.id}>核对原文</Link>
            </div>
            {issues
              .filter((x) => x.chapter === c.id)
              .map((x, i) => (
                <p key={i} className={s.warn}>
                  {x.label} {x.quote}
                  {x.exception && " · 作者例外 " + x.exception}
                </p>
              ))}
            <small>
              {check?.note}{" "}
              {info &&
                info.model +
                  " · " +
                  info.count +
                  " 段 · 预计输入 " +
                  info.input +
                  " Token · 输出上限 " +
                  info.output}
            </small>
            {check?.result && (
              <details>
                <summary>报告与证据 · 覆盖 {check.result.covered} 段</summary>
                {check.result.findings.map((f) => (
                  <p key={f.id}>
                    {f.verdict} · {f.text} {f.reason}
                    {f.quote && " 原句「" + f.quote + "」"}
                  </p>
                ))}
              </details>
            )}
          </article>
        );
      })}
    </>
  );
}
export default function DeliveryPage() {
  const p = useParams().projectId!;
  const { data: d, act, busy, error, message, reload } = useStudio(p, () => studio("getDelivery", p));
  const [v, choose] = useState(""),
    [tab, show] = useState("范围审校");
  const rows = d?.rows.filter((c) => !v || c.volumeId === v) ?? [];
  return (
    <Frame
      p={p}
      title="导入与交付"
      tabs={
        <>
          <Link to="/import" state={{ fromProject: p }}>
            导入核对
          </Link>
          {["范围审校", "阅读稿", "版本与回收站", "资料反推"].map((t) => (
            <button key={t} aria-pressed={tab === t} onClick={() => show(t)}>
              {t}
            </button>
          ))}
          <Link to="/projects#storage-panel">书库备份</Link>
        </>
      }
    >
      <div className={s.heading}>
        <div>
          <h2>审校与交付</h2>
          <small>
            本次范围内共 {rows.length} 章 · <Link to={"/projects/" + p + "/chapters"}>章节列表</Link>
          </small>
        </div>
        <div className={s.row}>
          {["范围审校", "阅读稿"].includes(tab) && (
            <select aria-label="卷范围" value={v} onChange={(e) => choose(e.target.value)}>
              <option value="">全部非归档卷</option>
              {d?.volumes.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.title}
                </option>
              ))}
            </select>
          )}
          <button disabled={busy} onClick={reload}>
            刷新
          </button>
        </div>
      </div>
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      {d && (
        <section className={s.card}>
          {tab === "范围审校" ? (
            <Batch key={v + d.stamp} rows={rows} issues={d.issues} p={p} />
          ) : tab === "资料反推" ? (
            <Reverse p={p} />
          ) : tab === "阅读稿" ? (
            <Reading d={d} rows={rows} />
          ) : (
            <>
              <h2>章节回收站 · {d.deleted.length}</h2>
              <small>
                恢复后需复核章序与记忆。旧记忆保持归档，失效候选不会重新生效。卷已删除或原编号被占用时可以恢复正文副本。
              </small>
              {d.deleted.map((x) => (
                <article key={x.key}>
                  <h3>{x.title}</h3>
                  <small>
                    {new Date(x.time).toLocaleString()} · {x.versions} 个版本 {x.plan && " · 含计划"}{" "}
                    {x.draft && " · 含编辑副本"}
                  </small>
                  <details>
                    <summary>查看正文</summary>
                    <pre>{x.content}</pre>
                  </details>
                  <div className={s.row}>
                    <button
                      disabled={busy}
                      onClick={() => act(() => studio("restoreDeleted", p, x.key), "已恢复原章，请复核")}
                    >
                      恢复原章
                    </button>
                    <button
                      disabled={busy}
                      onClick={() =>
                        act(() => studio("restoreDeleted", p, x.key, true), "已另建副本，回收记录保留")
                      }
                    >
                      恢复正文副本
                    </button>
                    <button
                      disabled={busy}
                      className={s.danger}
                      onClick={() => {
                        const typed = prompt(
                          "将永久清除回收站中的正文、版本、章节组、编辑副本、计划和场景。归档记忆、历史生成记录和备份另行管理。请输入章名「" +
                            x.title +
                            "」确认。",
                        );
                        if (typed !== null)
                          void act(() => studio("purgeDeleted", p, x.key, typed), "已清除该回收记录");
                      }}
                    >
                      彻底删除
                    </button>
                  </div>
                </article>
              ))}
              <h2>历史版本</h2>
              <p>恢复为新的草稿章，原章保持不变。原卷已关闭时，副本暂不分卷。</p>
              {d.rows
                .filter((c) => c.versions.length)
                .map((c) => (
                  <details key={c.id}>
                    <summary>
                      {c.title} · {c.versions.length} 版
                    </summary>
                    {c.versions.map((x) => (
                      <article key={x.id}>
                        {new Date(x.createdAt).toLocaleString()} · {x.title}
                        <pre>{x.content}</pre>
                        <button
                          disabled={busy}
                          onClick={() => act(() => studio("copyVersion", p, c.id, x.id), "已创建旧版副本")}
                        >
                          恢复旧版副本
                        </button>
                      </article>
                    ))}
                  </details>
                ))}
              <Link to="/projects#storage-panel">从书库快照恢复副本</Link>
            </>
          )}
        </section>
      )}
    </Frame>
  );
}

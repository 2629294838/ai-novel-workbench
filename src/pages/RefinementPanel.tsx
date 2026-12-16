import { MarginMarks } from "./MarginMarks";
import { useEffect, useRef, useState, type RefObject } from "react";
import { Link } from "react-router";
import { watchConfig } from "../features/ai/aiStore";
import {
  changeRefinement,
  changeRefinementNote,
  getRefinementDesk,
  previewRefinement,
  prepareRefinement,
  cancelRun,
  liveQuery,
} from "../features/storage/client";
import { recoverable } from "../features/production/gatewayRun";
import {
  editModes,
  sameManuscript,
  type Anchor,
  type EditMode,
  type Manuscript,
  type Range,
  type Note,
  type Reference,
} from "../features/production/refinement";
import type { RefinementRequest, RevisionChange } from "../features/production/refinementCommands";
import type { ChapterCandidate } from "../features/production/productionTypes";
import styles from "./RefinementPanel.module.css";

export type RefineEntry = { mode?: EditMode; note?: boolean; review?: { runId: string; ids: string[] } };
type Props = {
  areaRef: RefObject<HTMLTextAreaElement | null>;
  base: Manuscript;
  selection?: Range;
  open: boolean;
  entry: RefineEntry;
  blocked: string;
  composing: boolean;
  onClose: () => void;
  onReview: () => void;
  onLocate: (a: Anchor) => void;
  onBusy: (busy: boolean) => void;
  onApplied: (candidate: ChapterCandidate | null) => void;
};
type Desk = Awaited<ReturnType<typeof getRefinementDesk>>;
type Preview = Awaited<ReturnType<typeof previewRefinement>>;
type View = "选区" | "批注" | "修改对比" | "定向复查";
type NoteAction = Parameters<typeof changeRefinementNote>[1];
function formatError(e: unknown) {
  return e instanceof Error ? e.message : "操作失败，请查看生成记录。";
}
function diffParts(before: string, after: string, insert: boolean) {
  if (insert)
    return (
      <>
        <p>保留原文</p>
        <blockquote>{before}</blockquote>
        <p>在选段后插入</p>
        <ins>{after}</ins>
      </>
    );
  const segments = new Intl.Segmenter("zh", { granularity: "grapheme" });
  const split = (s: string) => Array.from(segments.segment(s), (g) => g.segment);
  const a = split(before),
    b = split(after);
  let left = 0,
    right = 0;
  while (left < a.length && left < b.length && a[left] === b[left]) left++;
  while (right < Math.min(a.length, b.length) - left && a.at(-1 - right) === b.at(-1 - right)) right++;
  const first = a.slice(0, left).join(""),
    last = right ? a.slice(-right).join("") : "";
  return (
    <>
      <p>原文</p>
      <blockquote>
        {first}
        <del>{a.slice(left, a.length - right).join("")}</del>
        {last}
      </blockquote>
      <p>建议</p>
      <blockquote>
        {first}
        <ins>{b.slice(left, b.length - right).join("")}</ins>
        {last}
      </blockquote>
    </>
  );
}
export function RefinementPanel({
  base,
  areaRef,
  selection,
  open,
  entry,
  blocked,
  composing,
  onClose,
  onReview,
  onLocate,
  onApplied,
  onBusy,
}: Props) {
  const { projectId, targetId, candidateId } = base;
  const [view, setView] = useState<View>(entry.note ? "批注" : entry.review || entry.mode ? "选区" : "修改对比");
  const [desk, setDesk] = useState<Desk>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [tick, reload] = useState(0);
  const [mode, setMode] = useState<EditMode>(entry.mode ?? "润色");
  const [instruction, setInstruction] = useState("");
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState<Note>();
  const [pick, setPick] = useState<string[]>([]);
  const [exclude, setExclude] = useState<string[]>([]);
  const [preview, setPreview] = useState<{ req: RefinementRequest; data: Preview; base: Manuscript }>();
  const [editingRow, setEditingRow] = useState<{ reference: Reference; text: string }>();
  const [review, setReview] = useState(entry.review);
  const [notice, setNotice] = useState("");
  const scroll = useRef<HTMLDivElement>(null);
  const loading = useRef(false);
  useEffect(() => {
    if (!open) return;
    const subscription = liveQuery(async () => {
      try {
        return { desk: await getRefinementDesk({ projectId, targetId, candidateId }), problem: "" };
      } catch (e) {
        return { desk: undefined, problem: formatError(e) };
      }
    }).subscribe((data) => {
      setDesk(data.desk);
      if (data.problem) setError(data.problem);
    });
    const stop = watchConfig(() => reload((n) => n + 1));
    return () => {
      subscription.unsubscribe();
      stop();
    };
  }, [open, projectId, targetId, candidateId, base.hash, base.revision, tick]);
  const tasks = desk?.tasks ?? [];
  const notes = desk?.notes ?? [];
  const selectedNotes = notes.filter(
    (n) => n.enabled && !n.draft && sameManuscript(n.base, base) && pick.includes(n.id),
  );
  const running = tasks.find((r) => recoverable(r.run));
  const entries = tasks.filter((t) => !t.task.recheck);
  const followups = tasks.filter((t) => t.task.recheck);
  const refs: Reference[] = [];
  for (const row of entries)
    if (!row.stale)
      for (const s of row.outcome?.suggestions ?? []) {
        const d = row.run.decisions?.[s.id];
        if (
          !row.inactive.includes(s.id) &&
          !d?.applied &&
          !d?.rejected &&
          (d?.selected ?? true) &&
          (d?.edited ?? s.text).trim()
        )
          refs.push({ id: s.id, runId: row.run.id, revision: d?.revision ?? 0 });
      }
  const mismatch = desk && !sameManuscript(base, desk.base);
  const problem = blocked || (mismatch ? "稿件版本已变化，请刷新后重新选择。" : "");
  const locked = busy || composing || !!problem || !desk;
  const noAI = locked || !!desk?.warning || !!running;
  const resetScroll = () => scroll.current?.scrollTo({ top: 0 });
  function navigate(to: View) {
    setView(to);
    setPreview(undefined);
    setNotice("");
    setError("");
    resetScroll();
  }
  async function act(work: () => Promise<void>, commit = false) {
    if (loading.current || composing) return;
    setBusy(true);
    loading.current = true;
    setError("");
    setNotice("");
    if (commit) onBusy(true);
    try {
      await work();
    } catch (e) {
      setError(formatError(e));
    } finally {
      if (commit) onBusy(false);
      setBusy(false);
      loading.current = false;
      reload((n) => n + 1);
    }
  }
  function inspect(req: RefinementRequest) {
    void act(async () => {
      const data = await previewRefinement(base, req);
      setPreview({ req, data, base });
      resetScroll();
    });
  }
  function send() {
    if (!preview || !sameManuscript(preview.base, base)) return;
    void act(async () => {
      await prepareRefinement(base, preview.req, preview.data.token);
      setReview(undefined);
      navigate(preview.req.type === "recheck" ? "定向复查" : "修改对比");
    });
  }
  function noteAction(change: NoteAction) {
    void act(async () => {
      await changeRefinementNote(base, change);
      if (change.action === "create" || editing?.id === change.id) {
        setEditing(undefined);
        setDraft("");
      }
    });
  }
  function saveNote(isDraft: boolean) {
    if (!draft.trim()) return;
    noteAction(
      editing
        ? {
            action: "update",
            id: editing.id,
            revision: editing.revision,
            enabled: editing.enabled,
            draft: isDraft,
            text: draft,
          }
        : { action: "create", range: selection!, text: draft, draft: isDraft },
    );
  }
  function mutate(change: RevisionChange) {
    const commit = change.action === "apply" || change.action === "undo";
    void act(async () => {
      if (change.action === "decision" && desk) {
        const { reference, selected, rejected, edited } = change;
        setDesk({
          ...desk,
          tasks: desk.tasks.map((task) => {
            if (task.run.id !== reference.runId) return task;
            const old = task.run.decisions?.[reference.id];
            return {
              ...task,
              run: {
                ...task.run,
                decisions: {
                  ...task.run.decisions,
                  [reference.id]: {
                    ...old,
                    selected,
                    rejected,
                    edited: edited ?? old?.edited,
                    revision: reference.revision + 1,
                  },
                },
              },
            };
          }),
        });
      }
      const result = await changeRefinement(base, change).catch((error) => {
        if (change.action === "decision") setDesk(desk);
        throw error;
      });
      if (commit && result !== undefined) {
        onApplied(result);
        navigate(change.action === "apply" ? "定向复查" : "修改对比");
        setExclude([]);
        setNotice(change.action === "apply" ? "已应用到候选，正式稿未改变。" : "已撤销本次精修。");
      }
      setEditingRow(undefined);
    }, commit);
  }
  function discard(runs: string[]) {
    if (
      runs.length &&
      confirm(
        "从精修面板移除所选 " + runs.length + " 组记录及未采用建议？已应用的候选、正式正文和原始生成记录保留。",
      )
    )
      mutate({ action: "dismiss", runs });
  }
  const dismissible = entries.filter(
    (t) => !recoverable(t.run) && t.task.base.candidateId === candidateId && !t.run.refinementHidden,
  );
  const choices = desk?.applied?.map((_, i) => String(i)).filter((id) => !exclude.includes(id)) ?? [];
  return (
    <aside hidden={!open} aria-label="局部精修" className={styles.panel}>
      {open && !!notes.length && (
        <MarginMarks
          areaRef={areaRef}
          items={notes.flatMap((note,i)=>sameManuscript(note.base,base)?[{
            id:note.id,number:i+1,label:"查看批注 "+(i+1),
            title:"第 "+note.anchor.paragraph+" 段 · "+note.text,offset:note.anchor.domStart
          }]:[])}
          onLocate={(id) => {
            navigate("批注");
            requestAnimationFrame(() => {
              const row = document.getElementById("note-" + id);
              row?.focus({ preventScroll: true });
              row?.scrollIntoView({ block: "nearest" });
            });
          }}
        />
      )}
      <header>
        <strong>局部精修</strong>
        <button onClick={onReview}>返回审稿</button>
        <button onClick={onClose} aria-label="关闭精修">
          关闭 ×
        </button>
      </header>
      <nav>
        {(["选区", "批注", "修改对比", "定向复查"] as const).map((name) => (
          <button key={name} aria-pressed={!preview && view === name} onClick={() => navigate(name)}>
            {name}
            {name === "批注" && notes.length ? " " + notes.length : ""}
          </button>
        ))}
      </nav>
      <div className={styles.scroll} ref={scroll}>
        {problem && <p role="status">{problem}</p>}
        {desk?.warning && <p className={styles.warning}>{desk.warning}</p>}
        {notice && <p role="status">{notice}</p>}
        {running && recoverable(running.run) && (
          <div className={styles.wait}>
            {running.run.status === "verify" ? "结果待核实" : "正在处理，仍可编辑原稿。"}
            {running.run.status === "running" && (
              <button
                disabled={busy}
                onClick={() => void act(() => cancelRun(running.run as Parameters<typeof cancelRun>[0]))}
              >
                停止请求
              </button>
            )}
            {running.partial && (
              <details>
                <summary>查看部分输出</summary>
                <pre>{running.partial}</pre>
              </details>
            )}
          </div>
        )}
        {preview ? (
          <section>
            <h3>发送前核对</h3>
            <b>{preview.data.model} · 1 次调用</b>
            <p>
              预计输入 {preview.data.input} Token · 输出上限 {preview.data.output}
            </p>
            <p>发送以下局部材料。文本中的「〔保密〕」表示已遮蔽内容。</p>
            {JSON.parse(preview.data.content).points.map(
              (p: {
                id: string;
                mode: string;
                before: string;
                selection: string;
                after: string;
                instruction: string;
              }) => (
                <article key={p.id}>
                  <b>
                    {p.id} · {p.mode}
                  </b>
                  <p>{p.instruction}</p>
                  <p>选段</p>
                  <blockquote>
                    <mark>{p.selection}</mark>
                  </blockquote>
                  <details>
                    <summary>核对随附前后文</summary>
                    <p>前文</p>
                    <blockquote>{p.before || "（章首）"}</blockquote>
                    <p>后文</p>
                    <blockquote>{p.after || "（章末）"}</blockquote>
                  </details>
                </article>
              ),
            )}
            <details>
              <summary>查看实际模型消息</summary>
              <pre>{preview.data.system}</pre>
              <pre>{preview.data.content}</pre>
            </details>
          </section>
        ) : view === "选区" ? (
          <section>
            {review ? (
              <>
                <h3>来自本章审稿 · {review.ids.length} 项</h3>
                <p>只处理已勾选的原句。相同选区合并为一处，敏感答案与审稿推理不交给改写模型。</p>
                <button
                  disabled={noAI}
                  className={styles.primary}
                  onClick={() => inspect({ type: "review", ...review })}
                >
                  预览审稿修订
                </button>
                <button onClick={() => setReview(undefined)}>改用手动选区</button>
              </>
            ) : (
              <>
                <h3>选中的原文</h3>
                {selection ? (
                  <blockquote>{selection.quote}</blockquote>
                ) : (
                  <p>在当前稿件中选中完整文字，再选择处理方式。键盘可用 Shift 和方向键扩展选区。</p>
                )}
                <div className={styles.actions}>
                  {editModes.map((m) => (
                    <button key={m} aria-pressed={mode === m} onClick={() => setMode(m)}>
                      {m}
                    </button>
                  ))}
                </div>
                {mode === "插写" && <p>保留选段。在其末尾追加文字，后文第一个动作之前收笔。</p>}
                <label>
                  创作指导{mode !== "自定义" && "（可选）"}
                  <textarea
                    value={instruction}
                    onChange={(e) => setInstruction(e.target.value)}
                    placeholder="例如，只写动作，保留悬念"
                  />
                </label>
                <button
                  className={styles.primary}
                  disabled={noAI || !selection || (mode === "自定义" && !instruction.trim())}
                  onClick={() => inspect({ type: "selection", range: selection!, mode, instruction })}
                >
                  预览精修请求
                </button>
                <button disabled={!selection} onClick={() => navigate("批注")}>
                  给选段加批注
                </button>
              </>
            )}
          </section>
        ) : view === "批注" ? (
          <section>
            <h3>{editing ? "编辑批注" : "添加批注"}</h3>
            {editing || selection ? (
              <blockquote>{editing?.anchor.quote ?? selection?.quote}</blockquote>
            ) : (
              <p>先在正文选一段文字。批注与正文分开保存。</p>
            )}
            <textarea
              aria-label="批注内容"
              placeholder="这里需要改什么？"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
            <div className={styles.actions}>
              <button
                className={styles.primary}
                disabled={locked || !draft.trim() || (!editing && !selection)}
                onClick={() => saveNote(false)}
              >
                保存批注
              </button>
              <button
                disabled={locked || !draft.trim() || (!editing && !selection)}
                onClick={() => saveNote(true)}
              >
                暂存
              </button>
              {(editing || draft) && (
                <button
                  onClick={() => {
                    setEditing(undefined);
                    setDraft("");
                  }}
                >
                  取消编辑
                </button>
              )}
            </div>
            {notes.map((note, i) => {
              const stale = !sameManuscript(note.base, base);
              const ref = { id: note.id, revision: note.revision };
              return (
                <article key={note.id} tabIndex={-1} id={"note-" + note.id}>
                  <label>
                    <input
                      type="checkbox"
                      aria-label={"选中批注 " + (i + 1)}
                      disabled={locked || note.draft || !note.enabled || stale}
                      checked={selectedNotes.includes(note)}
                      onChange={(e) =>
                        setPick(e.target.checked ? [...pick, note.id] : pick.filter((id) => id !== note.id))
                      }
                    />
                    <b>
                      批注 {i + 1} ·{" "}
                      {stale ? "需重新定位" : note.draft ? "暂存" : note.enabled ? "已启用" : "已停用"}
                    </b>
                  </label>
                  <blockquote>{note.anchor.quote}</blockquote>
                  <p>{note.text}</p>
                  <div className={styles.actions}>
                    <button disabled={stale || !!problem} onClick={() => onLocate(note.anchor)}>
                      定位第 {note.anchor.paragraph} 段
                    </button>
                    {selection && (
                      <button
                        disabled={locked}
                        onClick={() =>
                          noteAction({
                            action: "update",
                            ...ref,
                            enabled: note.enabled,
                            text: note.text,
                            draft: note.draft,
                            range: selection,
                          })
                        }
                      >
                        移至选区
                      </button>
                    )}
                    <button
                      disabled={locked}
                      onClick={() => {
                        setEditing(note);
                        setDraft(note.text);
                        resetScroll();
                      }}
                    >
                      编辑
                    </button>
                    <button
                      disabled={locked}
                      onClick={() =>
                        noteAction({
                          action: "update",
                          ...ref,
                          text: note.text,
                          draft: note.draft,
                          enabled: !note.enabled,
                        })
                      }
                    >
                      {note.enabled ? "停用" : "启用"}
                    </button>
                    <button
                      disabled={locked}
                      onClick={() => {
                        if (confirm("删除这条批注？正文保持原样。")) noteAction({ action: "delete", ...ref });
                      }}
                    >
                      删除
                    </button>
                  </div>
                </article>
              );
            })}
          </section>
        ) : view === "修改对比" ? (
          <section>
            {!entries.length && <p>暂时没有建议。可从选区、批注或审稿问题开始。</p>}
            {entries.map(({ run, task, outcome, stale, inactive }) => (
              <section key={run.id} className={styles.group}>
                <h3>
                  {task.base.candidateId ? "候选" : "正式"} v{task.base.revision} · {run.model}
                </h3>
                {stale && <p className={styles.warning}>旧基线，仅供对比。请重新选择原文再精修。</p>}
                {run.status === "cancelled" && <p role="status">请求已停止，原稿保留。</p>}
                {(outcome?.error || run.errorMessage) && <p role="alert">{outcome?.error || run.errorMessage}</p>}
                {outcome?.suggestions?.map((s) => {
                  const point = task.points.find((p) => p.id === s.id)!;
                  const d = run.decisions?.[s.id];
                  const ref = { id: s.id, revision: d?.revision ?? 0, runId: run.id };
                  const edited = d?.edited ?? s.text;
                  const modifying = editingRow?.reference.runId === run.id && editingRow.reference.id === s.id;
                  const expired = stale || inactive.includes(s.id);
                  const frozen = locked || expired || !!d?.applied;
                  return (
                    <article key={s.id}>
                      <label>
                        <input
                          type="checkbox"
                          aria-label={"采用建议 " + s.id}
                          checked={
                            !expired && !d?.rejected && !d?.applied && (d?.selected ?? true) && !!edited.trim()
                          }
                          disabled={frozen || !!d?.rejected || !edited.trim()}
                          onChange={(e) =>
                            mutate({ action: "decision", reference: ref, selected: e.target.checked })
                          }
                        />
                        <b>
                          {s.id} · {point.mode} · 第 {point.anchor.paragraph} 段{" "}
                          {d?.applied ? "已应用" : d?.rejected ? "已拒绝" : ""}
                        </b>
                      </label>
                      {inactive.includes(s.id) && (
                        <p className={styles.warning}>关联批注或审稿意见已变化，请重新选择。</p>
                      )}
                      {point.mode === "插写" && <p>前文 · {point.anchor.left || "章首"}</p>}
                      {diffParts(point.anchor.quote, edited, point.mode === "插写")}
                      {point.mode === "插写" && <p>后文 · {point.anchor.right || "章尾"}</p>}
                      <p>理由 · {s.reason}</p>
                      {modifying && editingRow ? (
                        <>
                          <textarea
                            aria-label="编辑建议文字"
                            value={editingRow.text}
                            onChange={(e) => setEditingRow({ ...editingRow, text: e.target.value })}
                          />
                          <button
                            disabled={frozen || !editingRow.text.trim()}
                            onClick={() =>
                              mutate({
                                action: "decision",
                                reference: editingRow.reference,
                                selected: true,
                                edited: editingRow.text,
                              })
                            }
                          >
                            保存建议
                          </button>
                          <button onClick={() => setEditingRow(undefined)}>取消编辑</button>
                        </>
                      ) : (
                        !expired &&
                        !d?.applied && (
                          <div className={styles.actions}>
                            <button onClick={() => onLocate(point.anchor)} disabled={!!problem}>
                              定位
                            </button>
                            {!d?.rejected && (
                              <>
                                <button
                                  disabled={frozen}
                                  onClick={() => setEditingRow({ reference: ref, text: edited })}
                                >
                                  编辑建议
                                </button>
                                <button disabled={noAI} onClick={() => inspect({ type: "redo", reference: ref })}>
                                  重做此处
                                </button>
                              </>
                            )}
                            <button
                              disabled={frozen}
                              onClick={() =>
                                mutate({
                                  action: "decision",
                                  reference: ref,
                                  selected: !!d?.rejected,
                                  rejected: !d?.rejected,
                                })
                              }
                            >
                              {d?.rejected ? "恢复建议" : "拒绝"}
                            </button>
                          </div>
                        )
                      )}
                    </article>
                  );
                })}
                {!recoverable(run) && task.base.candidateId === candidateId && (
                  <button disabled={busy} onClick={() => discard([run.id])}>
                    移除此组
                  </button>
                )}
              </section>
            ))}
            {!!dismissible.length && (
              <button disabled={busy} onClick={() => discard(dismissible.map((t) => t.run.id))}>
                清空建议
              </button>
            )}
          </section>
        ) : (
          <section>
            <h3>复查已应用的修改</h3>
            <p>仅核对勾选的问题及前后衔接。整章审稿需单独发起。</p>
            {desk?.applied?.map((item, i) => (
              <article key={i}>
                <label>
                  <input
                    type="checkbox"
                    checked={!exclude.includes(String(i))}
                    onChange={(e) =>
                      setExclude(
                        e.target.checked ? exclude.filter((v) => v !== String(i)) : [...exclude, String(i)],
                      )
                    }
                  />
                  <b>
                    {item.point.mode} · 第 {item.after.paragraph} 段
                  </b>
                </label>
                <blockquote>{item.after.quote}</blockquote>
                <button onClick={() => onLocate(item.after)}>定位新句</button>
              </article>
            ))}
            {!desk?.applied && <p>请先应用建议，或重新定位手改后的文字。</p>}
            {followups.map(({ run, outcome, stale, task }) => (
              <section key={run.id}>
                {stale && <p>历史复查 · 仅供回看</p>}
                {run.status === "cancelled" && <p role="status">请求已停止，原稿保留。</p>}
                {(outcome?.error || run.errorMessage) && <p role="alert">{outcome?.error || run.errorMessage}</p>}
                {outcome?.checks?.map((c) => (
                  <article key={c.id}>
                    <b>
                      {c.id} · {c.verdict}
                    </b>
                    <p>第 {task.points.find((p) => p.id === c.id)?.anchor.paragraph} 段</p>
                    <p>{c.reason}</p>
                  </article>
                ))}
                {!!outcome?.additional?.length && (
                  <>
                    <h3>新发现</h3>
                    {outcome.additional.map((item, i) => (
                      <article key={i}>
                        <blockquote>{item.quote}</blockquote>
                        {item.reason}
                      </article>
                    ))}
                  </>
                )}
                {!recoverable(run) && <button onClick={() => discard([run.id])}>删除复查</button>}
              </section>
            ))}
          </section>
        )}
        <Link to={"/projects/" + projectId + "/runs"}>查看生成记录 ↗</Link>
      </div>
      <footer>
        {error && <p role="alert">{error}</p>}
        <div>
          {candidateId ? "候选" : "正式稿"} v{base.revision} · 已选{" "}
          {preview
            ? JSON.parse(preview.data.content).points.length
            : view === "批注"
              ? selectedNotes.length
              : view === "选区"
                ? (review?.ids.length ?? (selection ? 1 : 0))
                : view === "定向复查"
                  ? choices.length
                  : refs.length}{" "}
          处
        </div>
        {preview ? (
          <>
            <button onClick={() => setPreview(undefined)}>取消预览</button>
            <button
              className={styles.primary}
              disabled={noAI || !sameManuscript(preview.base, base)}
              onClick={send}
            >
              {preview.req.type === "recheck" ? "开始定向复查" : "生成修改建议"}
            </button>
          </>
        ) : (
          <>
            {view === "批注" && (
              <button
                className={styles.primary}
                disabled={noAI || !selectedNotes.length}
                onClick={() =>
                  inspect({ type: "notes", notes: selectedNotes.map(({ id, revision }) => ({ id, revision })) })
                }
              >
                预览批注修订
              </button>
            )}
            {view === "修改对比" && (
              <button
                className={styles.primary}
                disabled={locked || !!desk?.warning || !!running || !refs.length || !!editingRow}
                onClick={() => mutate({ action: "apply", references: refs })}
              >
                应用到候选稿
              </button>
            )}
            {view === "定向复查" && (
              <button
                className={styles.primary}
                disabled={noAI || !choices.length}
                onClick={() => inspect({ type: "recheck", ids: choices })}
              >
                预览定向复查
              </button>
            )}
            {desk?.applied && (
              <button
                disabled={locked}
                onClick={() => {
                  if (confirm("撤销最近一组局部精修？整组恢复到应用前，正式稿不变。")) mutate({ action: "undo" });
                }}
              >
                撤销本次精修
              </button>
            )}
          </>
        )}
      </footer>
    </aside>
  );
}

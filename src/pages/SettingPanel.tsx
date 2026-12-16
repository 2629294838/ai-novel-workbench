import { sourceOffset } from "../domain/chineseText";
import { useEffect, useRef, useState } from "react";
import {
  getSettings,
  changeSettings,
  legacyTest,
  listDocumentsByProject,
  listChaptersByProject,
  listVolumes,
} from "../features/storage/client";
import {
  defaultPurpose,
  sourceText,
  supportsSetting,
  volumeFields,
  type Field,
  type Selection,
  type Rule,
  type SettingOperation,
} from "../features/memory/settings";
import { DOCUMENT_TYPE_LABELS } from "../features/documents/documentTypes";
import styles from "./SettingPanel.module.css";

type Source = { key: string; label: string; text: string; owner?: string; draft?: boolean; item: Selection };
type Props = { project: string; volume?: string; documentId?: string; label?: string; onChange?: () => void };
type Edit = Selection & { id?: string; version?: number };
const fields = Object.keys(volumeFields) as Field[];
const index = (s: Selection) => s.sourceId + "/" + (s.field ?? "");
async function load(project: string) {
  const [state, volumes, docs, chapters] = await Promise.all([
    getSettings(project),
    listVolumes(project),
    listDocumentsByProject(project),
    listChaptersByProject(project),
  ]);
  const available = volumes.filter((v) => v.status !== "archived");
  const name = (id?: string) => (id ? (volumes.find((v) => v.id === id)?.title ?? "卷已移除") : "全书");
  const sources: Source[] = [];
  for (const d of docs)
    if (
      supportsSetting(d.type) &&
      !d.stale &&
      d.status !== "archived" &&
      d.content.trim() &&
      (!d.volumeId || available.some((v) => v.id === d.volumeId))
    ) {
      const item: Selection = {
        kind: "document",
        sourceId: d.id,
        revision: d.revision,
        purpose: defaultPurpose(d.type),
        useLabels: true,
      };
      sources.push({
        key: index(item),
        owner: d.volumeId,
        label: name(d.volumeId) + " · " + DOCUMENT_TYPE_LABELS[d.type] + " · " + d.title,
        draft: d.status === "draft",
        text: d.content,
        item,
      });
    }
  for (const v of available)
    for (const field of fields) {
      const text = sourceText(v, field);
      if (!text.trim()) continue;
      const item: Selection = { kind: "volume", sourceId: v.id, revision: v.revision, purpose: "fixed", field };
      sources.push({ key: index(item), owner: v.id, label: v.title + " · " + volumeFields[field], text, item });
    }
  const targets = chapters.map((c) => ({
    chapterId: c.id,
    volumeId: c.volumeId,
    title: "第 " + c.volumeNumber + " 章 · " + c.title,
  }));
  const all = [
    ...targets,
    ...state.plans
      .filter((q) => !targets.some((c) => c.chapterId === q.chapterId))
      .map((q) => ({ ...q, title: "计划 · " + q.title })),
  ];
  return { ...state, sources, volumes: available, targets, all, name };
}
type Data = Awaited<ReturnType<typeof load>>;
export function SettingPanel(props: Props) {
  const [open, setOpen] = useState(false);
  if (legacyTest) return null;
  return (
    <>
      <button type="button" className={styles.launch} aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {props.label ?? "正文引用"}
      </button>
      {open && <Manager {...props} close={() => setOpen(false)} />}
    </>
  );
}
function Manager({ project, volume, documentId, close, onChange }: Props & { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const changed = useRef(false);
  const dismiss = () => {
    close();
    if (changed.current) onChange?.();
  };
  const [data, setData] = useState<Data>(),
    [edit, setEdit] = useState<Edit>(),
    [batch, setBatch] = useState<Selection[]>([]);
  const [notice, setNotice] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [query, setQuery] = useState("");
  const [tab, setTab] = useState<"manage" | "batch">(volume ? "batch" : "manage");
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    let live = true;
    load(project)
      .then((d) => {
        if (!live) return;
        setData(d);
        if (documentId) {
          const prior = d.rules.find((r) => r.sourceId === documentId),
            s = d.sources.find((s) => s.item.sourceId === documentId);
          if (s) setEdit(prior ? { ...prior, revision: s.item.revision } : s.item);
        }
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
      el.close();
    };
  }, [project, documentId]);
  async function apply(op: SettingOperation) {
    if (busy) return;
    setError("");
    setNotice("");
    setBusy(true);
    try {
      await changeSettings(project, op, true);
      changed.current = true;
      setData(await load(project));
      setBatch([]);
      setEdit(undefined);
      setTab("manage");
      setQuery("");
      setNotice(
        op.action === "clear"
          ? "索引已清除，引用已暂停。恢复时将自动重建。"
          : op.action === "rebuild"
            ? "已重建设定索引"
            : "已更新，请重新生成章节上下文。",
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存失败，请重试");
    } finally {
      setBusy(false);
    }
  }
  const source = (r: Selection) => data?.sources.find((s) => s.key === index(r));
  function revise(r: Rule) {
    const s = source(r);
    if (!s) return;
    setEdit({ ...r, revision: s.item.revision });
    setError("");
    setNotice("");
  }
  const label = (r: Rule) => source(r)?.label ?? "来源不可用";
  const managed = data?.rules.filter((r) => !volume || r.ownerVolume === volume || r.scopeVolume === volume);
  const filtered = data?.sources.filter(
    (s) =>
      (!volume || s.owner === volume) && !data.rules.some((r) => index(r) === s.key) && s.label.includes(query),
  );
  const change = (mode: typeof tab) => {
    setTab(mode);
    setQuery("");
    setError("");
    setNotice("");
  };
  return (
    <dialog
      className={styles.dialog}
      ref={dialog}
      aria-label="正文引用"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) dismiss();
      }}
    >
      <header>
        <div>
          <small>
            《{data?.title ?? "…"}》{volume && data && " · " + data.name(volume)}
          </small>
          <h2>{edit ? "核对引用范围" : volume ? "本卷写作约束" : "正文引用"}</h2>
        </div>
        <button disabled={busy} onClick={dismiss}>
          关闭
        </button>
      </header>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {!data && !error && <p>正在读取本书设定…</p>}
      {data && (
        <div key={edit?.id ?? edit?.sourceId ?? tab} className={styles.body} inert={busy}>
          {edit && source(edit) ? (
            <Editor
              key={edit.id ?? index(edit)}
              initial={edit}
              source={source(edit)!}
              data={data}
              save={(item) => apply({ action: "save", items: [item] })}
              cancel={() => {
                setEdit(undefined);
                setError("");
              }}
            />
          ) : (
            <>
              <div className={styles.row}>
                <button aria-pressed={tab === "manage"} onClick={() => change("manage")}>
                  已设引用 · {managed?.length}
                </button>
                <button aria-pressed={tab === "batch"} onClick={() => change("batch")}>
                  批量确认
                </button>
                <span>
                  {data.enabled ? "自动引用中" : data.indexed ? "本书已暂停" : "索引已清除"} · {data.chunks} 个片段
                </span>
              </div>
              <p>
                {volume
                  ? "卷目标与卷纲可分别选用。后续剧情请单独指定章节，或留在作者资料中。"
                  : "开书即可使用。只把选中的设定交给正文模型，未授权的资料保留在作者区。"}{" "}
                {tab === "batch" &&
                  "勾选将确认整篇内容和草稿状态。含秘密的资料请点“分段设置”。整篇默认用标题和标签在本机匹配。"}
              </p>
              <input
                aria-label="筛选引用"
                placeholder="按资料名或卷名筛选"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              {tab === "batch" ? (
                <>
                  {!filtered?.length && (
                    <p>没有待选资料。请先保存非空的设定或卷目标，已有许可可在“已设引用”中修改或另加一段。</p>
                  )}
                  {filtered?.map((s) => {
                    const selected = batch.find((b) => index(b) === s.key);
                    return (
                      <article key={s.key}>
                        <label className={styles.row}>
                          <input
                            type="checkbox"
                            checked={!!selected}
                            onChange={() =>
                              setBatch(selected ? batch.filter((x) => x !== selected) : [...batch, s.item])
                            }
                          />
                          {s.label}
                          {s.draft && " · 草稿"}
                        </label>
                        <details>
                          <summary>查看整篇 · {s.text.length} 字</summary>
                          <pre>{s.text}</pre>
                        </details>
                        <div className={styles.row}>
                          <Purpose
                            value={(selected ?? s.item).purpose}
                            change={(purpose) =>
                              setBatch([...batch.filter((x) => x !== selected), { ...s.item, purpose }])
                            }
                          />
                          <button onClick={() => setEdit(s.item)}>分段设置</button>
                        </div>
                      </article>
                    );
                  })}
                </>
              ) : (
                <>
                  {managed?.length === 0 && <p>还没有正文引用。点“批量确认”选择设定与卷计划。</p>}
                  {managed
                    ?.filter((r) => label(r).includes(query))
                    .map((r) => {
                      const s = source(r);
                      return (
                        <article key={r.id}>
                          <strong>{label(r)}</strong>
                          <p>
                            {r.purpose === "fixed" ? "固定必读" : "相关时引用"} ·{" "}
                            {r.disabled ? "已停用" : r.issue ? "待核对" : data.enabled ? "生效中" : "本书已暂停"} ·
                            许可 v{r.version} · {data.name(r.ownerVolume ?? r.scopeVolume)}
                            {r.target ? " · 指定章" : r.after || r.until ? " · 限定章段" : ""}
                            {r.pov && " · " + r.pov + "视角"}
                          </p>
                          {r.issue ? (
                            <p role="alert">{r.issue}</p>
                          ) : (
                            <details>
                              <summary>
                                {r.summary ? "仅短版" : r.end ? "原文摘录" : "整篇"} · 来源 v{r.revision}
                              </summary>
                              <pre>{r.summary ?? s?.text.slice(r.start, r.end)}</pre>
                            </details>
                          )}
                          <div className={styles.row}>
                            <button disabled={!s} onClick={() => revise(r)}>
                              修改
                            </button>
                            <button disabled={!s} onClick={() => setEdit(s!.item)}>
                              另加一段
                            </button>
                            <button
                              onClick={() =>
                                apply({ action: "toggle", id: r.id, version: r.version, disabled: !r.disabled })
                              }
                            >
                              {r.disabled ? "恢复" : "停用"}
                            </button>
                            <button
                              onClick={() => {
                                if (confirm("删除这条引用许可？原始资料和已生成的历史快照保留。"))
                                  void apply({ action: "delete", id: r.id, version: r.version });
                              }}
                            >
                              删除引用
                            </button>
                          </div>
                        </article>
                      );
                    })}
                </>
              )}
            </>
          )}
        </div>
      )}
      {data && !edit && (
        <footer>
          <div className={styles.row}>
            {tab === "batch" ? (
              <>
                <button
                  disabled={busy}
                  onClick={() => {
                    setBatch([]);
                    change("manage");
                  }}
                >
                  取消选择
                </button>
                <button
                  className={styles.primary}
                  disabled={!batch.length || busy}
                  onClick={() => {
                    if (
                      confirm(
                        "确认将《" +
                          data.title +
                          "》以下整篇资料用于正文？草稿会一并确认。\n" +
                          batch
                            .map(
                              (b) =>
                                source(b)?.label + " · " + (b.purpose === "fixed" ? "固定必读" : "相关时引用"),
                            )
                            .join("\n"),
                      )
                    )
                      void apply({ action: "save", items: batch });
                  }}
                >
                  确认选中 · {batch.length}
                </button>
              </>
            ) : (
              <>
                {volume ? (
                  <span>此处仅管理本卷引用。全书设置与索引维护请前往资料库。</span>
                ) : (
                  <>
                    <button
                      disabled={busy}
                      onClick={() => {
                        if (
                          !data.enabled ||
                          confirm("暂停本书全部设定引用，包括固定约束？保留许可和索引，之后可恢复。")
                        )
                          void apply({ action: "automatic", enabled: !data.enabled });
                      }}
                    >
                      {data.enabled ? "暂停本书自动引用" : "恢复本书自动引用"}
                    </button>
                    <button disabled={busy} onClick={() => apply({ action: "rebuild" })}>
                      重建设定索引
                    </button>
                    <button
                      disabled={busy || !data.indexed || !data.chunks}
                      onClick={() => {
                        if (
                          confirm(
                            "清除本书设定片段和设定向量，暂停自动引用？原稿、授权、历史快照与备份保留。恢复语义检索范围需再次确认。",
                          )
                        )
                          void apply({ action: "clear" });
                      }}
                    >
                      清除设定索引
                    </button>
                  </>
                )}
              </>
            )}
          </div>
        </footer>
      )}
    </dialog>
  );
}

type PurposeType = Selection["purpose"];
function Purpose({ value, change }: { value: PurposeType; change: (v: PurposeType) => void }) {
  return (
    <select aria-label="正文用途" value={value} onChange={(e) => change(e.target.value as PurposeType)}>
      <option value="fixed">固定必读</option>
      <option value="related">相关时引用</option>
    </select>
  );
}
function Editor({
  initial,
  source,
  data,
  save,
  cancel,
}: {
  initial: Edit;
  source: Source;
  data: Data;
  save: (v: Edit) => void;
  cancel: () => void;
}) {
  const [item, set] = useState(initial),
    [aliases, setAliases] = useState(initial.aliases?.join("、") ?? "");
  const ref = useRef<HTMLTextAreaElement>(null);
  const patch = (v: Partial<Selection>) => set({ ...item, ...v });
  const volume = source.owner ?? item.scopeVolume;
  const list = (all = false) =>
    (all ? data.all : data.targets)
      .filter((t) => !volume || t.volumeId === volume)
      .map((t) => (
        <option key={t.chapterId} value={t.chapterId}>
          {data.name(t.volumeId)} · {t.title}
        </option>
      ));
  const excerpt = source.text.slice(item.start, item.end);
  return (
    <>
      <h3>{source.label}</h3>
      <p>选中原文后点“只用选中段”。后续剧情可另设适用章。{source.draft && "保存时会一并确认草稿。"}</p>
      <textarea aria-label="选择原文" readOnly rows={6} ref={ref} value={source.text} />
      <div className={styles.row}>
        <button
          onClick={() => {
            const { selectionStart: start, selectionEnd: end } = ref.current!;
            if (end > start)
              patch({
                start: sourceOffset(source.text, start),
                end: sourceOffset(source.text, end),
                useLabels: false,
              });
            else alert("请先在原文中选中一段文字。");
          }}
        >
          只用选中段
        </button>
        <button onClick={() => patch({ start: undefined, end: undefined })}>使用整篇</button>
        <Purpose value={item.purpose} change={(purpose) => patch({ purpose })} />
      </div>
      <label>
        安全短版 · 填写后仅检索和发送短版
        <textarea
          rows={2}
          maxLength={3000}
          value={item.summary ?? ""}
          onChange={(e) => patch({ summary: e.target.value || undefined, useLabels: false })}
        />
      </label>
      <details open>
        <summary>将用于正文 · {item.summary ? "短版" : item.end ? "选中段" : "整篇"}</summary>
        <pre>{item.summary ?? excerpt}</pre>
      </details>
      <div className={styles.grid}>
        <label>
          适用卷
          <select
            disabled={!!source.owner}
            value={volume ?? ""}
            onChange={(e) =>
              patch({
                scopeVolume: e.target.value || undefined,
                target: undefined,
                after: undefined,
                until: undefined,
              })
            }
          >
            <option value="">全书</option>
            {data.volumes.map((v) => (
              <option key={v.id} value={v.id}>
                {v.title}
              </option>
            ))}
          </select>
        </label>
        <label>
          只用于指定章
          <select
            value={item.target ?? ""}
            onChange={(e) => patch({ target: e.target.value || undefined, after: undefined, until: undefined })}
          >
            <option value="">按下方范围</option>
            {list(true)}
          </select>
        </label>
        <label>
          开始
          <select
            disabled={!!item.target}
            value={item.after ?? ""}
            onChange={(e) => patch({ after: e.target.value || undefined })}
          >
            <option value="">开书即有效</option>
            {list()}
          </select>
          <small>所选章结束后生效</small>
        </label>
        <label>
          结束
          <select
            disabled={!!item.target}
            value={item.until ?? ""}
            onChange={(e) => patch({ until: e.target.value || undefined })}
          >
            <option value="">不限</option>
            {list()}
          </select>
          <small>含所选章</small>
        </label>
        <label>
          限定视角
          <input
            value={item.pov ?? ""}
            placeholder="留空表示不限"
            onChange={(e) => patch({ pov: e.target.value || undefined })}
          />
        </label>
        <label>
          状态键
          <input
            value={item.stateKey ?? ""}
            placeholder="如 林凡·修为"
            onChange={(e) => patch({ stateKey: e.target.value || undefined })}
          />
        </label>
      </div>
      {item.kind === "document" && !item.summary && item.end === undefined && (
        <label>
          <input
            type="checkbox"
            checked={item.useLabels ?? false}
            onChange={(e) => patch({ useLabels: e.target.checked })}
          />
          用当前标题和标签在本机匹配
        </label>
      )}
      <label>
        检索别名 · 顿号分隔，仅在本机匹配
        <input value={aliases} onChange={(e) => setAliases(e.target.value)} />
      </label>
      <p>状态键相同的生效事实会替代初始状态。同名角色请绑定指定章或填写唯一别名。</p>
      <div className={styles.row}>
        <button onClick={cancel}>取消</button>
        <button
          className={styles.primary}
          disabled={!excerpt.trim()}
          onClick={() =>
            save({
              ...item,
              aliases: aliases
                .split(/[、，,]/)
                .map((a) => a.trim())
                .filter(Boolean),
            })
          }
        >
          保存引用
        </button>
      </div>
    </>
  );
}

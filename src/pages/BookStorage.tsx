import { useCallback, useEffect, useRef, useState } from "react";
import { liveQuery } from "dexie";
import { api } from "../features/ai/gateway";
// These three operations deliberately address the original browser library.
// Only explicit copying goes to the service, with a newly allocated project ID.
import { deleteProject as removeOld, listProjects as oldProjects, updateProject as renameOld } from "../features/projects/projectStore";
import type { NovelProject } from "../features/projects/projectTypes";
import { exportProject as exportOld, projectPackage } from "../features/storage/exportProject";
import { importPackage, saveDraft, saveCandidateEdit } from "../features/storage/client";
import { discard, pendingEdits, type PendingEdit } from "../features/storage/pending";
import styles from "./ProjectListPage.module.css";

type Contents = { projects: NovelProject[]; ideas?: { id: string; title: string }[] };
type Snapshot = { id: string; kind: string; createdAt: number; label: string };
type Index = { items: Snapshot[]; error: string; automatic: boolean };
type Props = {
  open: boolean; onClose: () => void; offline: boolean; reload: () => Promise<void>;
  onPending: (count: number) => void; onWarning: (warning: string) => void;
};
const endpoint = "/v1/workspace/backups";
const restore = "/v1/workspace/restore";
const when = (n: number) => new Date(n).toLocaleString("zh-CN");
const snapshotName = (item: Snapshot) =>
  [item.label, item.kind === "manual" ? "手动" : "自动", when(item.createdAt)].filter(Boolean).join(" · ");

function download(edit: PendingEdit) {
  const content = edit.name === "saveDraft"
    ? [edit.args[1].chapterTitle, edit.args[1].userIdea, edit.args[1].chapterContent, edit.args[1].contextPackText].join("\n\n")
    : edit.args[2];
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([content], { type: "text/plain;charset=utf-8" }));
  link.download = "待同步副本-" + edit.time + ".txt";
  link.click();
  URL.revokeObjectURL(link.href);
}

function Rename({ value, backup, busy, save }: {
  value: string; backup?: boolean; busy: boolean; save: (name: string) => Promise<boolean>;
}) {
  const [name, setName] = useState<string>();
  const noun = backup ? "备份" : "旧书";
  if (name === undefined) return <button disabled={busy} onClick={() => setName(value)}>重命名{noun}</button>;
  return <form className={styles.rename} onSubmit={async event => {
    event.preventDefault();
    if (await save(name.trim())) setName(undefined);
  }}>
    <input aria-label={noun + "名称"} maxLength={backup ? 60 : undefined} autoFocus disabled={busy}
      placeholder={backup ? "留空恢复默认名称" : "旧书标题"} value={name} onChange={e => setName(e.target.value)}
      onKeyDown={e => { if (e.key === "Escape") setName(undefined); }} />
    <button disabled={busy || !backup && !name.trim()}>保存名称</button>
    <button type="button" disabled={busy} onClick={() => setName(undefined)}>取消</button>
  </form>;
}

export default function BookStorage({ open, onClose, onWarning, onPending, reload, offline }: Props) {
  const [legacy, setLegacy] = useState<NovelProject[]>([]);
  const [index, setIndex] = useState<Index>();
  const [selection, setSelection] = useState<Contents & { id: string }>();
  const [pending, setPending] = useState(pendingEdits);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const current = index?.items.find(item => item.id === selection?.id);
  const revision = useRef(0);

  useEffect(() => {
    let active = true;
    let subscription: { unsubscribe(): void } | undefined;
    const fail = () => { if (active) setMessage("无法打开旧版浏览器书库，仍可从项目包导入。"); };
    async function watchLegacy() {
      // Dexie.exists can delete a newly opened database during concurrent first use.
      if (indexedDB.databases && !(await indexedDB.databases()).some(db => db.name === "ai_novel_workbench")) {
        if (active) setLegacy([]);
        return;
      }
      if (active) subscription = liveQuery(oldProjects).subscribe({ next: setLegacy, error: fail });
    }
    if (open) void watchLegacy().catch(fail);
    const update = () => setPending(pendingEdits());
    window.addEventListener("storage", update);
    return () => { active = false; subscription?.unsubscribe(); window.removeEventListener("storage", update); };
  }, [open]);

  useEffect(() => { onPending(pending.length); }, [pending, onPending]);
  useEffect(() => {
    onWarning(index?.error ? " · 备份异常" : index?.automatic === false ? " · 自动备份已暂停" : "");
  }, [index, onWarning]);

  const refresh = useCallback(async () => {
    const ticket = ++revision.current;
    try {
      const data = await api(endpoint) as Index;
      if (ticket !== revision.current) return;
      setIndex(data);
      setSelection(previous => data.items.some(item => item.id === previous?.id) ? previous : undefined);
    } catch {
      if (ticket === revision.current) setIndex(undefined);
    }
  }, []);
  useEffect(() => {
    if (offline) return;
    const initial = setTimeout(refresh, 0);
    const timer = setInterval(refresh, 60_000);
    return () => { clearTimeout(initial); clearInterval(timer); };
  }, [offline, open, refresh]);

  async function perform(action: () => Promise<string>) {
    setMessage("");
    setBusy(true);
    try { setMessage(await action()); return true; }
    catch (error) { setMessage(error instanceof Error ? error.message : "操作未完成。"); return false; }
    finally { setBusy(false); }
  }
  async function change(method: string, data: unknown, success: string) {
    return perform(async () => {
      try { await api(endpoint, method, data); }
      finally { await refresh(); }
      return success;
    });
  }
  const restored = async () => { await reload(); return "已恢复为独立作品，原作品保留。"; };
  function close() {
    setMessage("");
    setSelection(undefined);
    onClose();
  }
  if (!open) return null;
  return <section id="storage-panel" className={styles.storage} aria-label="书库与备份">
    <div className={styles.storageRow}>
      <strong>{offline ? "本机书库未连接" : "本机书库 · SQLite"}</strong>
      <span>{!offline && (index?.items.length ? "最近备份 " + when(index.items[0].createdAt)
        : index ? "暂无备份" : "备份状态未获取")}</span>
      {!offline && <button disabled={busy} onClick={() => change("POST", {}, "已创建并校验书库快照。")}>立即备份</button>}
      <button type="button" className={styles.closePanel} aria-label="关闭书库与备份" title="关闭面板，保留作品和备份设置" onClick={close}>
        <span aria-hidden="true">×</span>关闭
      </button>
    </div>
    {!offline && index?.error && <p role="alert">{index.error}</p>}
    {pending.map(item => <div key={item.key} className={styles.storageRow}>
      <strong>待同步 · {item.name === "saveDraft" ? item.args[1].chapterTitle || "新章" : "候选稿"}</strong>
      <span>{when(item.time)}</span>
      <button onClick={() => download(item)}>另存文字</button>
      <button disabled={busy || offline} onClick={() => perform(async () => {
        if (item.name === "saveDraft") await saveDraft(...item.args);
        else await saveCandidateEdit(...item.args);
        setPending(pendingEdits());
        return "编辑副本已同步，正式正文保持原样。";
      })}>重试同步</button>
      <button className={styles.danger} disabled={busy} onClick={() => {
        if (confirm("确定删除这份浏览器待同步副本吗？请先另存文字。")) { discard(item); setPending(pendingEdits()); }
      }}>移除副本</button>
    </div>)}
    {!!legacy.length && <details>
      <summary>浏览器旧作品（{legacy.length}）</summary>
      <p>旧书保留在当前浏览器中。复制后两份作品独立保存。</p>
      {legacy.map(project => <div key={project.id} className={styles.storageRow}>
        <span>{project.title}</span>
        <button disabled={busy} onClick={() => perform(async () => { await exportOld(project.id); return "已导出旧版项目包。"; })}>导出旧书</button>
        <button disabled={offline || busy} onClick={() => perform(async () => {
          await importPackage(await projectPackage(project.id));
          return restored();
        })}>复制到本机书库</button>
        <Rename value={project.title} busy={busy} save={title => perform(async () => {
          await renameOld(project.id, { title });
          return "已更新浏览器中的旧书名称。";
        })} />
        <button className={styles.danger} disabled={busy} onClick={() => {
          if (!confirm(`确定永久删除当前浏览器中的旧书「${project.title}」及其章节、资料和历史吗？\n本机书库中的副本和已有备份会保留。若尚未复制，建议先导出旧书。`)) return;
          void perform(async () => {
            await removeOld(project.id);
            return "已删除浏览器旧书，本机书库未改动。";
          });
        }}>删除旧书</button>
      </div>)}
    </details>}
    {!offline && index && <details>
      <summary>从备份恢复作品 · 备份管理{index.automatic === false && " · 自动备份已暂停"}</summary>
      {typeof index.automatic === "boolean" && <div className={styles.storageRow}>
        <span>{index.automatic ? "有改动时每 10 分钟自动备份，正常退出时补做。" : "自动备份已暂停，仍可手动备份。"}</span>
        <button disabled={busy} onClick={() => {
          if (index.automatic && !confirm("暂停本机所有作品的自动备份和退出备份？已有备份保留，重启后仍保持暂停。")) return;
          void change("PUT", { automatic: !index.automatic }, index.automatic ? "已暂停自动备份。" : "已开启自动备份。");
        }}>{index.automatic ? "暂停自动备份" : "开启自动备份"}</button>
      </div>}
      {index.items.length > 0 && <>
        <p>恢复作品会创建独立副本。重命名不会延长自动备份保留时间，长期保留请点“立即备份”。</p>
        <div className={styles.storageRow}>
          <select aria-label="选择书库快照" value={current?.id ?? ""} disabled={busy} onChange={e => {
            const id = e.target.value;
            setSelection(id ? { id, projects: [] } : undefined);
            setMessage("");
            if (id) void perform(async () => {
              const data = await api(restore, "POST", { id }) as Contents;
              setSelection({ id, ...data });
              return data.projects.length || data.ideas?.length ? "" : "该快照中没有作品。";
            });
          }}>
            <option value="">选择书库快照</option>
            {index.items.map(item => <option key={item.id} value={item.id}>{snapshotName(item)}</option>)}
          </select>
          {current && typeof index.automatic === "boolean" && <>
            <Rename key={current.id} value={current.label} backup busy={busy}
              save={label => change("PUT", { id: current.id, label }, "已更新备份名称。")} />
            <button className={styles.danger} disabled={busy} onClick={() => {
              if (!confirm(`永久删除「${snapshotName(current)}」这份整库快照？\n快照中的所有作品都将失去这个恢复点。当前作品和其他快照会保留。`)) return;
              void change("DELETE", { id: current.id }, "已删除选中的备份，当前作品未改动。");
            }}>删除备份</button>
          </>}
        </div>
        {current && selection?.ideas?.map(idea => <div key={idea.id} className={styles.storageRow}>
          <span>自由构思 · {idea.title}</span>
          <button disabled={busy} onClick={() => perform(async () => {
            await api(restore, "POST", { id: current.id, ideaId: idea.id });
            return "已恢复对话副本。请在 AI 创作助手的自由构思中查看。";
          })}>恢复为新对话</button>
        </div>)}
        {current && selection?.projects.map(project => <div key={project.id} className={styles.storageRow}>
          <span>{project.title}</span>
          <button disabled={busy} onClick={() => perform(async () => {
            await api(restore, "POST", { id: current.id, projectId: project.id });
            return restored();
          })}>恢复为新作品</button>
        </div>)}
      </>}
    </details>}
    {message && <p role="status" className={styles.feedback}><span>{message}</span>
      <button aria-label="关闭书库提示" onClick={() => setMessage("")}>×</button>
    </p>}
  </section>;
}

import { pendingEdits } from "../features/storage/pending";
import BookStorage from "./BookStorage";
import {
  legacyTest, importProject, exportManuscript, exportProject, checkProjectHealth, getActiveVolume,
} from "../features/storage/client";
import { useRef, useState, useEffect } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { useProjects } from "../features/projects/useProjects";
import { worstSeverity } from "../lib/healthCheck";
import type { HealthIssue } from "../lib/healthCheck";
import styles from "./ProjectListPage.module.css";

const storageHidden = "workbench.storage.hidden";
function panelOpen() {
  try { return localStorage.getItem(storageHidden) !== "1"; }
  catch { return true; }
}

export default function ProjectListPage() {
  const { projects, loading, loadError, reload, createProject, updateProject, deleteProject } = useProjects();
  const navigate = useNavigate();
  const importFile = useRef<HTMLInputElement>(null);
  const [importMessage, setImportMessage] = useState("");
  const [importing, setImporting] = useState(false);
  const fromBackup = useLocation().hash === "#storage-panel";
  const [showStorage, setShowStorage] = useState(()=>fromBackup||panelOpen());
  const [pendingCount, setPendingCount] = useState(() => pendingEdits().length);
  const [storageWarning, setStorageWarning] = useState("");
  const [editDescription, setEditDescription] = useState("");
  function togglePanel(open: boolean) {
    if(!open&&fromBackup)navigate("/projects",{replace:true});
    setShowStorage(open);
    try {
      if (open) localStorage.removeItem(storageHidden);
      else localStorage.setItem(storageHidden, "1");
    } catch { /* Browser preferences are optional. */ }
  }
  useEffect(() => {
    const update = (e: StorageEvent) => {
      if (e.key === storageHidden || !e.key) setShowStorage(panelOpen());
    };
    window.addEventListener("storage", update);
    return () => window.removeEventListener("storage", update);
  }, []);
  const [showCreate, setShowCreate] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [healthMap, setHealthMap] = useState<Record<string, HealthIssue[]>>({});
  const [expandedHealthId, setExpandedHealthId] = useState<string | null>(null);

  useEffect(() => {
    if (projects.length === 0) return;
    let cancelled = false;
    Promise.all(
      projects.map(async (p) => {
        const activeVol = await getActiveVolume(p.id);
        const issues = await checkProjectHealth(p.id, activeVol?.id);
        return { id: p.id, issues };
      })
    ).then((results) => {
      if (!cancelled) {
        const map: Record<string, HealthIssue[]> = {};
        results.forEach((r) => {
          map[r.id] = r.issues;
        });
        setHealthMap(map);
      }
    }).catch(() => { if (!cancelled) setImportMessage("暂时无法检查作品状态。"); });
    return () => {
      cancelled = true;
    };
  }, [projects]);

  const report = (e: unknown) => setImportMessage(e instanceof Error ? e.message : "未完成书库操作。");
  const handleCreate = async () => {
    if (!newTitle.trim()) return;
    const project = await createProject(newTitle.trim(), newDesc.trim()).catch(report);
    if (!project) return;
    setShowCreate(false);
    setNewTitle("");
    setNewDesc("");
    await reload();
    navigate(`/projects/${project.id}/volumes`);
  };

  const handleRename = async (id: string) => {
    if (!editTitle.trim()) return;
    try { await updateProject(id, { title: editTitle.trim(), description: editDescription.trim() }); } catch (e) { report(e); return; }
    setEditingId(null);
    await reload();
  };

  const handleDelete = async (id: string, title: string) => {
    if (!confirm(`确定删除本机作品「${title}」及其章节、资料、草稿和历史吗？浏览器旧书和已有备份会保留。`)) return;
    try { await deleteProject(id); } catch (e) { report(e); return; }
    await reload();
  };

  if (loading) return <div className={styles.loading}>加载中...</div>;

  return (
    <div className={styles.page}>
      <div className={styles.header}>
        <h1>我的作品</h1>
        <div className={styles.headerBtns}>
          <button className={styles.secondaryBtn} onClick={()=>navigate("/import")}>长文导入</button>
          {!legacyTest && <button className={styles.secondaryBtn} onClick={() => navigate("/assistant")}>从灵感开书</button>}
          {!legacyTest && !showStorage && <button className={styles.secondaryBtn} aria-expanded={false}
            aria-controls="storage-panel" onClick={() => togglePanel(true)}>
            书库与备份{pendingCount > 0 && ` · 待同步 ${pendingCount}`}{storageWarning}
          </button>}
          <input hidden type="file" accept=".json" aria-label="选择项目备份" ref={importFile}
            onChange={async e => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              setImporting(true);
              try {
                await importProject(file);
                setImportMessage("已恢复为独立作品，原作品保留。");
                await reload();
              } catch (error) {
                setImportMessage(error instanceof Error ? error.message : "备份恢复失败");
              } finally { setImporting(false); }
            }} />
          <button className={styles.secondaryBtn} disabled={importing || !!loadError} onClick={() => importFile.current?.click()}>
            {importing ? "导入中…" : "导入备份"}
          </button>
          <button
            className={styles.createBtn} disabled={!!loadError}
            onClick={() => setShowCreate(true)}
          >
            + 新建作品
          </button>
        </div>
      </div>

      {!legacyTest && <BookStorage open={showStorage} onClose={() => togglePanel(false)}
        onPending={setPendingCount} onWarning={setStorageWarning} reload={reload} offline={!!loadError} />}
      {loadError && <p role="alert">{loadError} <button onClick={reload}>重新连接</button></p>}
      {importMessage && <p role="status" className={styles.feedback}><span>{importMessage}</span>
        <button onClick={() => setImportMessage("")} aria-label="关闭作品提示">×</button>
      </p>}
      {showCreate && (
        <div className={styles.createForm}>
          <input
            className={styles.input}
            placeholder="作品标题"
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && handleCreate()}
            autoFocus
          />
          <textarea
            className={styles.textarea}
            placeholder="简要描述（可选）"
            value={newDesc}
            onChange={(e) => setNewDesc(e.target.value)}
            rows={2}
          />
          <div className={styles.formActions}>
            <button className={styles.primaryBtn} onClick={handleCreate}>
              创建
            </button>
            <button
              className={styles.secondaryBtn}
              onClick={() => setShowCreate(false)}
            >
              取消
            </button>
          </div>
        </div>
      )}

      <div className={styles.grid}>
        {projects.map((project) => (
          <div
            key={project.id}
            className={styles.card}
            onClick={() => { if (editingId !== project.id) navigate(`/projects/${project.id}/volumes`); }}
          >
            <div className={styles.cardBody}>
              <div className={styles.cardTitleRow}>
                {editingId === project.id ? (
                  <input
                    className={styles.inlineInput} aria-label="作品标题"
                    value={editTitle}
                    onChange={(e) => setEditTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleRename(project.id);
                      if (e.key === "Escape") setEditingId(null);
                    }}
                    onClick={(e) => e.stopPropagation()}
                    autoFocus
                  />
                ) : (
                  <h3 className={styles.cardTitle}><Link onClick={e=>e.stopPropagation()} to={"/projects/"+project.id+"/volumes"}>{project.title}</Link></h3>
                )}
                {healthMap[project.id] && (
                  <button
                    className={`${styles.healthDot} ${styles[worstSeverity(healthMap[project.id])]}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setExpandedHealthId(
                        expandedHealthId === project.id ? null : project.id
                      );
                    }}
                    title="健康状态"
                  />
                )}
              </div>
              {expandedHealthId === project.id &&
                healthMap[project.id] &&
                healthMap[project.id].length > 0 && (
                  <div
                    className={styles.healthPanel}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {healthMap[project.id].map((issue) => (
                      <div
                        key={issue.key}
                        className={`${styles.healthItem} ${styles[issue.severity]}`}
                      >
                        {issue.message}
                      </div>
                    ))}
                  </div>
                )}
              {!!project.importIssues?.length && (
                <details onClick={e => e.stopPropagation()}>
                  <summary>导入时有 {project.importIssues.length} 项引用需要核对</summary>
                  {project.importIssues.map(issue => <p key={issue}>{issue}</p>)}
                </details>
              )}
              {editingId === project.id && <div onClick={e => e.stopPropagation()} className={styles.cardEdit}>
                <textarea className={styles.textarea} aria-label="作品简介" rows={3} value={editDescription}
                  onChange={e => setEditDescription(e.target.value)} onKeyDown={e => {
                    if (e.key === "Escape") setEditingId(null);
                  }} />
                <div className={styles.formActions}>
                  <button className={styles.primaryBtn} disabled={!editTitle.trim()} onClick={() => handleRename(project.id)}>保存</button>
                  <button className={styles.secondaryBtn} onClick={() => setEditingId(null)}>取消</button>
                </div>
              </div>}
              {editingId !== project.id && project.description && (
                <p className={styles.cardDesc}>{project.description}</p>
              )}
              <p className={styles.cardMeta}>
                更新于 {new Date(project.updatedAt).toLocaleDateString()}
              </p>
            </div>
            <div
              className={styles.cardActions}
              onClick={(e) => e.stopPropagation()}
            >
              <button
                className={styles.iconBtn}
                onClick={() => {
                  setEditingId(project.id);
                  setEditTitle(project.title);
                  setEditDescription(project.description);
                }}
                title="编辑作品" aria-label={`编辑作品「${project.title}」`}
              >
                ✎
              </button>
              <button
                className={styles.iconBtn}
                onClick={() => handleDelete(project.id, project.title)}
                title="删除本机作品" aria-label={`删除本机作品「${project.title}」`}
              >
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 6h18M9 6V3h6v3m-10 0 1.4 14a1 1 0 0 0 1 .9h9.2a1 1 0 0 0 1-.9L19 6M10 10v7m4-7v7" />
                </svg>
              </button>
              <button
                className={styles.iconBtn}
                onClick={() => exportProject(project.id).catch(report)}
                title="导出项目备份 JSON"
              >
                ↓
              </button>
              <button
                className={styles.iconBtn}
                onClick={() => exportManuscript(project.id, "markdown").catch(report)}
                title="导出 Markdown 阅读稿"
                aria-label="导出 Markdown 阅读稿"
              >
                M↓
              </button>
              <button
                className={styles.iconBtn}
                onClick={() => exportManuscript(project.id, "text").catch(report)}
                title="导出 TXT 阅读稿"
                aria-label="导出 TXT 阅读稿"
              >
                T↓
              </button>
            </div>
          </div>
        ))}
      </div>

      {!loadError && projects.length === 0 && !showCreate && (
        <div className={styles.empty}>
          <p>还没有作品，点击「新建作品」开始创作吧。</p>
        </div>
      )}
    </div>
  );
}

import {
  listChapterRows, deleteChapter, moveChapterWithinVolume, listVolumes,
} from "../features/storage/client";
import { useState, useEffect, useCallback } from "react";
import { useParams } from "react-router";
import { Link } from "react-router";
import type { Volume } from "../features/workbench/workbenchTypes";
import styles from "./ChapterListPage.module.css";

type ChapterRow = Awaited<ReturnType<typeof listChapterRows>>[number];

export default function ChapterListPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const [chapters, setChapters] = useState<ChapterRow[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [volumeFilter, setVolumeFilter] = useState<string>("");
  const [statusFilter, setStatusFilter] = useState<string>("");
  const [volumes, setVolumes] = useState<Volume[]>([]);

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    Promise.all([
      listChapterRows(projectId),
      listVolumes(projectId),
    ]).then(([chapterList, volumeList]) => {
      if (!cancelled) {
        setChapters(chapterList);
        setVolumes(volumeList);
        setLoading(false);
      }
    }).catch(() => {
      if (!cancelled) { setError("无法读取章节列表，请检查本机服务。"); setLoading(false); }
    });
    return () => { cancelled = true; };
  }, [projectId]);

  const reload = useCallback(async () => {
    if (!projectId) return;
    try { setChapters(await listChapterRows(projectId)); }
    catch { setError("未能刷新章节列表，请重新核对。"); }
  }, [projectId]);

  const handleDelete = async ({ id, title, revision }: ChapterRow) => {
    if (!confirm(`将章节「${title}」及其版本、计划和编辑副本移到回收站吗？关联记忆将归档，待采纳候选失效。`)) return;
    setError("");
    try { await deleteChapter(id, projectId, revision); } catch (e) { setError(e instanceof Error ? e.message : "删除失败"); }
    await reload();
  };

  const handleMove = async (id: string, direction: "up" | "down") => {
    if (!projectId) return;
    setError("");
    try { await moveChapterWithinVolume(projectId, id, direction); } catch (e) { setError(e instanceof Error ? e.message : "调序失败"); }
    await reload();
  };

  const filtered = chapters.filter((ch) => {
    if (volumeFilter === "__none__" && ch.volumeId) return false;
    if (volumeFilter && volumeFilter !== "__none__" && ch.volumeId !== volumeFilter) return false;
    if (statusFilter && ch.status !== statusFilter) return false;
    return true;
  });

  if (loading) return <div className={styles.loading}>加载中...</div>;

  return (
    <div className={styles.page}>
      <div className={styles.heading}>
        <h1>章节列表</h1>
        <Link to={"/projects/"+projectId+"/delivery"}>审校、导出与回收站</Link>
        <Link className={styles.newChapter} to={"/projects/"+projectId+"/workbench"}>＋ 当前卷新章</Link>
      </div>
      {error && <p role="alert">{error}</p>}

      <div className={styles.filterBar}>
        <select aria-label="按卷筛选" value={volumeFilter} onChange={(e) => setVolumeFilter(e.target.value)}>
          <option value="">全部卷</option>
          <option value="__none__">未分配卷</option>
          {volumes.map((v) => (
            <option key={v.id} value={v.id}>{v.title}</option>
          ))}
        </select>
        <select aria-label="按状态筛选" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
          <option value="">全部状态</option>
          <option value="draft">草稿</option>
          <option value="revised">已修改</option>
          <option value="final">定稿</option>
        </select>
      </div>

      {filtered.length === 0 ? (
        <div className={styles.empty}>
          {chapters.length === 0
            ? "还没有章节，去工作台开始写作吧。"
            : "没有匹配的章节"}
        </div>
      ) : (
        <div className={styles.list}>
          {filtered.map((ch) => (
            <div key={ch.id} className={styles.item}>
              <div className={styles.itemMain}>
                <div className={styles.itemTitle}>
                  第 {ch.globalNumber} 章 - {ch.title}
                </div>
                <div className={styles.itemMeta}>
                  <span>{ch.length} 字</span>
                  <span>
                    {ch.volumeId ? `卷内第 ${ch.volumeNumber} 章` : "未分配卷"}
                  </span>
                  <span className={`${styles.badge} ${styles[ch.status]}`}>
                    {ch.status === "draft"
                      ? "草稿"
                      : ch.status === "revised"
                      ? "已修改"
                      : "定稿"}
                  </span>
                  {ch.memory === "valid" && <span className={styles.memoryBadge}>有记忆</span>}
                  {ch.memory === "stale" && <span className={styles.reviewBadge}>记忆已失效</span>}
                  {ch.reviewStatus === "needs_review" && (
                    <span className={styles.reviewBadge}>待复核</span>
                  )}
                  <span className={styles.dateMeta}>
                    {new Date(ch.updatedAt).toLocaleDateString()}
                  </span>
                </div>
                {ch.userIdea && (
                  <div className={styles.itemIdea}>{ch.userIdea}</div>
                )}
              </div>
              <button
                className={styles.deleteBtn}
                onClick={() => handleDelete(ch)}
              >
                删除
              </button>
              {ch.volumeId && (
                <div className={styles.orderActions} aria-label={`调整第 ${ch.globalNumber} 章顺序`}>
                  <button type="button" onClick={() => void handleMove(ch.id, "up")} title="上移一章">↑</button>
                  <button type="button" onClick={() => void handleMove(ch.id, "down")} title="下移一章">↓</button>
                </div>
              )}
              <Link
                className={styles.editBtn}
                to={`/projects/${projectId}/workbench?chapterId=${ch.id}`}
              >
                编辑
              </Link>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

import {
  getVolumeRemoval, deleteVolume, createVolume, updateVolume, setActiveVolume, getVolumeCompletionIssues, beginVolumeClosing,
  completeVolume, confirmVolumeSummary, reopenVolume, countChaptersByVolume,
  countChaptersWithMemoryByVolume, countUnresolvedThreadsByVolume, getDocument, saveVolumeSummary,
} from "../features/storage/client";
import { useState, useEffect } from "react";
import {SettingPanel} from "./SettingPanel";
import { Link,useParams,useSearchParams } from "react-router";
import {useCoverVolume} from "../components/AppShell/book";
import { useVolumes } from "../features/workbench/useVolumes";
import { useAIConfig } from "../features/ai/useAIConfig";
import { Studio } from "./AssistantPage";
import styles from "./VolumePage.module.css";

type VolumeStats = {
  chapterCount: number;
  chaptersWithMemory: number;
  unresolvedThreadCount: number;
  hasOutline: boolean;
  hasSummary: boolean;
  hasGoal: boolean;
};

export default function VolumePage() {
  const { projectId } = useParams<{ projectId: string }>();
  const { volumes, activeVolume: writingVolume, loading, reload, error } = useVolumes(projectId);
  const [params]=useSearchParams();
  const [selectedId, setSelectedId] = useState(params.get("volume")??"");
  const activeVolume = volumes.find(v => v.id === selectedId) ?? writingVolume;
  useCoverVolume(activeVolume?.title);
  const readOnly = activeVolume?.status !== "active" && activeVolume?.status !== "planned";
  const [summaryError, setSummaryError] = useState("");
  const [summaryDoc, setSummaryDoc] = useState<Awaited<ReturnType<typeof getDocument>>>();
  useEffect(() => {
    let cancelled = false;
    const id = activeVolume?.summaryDocumentId;
    if (id) void getDocument(id).then(doc => { if (!cancelled) setSummaryDoc(doc); })
      .catch(() => { if (!cancelled) setSummaryError("卷总结读取失败。"); });
    return () => { cancelled = true; };
  }, [activeVolume]);
  const { config } = useAIConfig();
  const [showCreate, setShowCreate] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newGoal, setNewGoal] = useState("");
  const [generatingSummary, setGeneratingSummary] = useState(false);
  const [volumeStats, setVolumeStats] = useState<Record<string, VolumeStats>>({});
  const [activeTab, setActiveTab] = useState<"profile" | "planning">("profile");

  useEffect(() => {
    if (volumes.length === 0) return;
    Promise.all(
      volumes.map(async (v) => {
        const [chapterCount, chaptersWithMemory, threadCount] = await Promise.all([
          countChaptersByVolume(v.id),
          countChaptersWithMemoryByVolume(v.id),
          countUnresolvedThreadsByVolume(v.id),
        ]);
        return {
          volumeId: v.id,
          stats: {
            chapterCount,
            chaptersWithMemory,
            unresolvedThreadCount: threadCount,
            hasOutline: !!v.outlineDocumentId,
            hasSummary: !!v.summaryDocumentId,
            hasGoal: !!v.goal.trim(),
          } as VolumeStats,
        };
      })
    ).then((results) => {
      const map: Record<string, VolumeStats> = {};
      for (const r of results) map[r.volumeId] = r.stats;
      setVolumeStats(map);
    }).catch(() => setSummaryError("卷统计暂时无法读取。"));
  }, [volumes]);

  const handleCreate = async () => {
    if (!newTitle.trim() || !projectId) return;
    const created = await createVolume(projectId, {
      title: newTitle.trim(),
      goal: newGoal.trim(),
    });
    setSelectedId(created.id);
    setShowCreate(false);
    setNewTitle("");
    setNewGoal("");
    await reload();
  };

  const changePlan = async (patch: Parameters<typeof updateVolume>[1]) => {
    if (!activeVolume || readOnly) return;
    try {
      await updateVolume(activeVolume.id, patch, activeVolume.revision);
      setSummaryError("");
      await reload();
    } catch (error) {
      setSummaryError(error instanceof Error ? error.message : "卷资料未保存，请保留当前修改并刷新。");
    }
  };

  const removeVolume = async () => {
    if (!projectId || !activeVolume || removing) return;
    setSummaryError("");
    setRemoving(true);
    try {
      const info = await getVolumeRemoval(projectId, activeVolume.id);
      const summary = [
        `整卷删除会清除卷章提案和场景，不经章节回收站。确定删除整卷「${info.title}」吗？`,
        `将删除 ${info.chapters} 章及其历史（${info.versions} 条）、${info.documents} 份卷资料、${info.plans} 份计划、${info.drafts} 份编辑副本和卷策划会话（${info.messages} 条消息）。`,
        `涉及 ${info.references} 条设定引用，随卷删除或转为待核对。${info.candidates} 份待采纳候选将失效。生成记录与事实保留，关联事实标为待复核。建议先备份。`,
      ].join("\n");
      if (!window.confirm(summary)) return;
      await deleteVolume(projectId, activeVolume.id, info.stamp);
      setSelectedId("");
      setActiveTab("profile");
      setSummaryDoc(undefined);
      await reload();
    } catch (reason) {
      setSummaryError(reason instanceof Error ? reason.message : "未能删除卷。");
    } finally { setRemoving(false); }
  };

  if (loading) return <div className={styles.loading}>加载中...</div>;

  return (
    <div className={styles.page}>
      {error && <p role="alert">{error}</p>}
      {summaryError && !activeVolume && <p role="alert">{summaryError}</p>}
      <div className={styles.header}>
        <h1>卷管理</h1>
        <button className={styles.createBtn} onClick={() => setShowCreate(true)}>
          + 新建卷
        </button>
      </div>

      {showCreate && (
        <div className={styles.createForm}>
          <input
            className={styles.input}
            placeholder="卷标题"
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            autoFocus
          />
          <textarea
            className={styles.textarea}
            placeholder="本卷目标（可选）"
            value={newGoal}
            onChange={(e) => setNewGoal(e.target.value)}
            rows={3}
          />
          <div className={styles.formActions}>
            <button className={styles.primaryBtn} onClick={() => handleCreate().catch(e => setSummaryError(e.message))}>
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

      <div className={styles.content}>
        <div className={styles.volumeList}>
          {volumes.map((v) => (
            <div
              key={v.id}
              className={`${styles.volumeItem} ${
                v.id === activeVolume?.id ? styles.active : ""
              }`}
              onClick={() => { setSelectedId(v.id); setSummaryError(""); }}
            >
              <div className={styles.volumeNumber}>第 {v.number} 卷</div>
              <div className={styles.volumeTitle}>{v.title}</div>
              <span className={`${styles.statusBadge} ${styles[v.status]}`}>
                {v.status === "completed"
                  ? "已完成"
                  : v.status === "archived"
                    ? "已归档"
                    : v.status === "closing"
                      ? "结卷中"
                      : v.status === "active"
                        ? "创作中"
                        : "待策划"}
              </span>
              {volumeStats[v.id] && (
                <div className={styles.volumeStatsSummary}>
                  <span>{volumeStats[v.id].chapterCount} 章</span>
                  {volumeStats[v.id].unresolvedThreadCount > 0 && (
                    <span className={styles.threadWarning}>{volumeStats[v.id].unresolvedThreadCount} 线索</span>
                  )}
                </div>
              )}
            </div>
          ))}
          {volumes.length === 0 && (
            <div className={styles.empty}>还没有创建卷</div>
          )}
        </div>

        <div className={styles.detail}>
          {activeVolume ? (
            <div className={styles.detailContent} key={activeVolume.id}>
              <div className={styles.detailTitleRow}>
                <div>
                  <span className={styles.detailEyebrow}>VOLUME {activeVolume.number}</span>
                  <h2>{activeVolume.title}</h2>
                  <Link to={"/projects/"+projectId+"/planning?volume="+activeVolume.id}>卷章规划 →</Link>
                  <SettingPanel project={activeVolume.projectId} volume={activeVolume.id} label="本卷写作约束"/>
                  {!readOnly && <div className={styles.volumeActions}>
                    <button disabled={generatingSummary || removing} onClick={() => {
                      const title = window.prompt("修改卷标题", activeVolume.title)?.trim();
                      if (title && title !== activeVolume.title) void changePlan({ title });
                    }}>重命名卷</button>
                    <button className={styles.deleteVolume} disabled={generatingSummary || removing}
                      onClick={removeVolume}>{removing ? "正在核对…" : "删除卷"}</button>
                  </div>}
                </div>
                {activeVolume.status === "closing" && (
                  <button className={styles.secondaryBtn} disabled={generatingSummary || removing} onClick={async () => {
                    if (!projectId) return;
                    try {
                      await reopenVolume(projectId, activeVolume.id);
                      setSummaryError("");
                      await reload();
                    } catch (e) { setSummaryError(e instanceof Error ? e.message : "返回创作失败"); }
                  }}>返回创作</button>
                )}
                <button
                  className={styles.secondaryBtn}
                  disabled={generatingSummary || removing}
                  onClick={async () => {
                    try {
                      setSummaryError("");
                      if (!projectId) return;
                      if (activeVolume.status === "completed" || activeVolume.status === "archived") {
                        await reopenVolume(projectId, activeVolume.id);
                      } else if (activeVolume.status === "planned") {
                        await setActiveVolume(projectId, activeVolume.id);
                      } else if (activeVolume.status === "closing") {
                        await completeVolume(activeVolume.id);
                      } else {
                        await beginVolumeClosing(activeVolume.id);
                      }
                      await reload();
                    } catch (error) {
                      setSummaryError(error instanceof Error ? error.message : "卷状态更新失败");
                    }
                  }}
                >
                  {activeVolume.status === "closing"
                    ? "完成本卷"
                    : activeVolume.status === "completed" || activeVolume.status === "archived"
                      ? "重新打开本卷"
                      : activeVolume.status === "planned"
                        ? "开始本卷创作"
                        : "进入结卷检查"}
                </button>
              </div>

              {summaryError && <div role="alert" className={styles.error}>{summaryError}</div>}
              <div className={styles.detailTabs} role="tablist" aria-label="卷管理视图">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "profile"}
                  className={activeTab === "profile" ? styles.activeTab : ""}
                  onClick={() => setActiveTab("profile")}
                >
                  <span>卷资料</span>
                  <small>目标、范围与状态</small>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "planning"}
                  className={activeTab === "planning" ? styles.activeTab : ""}
                  onClick={() => setActiveTab("planning")}
                >
                  <span>AI 策划室</span>
                  <small>对话梳理与策划草案</small>
                </button>
              </div>

              {activeTab === "profile" ? (
                <>
              {volumeStats[activeVolume.id] && (
                <div className={styles.statsGrid}>
                  <div className={styles.statCard}>
                    <div className={styles.statLabel}>章节</div>
                    <div className={styles.statValue}>{volumeStats[activeVolume.id].chapterCount} 章</div>
                  </div>
                  <div className={styles.statCard}>
                    <div className={styles.statLabel}>章节记忆</div>
                    <div className={styles.statValue}>
                      {volumeStats[activeVolume.id].chapterCount > 0
                        ? `${volumeStats[activeVolume.id].chaptersWithMemory}/${volumeStats[activeVolume.id].chapterCount}`
                        : "无"}
                    </div>
                  </div>
                  <div className={styles.statCard}>
                    <div className={styles.statLabel}>未解决线索</div>
                    <div className={styles.statValue}>{volumeStats[activeVolume.id].unresolvedThreadCount} 条</div>
                  </div>
                  <div className={`${styles.statCard} ${!volumeStats[activeVolume.id].hasOutline ? styles.statMissing : ""}`}>
                    <div className={styles.statLabel}>卷大纲</div>
                    <div className={styles.statValue}>{volumeStats[activeVolume.id].hasOutline ? "已创建" : "未创建"}</div>
                  </div>
                  <div className={`${styles.statCard} ${!volumeStats[activeVolume.id].hasSummary ? styles.statMissing : ""}`}>
                    <div className={styles.statLabel}>卷总结</div>
                    <div className={styles.statValue}>{volumeStats[activeVolume.id].hasSummary ? "已创建" : "未创建"}</div>
                  </div>
                  <div className={`${styles.statCard} ${!volumeStats[activeVolume.id].hasGoal ? styles.statMissing : ""}`}>
                    <div className={styles.statLabel}>本卷目标</div>
                    <div className={styles.statValue}>{volumeStats[activeVolume.id].hasGoal ? "已设定" : "未设定"}</div>
                  </div>
                </div>
              )}
              <div className={styles.field}>
                <label>本卷目标</label>
                <textarea
                  className={styles.textarea}
                  disabled={readOnly} defaultValue={activeVolume.goal}
                  onBlur={e => changePlan({ goal: e.currentTarget.value })}
                  rows={4}
                />
              </div>
              <div className={styles.field}>
                <label>设定范围</label>
                <input
                  className={styles.input}
                  disabled={readOnly} defaultValue={activeVolume.settingScope ?? ""}
                  onBlur={e => changePlan({ settingScope: e.currentTarget.value })}
                  placeholder="如：东方玄幻世界"
                />
              </div>
              <div className={styles.field}>
                <label>时间范围</label>
                <input
                  className={styles.input}
                  disabled={readOnly} defaultValue={activeVolume.timeScope ?? ""}
                  onBlur={e => changePlan({ timeScope: e.currentTarget.value })}
                  placeholder="如：主角入门第一年"
                />
              </div>
              <div className={styles.field}>
                <label>主要冲突</label>
                <textarea
                  className={styles.textarea}
                  disabled={readOnly} defaultValue={activeVolume.mainConflict ?? ""}
                  onBlur={e => changePlan({ mainConflict: e.currentTarget.value })}
                  rows={3}
                  placeholder="本卷的核心矛盾"
                />
              </div>
              <div className={styles.fieldRow}>
                <div className={styles.field}>
                  <label>关键人物</label>
                  <input
                    className={styles.input}
                    disabled={readOnly} defaultValue={activeVolume.keyCharacters.join("、")}
                    onBlur={async (e) => {
                      await changePlan({
                        keyCharacters: e.currentTarget.value
                          .split(/[，,、]/)
                          .map((item) => item.trim())
                          .filter(Boolean),
                      });
                    }}
                    placeholder="如：沈砚、陆青禾"
                  />
                </div>
                <div className={styles.field}>
                  <label>关键地点</label>
                  <input
                    className={styles.input}
                    disabled={readOnly} defaultValue={activeVolume.keyLocations.join("、")}
                    onBlur={async (e) => {
                      await changePlan({
                        keyLocations: e.currentTarget.value
                          .split(/[，,、]/)
                          .map((item) => item.trim())
                          .filter(Boolean),
                      });
                    }}
                    placeholder="如：东海城、听潮阁"
                  />
                </div>
              </div>
              <div className={styles.summarySection}>
                <p className={styles.summaryHint}>长卷按每节最多 12 章、结合模型窗口分节概括，再汇总。每节及最终汇总分别请求一次模型。</p>
                <button
                  className={styles.primaryBtn}
                  disabled={!config || generatingSummary || (readOnly && activeVolume.status !== "closing")}
                  onClick={async () => {
                    if (!config || !projectId) return;
                    setGeneratingSummary(true);
                    setSummaryError("");
                    try {
                      const issues = await getVolumeCompletionIssues(activeVolume.id);
                      if (issues.length > 0) {
                        throw new Error(`暂不能生成卷总结：${issues.join("；")}`);
                      }
                      await saveVolumeSummary(config, projectId, activeVolume, summaryDoc);
                      await reload();
                    } catch (e) {
                      setSummaryError(e instanceof Error ? e.message : "生成卷总结失败");
                    } finally {
                      setGeneratingSummary(false);
                    }
                  }}
                >
                  {generatingSummary ? "生成中..." : "生成本卷总结"}
                </button>

                {summaryDoc && summaryDoc.id === activeVolume.summaryDocumentId && (
                  <div className={styles.summaryHint}>
                    <details><summary>卷总结 v{summaryDoc.revision} · {summaryDoc.stale ? "已过期" : summaryDoc.status === "confirmed" ? "已确认" : "待确认"}</summary><p>{summaryDoc.content}</p></details>
                    <p>确认后，后续卷的 AI 策划可参考这份总结。要让正文引用其中的情节，请在记忆查证中登记并确认知情范围。</p>
                    <button
                      className={styles.confirmSummaryBtn}
                      disabled={generatingSummary || summaryDoc.stale || summaryDoc.status === "confirmed" || (readOnly && activeVolume.status !== "closing")}
                      type="button"
                      onClick={async () => {
                        try {
                          await confirmVolumeSummary(activeVolume.id, summaryDoc.id, summaryDoc.revision);
                          setSummaryError("");
                          await reload();
                        } catch (e) { setSummaryError(e instanceof Error ? e.message : "确认失败"); }
                      }}
                    >
                      确认作为跨卷交接
                    </button>
                  </div>
                )}
              </div>
                </>
              ) : (
                <Studio
                  key={activeVolume.id}
                  project={projectId!}
                  volume={activeVolume.id}
                  inline
                  onApplied={reload}
                />
              )}
            </div>
          ) : (
            <div className={styles.empty}>
              选择一个卷查看详情，或创建新卷开始写作
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

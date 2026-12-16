import {
  setHistoryArchived, endMemoryTask, deleteLegacyRun, listChaptersByProject, listVolumes, liveQuery, cancelRun, finishVerified, recoverRun, listRunsByProject,
  listProductionRuns, finishUncertainTask, listPostAdoptionTasks, runChapterMemoryTask,
} from "../features/storage/client";
import { labels, errorText, type Meter } from "../shared/gateway";
import { recoverable } from "../features/production/gatewayRun";
import { useState, useEffect } from "react";
import { useParams } from "react-router";
import type { GenerationRun } from "../features/ai/aiTypes";
import { type ProductionRunRecord } from "../features/production/chapterProduction";
import styles from "./GenerationRunsPage.module.css";
import { useAIConfig } from "../features/ai/useAIConfig";
import type { PostAdoptionTask, ProductionRun } from "../features/production/productionTypes";

const KIND_LABELS: Record<GenerationRun["kind"], string> = {
  retrieval_plan: "检索计划",
  context_pack: "上下文包",
  chapter_generation: "章节生成",
  chapter_summary: "章节记忆",
  volume_summary: "卷总结",
  volume_planning: "卷策划",
  consistency_review: "一致性审查",
};

const KINDS: GenerationRun["kind"][] = [
  "retrieval_plan",
  "context_pack",
  "chapter_generation",
  "chapter_summary",
  "volume_summary",
  "volume_planning",
  "consistency_review",
];

function relativeTime(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return new Date(dateStr).toLocaleDateString();
}

const statusNames: Record<ProductionRun["status"], string> = {
  queued: "排队中", running: "生成中", succeeded: "已完成", failed: "失败", cancelled: "已停止",
  truncated: "已截断", interrupted: "已中断", verify: "结果待核对",
};

function Usage({ meter }: { meter: Meter }) {
  return <div className={styles.usage}>
    <strong>Token · {meter.estimated ? "估算" : "实报"}</strong>
    <span>输入 {meter.input} / 输出 {meter.output} / 缓存 {meter.cached ?? "—"}</span>
    {meter.elapsedMs !== undefined && <span>耗时 {meter.elapsedMs < 1000 ? meter.elapsedMs + " 毫秒" :
      (meter.elapsedMs / 1000).toFixed(2) + " 秒"}</span>}
  </div>;
}

export default function GenerationRunsPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const [runs, setRuns] = useState<GenerationRun[]>([]);
  const [productionRuns, setProductionRuns] = useState<ProductionRunRecord[]>([]);
  const [titles, setTitles] = useState(new Map<string, string>());
  const [runError, setRunError] = useState("");
  const [recovering, setRecovering] = useState<string>();
  const [postTasks, setPostTasks] = useState<PostAdoptionTask[]>([]);
  const [runningTaskId, setRunningTaskId] = useState<string | null>(null);
  const [taskError, setTaskError] = useState("");
  const { config } = useAIConfig();
  const [loading, setLoading] = useState(true);
  const [kindFilter, setKindFilter] = useState<string>("");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [limit, setLimit] = useState(20);
  const [archived, setArchived] = useState(false);
  const tasks = postTasks.filter(task => !!task.archived === archived);

  async function manage(action: () => Promise<void>) {
    if (!projectId) return;
    setRunError("");
    try {
      await action();
      setExpandedId(null);
      setPostTasks(await listPostAdoptionTasks(projectId));
      setRuns(await listRunsByProject(projectId));
    } catch (e) {
      setRunError(e instanceof Error ? e.message : "记录更新失败。");
    }
  }

  useEffect(() => {
    if (!projectId) return;
    const subscription = liveQuery(() => listProductionRuns(projectId, { limit, expandedId, archived }))
      .subscribe(setProductionRuns);
    return () => subscription.unsubscribe();
  }, [projectId, limit, expandedId, archived]);

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    Promise.all([
      listRunsByProject(projectId),
      listChaptersByProject(projectId),
      listVolumes(projectId),
      listPostAdoptionTasks(projectId),
    ]).then(([data, chapters, volumes, tasks]) => {
      if (!cancelled) {
        setRuns(data);
        setTitles(new Map([...chapters.map(c => [c.id, `第 ${c.globalNumber} 章 · ${c.title}`] as const),
          ...volumes.map(v => [v.id, `第 ${v.number} 卷 · ${v.title}`] as const)]));
        setPostTasks(tasks);
        setLoading(false);
      }
    }).catch(() => {
      if (!cancelled) { setTaskError("暂时无法读取生成记录。"); setLoading(false); }
    });
    const timer = setInterval(async () => {
      const tasks = await listPostAdoptionTasks(projectId).catch(() => undefined);
      if (tasks && !cancelled) setPostTasks(tasks);
    }, 15000);
    return () => {
      clearInterval(timer);
      cancelled = true;
    };
  }, [projectId]);

  const filtered = kindFilter
    ? runs.filter((r) => r.kind === kindFilter)
    : runs;

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text);
  };

  if (loading) return <div className={styles.loading}>加载中...</div>;

  return (
    <div className={styles.page}>
      <h1>生成记录</h1>

      <p className={styles.caption}>每次请求都保留输入快照与输出。恢复只读取本机已有结果，不会自动重发。</p>
      <div className={styles.controls}>
        <button className={styles.copyBtn} onClick={() => {
          setExpandedId(null);
          setLimit(20);
          setProductionRuns([]);
          setArchived(!archived);
          setRunError("");
        }}>{archived ? "返回当前记录" : "查看已归档"}</button>
        <span>归档会收起已结束的运行和任务，保留原始输出和采纳凭证。</span>
      </div>
      <h2>{archived ? "已归档运行" : "运行明细"}</h2>
      {runError && <div role="alert" className={styles.taskError}>{runError}</div>}
      {productionRuns.length === 0 ? (
        <div className={styles.emptyCompact}>还没有模型运行。</div>
      ) : (
        <div className={styles.list}>
          {productionRuns.slice(0, limit).map(({ run, artifact, snapshot, candidate }) => (
            <div key={run.id} className={styles.item}>
              <button type="button" aria-expanded={expandedId === run.id}
                className={styles.itemHeader}
                onClick={() => setExpandedId(expandedId === run.id ? null : run.id)}
              >
                <span className={`${styles.statusBadge} ${styles[run.status]}`}>
                  {statusNames[run.status]}
                </span>
                <strong>{snapshot?.refinement?.recheck ? "定向复查" : run.kind ? labels[run.kind] : "章节正文"}</strong>
                <span>{titles.get(run.targetId) ?? run.seed?.title}</span>
                <span className={styles.model}>{run.providerName && run.providerName + " · "}{run.model}</span>
                <span className={styles.time}>{relativeTime(run.createdAt)}</span>
              </button>
              {run.meter && <Usage meter={run.meter} />}
              {run.errorMessage && <div className={styles.warning}>{run.errorCode && !Object.hasOwn(errorText, run.errorCode) ? "旧版运行失败，请检查配置。" :
                  run.errorCode === "missing" && run.status === "verify" ? errorText.missing : run.errorMessage}
                {run.retryAfter ? ` 建议 ${run.retryAfter} 秒后重试。` : ""}</div>}
              <div className={styles.preview}>{artifact?.content.slice(0, 100) ||
                (run.status === "running" ? "等待输出" : "无文字输出")}</div>
              {recoverable(run) && <div className={styles.controls}>
                <span>已保存至事件 {run.seq ?? 0} · {artifact?.content.length ?? 0} 字符</span>
                <button className={styles.copyBtn} disabled={recovering === run.id} onClick={async () => {
                  setRecovering(run.id); setRunError("");
                  try { await recoverRun(run); }
                  catch (e) { setRunError(e instanceof Error ? e.message : "恢复失败"); }
                  finally { setRecovering(undefined); }
                }}>{recovering === run.id ? "正在恢复…" : "恢复输出"}</button>
                <button className={styles.copyBtn} onClick={() => cancelRun(run).catch(e => setRunError(e.message))}>停止请求</button>
                {run.status === "verify" && <button className={styles.copyBtn} onClick={() => {
                  if (window.confirm("已核对供应商记录并结束本次尝试？将保留已有文字。"))
                    void finishVerified(run).catch(e => setRunError(e.message));
                }}>已核对，结束本次尝试</button>}
              </div>}
              {expandedId === run.id && (
                <div className={styles.detail}>
                  {projectId && !["running", "queued", "verify"].includes(run.status) &&
                    <div className={styles.controls}>
                      <button className={styles.copyBtn} disabled={!archived && candidate?.status === "pending"}
                        onClick={() => manage(() => setHistoryArchived(projectId, "run", run.id, !archived))}>
                        {archived ? "取消归档运行" : "归档运行"}
                      </button>
                      {!archived && candidate?.status === "pending" && <span>请先在工作台处理候选稿。</span>}
                    </div>}
                  {candidate?.edit && <details><summary>作者编辑稿 v{candidate.edit.revision}</summary>
                    <pre className={styles.codeBlock}>{candidate.edit.content}</pre></details>}
                  {candidate?.conflicts?.map((edit, i) => <details key={i}><summary>冲突副本 {i + 1}</summary>
                    <pre className={styles.codeBlock}>{edit.content}</pre></details>)}
                  <div className={styles.runMeta}>
                    <span>运行编号 {run.logicalRunId ?? run.id}</span>
                    <span>尝试编号 {run.attemptId ?? "—"}</span>
                    <span>配置 {run.providerId ?? "—"} · 版本 {run.providerVersion ?? "—"}</span>
                    <span>输出上限 {run.maxTokens ?? "—"}</span>
                    <span>目标：{run.targetId}</span>
                    <span>结束原因：{run.finishReason ?? "—"}</span>
                    <span>候选状态：{candidate?.status ?? "未生成"}</span>
                    <span>输入估算：{snapshot?.estimatedInputTokens ?? "—"} tokens</span>
                  </div>
                  <div className={styles.detailSection}>
                    <div className={styles.detailHeader}>
                      <span>实际发送消息与来源修订</span>
                      <button
                        className={styles.copyBtn}
                        onClick={() => copyToClipboard(JSON.stringify(snapshot, null, 2))}
                      >
                        复制
                      </button>
                    </div>
                    <pre className={styles.codeBlock}>{JSON.stringify(snapshot, null, 2)}</pre>
                  </div>
                  <div className={styles.detailSection}>
                    <div className={styles.detailHeader}>
                      <span>{artifact?.isPartial ? "部分输出" : "完整输出"}</span>
                      <button
                        className={styles.copyBtn}
                        onClick={() => copyToClipboard(artifact?.content ?? "")}
                      >
                        复制
                      </button>
                    </div>
                    <pre className={styles.codeBlock}>{artifact?.content ?? ""}</pre>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {productionRuns.length > limit && <button className={styles.more} onClick={() => setLimit(size => size + 20)}>
        查看更早的运行（剩余 {productionRuns.length - limit} 条）
      </button>}
      <h2 className={styles.legacyHeading}>章后任务</h2>
      {taskError && <div className={styles.taskError}>{taskError}</div>}
      {tasks.length === 0 ? (
        <div className={styles.emptyCompact}>还没有章后任务。</div>
      ) : (
        <div className={styles.list}>
          {tasks.map((task) => (
            <div key={task.id} className={styles.item}>
              <div className={styles.itemHeader}>
                <span className={`${styles.statusBadge} ${styles[task.status]}`}>
                  {({ pending: "待处理", running: "执行中", verify: "待核对", stale: "已结束", failed: "失败", succeeded: "已完成" })[task.status]}
                </span>
                <span className={styles.model}>章节记忆</span>
                <span className={styles.model}>尝试 {task.attempts} 次</span>
                <span className={styles.time}>{relativeTime(task.updatedAt)}</span>
              </div>
              <div className={styles.preview}>
                {titles.get(task.chapterId) ?? "来源章节已删除"}{task.errorMessage && " · " + task.errorMessage}
              </div>
              {projectId && (task.status === "succeeded" || task.status === "stale") &&
                <button className={styles.copyBtn} onClick={() => manage(() =>
                  setHistoryArchived(projectId, "task", task.id, !archived))}>{archived ? "取消归档任务" : "归档任务"}</button>}
              {projectId && (task.status === "pending" || task.status === "failed") &&
                <button className={styles.copyBtn} disabled={runningTaskId === task.id} onClick={() => {
                  if (confirm("结束该章后任务？不会请求模型，已有正文和记忆保留。缺失的记忆需回工作台总结并保存。"))
                    void manage(() => endMemoryTask(projectId, task.id, task.updatedAt));
                }}>结束任务</button>}
              {task.status === "verify" && <div className={styles.preview}>
                请求可能已经完成，请先核对服务商记录。结束任务不会补写章节记忆。
                <button className={styles.copyBtn} disabled={runningTaskId === task.id} onClick={async () => {
                  if (!projectId) return;
                  try {
                    await finishUncertainTask(projectId, task.id, task.attemptId);
                    setPostTasks(await listPostAdoptionTasks(projectId));
                    setTaskError("");
                  } catch (e) { setTaskError(e instanceof Error ? e.message : "结束失败"); }
                }}>已核对，结束任务</button>
              </div>}
              {(task.status === "pending" || task.status === "failed" || task.status === "verify") && (
                <button
                  className={styles.copyBtn}
                  disabled={!config || runningTaskId === task.id}
                  onClick={async () => {
                    if (!config || !projectId) return;
                    setRunningTaskId(task.id);
                    setTaskError("");
                    try {
                      await runChapterMemoryTask(config, projectId, task.id, task.status === "verify" ? { attemptId: task.attemptId } : undefined);
                    } catch (error) {
                      setTaskError(error instanceof Error ? error.message : "章后任务执行失败");
                    } finally {
                      setPostTasks(await listPostAdoptionTasks(projectId));
                      setRunningTaskId(null);
                    }
                  }}
                >
                  {runningTaskId === task.id ? "执行中..." : task.status === "verify" ? "已核对，重新请求" : "执行 / 重试"}
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {!archived && <>
      <h2 className={styles.legacyHeading}>旧版调用记录</h2>

      <div className={styles.filterBar}>
        <select
          value={kindFilter}
          onChange={(e) => setKindFilter(e.target.value)}
        >
          <option value="">全部类型</option>
          {KINDS.map((k) => (
            <option key={k} value={k}>
              {KIND_LABELS[k]}
            </option>
          ))}
        </select>
        <span className={styles.count}>{filtered.length} 条记录</span>
      </div>

      {filtered.length === 0 ? (
        <div className={styles.empty}>暂无生成记录。</div>
      ) : (
        <div className={styles.list}>
          {filtered.map((run) => (
            <div key={run.id} className={styles.item}>
              <div
                className={styles.itemHeader}
                onClick={() =>
                  setExpandedId(expandedId === run.id ? null : run.id)
                }
              >
                <span
                  className={`${styles.kindBadge} ${styles[run.kind]}`}
                >
                  {KIND_LABELS[run.kind]}
                </span>
                <span className={styles.model}>{run.model}</span>
                <span className={styles.time}>
                  {relativeTime(run.createdAt)}
                </span>
              </div>
              <div className={styles.preview}>
                {run.output.slice(0, 100)}
                {run.output.length > 100 ? "..." : ""}
              </div>

              {expandedId === run.id && (
                <div className={styles.detail}>
                  <div className={styles.detailSection}>
                    <div className={styles.detailHeader}>
                      <span>输入</span>
                      <button
                        className={styles.copyBtn}
                        onClick={() =>
                          copyToClipboard(JSON.stringify(run.input, null, 2))
                        }
                      >
                        复制
                      </button>
                    </div>
                    <pre className={styles.codeBlock}>
                      {JSON.stringify(run.input, null, 2)}
                    </pre>
                  </div>
                  <div className={styles.detailSection}>
                    <div className={styles.detailHeader}>
                      <span>输出</span>
                      <button
                        className={styles.copyBtn}
                        onClick={() => copyToClipboard(run.output)}
                      >
                        复制
                      </button>
                    </div>
                    <pre className={styles.codeBlock}>{run.output}</pre>
                  </div>
                  <div className={styles.controls}><button className={styles.copyBtn} onClick={() => {
                    if (projectId && confirm("删除这条旧版调用记录中的输入和输出？正文、资料及新版运行记录保留。"))
                      void manage(() => deleteLegacyRun(projectId, run.id));
                  }}>删除旧版记录</button></div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      </>}
    </div>
  );
}

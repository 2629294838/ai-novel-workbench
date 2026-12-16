import { useEffect, useState } from "react";
import { changeVectors, getVectorStatus } from "../features/storage/client";
import { localModel, type VectorAction } from "../features/memory/vectorTypes";
import styles from "./MemoryPage.module.css";

const label = {
  off: "已关闭",
  waiting: "等待构建",
  building: "构建中",
  ready: "可用",
  failed: "构建失败",
  cancelled: "已取消",
};
type Status = Awaited<ReturnType<typeof getVectorStatus>>;
type Props = { project: string; revision: number; onChange: (enabled: boolean) => void };
export function VectorPanel({ project, revision, onChange }: Props) {
  const [data, setData] = useState<Status>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [serial, refresh] = useState(0);
  const working = data?.state === "waiting" || data?.state === "building";
  useEffect(() => {
    if (busy) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const status = await getVectorStatus(project);
        if (!alive) return;
        setData(status);
        if (status.enabled) timer = setTimeout(read, ["building", "waiting"].includes(status.state) ? 700 : 5000);
      } catch {
        if (alive) setError("暂时无法读取语义索引，请检查本地服务。");
      }
    }
    void read();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [project, revision, busy, serial]);
  const scope = data
    ? "《" +
      data.title +
      "》的全部已保存正文、已确认记忆和后续修订，当前约 " +
      data.characters.toLocaleString() +
      " 字"
    : "";
  async function apply(action: VectorAction) {
    if (busy || !data) return;
    if (
      action === "enableSettings" &&
      !confirm(
        "为" +
          scope +
          "，以及本书所有已授权用于正文的设定和后续修订启用本机语义检索？包含各卷与限定章段的 " +
          data.settingCount +
          " 个片段，约 " +
          data.settingCharacters +
          " 字。短版仅编码短版。文本和查询由本机 Ollama 的 " +
          localModel +
          " 处理。",
      )
    )
      return;
    if (
      action === "excludeSettings" &&
      !confirm("停止编码并删除本书设定向量？保留全文索引和引用许可。有正文或记忆时将重建其向量。")
    )
      return;
    if (
      action === "enable" &&
      !confirm(
        "为" +
          scope +
          "启用本机语义检索？\n文本和查询将交给本机 Ollama（127.0.0.1:11434）的 " +
          localModel +
          "。可随时关闭并清除索引。",
      )
    )
      return;
    if (
      action === "clear" &&
      !confirm("关闭并清除《" + data.title + "》的向量索引？保留正文、已确认记忆、全文索引和已有备份。")
    )
      return;
    setBusy(true);
    setError("");
    try {
      const status = await changeVectors(project, action);
      setData({ ...status, title: data.title });
      onChange(status.enabled);
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败，请重试。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className={styles.vector} aria-label="本机语义检索">
      <div className={styles.row}>
        <h2>语义检索</h2>
        {data && <small aria-live="polite">{label[data.state]}</small>}
      </div>
      <p>记得情节，忘了原句？用自己的话找回有关段落。语义相近也可能指向其他事件，请核对引文。</p>
      {data && (
        <>
          {working && (
            <>
              <progress aria-label="向量索引进度" value={data.done} max={data.total || 1} />
              <p>
                {data.done} / {data.total} 条 · 已复用 {data.cached} 条
              </p>
            </>
          )}
          {data.message && <p role="status">{data.message}。可继续使用全文检索。</p>}
          <details>
            <summary>
              仅在本机处理 · {data.bytes ? (data.bytes / 1048576).toFixed(2) + " MiB" : "查看范围"}
            </summary>
            <p>
              {scope}。索引与检索词由本机 Ollama
              处理，不使用写作模型的密钥。关闭后停止请求，清除可删除当前书库中的向量。已经交给模型的内容无法撤回。
            </p>
            <p>127.0.0.1:11434 · {localModel}</p>
            {data.generation && (
              <p>
                索引 {data.generation.slice(0, 8)} · 模型 {data.digest?.slice(0, 8)}
                <br />
                本次构建 {data.tokens} Token · 复用 {data.cached} 条
              </p>
            )}
          </details>
          <div className={styles.row}>
            {data.enabled ? (
              <>
                <button disabled={busy} onClick={() => apply("disable")}>
                  关闭语义检索
                </button>
                {working ? (
                  <button disabled={busy} onClick={() => apply("cancel")}>
                    取消构建
                  </button>
                ) : (
                  <button disabled={busy} onClick={() => apply("rebuild")}>
                    重建向量
                  </button>
                )}
              </>
            ) : (
              <button
                disabled={busy || !data.characters}
                className={styles.primary}
                onClick={() => apply("enable")}
              >
                启用本机语义检索
              </button>
            )}
            {(data.enabled || data.bytes > 0) && (
              <button disabled={busy} className={styles.erase} onClick={() => apply("clear")}>
                清除向量
              </button>
            )}
          </div>
          {(data.settingCount > 0 || data.includeSettings) && (
            <>
              <p>
                设定 · {data.settingCount} 个片段，约 {data.settingCharacters} 字 ·{" "}
                {data.includeSettings ? (data.enabled ? "已加入语义索引" : "已关闭，保留缓存") : "仅用全文"}
              </p>
              <div className={styles.row}>
                {(!data.includeSettings || !data.enabled) && (
                  <button disabled={working || busy || !data.settingCount} onClick={() => apply("enableSettings")}>
                    {data.enabled ? "加入设定向量" : "启用语义检索并包含设定"}
                  </button>
                )}
                {data.includeSettings && (
                  <button disabled={busy} onClick={() => apply("excludeSettings")}>
                    移除设定向量
                  </button>
                )}
              </div>
            </>
          )}
          {!data.characters && !data.enabled && !data.settingCount && <p>先保存正文、确认设定或重建全文索引。</p>}
        </>
      )}
      {error && (
        <p role="alert">
          {error}{" "}
          <button
            onClick={() => {
              setError("");
              refresh((s) => s + 1);
            }}
          >
            重新读取
          </button>
        </p>
      )}
    </section>
  );
}

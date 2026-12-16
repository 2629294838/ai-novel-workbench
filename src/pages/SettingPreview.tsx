import { useEffect, useState } from "react";
import { Link } from "react-router";
import { getSettingChoices } from "../features/storage/client";
import type { ContextPack } from "../features/workbench/workbenchTypes";
import type { Adjustments, SettingChoice } from "../features/memory/settings";
import styles from "./SettingPanel.module.css";

type Props = { pack: ContextPack; disabled: boolean; update: (next: Adjustments) => void };
type Selected = NonNullable<ContextPack["memory"]>["selections"][number];
function adjust(pack: ContextPack, key: string, action: "include" | "exclude" | "pin" | "unpin") {
  const { include = [], exclude = [], pin = [] } = pack.memory?.adjustments ?? {};
  const next = (list: string[], add: boolean) =>
    add ? [...new Set([...list, key])] : list.filter((k) => k !== key);
  return {
    include: next(include, action === "include" || (action !== "exclude" && include.includes(key))),
    exclude: next(exclude, action === "exclude"),
    pin: next(pin, action === "pin"),
  };
}
export function SourceActions({ pack, item, disabled, update }: Props & { item: Selected }) {
  const key = item.settingKey!,
    pinned = pack.memory?.adjustments?.pin?.includes(key);
  const path = (sourceId: string) =>
    "/projects/" +
    pack.projectId +
    (sourceId === pack.volumeId ? "/volumes?volume=" : "/library?document=") +
    encodeURIComponent(sourceId);
  return (
    <div className={styles.picker}>
      <p>
        {pack.memory?.trace?.added.includes(key) && "混合新增 · "}
        <Link to={path(item.sourceId!)}>原资料 v{item.revision} ↗</Link> · 许可 v{item.permission} · {item.scope}{" "}
        · {item.start}–{item.end} · {item.tokens} Token {item.required ? "· 必读" : ""}
      </p>
      {item.duplicates?.map((d) => (
        <Link key={d.settingKey} to={path(d.sourceId)}>
          相同出处 v{d.revision} · {d.start}–{d.end} ↗{" "}
        </Link>
      ))}
      {(!item.required || pinned) && (
        <div className={styles.row}>
          <button disabled={disabled} onClick={() => update(adjust(pack, key, pinned ? "unpin" : "pin"))}>
            {pinned ? "取消钉选" : "本次钉选"}
          </button>
          {!pinned && (
            <button disabled={disabled} onClick={() => update(adjust(pack, key, "exclude"))}>
              本次移除
            </button>
          )}
        </div>
      )}
    </div>
  );
}
export function SettingPreview({ pack, disabled, update }: Props) {
  const [open, setOpen] = useState(false),
    [filter, setFilter] = useState(""),
    [error, setError] = useState("");
  const [items, setItems] = useState<SettingChoice[]>([]);
  const { projectId, id, memory } = pack;
  useEffect(() => {
    if (!open) return;
    let live = true;
    const timer = setTimeout(
      () =>
        getSettingChoices(projectId, id, filter, true)
          .then((d) => {
            if (live) {
              setItems(d);
              setError("");
            }
          })
          .catch((e) => {
            if (live) setError(e.message);
          }),
      150,
    );
    return () => {
      clearTimeout(timer);
      live = false;
    };
  }, [open, filter, projectId, id]);
  const kept = new Set(
    memory?.selections.flatMap((s) => [s.settingKey, ...(s.duplicates?.map((d) => d.settingKey) ?? [])]),
  );
  const choices = items.filter((c) => !kept.has(c.key) && !c.fixed);
  const changes = Object.values(memory?.adjustments ?? {}).some((a) => a.length);
  const counts = new Map<string, number>();
  for (const o of pack.omitted) counts.set(o.reason, (counts.get(o.reason) ?? 0) + 1);
  return (
    <div className={styles.picker}>
      <div className={styles.row}>
        <button disabled={disabled && !open} onClick={() => setOpen(!open)} aria-expanded={open}>
          {open ? "关闭补入" : "搜索补入"}
        </button>
        <button disabled={disabled || !changes} onClick={() => update({})}>
          恢复自动选择
        </button>
        <Link to={"/projects/" + projectId + "/library"}>管理正文引用 ↗</Link>
      </div>
      {open && (
        <>
          <input
            type="search"
            aria-label="搜索可用设定"
            value={filter}
            placeholder="输入原句或检索别名"
            onChange={(e) => setFilter(e.target.value)}
          />
          {error ? (
            <p role="alert">{error}</p>
          ) : !choices.length ? (
            <p>未找到其他可用设定，可尝试更具体的词。</p>
          ) : (
            choices.map((c) => (
              <article key={c.key}>
                <strong>
                  {c.title} · {c.scope}
                </strong>
                <p>{c.excerpt}</p>
                <div className={styles.row}>
                  <span>
                    {c.reason} · v{c.revision} · {c.start}–{c.end}
                  </span>
                  <button disabled={disabled} onClick={() => update(adjust(pack, c.key, "include"))}>
                    本次补入
                  </button>
                </div>
              </article>
            ))
          )}
        </>
      )}
      {counts.size > 0 && (
        <details>
          <summary>查看排除原因 · {pack.omitted.length}</summary>
          {[...counts].map(([reason, n]) => (
            <p key={reason}>
              {reason} · {n}
            </p>
          ))}
        </details>
      )}
    </div>
  );
}

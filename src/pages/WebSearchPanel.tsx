import { useEffect, useEffectEvent, useState } from "react";
import { api } from "../features/ai/gateway";
import type { useWebSearch } from "../features/ai/useWebSearch";
import {
  engines,
  engine,
  webResult,
  keyState,
  type KeyedEngine,
  type KeyState,
  type WebResult,
} from "../shared/webSearch";
import css from "./AssistantPage.module.css";

function SearchKey({ provider, disabled }: { provider: KeyedEngine; disabled: boolean }) {
  const path = "/v1/search/keys/" + provider;
  const [state, setState] = useState<KeyState>();
  const [key, setKey] = useState("");
  const [storage, setStorage] = useState("session");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    let active = true;
    void api(path)
      .then(keyState.parse)
      .then((status) => {
        if (active) setState(status);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [path]);
  const configured = state && state.storage !== "none";
  async function change(remove: boolean) {
    if (remove && !confirm("删除当前搜索密钥？如果是临时覆盖，将恢复此前保存的系统密钥。")) return;
    setError("");
    setBusy(true);
    try {
      const result = await api(
        path,
        remove ? "DELETE" : "PUT",
        remove ? undefined : { key: key.trim(), storage },
      );
      setState(keyState.parse(result));
      setKey("");
      setEditing(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败，请重试。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className={css.keyBox}>
      {error && <p role="alert">{error}</p>}
      {configured && (
        <div className={css.row}>
          <small>{state.storage === "system" ? "已存入系统凭据库" : "本次服务已配置"}</small>
          <button
            disabled={busy || disabled}
            onClick={() => {
              setEditing(!editing);
              setKey("");
            }}
          >
            {editing ? "取消更换" : "更换密钥"}
          </button>
          <button disabled={busy || disabled} onClick={() => void change(true)}>
            删除密钥
          </button>
        </div>
      )}
      {!state && !error && <small>正在读取搜索配置…</small>}
      {((!configured && (!!state || !!error)) || editing) && (
        <>
          <p>
            使用独立的搜索密钥，服务商可能按量计费。
            <a
              target="_blank"
              rel="noopener noreferrer"
              href={provider === "bocha" ? "https://open.bochaai.com/" : "https://app.tavily.com/"}
            >
              获取密钥 ↗
            </a>
          </p>
          <input
            type="password"
            autoComplete="off"
            aria-label="搜索密钥"
            placeholder="填写搜索服务 API Key"
            value={key}
            disabled={busy || disabled}
            onChange={(e) => setKey(e.target.value)}
          />
          <div className={css.row}>
            <select
              aria-label="搜索密钥保存方式"
              disabled={busy || disabled}
              value={storage}
              onChange={(e) => setStorage(e.target.value)}
            >
              <option value="session">仅本次服务</option>
              <option value="system">系统凭据库</option>
            </select>
            <button disabled={disabled || busy || !key.trim()} onClick={() => void change(false)}>
              保存密钥
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function Source({ item }: { item: WebResult }) {
  return (
    <div className={css.source}>
      <a target="_blank" rel="noopener noreferrer" href={item.url}>
        {item.title} ↗
      </a>
      <small>
        {new URL(item.url).hostname} · {engines[item.provider].split(" · ")[0]}
        {item.published ? " · 发布 " + item.published.slice(0, 10) : ""} · 查询{" "}
        {new Date(item.checked).toLocaleDateString("zh-CN")}
      </small>
      <p>{item.excerpt || "来源未提供摘要，请打开原文核对。"}</p>
    </div>
  );
}

export function WebSources({ items }: { items: WebResult[] }) {
  const parsed = webResult.array().max(5).safeParse(items);
  if (!parsed.success || !parsed.data.length) return null;
  return (
    <details className={css.webSources}>
      <summary>本轮联网来源 · {parsed.data.length}</summary>
      {parsed.data.map((item, i) => (
        <div key={i}>
          <strong>[网{i + 1}]</strong>
          <Source item={item} />
        </div>
      ))}
    </details>
  );
}

export function WebSearchPanel({
  search,
  input,
  disabled,
  close,
  off,
}: {
  search: ReturnType<typeof useWebSearch>;
  input: string;
  disabled: boolean;
  close: () => void;
  off: () => void;
}) {
  const dismiss = useEffectEvent(close);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) dismiss();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, []);
  const state = search.current;
  if (!state) return null;
  const { provider, query, result, loading, indices, error } = state;
  return (
    <>
      <div className={css.row}>
        <h3>联网搜索</h3>
        <button onClick={close} aria-label="关闭搜索侧栏">
          ×
        </button>
      </div>
      <div className={css.research}>
        <label>
          搜索服务
          <select
            aria-label="搜索服务"
            value={provider}
            disabled={disabled || loading}
            onChange={(e) => search.selectProvider(engine.parse(e.target.value))}
          >
            {Object.entries(engines).map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
        {provider === "openalex" ? (
          <p>检索学术论文与文献，有些条目仅提供题名。查普通网页请选择博查或 Tavily。</p>
        ) : (
          <SearchKey key={provider} provider={provider} disabled={!!loading || disabled} />
        )}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!disabled) void search.find();
          }}
        >
          <div className={css.row}>
            <label htmlFor="search-keywords">核对关键词</label>
            <button
              type="button"
              disabled={disabled || loading || !input.trim()}
              onClick={() => search.suggest(input)}
            >
              从输入框提词
            </button>
          </div>
          <input
            id="search-keywords"
            autoComplete="off"
            type="search"
            placeholder="例如 宋代 驿传 换马"
            maxLength={160}
            disabled={disabled || loading}
            value={query}
            onChange={(e) => search.reset({ query: e.target.value })}
          />
          <p>点击查询后只向搜索服务发送上方关键词。请先删去私密设定。</p>
          <div className={css.row}>
            {loading ? (
              <button
                key="stop"
                type="button"
                onClick={(e) => {
                  e.preventDefault();
                  search.cancel();
                }}
              >
                取消查询
              </button>
            ) : (
              <button key="query" type="submit" className={css.primary} disabled={disabled || !query.trim()}>
                查询
              </button>
            )}
            <button type="button" onClick={off} disabled={disabled}>
              关闭联网
            </button>
            {result && (
              <button type="button" disabled={disabled} onClick={() => search.reset({ query: "" })}>
                清空结果
              </button>
            )}
          </div>
        </form>
        {loading && <p role="status">正在查询…</p>}
        {error && (
          <div className={css.alert} role="alert">
            {error}
          </div>
        )}
        {result &&
          (!result.results.length ? (
            <p role="status">未找到结果。可精简关键词或更换服务。</p>
          ) : (
            <>
              <div className={css.pickBar}>
                <p>下次发送时附上所选摘要与出处，最多 5 项。15 分钟内有效，修改关键词或服务会清空结果。</p>
                <button disabled={disabled} className={css.primary} onClick={close}>
                  {indices.length ? "引用 " + indices.length + " 项，返回对话" : "返回对话"}
                </button>
              </div>
              {result.results.map((item, i) => (
                <article key={item.url}>
                  <label>
                    <input
                      type="checkbox"
                      aria-label={"引用 " + item.title}
                      checked={indices.includes(i)}
                      disabled={disabled || (!indices.includes(i) && indices.length >= 5)}
                      onChange={() => search.toggle(i)}
                    />
                    {indices.includes(i) ? "已选 [网" + (indices.indexOf(i) + 1) + "]" : "选用此来源"}
                  </label>
                  <Source item={item} />
                </article>
              ))}
            </>
          ))}
      </div>
    </>
  );
}

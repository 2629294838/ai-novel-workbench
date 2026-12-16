import MenuButton from "../components/AppShell/MenuButton";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { api, GatewayError } from "../features/ai/gateway";
import { getLibrary, watchConfig } from "../features/ai/aiStore";
import { resolveProfile, type Library } from "../shared/gateway";
import { useProjects } from "../features/projects/useProjects";
import {
  assistantKind,
  assistantProfile,
  type Purpose,
  states,
  type AssistantRequest as Request,
  type Room,
  type Thread,
  type Proposal,
  type Message,
  type Scope,
} from "../shared/assistant";
import { webResult } from "../shared/webSearch";
import { useWebSearch } from "../features/ai/useWebSearch";
import { WebSearchPanel, WebSources } from "./WebSearchPanel";
import { SettingPanel } from "./SettingPanel";
import css from "./AssistantPage.module.css";

const call = (body: Request) => api("/v1/workspace/assistant", "POST", body) as Promise<Room>;
const path = (p?: string) => (p ? "/projects/" + p + "/assistant" : "/assistant");
const route = (t: Thread) => path(t.projectId) + "?thread=" + encodeURIComponent(t.id);
type Run = (r: Request) => Promise<Room | undefined>;
const errorOf = (e: unknown) => (e instanceof Error ? e.message : "操作未完成，请刷新核对。");

function useAssistantLibrary() {
  const [library, setLibrary] = useState<Library | null>();
  useEffect(() => {
    let revision = 0;
    const refresh = async () => {
      const current = ++revision;
      const next = await getLibrary().catch(() => null);
      if (current === revision) setLibrary(next);
    };
    void refresh();
    const stop = watchConfig(refresh);
    return () => {
      revision++;
      stop();
    };
  }, []);
  return library;
}

export default function AssistantPage() {
  const { projectId } = useParams();
  const [params] = useSearchParams();
  return (
    <Studio
      key={projectId}
      project={projectId}
      initial={params.get("thread") ?? undefined}
      volume={params.get("volume") ?? undefined}
    />
  );
}
export function Studio({
  project,
  initial,
  volume,
  inline = false,
  onApplied,
}: {
  project?: string;
  initial?: string;
  volume?: string;
  inline?: boolean;
  onApplied?: () => void;
}) {
  const navigate = useNavigate();
  const { projects } = useProjects();
  const [loaded, setRoom] = useState<Room & { previewWeb?: string }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [archive, setArchive] = useState(false);
  const [find, setFind] = useState("");
  const [collapsed, setCollapsed] = useState(false);
  const [panel, setPanel] = useState<
    "search" | "history" | "references" | "results" | "decisions" | undefined
  >();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const library = useAssistantLibrary();
  const [switchNote, setSwitchNote] = useState("");
  const t = loaded?.thread;
  const ticket = useRef<symbol>(undefined);
  const end = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const input = t ? (drafts[t.id] ?? "") : "";
  const fill = (val: string) => {
    if (t) setDrafts((old) => ({ ...old, [t.id]: val }));
  };
  const activeId = t?.id;
  const search = useWebSearch(t?.archived ? undefined : activeId, project);
  const webSignature = JSON.stringify(search.selection);
  const room =
    loaded?.purpose === "chat" && loaded.previewWeb !== webSignature
      ? { ...loaded, referenceToken: undefined, purpose: undefined, sources: undefined, selected: undefined }
      : loaded;
  const closeSearch = () => {
    search.cancel();
    setPanel(undefined);
  };
  const disableSearch = () => {
    search.disable();
    if (panel === "search") setPanel(undefined);
  };
  const [reading, setReading] = useState(false);
  const stick = useRef(true);
  const previous = useRef<{ thread?: string; message?: string; streamed: boolean } | undefined>(undefined);
  const last = t?.messages.at(-1);
  const running = t?.running;
  const threadId = initial;
  const pendingKind = running?.kind;
  useEffect(() => {
    const seq = (ticket.current = Symbol());
    void call({ action: "open", project, volume, thread: threadId })
      .then((result) => {
        if (ticket.current !== seq) return;
        setRoom(result);
        setSwitchNote("");
        setError("");
        setBusy(false);
        if (result.thread?.proposal) setPanel("results");
      })
      .catch((e) => {
        if (ticket.current === seq) {
          setError(errorOf(e));
          setBusy(false);
        }
      });
    return () => {
      ticket.current = undefined;
    };
  }, [project, volume, threadId]);
  useEffect(() => {
    if (!pendingKind || !activeId) return;
    let done = false;
    let timeout: number;
    async function poll() {
      try {
        const sequence = ticket.current;
        const next = await call({ action: "list", project, thread: activeId });
        if (done) return;
        if (sequence !== ticket.current) {
          timeout = window.setTimeout(poll, 420);
          return;
        }
        setRoom(next);
        if (!next.thread?.running) {
          if (pendingKind === "draft" && next.thread?.proposal) setPanel("results");
          return;
        }
      } catch (e) {
        if (!done) setError(errorOf(e));
      }
      if (!done) timeout = window.setTimeout(poll, 420);
    }
    timeout = window.setTimeout(poll, 230);
    return () => {
      done = true;
      clearTimeout(timeout);
    };
  }, [running?.id, pendingKind, activeId, project]);
  function latest() {
    stick.current = true;
    if (end.current) end.current.scrollTop = end.current.scrollHeight;
    setReading(false);
  }
  useLayoutEffect(() => {
    const field = ref.current;
    if (!field) return;
    field.style.height = "auto";
    field.style.height = field.scrollHeight + "px";
  }, [activeId, input]);
  useLayoutEffect(() => {
    const scroller = end.current;
    const prev = previous.current;
    const sameThread = prev && prev.thread === activeId;
    if (!sameThread) stick.current = true;
    previous.current = { thread: activeId, message: last?.id, streamed: !!t?.partial };
    if (!scroller || !stick.current) return;
    // Long, non-streamed replies should open at the beginning, so the author can start reading immediately.
    const reply = scroller.lastElementChild;
    if (
      sameThread &&
      !prev.streamed &&
      last?.role === "assistant" &&
      prev.message !== last.id &&
      reply &&
      reply.clientHeight > scroller.clientHeight + 80
    ) {
      stick.current = false;
      scroller.scrollTop += reply.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 12;
    } else scroller.scrollTop = scroller.scrollHeight;
  }, [activeId, last?.id, last?.role, t?.partial, input, running?.id]);
  useEffect(() => {
    const node = end.current;
    if (!node) return;
    const resize = new ResizeObserver(() => {
      if (stick.current) node.scrollTop = node.scrollHeight;
      setReading(node.scrollHeight - node.scrollTop - node.clientHeight > 70);
    });
    resize.observe(node);
    return () => resize.disconnect();
  }, []);
  const run: Run = async (r) => {
    if (busy) return;
    const seq = (ticket.current = Symbol());
    setError("");
    setBusy(true);
    try {
      const referenceToken =
        (r.action === "send" && room?.purpose === "chat") ||
        (r.action === "organize" && room?.purpose === "draft")
          ? room.referenceToken
          : undefined;
      const web =
        r.action === "send" || (r.action === "preview" && r.purpose === "chat")
          ? search.selection
          : undefined;
      const next = await call({ project, thread: t?.id, revision: t?.updatedAt, referenceToken, web, ...r });
      if (seq !== ticket.current) return;
      if (r.action === "model") {
        const notice = room?.referenceToken ? "取材预览已失效，请重新预览。" : "";
        setSwitchNote(
          (r.profileId ? "仅本会话生效。下次请求会把相关对话和取材发给所选模型。" : "已恢复跟随 AI 配置。") +
            notice,
        );
      } else setSwitchNote("");
      if (r.action === "send") {
        fill("");
        latest();
        if (search.current) search.reset({ query: "" });
      }
      if (["clear", "archive", "remove", "branch", "new", "open", "apply"].includes(r.action))
        search.disable();
      if (r.action === "preview") {
        if (panel === "search") search.cancel();
        setPanel("references");
      }
      if (next.thread?.projectId && next.thread.projectId !== project) {
        navigate(route(next.thread), { replace: true });
        return next;
      }
      if (r.action === "apply") onApplied?.();
      if (r.action === "new" || r.action === "branch" || r.action === "open" || r.action === "remove") {
        setArchive(false);
        setFind("");
        setPanel(next.thread?.proposal ? "results" : undefined);
        if (!inline) navigate(next.thread ? route(next.thread) : path(project), { replace: true });
        else if (r.action === "branch" && next.thread) navigate(route(next.thread));
      }
      if (r.action === "archive") {
        setArchive(!!next.thread?.archived);
        setPanel(undefined);
      }
      if (
        ["apply", "discard", "clear", "delete", "send", "retry", "edit", "dismiss"].includes(r.action) &&
        !next.thread?.proposal
      )
        setPanel(undefined);
      if (r.action === "organize" && next.thread?.proposal && !next.thread.running) setPanel("results");
      setRoom(r.action === "preview" ? { ...next, previewWeb: JSON.stringify(web) } : next);
      return next;
    } catch (e) {
      if (seq === ticket.current) {
        const unsupported = r.action === "model" && e instanceof GatewayError && e.code === "invalid";
        setError(
          unsupported
            ? "未切换模型。请确认本机服务已升级至 6.1.0 或更高版本。保存输入、等待生成结束后，重新运行 npm run dev。"
            : errorOf(e),
        );
      }
    } finally {
      if (seq === ticket.current) setBusy(false);
    }
  };
  const start = () => run({ action: "new" });
  const open = (id: string) => run({ action: "open", thread: id });
  const send = () => {
    if (!input.trim() || busy || running || search.current?.loading) return;
    if (t?.proposal && !confirm("继续聊天会清除当前未采纳草案，包括正在编辑的内容。继续吗？")) return;
    void run({ action: "send", text: input });
  };
  const toggle = (v: typeof panel) => {
    if (panel === "search") search.cancel();
    setPanel(panel === v ? undefined : v);
  };
  const profile = (purpose: Purpose) =>
    library && assistantProfile(library, assistantKind(t?.volumeId, purpose), project, t?.models?.[purpose]);
  const model = profile("chat");
  const organizer = profile("draft");
  const profileCount = library?.profiles.filter((p) => !p.projectId || p.projectId === project).length;
  const full = !!project;
  const locked = busy || !!running;
  const preview = (purpose: "chat" | "draft") =>
    run({ action: "preview", purpose, text: purpose === "chat" ? input.trim() || undefined : undefined });
  const scopeLabel = room?.volume ? "当前卷 · " + room.volume : (room?.book ?? "自由构思");
  const newIdea = full ? "下一步，让故事走向哪里？" : "从一个念头开始";
  const welcome = (
    <div className={css.intro}>
      <span className={css.art} aria-hidden>
        ✧
      </span>
      <h2>{newIdea}</h2>
      <p>
        {full
          ? "可以一起梳理人物动机，回看未收的伏笔，或推敲下一卷的转折。"
          : "一句设想、一个人物、一场梦都可以。我们先聊清楚，再把你选定的内容整理成书。"}
      </p>
      {!t ? (
        <button className={css.primary} disabled={busy || !room} onClick={start}>
          {project ? "开始作品讨论" : "开始自由构思"}
        </button>
      ) : (
        <div className={css.row}>
          {(full
            ? ["看看未解的伏笔", "推敲下一卷大纲", "检查人物动机"]
            : ["我有一个模糊的故事开头", "想先从人物开始", "一起推敲世界规则"]
          ).map((s) => (
            <button
              key={s}
              onClick={() => {
                fill(s);
                ref.current?.focus();
              }}
            >
              {s}
            </button>
          ))}
        </div>
      )}
    </div>
  );
  return (
    <section
      className={css.studio + " " + (inline ? css.inline : "")}
      aria-label="AI 创作助手"
      onKeyDown={(e) => {
        if (e.key === "Escape" && panel !== "search") setPanel(undefined);
      }}
    >
      <div className={css.frame} data-collapsed={collapsed}>
        {!inline && (
          <aside className={css.history + " " + (panel === "history" ? css.show : "")}>
            <div className={css.row}>
              <button disabled={busy} onClick={start} className={css.primary}>
                ＋ 新建对话
              </button>
              <button aria-pressed={archive} onClick={() => setArchive(!archive)}>
                {archive ? "返回" : "已归档"}
              </button>
            </div>
            <input
              aria-label="搜索会话"
              value={find}
              onChange={(e) => setFind(e.target.value)}
              placeholder="搜索会话名称"
            />
            <div className={css.sessions}>
              {room?.threads
                .filter(
                  (v) =>
                    !!v.archived === archive && v.title.toLowerCase().includes(find.trim().toLowerCase()),
                )
                .map((v) => (
                  <button
                    key={v.id}
                    aria-current={v.id === activeId}
                    disabled={busy}
                    onClick={() => open(v.id)}
                  >
                    <strong>
                      {v.pinned ? "★ " : ""}
                      {v.title}
                    </strong>
                    <small>
                      {v.running ? "生成中" : v.count + " 条消息"} ·{" "}
                      {new Date(v.updatedAt).toLocaleDateString("zh-CN")}
                    </small>
                  </button>
                ))}
            </div>
            <p>
              {room?.threads.some((v) => !!v.archived === archive)
                ? ""
                : archive
                  ? "暂无归档会话"
                  : "还没有对话"}
            </p>
            <button className={css.narrow} onClick={() => setPanel(undefined)}>
              收起会话
            </button>
          </aside>
        )}
        <div className={css.paper}>
          <div className={css.toolbar}>
            {!inline && (
              <>
                <MenuButton/>
                <button className={css.narrow} onClick={() => toggle("history")}>
                  会话
                </button>
                <button
                  className={css.collapse}
                  aria-label={collapsed ? "展开会话列表" : "收起会话列表"}
                  aria-expanded={!collapsed}
                  title={collapsed ? "展开会话列表" : "收起会话列表"}
                  onClick={() => setCollapsed(!collapsed)}
                >
                  <svg
                    width="18"
                    height="18"
                    viewBox="0 0 20 20"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    aria-hidden="true"
                  >
                    <rect x="1.75" y="2.75" width="16.5" height="14.5" rx="2" />
                    <path d="M7 3v14" />
                    <path d={collapsed ? "M11 7l3 3-3 3" : "M14 7l-3 3 3 3"} />
                  </svg>
                </button>
                <select
                  aria-label="讨论范围"
                  value={project ?? ""}
                  onChange={(e) => navigate(path(e.target.value))}
                >
                  <option value="">自由构思 · 未建书</option>
                  {projects.map((p) => (
                    <option value={p.id} key={p.id}>
                      {p.title}
                    </option>
                  ))}
                </select>
              </>
            )}
            <div className={css.title}>
              {(inline || t?.volumeId) && <small>{scopeLabel}</small>}
              <h3 title={t?.title}>{t?.title ?? "AI 创作助手"}</h3>
            </div>
            {t && (
              <>
                {inline && <Link to={route(t)}>在助手中打开 ↗</Link>}
                {project && (
                  <button onClick={() => toggle("references")} aria-pressed={panel === "references"}>
                    参考资料
                  </button>
                )}
                {project && (
                  <button onClick={() => toggle("decisions")} aria-pressed={panel === "decisions"}>
                    创作决定 {room?.decisions.length}
                  </button>
                )}
                {t.proposal && <button onClick={() => toggle("results")}>查看草案</button>}
                <ThreadMenu key={t.id} t={t} disabled={locked} run={run} inline={inline} />
              </>
            )}
            {!inline && (
              <Link className={css.close} to={project ? "/projects/" + project + "/volumes" : "/projects"}>
                关闭助手
              </Link>
            )}
          </div>
          {error && (
            <div role="alert" className={css.alert}>
              {error}{" "}
              <button
                onClick={() => run({ action: "open", thread: activeId, volume: inline ? volume : undefined })}
              >
                刷新会话
              </button>
            </div>
          )}
          {t?.notice && (
            <div role="status" className={css.notice}>
              {t.notice}
              {project && t.lastApplied && (
                <>
                  <Link to={"/projects/" + project + "/library"}>查看资料库</Link>
                  <SettingPanel project={project} volume={t.volumeId} label="核对写作约束" />
                </>
              )}
            </div>
          )}
          {t?.error && (
            <div className={css.alert} role="alert">
              {t.error}
              {t.partial && (
                <details>
                  <summary>查看未采纳输出</summary>
                  <p>{t.partial}</p>
                </details>
              )}
            </div>
          )}
          <div
            className={css.scroll}
            aria-label="对话内容"
            role="region"
            ref={end}
            onScroll={(e) => {
              const node = e.currentTarget;
              stick.current = node.scrollHeight - node.clientHeight - node.scrollTop < 70;
              setReading(!stick.current);
            }}
          >
            {!t?.messages.length && welcome}
            {t?.messages.map((m) => (
              <Bubble key={m.id} m={m} t={t} run={run} disabled={locked || !!t.archived} />
            ))}
            {running && (
              <p role="status" className={css.streaming}>
                {running.kind === "draft" ? "正在整理有原话依据的内容…" : t?.partial || "正在思考…"}
              </p>
            )}
          </div>
          {t && !t.archived && (
            <div className={css.composer}>
              <div className={css.controlLine}>
                {library && <ModelSelectors t={t} library={library} disabled={locked} run={run} />}
                <div className={css.online}>
                  <button
                    role="switch"
                    aria-checked={!!search.current}
                    aria-label="联网搜索"
                    disabled={busy || (!!running && !search.current)}
                    onClick={() => {
                      if (search.current) disableSearch();
                      else {
                        search.enable(input);
                        setPanel("search");
                      }
                    }}
                  >
                    <span aria-hidden />
                    联网搜索
                  </button>
                  {search.current && (
                    <button
                      disabled={locked}
                      aria-pressed={panel === "search"}
                      onClick={() => toggle("search")}
                    >
                      {search.selection ? "已选 " + search.selection.indices.length + " 项" : "查资料"}
                    </button>
                  )}
                </div>
                {reading && (
                  <button className={css.jump} onClick={latest}>
                    ↓ 回到最新
                  </button>
                )}
              </div>
              {switchNote && <small role="status">{switchNote}</small>}
              <div className={css.row + " " + css.previews}>
                {library === undefined ? (
                  <small>读取模型中…</small>
                ) : !model || !organizer ? (
                  <>
                    <small>
                      {!library
                        ? "模型列表读取失败"
                        : !resolveProfile(library, "creative_chat")
                          ? "AI 未启用"
                          : "请重选不可用的预设，或恢复跟随配置"}
                    </small>
                    <Link to="/settings/ai" target="_blank" rel="noopener">
                      前往 AI 配置 ↗
                    </Link>
                  </>
                ) : (
                  profileCount === 1 && (
                    <Link to="/settings/ai" target="_blank" rel="noopener">
                      添加模型预设 ↗
                    </Link>
                  )
                )}
              </div>
              <textarea
                rows={1}
                ref={ref}
                disabled={busy}
                aria-label={t.volumeId ? "卷策划对话输入" : "创作对话输入"}
                placeholder={full ? "结合这本书，和我讨论……" : "说说你脑海里的故事……"}
                value={input}
                onChange={(e) => fill(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && model) {
                    e.preventDefault();
                    send();
                  }
                }}
              />
              <div className={css.row + " " + css.controls}>
                <button
                  disabled={!organizer || locked || !t.messages.length}
                  onClick={() => {
                    if (!t.proposal || confirm("重新整理会替换当前草案，继续吗？"))
                      void run({ action: "organize" });
                  }}
                >
                  {t.volumeId ? "提炼策划草案" : "整理创作成果"}
                </button>
                {t.messages.length > 0 && (
                  <button
                    disabled={locked || !model}
                    onClick={() => {
                      if (confirm("重新请求本轮回答？将清除未采纳草案，成功后替换最后一条 AI 回复。"))
                        void run({ action: "retry" });
                    }}
                  >
                    重新生成
                  </button>
                )}
                <div className={css.row + " " + css.previews}>
                  {t.sources?.length ? (
                    <button onClick={() => setPanel("references")}>上次引用 {t.sources.length} 项</button>
                  ) : null}
                  {t.meter && <small>上次用量 {t.meter.input + t.meter.output} Token</small>}
                  {project && (
                    <>
                      <button disabled={locked || !model} onClick={() => preview("chat")}>
                        预览对话取材
                      </button>
                      <button
                        disabled={locked || !organizer || !t.messages.length}
                        onClick={() => preview("draft")}
                      >
                        预览整理取材
                      </button>
                      {room?.sources && (
                        <button
                          onClick={() =>
                            setRoom({
                              ...room,
                              sources: undefined,
                              referenceToken: undefined,
                              purpose: undefined,
                            })
                          }
                        >
                          取消本次预览
                        </button>
                      )}
                    </>
                  )}
                </div>
                {running ? (
                  <button className={css.primary} disabled={busy} onClick={() => run({ action: "stop" })}>
                    停止生成
                  </button>
                ) : (
                  <button
                    className={css.primary}
                    disabled={!model || busy || !!search.current?.loading || !input.trim()}
                    onClick={send}
                  >
                    发送
                  </button>
                )}
              </div>
            </div>
          )}
          {t?.archived && (
            <div className={css.notice}>
              归档对话仅供查看。<button onClick={() => run({ action: "archive" })}>恢复会话</button>
            </div>
          )}
        </div>
        {panel === "search" && search.current && (
          <aside className={css.panel} key={activeId} aria-label="联网搜索面板">
            <WebSearchPanel
              search={search}
              input={input}
              disabled={locked}
              close={closeSearch}
              off={disableSearch}
            />
          </aside>
        )}
        {room && t && panel && panel !== "history" && panel !== "search" && (
          <aside className={css.panel} key={t.id + panel}>
            <div className={css.row}>
              <h3>{panel === "references" ? "本次取材" : panel === "decisions" ? "作品决定" : "创作草案"}</h3>
              <button onClick={() => setPanel(undefined)} aria-label="关闭侧栏">
                ×
              </button>
            </div>
            {error && <div className={css.alert}>{error}</div>}
            {panel === "references" &&
              room.purpose === "chat" &&
              search.selection &&
              search.current?.result && (
                <WebSources items={search.selection.indices.map((i) => search.current!.result!.results[i])} />
              )}
            {panel === "references" && (
              <References
                t={t}
                room={room}
                run={run}
                input={input}
                disabled={locked}
                chatReady={!!model}
                draftReady={!!organizer}
              />
            )}
            {panel === "decisions" && (
              <>
                <p>经你确认的原话会供本书其他讨论参考。正文引用仍需另行授权。</p>
                {room.decisions.map((d) => (
                  <article key={d.id}>
                    <p>{d.content}</p>
                    <button
                      disabled={locked}
                      onClick={() => {
                        if (confirm("撤回这项决定？已写入的资料保留。"))
                          void run({ action: "forget", target: d.id });
                      }}
                    >
                      撤回决定
                    </button>
                  </article>
                ))}
                {room.digest&&<details><summary>对话摘要 · 前 {room.digest.count} 条消息</summary>
                  <p>来源范围 {room.digest.first.slice(0,8)} 至 {room.digest.last.slice(0,8)}。否决内容不进入摘要请求。</p>
                  {room.digest.items.map((item,i)=><p key={i}>{item.state} · {item.quote} <small>{item.id.slice(0,8)}</small></p>)}
                </details>}
                {!room.decisions.length && <p>在消息下点“确认决定”，选取要共享的原话。</p>}
                {room.changes.length > 0 && (
                  <>
                    <h4>本会话写入记录</h4>
                    {room.changes.map((change) => (
                      <details key={change.id}>
                        <summary>
                          {new Date(change.createdAt).toLocaleString("zh-CN")} · {change.items.length} 项
                        </summary>
                        {change.items.map((i) => (
                          <article key={i.id}>
                            <strong>{i.label}</strong>
                            {i.before && <p className={css.before}>{i.before}</p>}
                            <p className={css.after}>{i.after}</p>
                          </article>
                        ))}
                        {change.impact.map((c) => (
                          <p key={c.id}>
                            第 {c.number} 章《{c.title}》 · {c.reason}
                          </p>
                        ))}
                      </details>
                    ))}
                  </>
                )}
              </>
            )}
            {panel === "results" && t.proposal && (
              <Results
                key={t.proposal.id}
                t={t}
                proposal={t.proposal}
                room={room}
                run={run}
                disabled={locked || !!t.archived}
              />
            )}
          </aside>
        )}
      </div>
    </section>
  );
}

function ModelSelectors({
  t,
  library,
  disabled,
  run,
}: {
  t: Thread;
  library: Library;
  disabled: boolean;
  run: Run;
}) {
  const available = library.profiles.filter((p) => !p.projectId || p.projectId === t.projectId);
  return (
    <div className={css.models} role="group" aria-label="本会话模型">
      {(["chat", "draft"] as const).map((purpose) => {
        const kind = assistantKind(t.volumeId, purpose);
        const fallback = assistantProfile(library, kind, t.projectId);
        const current = t.models?.[purpose];
        const selected = assistantProfile(library, kind, t.projectId, current);
        const enabled = !!resolveProfile(library, kind);
        const label = purpose === "chat" ? "对话" : "整理";
        return (
          <label
            key={purpose}
            data-custom={!!current}
            title={
              selected
                ? "仅本会话 · " +
                  selected.name +
                  " · " +
                  selected.model +
                  " · " +
                  new URL(selected.baseUrl).host
                : "请检查 AI 配置或重选预设"
            }
          >
            {label}模型
            <select
              aria-label={label + "模型"}
              value={current ?? ""}
              disabled={disabled || (!enabled && !current)}
              onChange={(e) => void run({ action: "model", purpose, profileId: e.target.value || null })}
            >
              <option value="">跟随配置{fallback ? " · " + fallback.model : ""}</option>
              {current && !available.some((p) => p.id === current) && (
                <option value={current} disabled>
                  预设已失效
                </option>
              )}
              <optgroup label="仅用于本会话" disabled={!enabled}>
                {available.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name === p.model ? p.model : p.name + " · " + p.model}
                  </option>
                ))}
              </optgroup>
            </select>
          </label>
        );
      })}
    </div>
  );
}

function ThreadMenu({
  t,
  run,
  disabled,
  inline,
}: {
  t: Thread;
  run: Run;
  disabled: boolean;
  inline: boolean;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  function command(r: Request) {
    if (menu.current) menu.current.open = false;
    void run(r);
  }
  function download() {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(
      new Blob(
        [t.messages.map((m) => (m.role === "user" ? "作者" : "助手") + "\n" + m.content).join("\n\n")],
        { type: "text/plain;charset=utf-8" },
      ),
    );
    a.download = t.title + ".txt";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    if (menu.current) menu.current.open = false;
  }
  return (
    <details
      className={css.menu}
      ref={menu}
      onKeyDown={(e) => {
        if (e.key === "Escape") e.currentTarget.open = false;
      }}
    >
      <summary>管理</summary>
      <div>
        {t.meter && <small>上次用量 {t.meter.input + t.meter.output} Token</small>}
        <button onClick={download}>导出对话</button>
        <button
          disabled={disabled}
          onClick={() => {
            const name = prompt("会话名称", t.title)?.trim();
            if (name) command({ action: "rename", text: name });
          }}
        >
          重命名
        </button>
        <button disabled={disabled} onClick={() => command({ action: "pin" })}>
          {t.pinned ? "取消置顶" : "置顶"}
        </button>
        <button disabled={disabled} onClick={() => command({ action: "archive" })}>
          {t.archived ? "取消归档" : "归档会话"}
        </button>
        <button
          disabled={disabled}
          onClick={() => {
            if (confirm("清空对话和草案？已采纳资料、确认决定及生成记录保留。")) command({ action: "clear" });
          }}
        >
          清空会话
        </button>
        {!inline && (
          <button
            disabled={disabled}
            onClick={() => {
              if (confirm("删除此会话及草案？已采纳资料、确认决定及生成记录保留。"))
                command({ action: "remove" });
            }}
          >
            删除会话
          </button>
        )}
      </div>
    </details>
  );
}

function Answer({ message }: { message: Message }) {
  return message.content.split(/(\*\*[^*\n]+\*\*|\[网\d+\])/g).map((part, i) => {
    if (!(i % 2)) return part;
    if (part.startsWith("**")) return <strong key={i}>{part.slice(2, -2)}</strong>;
    const link = webResult.safeParse(message.web?.[Number(part.slice(2, -1)) - 1]);
    return link.success ? (
      <a key={i} href={link.data.url} title={link.data.title} target="_blank" rel="noopener noreferrer">
        {part}
      </a>
    ) : (
      <span key={i} title="本轮未提供此编号的来源">
        {part}（未核实）
      </span>
    );
  });
}

function Bubble({ m, t, disabled, run }: { m: Message; t: Thread; disabled: boolean; run: Run }) {
  const [edit, setEdit] = useState<"edit" | "decide">();
  const [value, setValue] = useState(m.content);
  const [copy, setCopy] = useState("");
  const op = (action: Request["action"]) => run({ action, target: m.id });
  return (
    <article className={css.bubble + " " + (m.role === "user" ? css.author : "")}>
      <small>
        {m.role === "user" ? "作者" : "创作助手"}
        {m.model ? " · " + m.model : ""}
        {m.dismissed ? " · 已排除" : m.pinned ? " · 重点" : ""}
      </small>
      {edit ? (
        <>
          <textarea
            rows={4}
            aria-label={edit === "decide" ? "决定原话" : t.volumeId ? "编辑策划消息" : "编辑消息内容"}
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
          <div className={css.row}>
            <button
              onClick={async () => {
                if (await run({ action: edit, target: m.id, text: value })) setEdit(undefined);
              }}
              disabled={!value.trim() || disabled}
            >
              {edit === "decide" ? "确认共享" : "保存消息"}
            </button>
            <button onClick={() => setEdit(undefined)}>取消</button>
          </div>
        </>
      ) : (
        <>
          <p>{m.role === "assistant" ? <Answer message={m} /> : m.content}</p>
          {m.web && <WebSources items={m.web} />}
          {m.sources?.length ? (
            <details>
              <summary>依据 · {m.sources.length}</summary>
              {m.sources.join(" · ")}
            </details>
          ) : null}
          <div className={css.actions}>
            <button
              onClick={() =>
                navigator.clipboard.writeText(m.content).then(
                  () => setCopy("已复制"),
                  () => setCopy("复制失败"),
                )
              }
            >
              {copy || "复制"}
            </button>
            <button
              disabled={disabled}
              onClick={() => {
                setValue(m.content);
                setEdit("edit");
              }}
            >
              编辑消息
            </button>
            <button disabled={disabled} onClick={() => op("star")}>
              {m.pinned ? "取消重点" : "标记重点"}
            </button>
            <button disabled={disabled} onClick={() => op("dismiss")}>
              {m.dismissed ? "重新纳入" : "排除讨论"}
            </button>
            {t.projectId && !m.dismissed && (
              <button
                disabled={disabled}
                onClick={() => {
                  setEdit("decide");
                  setValue(m.content);
                }}
              >
                确认决定
              </button>
            )}
            <button disabled={disabled} onClick={() => op("branch")}>
              从此分支
            </button>
            <button
              disabled={disabled}
              onClick={() => {
                if (confirm("删除这条消息？现有草案需要重新核对，已采纳资料和确认决定保留。"))
                  void op("delete");
              }}
            >
              删除消息
            </button>
          </div>
        </>
      )}
    </article>
  );
}

function References({
  t,
  room,
  input,
  disabled,
  run,
  chatReady,
  draftReady,
}: {
  t: Thread;
  room: Room;
  chatReady: boolean;
  draftReady: boolean;
  input: string;
  disabled: boolean;
  run: Run;
}) {
  const [pending, setPending] = useState<Scope>();
  const scope = pending ?? t.scope;
  const update = async (changes: Partial<Scope>) => {
    const next = { ...t.scope, ...changes };
    setPending(next);
    await run({ action: "scope", scope: next });
    setPending(undefined);
  };
  const toggle = (values: string[], id: string) =>
    values.includes(id) ? values.filter((v) => v !== id) : [...values, id];
  return (
    <>
      <p>
        讨论可参考未来卷与作者资料。勾选的范围会发送给相应模型，正文许可独立管理。已发出的历史消息会保留。
      </p>
      {(["documents", "memory", "chapters", "drafts", "hybrid"] as const).map((k, i) => (
        <label key={k}>
          <input
            type="checkbox"
            checked={scope[k]}
            disabled={disabled}
            onChange={() => update({ [k]: !t.scope[k] })}
          />
          {["全书设定与卷规划", "已确认记忆与有效交接", "已保存正文", "包含资料草稿", "优先本机混合检索"][i]}
        </label>
      ))}
      <h4>主动引用同书对话</h4>
      {room.threads
        .filter((s) => !s.archived && s.id !== t.id)
        .map((s) => (
          <label key={s.id}>
            <input
              type="checkbox"
              checked={scope.references.includes(s.id)}
              disabled={disabled}
              onChange={() => update({ references: toggle(t.scope.references, s.id) })}
            />
            {s.title}
          </label>
        ))}
      <div className={css.row}>
        <button
          disabled={disabled || !chatReady}
          onClick={() => run({ action: "preview", purpose: "chat", text: input.trim() || undefined })}
        >
          预览参考资料
        </button>
        <button
          disabled={disabled || !draftReady || !t.messages.length}
          onClick={() => run({ action: "preview", purpose: "draft" })}
        >
          预览整理资料
        </button>
      </div>
      <p>
        排除和短版只对本会话生效，后续对话与整理均沿用。更改后请再次预览。消息中已有的内容仍会随对话发送。
      </p>
      {room.sources && (
        <>
          <p>
            {room.purpose === "draft" ? "成果整理" : "聊天"} · {room.mode} · 预计使用 {room.selected?.length}{" "}
            项。取消勾选后可再次预览。
          </p>
          {room.sources.map((s) => (
            <article key={s.key}>
              <label>
                <input
                  type="checkbox"
                  disabled={disabled}
                  checked={!scope.omit.includes(s.key)}
                  onChange={() => update({ omit: toggle(t.scope.omit, s.key) })}
                />
                {s.label}
              </label>
              <details>
                <summary>{room.selected?.includes(s.key) ? "本次选中" : "未加入"}</summary>
                <p>{s.content}</p>
              </details>
              {!s.blocked && !scope.omit.includes(s.key) && (
                <button
                  disabled={disabled}
                  aria-pressed={scope.include.includes(s.key)}
                  onClick={() => update({ include: toggle(scope.include, s.key) })}
                >
                  {scope.include.includes(s.key) ? "取消优先" : "优先取用"}
                </button>
              )}
              {s.editable && s.revision && (
                <Brief
                  label={s.label}
                  value={scope.briefs.find((v) => v.key === s.key)?.content}
                  disabled={disabled}
                  save={(content) => {
                    const briefs = scope.briefs.filter((v) => v.key !== s.key);
                    if (content) briefs.push({ key: s.key, revision: s.revision!, content });
                    return update({ briefs });
                  }}
                />
              )}
            </article>
          ))}
        </>
      )}
      {t.sources?.length ? <p>上次取材涉及 {t.sources.join("、")}</p> : null}
    </>
  );
}

function Brief({
  label,
  value,
  disabled,
  save,
}: {
  label: string;
  value?: string;
  disabled: boolean;
  save: (content?: string) => Promise<void>;
}) {
  const [text, setText] = useState(value ?? "");
  return (
    <details>
      <summary>{value ? "修改或取消短版" : "改用短版"}</summary>
      <textarea
        aria-label={"短版 · " + label}
        maxLength={1600}
        value={text}
        placeholder="只发送这里的内容和资料标题，原资料不变"
        onChange={(e) => setText(e.target.value)}
      />
      <button disabled={disabled || !text.trim()} onClick={() => save(text.trim())}>
        仅用这段短版
      </button>
      {value && (
        <button disabled={disabled} onClick={() => save()}>
          取消短版
        </button>
      )}
    </details>
  );
}

function Results({
  t,
  proposal,
  disabled,
  run,
  room,
}: {
  t: Thread;
  proposal: Proposal;
  disabled: boolean;
  run: Run;
  room: Room;
}) {
  const [picked, setPicked] = useState(
    (room.preview?.items ?? proposal.items.filter((i) => i.state === "confirmed")).map((i) => i.id),
  );
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(room.preview?.items.map((i) => [i.id, i.after]) ?? []),
  );
  const [title, setTitle] = useState(room.previewTitle ?? "");
  const edits = proposal.items
    .filter((i) => picked.includes(i.id))
    .map((i) => ({ id: i.id, after: values[i.id] ?? i.after }));
  const preview = room.preview;
  const needsName =
    !t.projectId && !edits.some((e) => proposal.items.find((i) => i.id === e.id)?.kind === "title");
  const data = { edits, title: needsName ? title.trim() || undefined : undefined };
  const [editing, setEditing] = useState(false);
  const reviewing = preview && !editing;
  const changed = reviewing ? preview : proposal;
  return (
    <>
      <p>仅整理谈过的内容。核对出处，自选资料。写入后请单独核对正文引用。</p>
      {!reviewing && !proposal.legacy && (
        <p>勾选或编辑后点“预览修改”核对。关闭页面会丢失未提交的手动修改，原始草案保留。</p>
      )}
      {proposal.warnings.map((w) => (
        <p key={w}>{w}</p>
      ))}
      {needsName && (
        <label>
          作品名称
          <input
            aria-label="作品名称"
            value={title}
            readOnly={!!reviewing}
            maxLength={120}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
      )}
      {changed.items.map((i) => {
        const allowed = !proposal.legacy && ["confirmed", "suggested"].includes(i.state);
        const src = t.messages.find((m) => m.id === i.messageId);
        const offset = src?.content.indexOf(i.quote) ?? -1;
        return (
          <article key={i.id}>
            <label>
              {!reviewing && allowed && (
                <input
                  type="checkbox"
                  aria-label={"选中" + i.label}
                  checked={picked.includes(i.id)}
                  onChange={() =>
                    setPicked((old) => (old.includes(i.id) ? old.filter((x) => x !== i.id) : [...old, i.id]))
                  }
                />
              )}
              <strong>{i.label}</strong> · {states[i.state]}
              {i.revision ? " · v" + i.revision : ""}
            </label>
            <details>
              <summary>{src?.role === "user" ? "作者原话" : src ? "助手原话" : "旧版草案"}</summary>
              {src && offset >= 0 ? (
                <p>
                  {src.content.slice(0, offset)}
                  <mark>{i.quote}</mark>
                  {src.content.slice(offset + i.quote.length)}
                </p>
              ) : (
                <p>{i.quote}</p>
              )}
            </details>
            {!allowed && <p>{i.quote}</p>}
            {allowed && (
              <>
                {i.before && (
                  <div className={css.before}>
                    <small>修改前</small>
                    <p>{i.before}</p>
                  </div>
                )}
                {reviewing ? (
                  <div className={css.after}>
                    <small>{i.before ? "修改后" : "新增"}</small>
                    <p>{i.after}</p>
                  </div>
                ) : (
                  <textarea
                    rows={3}
                    value={values[i.id] ?? i.after}
                    aria-label={i.label}
                    onChange={(e) => setValues({ ...values, [i.id]: e.target.value })}
                  />
                )}
              </>
            )}
          </article>
        );
      })}
      <h4>可能受影响的章节 · {changed.impact.length}</h4>
      {changed.impact.map((c) => (
        <p key={c.id}>
          第 {c.number} 章《{c.title}》 · {c.reason}
        </p>
      ))}
      <p>按引用记录、卷关系和原文线索查找，可能漏掉间接影响。涉及的章节将标记待复核，保留原文。</p>
      <div className={css.row}>
        {reviewing ? (
          <>
            <button onClick={() => setEditing(true)}>返回修改</button>
            <button
              className={css.primary}
              disabled={disabled}
              onClick={() => run({ action: "apply", ...data, token: room.token })}
            >
              {t.volumeId ? "确认并写入本卷" : t.projectId ? "确认统一修改" : "确认并创建作品"}
            </button>
          </>
        ) : (
          <button
            className={css.primary}
            disabled={
              disabled || !edits.length || edits.some((e) => !e.after.trim()) || (needsName && !title.trim())
            }
            onClick={async () => {
              if (await run({ action: "review", ...data })) setEditing(false);
            }}
          >
            预览修改
          </button>
        )}
        <button
          disabled={disabled}
          onClick={() => {
            if (
              confirm(
                t.volumeId
                  ? "删除策划草案？对话和已写入的正式卷资料保留。"
                  : "删除创作草案？对话和已写入的资料保留。",
              )
            )
              void run({ action: "discard" });
          }}
        >
          删除草案
        </button>
      </div>
    </>
  );
}

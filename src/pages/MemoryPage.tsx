import {writingUrl} from "../components/AppShell/book";
import { useDeferredValue, useEffect, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import {
  listMemory,
  lookupMemory,
  reviewMemory,
  extractMemory,
  memoryHistory,
  manageIndex,
  listVolumes,
  listChaptersByProject,
  listDocumentsByProject,
  listVersionsByChapter,
} from "../features/storage/client";
import { paragraphs } from "../domain/chineseText";
import { categories, states, type Entry, type RecordVersion, type Passage } from "../features/memory/types";
import { useAIConfig } from "../features/ai/useAIConfig";
import { estimateTokens } from "../lib/estimateTokens";
import type { Chapter, Volume } from "../features/workbench/workbenchTypes";
import type { NovelDocument } from "../features/documents/documentTypes";
import { VectorPanel } from "./VectorPanel";
import styles from "./MemoryPage.module.css";

type State = Awaited<ReturnType<typeof listMemory>>;
type Draft = { data: Entry; original?: RecordVersion; distinct?: boolean };
const blank: Entry = {
  sourceId: "",
  sourceType: "chapter",
  sourceRevision: 1,
  paragraph: "p1",
  quote: "",
  kind: "event",
  subject: "",
  predicate: "",
  value: "",
  after: "",
  learned: [],
  public: false,
  aliases: [],
  includeQuote: false,
  pinned: false,
};

export default function MemoryPage() {
  const { projectId } = useParams();
  return projectId && <Notebook key={projectId} project={projectId} />;
}

function Notebook({ project }: { project: string }) {
  const [params, setParams] = useSearchParams();
  const [state, setState] = useState<State>();
  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [volumes, setVolumes] = useState<Volume[]>([]);
  const [docs, setDocs] = useState<NovelDocument[]>([]);
  const [draft, setDraft] = useState<Draft>();
  const [lookup, setLookup] = useState("");
  const [entity, setEntity] = useState("");
  const [result, setHits] = useState<Awaited<ReturnType<typeof lookupMemory>>>();
  const hits = result?.items;
  const [full, setFull] = useState(false);
  const [filter, setFilter] = useState("active");
  const [target, setTarget] = useState("");
  const [pov, setPov] = useState("");
  const perspective = useDeferredValue(pov);
  const [source, setSource] = useState(params.get("chapter") ?? "");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [through, setThrough] = useState("");
  const [progress, setProgress] = useState("");
  const stopped = useRef(false);
  useEffect(
    () => () => {
      stopped.current = true;
    },
    [],
  );
  const [tick, reload] = useState(0);
  const [history, setHistory] = useState<RecordVersion[]>();
  const [evidence, setEvidence] = useState<{ text: string; label: string; start?: number; end?: number }>();
  const { config } = useAIConfig();
  const model = config?.overrides?.chapter_summary ?? config;

  useEffect(() => {
    let disposed = false;
    void Promise.all([
      listMemory(project, target || undefined, perspective),
      listChaptersByProject(project),
      listVolumes(project),
      listDocumentsByProject(project),
    ])
      .then(([memory, rows, vols, documents]) => {
        if (disposed) return;
        const number = (c: Chapter) => vols.find((v) => v.id === c.volumeId)?.number ?? 0;
        setState(memory);
        setChapters(rows.sort((a, b) => number(a) - number(b) || a.volumeNumber - b.volumeNumber));
        setVolumes(vols);
        setDocs(documents.filter((doc) => doc.content.trim()));
      })
      .catch((e) => {
        if (!disposed) setNote(e.message);
      });
    return () => {
      disposed = true;
    };
  }, [project, target, perspective, tick]);

  const current = chapters.find((c) => c.id === source) ?? chapters.at(-1);
  const label = (c: Chapter) =>
    "卷" + (volumes.find((v) => v.id === c.volumeId)?.number ?? "外") + " · 第" + c.volumeNumber + "章 " + c.title;
  const name = (id: string) => {
    const c = chapters.find((c) => c.id === id);
    return c ? label(c) : (docs.find((d) => d.id === id)?.title ?? "来源已删除");
  };
  const selected = params.get("fact");
  const shortcuts: [string, string, (f: State["facts"][number]) => boolean][] = [
    ["waiting", "待确认", f => f.status === "pending" && !f.stale && !f.issue],
    ["attention", "冲突或失效", f => f.status === "conflict" || (["pending", "confirmed"].includes(f.status) && !!(f.issue || f.stale))],
    ["usable", "已核准", f => f.status === "confirmed" && !f.stale && !f.issue],
    ["currentChapter", "本章来源", f => f.sourceId === current?.id],
  ];
  const shortcut = shortcuts.find(([id]) => id === filter);
  const facts =
    state?.facts
      .filter((f) =>
        selected
          ? f.id === selected
          : shortcut ? shortcut[2](f) : filter === "active"
            ? !["rejected", "archived"].includes(f.status)
            : filter === "all" || f.status === filter,
      )
      .sort((a, b) => {
        const priority = (f: State["facts"][number]) => f.status === "conflict" || f.issue || f.stale ? 0 : f.status === "pending" ? 1 : 2;
        return (filter === "active" ? priority(a) - priority(b) : 0) || b.updatedAt.localeCompare(a.updatedAt);
      }) ?? [];
  const task = state?.jobs.find((j) => j.chapter === current?.id)?.extraction;
  const jobLabels: Record<string, string> = {
    waiting: "待提取",
    running: "提取中",
    failed: "上次未完成",
    done: "已提取",
  };
  const from = current ? chapters.indexOf(current) : -1;
  const to = through ? chapters.findIndex((ch) => ch.id === through) : from;
  const range = from >= 0 && to >= from ? chapters.slice(from, to + 1) : [];
  const budget = range.reduce(
    (total, ch) => total + estimateTokens(JSON.stringify(paragraphs(ch.content))) + 300,
    0,
  );
  async function extract() {
    if (
      !current ||
      !range.length ||
      !model ||
      !confirm(
        "将从《" +
          current.title +
          "》至《" +
          range.at(-1)!.title +
          "》的正文逐章发送给 " +
          model.model +
          "，共 " +
          range.length +
          " 次，预计输入 " +
          budget +
          " Token，输出上限 " +
          range.length * model.maxTokens +
          " Token。继续提取？",
      )
    )
      return;
    stopped.current = false;
    let done = 0,
      count = 0;
    await perform(async () => {
      try {
        for (const chapter of range) {
          if (stopped.current) break;
          setProgress("正在提取 " + (done + 1) + " / " + range.length);
          const result = await extractMemory(project, chapter.id, chapter.revision, {
            id: model.id,
            version: model.version,
          });
          done++;
          count += result.length;
        }
        setFilter("active");
        setParams({});
        return "已完成 " + done + " 章，核对 " + count + " 条结果。重复项保留原决定。";
      } catch (error) {
        throw new Error(
          "已完成 " +
            done +
            " 章，后续提取已停止。" +
            (error instanceof Error ? error.message : "请核对生成记录。"),
          { cause: error },
        );
      } finally {
        setProgress("");
      }
    });
  }

  async function perform(action: () => Promise<string | void>) {
    if (busy) return;
    setBusy(true);
    setNote("");
    try {
      setNote((await action()) || "");
      reload((n) => n + 1);
    } catch (e) {
      setNote(e instanceof Error ? e.message : "操作失败，请刷新后重试。");
    } finally {
      setBusy(false);
    }
  }
  function begin(f?: RecordVersion, hit?: Passage) {
    const chapter = hit ? chapters.find((c) => c.id === hit.chapter) : current;
    const parts = paragraphs(chapter?.content ?? "").filter((p) => hit?.paragraphs.includes(p.id));
    const section = parts.find((p) => p.text.includes(lookup)) ?? parts[0];
    const paragraph = section?.id ?? "p1";
    const offset = section && hit ? Math.max(0, hit.start - section.start) : 0;
    const quote = section?.text.slice(offset, offset + 800) ?? "";
    setDraft({
      data: f ?? {
        ...blank,
        sourceId: chapter?.id ?? "",
        sourceRevision: chapter?.revision ?? 1,
        after: chapter?.id ?? "",
        paragraph,
        quote,
        offset: section ? offset : undefined,
      },
      original: f,
    });
    setNote("");
    setEvidence(undefined);
    setHistory(undefined);
  }
  function decide(status: RecordVersion["status"], f?: RecordVersion, replace = false) {
    const old = f ?? draft?.original;
    void perform(async () => {
      const result = await reviewMemory(project, {
        id: old?.id,
        revision: old?.revision,
        data: f || !draft ? undefined : { ...draft.data, aliases: draft.data.aliases.filter(Boolean) },
        distinct: draft?.distinct,
        replace,
        status,
      });
      setDraft(undefined);
      if (selected && selected !== result.id) setParams({});
      setFilter("all");
      return (
        result.issue ||
        (result.status === "conflict"
          ? "时间重叠。请核对双方原句，调整生效章或保留冲突。"
          : states[result.status] + " · 修订 " + result.revision)
      );
    });
  }
  async function show(f: RecordVersion) {
    const doc = [...chapters, ...docs].find((d) => d.id === f.sourceId);
    const version =
      doc?.contentHash === f.sourceHash
        ? doc
        : f.sourceType === "chapter" && doc
          ? (await listVersionsByChapter(f.sourceId)).find(
              (v) => v.contentHash === f.sourceHash || v.chapterRevision === f.sourceRevision,
            )
          : undefined;
    setEvidence({
      text: version?.content ?? f.quote,
      label:
        name(f.sourceId) +
        " · 修订 " +
        f.sourceRevision +
        " · " +
        f.paragraph +
        (version ? "" : " · 原稿已变，仅保留当时引文"),
      start: version ? f.start : undefined,
      end: version ? f.end : undefined,
    });
  }
  const data = draft?.data;
  const patch = (change: Partial<Entry>) => {
    if (draft) setDraft({ ...draft, data: { ...draft.data, ...change } });
  };
  const sourceDoc = [...chapters, ...docs].find((d) => d.id === data?.sourceId);
  const options = chapters.map((c) => (
    <option key={c.id} value={c.id}>
      {label(c)}
    </option>
  ));
  const anchor = (title: string, key: "after" | "until" | "reader" | "reveal" | "due" | "resolved") => (
    <label>
      {title}
      <select value={data?.[key] ?? ""} onChange={(e) => patch({ [key]: e.target.value || undefined })}>
        <option value="">{key === "reader" ? "读者未知" : key === "after" ? "请选择生效章" : "未指定"}</option>
        {options}
      </select>
    </label>
  );

  return (
    <main className={styles.page}>
      <header>
        <div>
          <small>作品档案 / 记忆与证据</small>
          <h1>记忆查证</h1>
          <p>作者可查阅全书。续写只使用符合时间和视角的已确认内容。</p>
        </div>
        <Link to={writingUrl(project)}>返回章节工作台 →</Link>
      </header>
      <div className={styles.layout}>
        <aside>
          <section>
            <h2>查找原文</h2>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void perform(async () =>
                  setHits(
                    await lookupMemory(project, lookup.trim(), entity || undefined, full ? "full" : "hybrid"),
                  ),
                );
              }}
            >
              <label>
                关键词或别名
                <input value={lookup} onChange={(e) => setLookup(e.target.value)} placeholder="例如，白塔" />
              </label>
              <label>
                限定实体
                <select value={entity} onChange={(e) => setEntity(e.target.value)}>
                  <option value="">全部实体</option>
                  {state?.entities.map((en) => (
                    <option value={en.id} key={en.id}>
                      {en.name} {en.aliases.join("、")} · {en.id.slice(0, 6)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={full}
                  onChange={(e) => {
                    setFull(e.target.checked);
                    setHits(undefined);
                  }}
                />{" "}
                仅用全文与别名
              </label>
              <div className={styles.row}>
                <button className={styles.primary} disabled={busy || !lookup.trim()}>
                  查找
                </button>
                {hits && (
                  <button
                    type="button"
                    onClick={() => {
                      setHits(undefined);
                      setLookup("");
                      setEntity("");
                    }}
                  >
                    清除结果
                  </button>
                )}
              </div>
            </form>
            <details>
              <summary>
                {state?.fts ? "FTS5 中文索引" : "本地分词查找"} · {state?.chunks ?? 0} 段
              </summary>
              <p>{state?.pending ?? 0} 章待建索引。清除后可随时重建，保留正文和提案。</p>
              <div className={styles.row}>
                {(["rebuild", "clear"] as const).map((op) => (
                  <button
                    key={op}
                    disabled={busy}
                    onClick={() => {
                      if (op === "clear" && !confirm("清除本书全文索引？正文、交接与记忆不受影响。")) return;
                      void perform(async () => {
                        setHits(undefined);
                        await manageIndex(project, op);
                        return op === "clear" ? "已清除索引" : "已重建索引";
                      });
                    }}
                  >
                    {op === "clear" ? "清除索引" : "重建索引"}
                  </button>
                ))}
              </div>
            </details>
          </section>
          <VectorPanel
            project={project}
            revision={tick}
            onChange={() => {
              setHits(undefined);
              setFull(false);
              reload((n) => n + 1);
            }}
          />
          <section>
            <h2>章后提取</h2>
            <label>
              选择已保存章节
              <select
                value={current?.id ?? ""}
                disabled={busy}
                onChange={(e) => {
                  setSource(e.target.value);
                  setThrough("");
                }}
              >
                {options}
              </select>
            </label>
            <label>
              提取范围
              <select value={through} disabled={busy} onChange={(e) => setThrough(e.target.value)}>
                <option value="">仅所选章节</option>
                {chapters.slice(from + 1).map((ch) => (
                  <option value={ch.id} key={ch.id}>
                    至 {label(ch)}
                  </option>
                ))}
              </select>
            </label>
            {current ? (
              <p>
                共 {range.length} 章 · 起始修订 {current.revision} · {jobLabels[task ?? "waiting"]}
                <br />
                {model
                  ? model.model + " · 预计输入 " + budget + " Token，输出上限 " + model.maxTokens * range.length
                  : "未选模型，可手工登记"}
              </p>
            ) : (
              <p>保存首章后即可提取。</p>
            )}
            <button
              disabled={!current || busy || !model || task === "running" || !range.length}
              onClick={() => void extract()}
            >
              {through ? "按范围逐章提取" : "提取本章提案"}
            </button>
            {progress && (
              <p role="status">
                {progress}{" "}
                <button
                  onClick={() => {
                    stopped.current = true;
                    setProgress("本章完成后停止");
                  }}
                >
                  停止后续提取
                </button>
              </p>
            )}
            <p>仅按需调用模型。不会覆盖章节记忆。</p>
            <Link to={`/projects/${project}/runs`}>查看或停止模型请求</Link>
          </section>
        </aside>
        <div>
          {note && !draft && (
            <p role="status" className={styles.notice}>
              {note}
              <button onClick={() => setNote("")}>关闭</button>
            </p>
          )}
          {hits && (
            <section>
              <h2>原文命中 · {hits.length}</h2>
              <p>
                {result?.mode === "hybrid" ? "混合检索" : "全文与别名"} · {result?.elapsedMs} ms{" "}
                {result?.reason && " · " + result.reason}
              </p>
              {!hits.length && <p>未找到依据。请更换线索或检查索引。</p>}
              {hits.map((h) => (
                <article key={h.chapter + h.start}>
                  <small>
                    {name(h.chapter)} · 修订 {h.revision} · {h.paragraphs.join(" / ")}
                  </small>
                  <p>{h.reason}</p>
                  <blockquote>{h.content}</blockquote>
                  <button onClick={() => begin(undefined, h)}>从此段登记</button>
                </article>
              ))}
            </section>
          )}
          <section>
            <div className={styles.row}>
              <h2>记忆账本 · {facts.length}</h2>
              <button className={styles.primary} disabled={!current} onClick={() => begin()}>
                ＋ 手工登记
              </button>
            </div>
            <div className={styles.row} aria-label="记忆快速筛选">
              {shortcuts.map(([id, title, match]) => <button key={id} aria-pressed={!selected && filter === id}
                className={!selected && filter === id ? styles.primary : undefined}
                onClick={() => { setFilter(!selected && filter === id ? "active" : id); setParams({}); }}>
                {title} · {state?.facts.filter(match).length ?? 0}
              </button>)}
            </div>
            <p>点击数字筛选，再点一次返回。已核准记忆仍受章节时点和人物视角限制。</p>
            <div className={styles.fields}>
              <label>
                查证时点
                <select value={target} onChange={(e) => setTarget(e.target.value)}>
                  <option value="">全书末尾</option>
                  {options}
                </select>
              </label>
              <label>
                视角人物
                <input value={pov} onChange={(e) => setPov(e.target.value)} placeholder="角色名或全知" />
              </label>
              <label>
                审核状态
                <select
                  value={filter}
                  onChange={(e) => {
                    setFilter(e.target.value);
                    setParams({});
                  }}
                >
                  <option value="active">当前记录</option>
                  <option value="all">全部记录</option>
                  {shortcuts.map(([id, title]) => <option key={id} value={id}>{id === "waiting" ? "有效待确认" : title}</option>)}
                  {Object.entries(states).map(([id, title]) => (
                    <option key={id} value={id}>
                      {title}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {selected && <button onClick={() => setParams({})}>取消证据定位</button>}
            {!facts.length && (
              <p className={styles.empty}>这里还没有记录。可从左侧原文登记一条记忆，或审核本章的提取结果。</p>
            )}
            {facts.map((f) => {
              const rival = state?.facts.find((r) => r.id === f.conflictWith);
              return (
                <article key={f.id}>
                  <small>
                    {categories[f.kind]} · {states[f.status]} · {f.stale ? "来源已变" : f.excluded || "当前可见"} ·
                    修订 {f.revision}
                  </small>
                  <h3>
                    {f.subject} {f.predicate} {f.value}
                  </h3>
                  <blockquote>{f.quote}</blockquote>
                  <button onClick={() => void perform(() => show(f))}>
                    {name(f.sourceId)} · {f.paragraph} 查看证据
                  </button>
                  {rival && (
                    <p className={styles.notice}>
                      原值「{rival.value}」 {rival.quote} {name(rival.sourceId)}
                    </p>
                  )}
                  <div className={styles.row}>
                    <button disabled={busy} onClick={() => begin(f)}>
                      核对与修订
                    </button>
                    <button
                      onClick={() => void perform(async () => setHistory(await memoryHistory(project, f.id)))}
                    >
                      历史
                    </button>
                    {rival && rival.after !== f.after && (
                      <button disabled={busy} onClick={() => decide("confirmed", f, true)}>
                        交接并结束旧状态
                      </button>
                    )}
                    {f.status !== "archived" && f.status !== "rejected" && (
                      <button disabled={busy} onClick={() => decide("rejected", f)}>
                        拒绝
                      </button>
                    )}
                    {f.status !== "archived" ? (
                      <button disabled={busy} onClick={() => decide("archived", f)}>
                        归档
                      </button>
                    ) : (
                      <button disabled={busy} onClick={() => decide("pending", f)}>
                        恢复到待确认
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </section>
        </div>
      </div>
      {(evidence || history || draft) && (
        <dialog
          className={styles.dialog}
          ref={(node) => {
            if (node && !node.open) node.showModal();
          }}
          onCancel={() => {
            setEvidence(undefined);
            setHistory(undefined);
            setDraft(undefined);
          }}
        >
          <div className={styles.row}>
            <h2>{evidence ? "证据原文" : history ? "审核历史" : draft?.original ? "修订记忆" : "手工登记"}</h2>
            <button
              onClick={() => {
                setEvidence(undefined);
                setHistory(undefined);
                setDraft(undefined);
                setNote("");
              }}
            >
              关闭
            </button>
          </div>
          {evidence && (
            <>
              <small>{evidence.label}</small>
              <blockquote>
                {evidence.start === undefined ? (
                  evidence.text
                ) : (
                  <>
                    {evidence.text.slice(0, evidence.start)}
                    <mark ref={(node) => node?.scrollIntoView({ block: "center" })}>
                      {evidence.text.slice(evidence.start, evidence.end)}
                    </mark>
                    {evidence.text.slice(evidence.end)}
                  </>
                )}
              </blockquote>
            </>
          )}
          {history?.map((h) => (
            <article key={h.revision}>
              <small>
                修订 {h.revision} · {states[h.status]} · {new Date(h.updatedAt).toLocaleString()}
              </small>
              <h3>
                {h.subject} · {h.predicate} · {h.value}
              </h3>
              <blockquote>{h.quote}</blockquote>
              <p>
                {name(h.after)} 章末生效 {h.until && "至 " + name(h.until)}{" "}
                {h.reader ? "读者知情于 " + name(h.reader) : "未向读者公开"}
              </p>
            </article>
          ))}
          {data && draft && (
            <>
              <div className={styles.fields}>
                <label>
                  证据来源
                  <select
                    value={data.sourceId}
                    onChange={(e) => {
                      const id = e.target.value,
                        doc = [...chapters, ...docs].find((s) => s.id === id)!;
                      patch({
                        sourceId: id,
                        sourceType: "volumeNumber" in doc ? "chapter" : "document",
                        sourceRevision: doc.revision,
                        quote: "",
                        paragraph: "p1",
                        offset: undefined,
                      });
                    }}
                  >
                    <optgroup label="正式章节">{options}</optgroup>
                    <optgroup label="记忆和资料">
                      {docs.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.title}
                        </option>
                      ))}
                    </optgroup>
                  </select>
                </label>
                <label>
                  段落
                  <select
                    value={data.paragraph}
                    onChange={(e) => patch({ paragraph: e.target.value, offset: undefined })}
                  >
                    {paragraphs(sourceDoc?.content ?? "").map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.id} · {p.text.slice(0, 20)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  段内起点（可空）
                  <input
                    type="number"
                    min="0"
                    value={data.offset ?? ""}
                    onChange={(e) => patch({ offset: e.target.value ? Number(e.target.value) : undefined })}
                  />
                </label>
              </div>
              {sourceDoc && (
                <blockquote>{paragraphs(sourceDoc.content).find((p) => p.id === data.paragraph)?.text}</blockquote>
              )}
              <label>
                逐字引文
                <textarea
                  rows={2}
                  maxLength={800}
                  value={data.quote}
                  onChange={(e) => patch({ quote: e.target.value })}
                />
              </label>
              <div className={styles.fields}>
                <label>
                  类别
                  <select value={data.kind} onChange={(e) => patch({ kind: e.target.value as Entry["kind"] })}>
                    {Object.entries(categories).map(([key, title]) => (
                      <option key={key} value={key}>
                        {title}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  主体
                  <input value={data.subject} onChange={(e) => patch({ subject: e.target.value })} />
                </label>
                <label>
                  关系或属性
                  <input value={data.predicate} onChange={(e) => patch({ predicate: e.target.value })} />
                </label>
                <label>
                  实体身份
                  <select
                    value={draft.distinct ? "new" : (data.entityId ?? "")}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        distinct: e.target.value === "new",
                        data: {
                          ...data,
                          entityId: e.target.value === "new" ? undefined : e.target.value || undefined,
                        },
                      })
                    }
                  >
                    {data.entityId && !state?.entities.some((e) => e.id === data.entityId) && (
                      <option value={data.entityId}>原实体 · {data.entityId.slice(0, 6)}</option>
                    )}
                    <option value="">按唯一名称匹配</option>
                    <option value="new">另建同名实体</option>
                    {state?.entities.map((en) => (
                      <option key={en.id} value={en.id}>
                        {en.name} · {en.id.slice(0, 6)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  别名（顿号分隔）
                  <input
                    value={data.aliases.join("、")}
                    onChange={(e) => patch({ aliases: e.target.value.split(/[、,，]/) })}
                  />
                </label>
                <label>
                  故事内时间
                  <input value={data.storyTime ?? ""} onChange={(e) => patch({ storyTime: e.target.value })} />
                </label>
              </div>
              <label>
                批准用于正文的简短叙述
                <input value={data.value} maxLength={800} onChange={(e) => patch({ value: e.target.value })} />
              </label>
              <div className={styles.fields}>
                {anchor("生效章末", "after")}
                {anchor("结束章末", "until")}
                {anchor("读者得知章末", "reader")}
                {data.kind === "thread" && (
                  <>
                    {anchor("允许揭示章末", "reveal")}
                    {anchor("预计回收章", "due")}
                    {anchor("实际回收章末", "resolved")}
                  </>
                )}
              </div>
              {data.learned.map((k, i) => (
                <div key={i} className={styles.fields}>
                  <label>
                    知情者
                    <input
                      value={k.who}
                      onChange={(e) =>
                        patch({
                          learned: data.learned.map((a, j) => (i === j ? { ...a, who: e.target.value } : a)),
                        })
                      }
                    />
                  </label>
                  <label>
                    得知章末
                    <select
                      value={k.chapter}
                      onChange={(e) =>
                        patch({
                          learned: data.learned.map((a, j) => (i === j ? { ...a, chapter: e.target.value } : a)),
                        })
                      }
                    >
                      {options}
                    </select>
                  </label>
                  <button onClick={() => patch({ learned: data.learned.filter((_, j) => i !== j) })}>
                    移除此人
                  </button>
                </div>
              ))}
              <div className={styles.row}>
                <button onClick={() => patch({ learned: [...data.learned, { who: "", chapter: data.after }] })}>
                  添加知情者
                </button>
                {(
                  [
                    ["public", "所有角色知情"],
                    ["includeQuote", "允许引用原句"],
                    ["pinned", "符合视角时必读"],
                  ] as const
                ).map(([key, title]) => (
                  <label key={key}>
                    <input
                      type="checkbox"
                      checked={data[key]}
                      onChange={(e) => patch({ [key]: e.target.checked })}
                    />{" "}
                    {title}
                  </label>
                ))}
              </div>
              <p>默认只提供主体、关系和短叙述。读者未知时不进入正文。引文含秘密时请勿允许引用原句。</p>
              {sourceDoc && data.sourceRevision !== sourceDoc.revision && (
                <button onClick={() => patch({ sourceRevision: sourceDoc.revision })}>
                  已对照最新修订，重新绑定
                </button>
              )}
              {note && <p role="alert">{note}</p>}
              <div className={styles.row}>
                <button onClick={() => setDraft(undefined)}>取消</button>
                <button disabled={busy} onClick={() => decide("pending")}>
                  保存待确认
                </button>
                <button disabled={busy} onClick={() => decide("conflict")}>
                  标记冲突
                </button>
                <button className={styles.primary} disabled={busy} onClick={() => decide("confirmed")}>
                  确认记忆
                </button>
              </div>
            </>
          )}
        </dialog>
      )}
    </main>
  );
}

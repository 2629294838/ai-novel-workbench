import { useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { reviewMemory } from "../../features/storage/client";
import { studio, type Result } from "../../features/studio/client";
import { Frame } from "./Frame";
import { useStudio } from "./useStudio";
import s from "./Studio.module.css";
type View = Result<"getContinuity">;
export default function ContinuityPage() {
  const p = useParams().projectId!;
  const [params, set] = useSearchParams();
  const at = params.get("at") || "";
  const tab =
    params.get("view") === "threads" ? "伏笔排期" : params.get("view") === "pending" ? "待定与冲突" : "人物时间线";
  const pov = (tab === "人物时间线" && params.get("pov")) || "author";
  function change(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    set(next, { replace: true });
  }
  const ref = () => studio("getContinuity", p, at || undefined, pov);
  const { data: d, error, act } = useStudio([p, at, pov].join("-"), ref);
  const { data: a } = useStudio(p, () => studio("getContinuity", p));
  const run = (work: () => Promise<unknown>) =>
    act(async () => {
      await work();
      return ref();
    });
  const author = pov === "author";
  return (
    <Frame
      title="人物与伏笔"
      p={p}
      tabs={
        <>
          {["人物时间线", "伏笔排期", "待定与冲突"].map((t, i) => (
            <button key={t} aria-pressed={tab === t} onClick={() => change("view", ["", "threads", "pending"][i])}>
              {t}
            </button>
          ))}
          <Link to={"/projects/" + p + "/story-control"}>故事控制</Link>
          <Link to={"/projects/" + p + "/memory"}>记忆查证</Link>
        </>
      }
    >
      <div className={s.heading}>
        <div>
          <h2>{tab === "人物时间线" ? a?.choices.find((c) => c.id === pov)?.name || "人物时间线" : tab}</h2>
          <small>
            {tab === "人物时间线" ? "按章末和视角查看已确认的变化。" : "沿用当前章末，按作者视角核对。"}
          </small>
        </div>
        <div className={s.row}>
          <label>
            章末{" "}
            <select aria-label="章末" value={at} onChange={(e) => change("at", e.target.value)}>
              <option value="">最新章末</option>
              {a?.chapters.map((c, i) => (
                <option key={c.id} value={c.id}>
                  {i + 1} · {c.title}
                </option>
              ))}
            </select>
          </label>
          {tab === "人物时间线" && (
            <select aria-label="查看视角" value={pov} onChange={(e) => change("pov", e.target.value)}>
              <option value="author">作者视角</option>
              <option value="reader">读者所知</option>
              {a?.choices.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} · {c.id.slice(0, 5)}
                </option>
              ))}
            </select>
          )}
        </div>
      </div>
      <div className={s.main}>
        {error && (
          <p role="alert">
            {error} <button onClick={() => set({})}>重置筛选</button>
          </p>
        )}
        {d && tab === "人物时间线" && (
          <>
            {author && !!d.profiles.length && (
              <details>
                <summary>作者角色档案 · 不受章末筛选</summary>
                {d.profiles.map((c) => (
                  <blockquote key={c.id}>
                    {c.title} · {c.content}
                  </blockquote>
                ))}
              </details>
            )}
            <div className={s.split}>
              <section className={s.card}>
                <div className={s.between}>
                  <h3>当前状态与关系</h3>
                  <span className={s.tag}>{d.states.length} 条可见</span>
                </div>
                {!d.states.length && (
                  <p>
                    该时间点没有对应视角可见的核准证据。<Link to={"/projects/" + p + "/memory"}>核对记忆</Link>
                  </p>
                )}
                <div className={s.timeline}>
                  {d.states.map((x) => (
                    <article key={x.id}>
                      <strong>
                        {x.name}
                        {d.entities.filter((e) => e.name === x.name).length > 1
                          ? " · " + x.entity.slice(0, 5)
                          : ""}{" "}
                        {x.predicate} {x.value}
                      </strong>
                      <small>
                        第 {x.at} 章 · {x.quote || "引文未授权"}
                      </small>
                      {author && (
                        <div className={s.row}>
                          <Link to={"/projects/" + p + "/workbench?chapterId=" + x.chapter}>查看原章</Link>
                          <button
                            onClick={() => {
                              const reason = prompt(
                                "仅对这条依据记录回忆、伪装或转折。留空移除。",
                                x.exception ?? "",
                              );
                              if (reason !== null)
                                void run(() => studio("changeException", p, x.id, x.basis, reason));
                            }}
                          >
                            {x.exception ? "修改例外" : "记录例外"}
                          </button>
                          {x.exception}
                        </div>
                      )}
                    </article>
                  ))}
                </div>
                {!!d.history.length && (
                  <details>
                    <summary>曾经的状态</summary>
                    {d.history.map((f) => (
                      <p key={f.id}>
                        第 {f.at} 章 · {f.name} ({f.entity.slice(0, 5)}) {f.predicate} {f.value}
                      </p>
                    ))}
                  </details>
                )}
              </section>
              <section className={s.card}>
                <h3>人物关系</h3>
                <Graph data={d} />
                <small>只连接能唯一对应到另一条可见记录的关系。未确认的关联请到记忆查证核对。</small>
              </section>
            </div>
          </>
        )}
        {d && tab === "伏笔排期" && (
          <>
            {" "}
            <p>排期不会向正文透露未授权答案。仅重复出现同一句话不会自动收束。</p>
            {!d.threads.length && <p>请在记忆查证核准一条伏笔。</p>}
            {d.threads.map((r) => (
              <Thread key={r.fact.id + "-" + r.slot?.version} p={p} row={r} d={d} run={run} />
            ))}
          </>
        )}
        {d && tab === "待定与冲突" && (
          <>
            {!d.pending.length && <p>暂无待核对的事实。</p>}
            {d.pending.map((f) => (
              <article key={f.id}>
                <b>
                  {f.subject} · {f.predicate} · {f.value}
                </b>
                <blockquote>{f.quote}</blockquote>
                <div className={s.row}>
                  <select
                    aria-label="关联已有身份"
                    defaultValue=""
                    onChange={(e) => {
                      if (e.target.value && confirm("确认将记录关联至该身份？"))
                        void run(() =>
                          reviewMemory(p, {
                            id: f.id,
                            revision: f.revision,
                            status: "confirmed",
                            data: { ...f, entityId: e.target.value },
                          }),
                        );
                    }}
                  >
                    <option value="">关联已有…</option>
                    {d.choices.map((x) => (
                      <option key={x.id} value={x.id}>
                        {x.name} · {x.id.slice(0, 5)}
                      </option>
                    ))}
                  </select>
                  {(["另建", "拒绝", "待定"] as const).map((op) => (
                    <button
                      key={op}
                      onClick={() =>
                        run(() =>
                          reviewMemory(p, {
                            id: f.id,
                            revision: f.revision,
                            status: op === "拒绝" ? "rejected" : op === "待定" ? "pending" : "confirmed",
                            distinct: op === "另建",
                          }),
                        )
                      }
                    >
                      {op}
                    </button>
                  ))}
                </div>
              </article>
            ))}
          </>
        )}
      </div>
    </Frame>
  );
}
function Graph({ data: d }: { data: View }) {
  const [selected, set] = useState("");
  const sources = d.entities.filter((e) => d.states.some((r) => r.to && r.entity === e.id));
  const center = sources.find((e) => e.id === selected) ?? sources[0];
  if (!center) return <p className={s.emptyGraph}>此时点尚无可连线的关系</p>;
  const edges = d.states.filter((x) => x.entity === center.id && x.to);
  const peers = d.entities.filter((e) => edges.some((x) => x.to === e.id));
  const name = (id: string, n: string) =>
    d.entities.filter((e) => e.name === n).length > 1 ? n + " · " + id.slice(0, 4) : n;
  const points = peers.map((e, i) => ({
    ...e,
    x: peers.length === 1 ? 210 : i % 2 ? 310 : 110,
    y: 216 + Math.floor(i / 2) * 114,
  }));
  return (
    <>
      {sources.length > 1 && (
        <select aria-label="关系中心" value={center.id} onChange={(e) => set(e.target.value)}>
          {sources.map((e) => (
            <option key={e.id} value={e.id}>
              {name(e.id, e.name)}
            </option>
          ))}
        </select>
      )}
      <div className={s.graphScroll}>
        <svg
          viewBox={"0 0 420 " + (165 + Math.ceil(points.length / 2) * 114)}
          className={s.diagram}
          role="img"
          aria-label="核准人物关系图"
        >
          {points.map((pt) => (
            <path
              key={pt.id}
              d={"M210 67 L210 135 L" + pt.x + " " + pt.y}
              stroke="#93b2ac"
              strokeWidth="1.6"
              fill="none"
            />
          ))}
          {[{ ...center, x: 210, y: 67 }, ...points].map((e, i) => (
            <g key={e.id} transform={"translate(" + e.x + "," + e.y + ")"}>
              <title>{name(e.id, e.name)}</title>
              <circle r="46" fill={!i ? "#215c56" : i % 2 ? "#f7e1d4" : "#e1efe9"} />
              <text
                y="5"
                fontSize="16"
                fontWeight="600"
                textAnchor="middle"
                fill={!i ? "white" : i % 2 ? "#954328" : "#225e58"}
              >
                {e.name.length > 5 ? e.name.slice(0, 4) + "…" : e.name}
              </text>
              {i > 0 && points.length <= 2 && (
                <text
                  y="-72"
                  textAnchor="middle"
                  fontSize="14"
                  fill="#435e5a"
                  stroke="#fffefa"
                  strokeWidth="5"
                  paintOrder="stroke"
                >
                  {edges.find((x) => x.to === e.id)?.predicate.slice(0, 9)}
                </text>
              )}
            </g>
          ))}
        </svg>
      </div>
      {edges.map((e) => (
        <p key={e.id}>
          {name(center.id, center.name)} {e.predicate} {e.value}
        </p>
      ))}
    </>
  );
}
function Thread({
  row: r,
  p,
  d,
  run,
}: {
  row: View["threads"][number];
  p: string;
  d: View;
  run: (f: () => Promise<unknown>) => Promise<void>;
}) {
  const [target, set] = useState(r.target ?? ""),
    [condition, edit] = useState(r.slot?.condition ?? ""),
    [quote, input] = useState(""),
    [end, select] = useState("");
  const options = [...d.chapters, ...d.targets];
  const next = target ? options.findIndex((x) => x.id === target) + 3 : -1;
  const op = (kind: "assign" | "close" | "undo" | "archive" | "restore") =>
    run(() =>
      studio(
        "changeSchedule",
        p,
        r.fact.id,
        r.slot?.version ?? 0,
        kind,
        (kind === "close" ? end : target) || undefined,
        condition,
        quote,
      ),
    );
  return (
    <article className={s.card}>
      <h3>
        {r.fact.subject} · <span className={s.tag}>{r.status}</span>
      </h3>
      <div className={s.grid}>
        <div className={s.timeline}>
          <section>
            <small>埋设</small>
            <strong>{r.fact.quote || r.fact.subject}</strong>
          </section>
          <section>
            <small>进展</small>
            {r.fact.predicate} {r.fact.value}
          </section>
          <section>
            <small>预计回收</small>
            {options.find((x) => x.id === r.target)?.title || "待安排"}
          </section>
        </div>
        <section>
          <h3>回收安排</h3>
          <small>回收条件仅供作者核对</small>
          <div className={s.row}>
            <select value={target} aria-label="回收目标" onChange={(e) => set(e.target.value)}>
              <option value="">未安排</option>
              {options.map((x, i) => (
                <option key={x.id} value={x.id}>
                  {i >= d.chapters.length ? "计划 " : ""}
                  {i + 1} · {x.title}
                </option>
              ))}
            </select>
            {next >= 3 && options[next] && <button onClick={() => set(options[next].id)}>延后三章</button>}
            <input
              aria-label="回收条件"
              placeholder="回收条件，仅作者可见"
              value={condition}
              onChange={(e) => edit(e.target.value)}
            />
          </div>
          {target !== (r.target ?? "") && (
            <small>调整至「{options.find((x) => x.id === target)?.title || "待安排"}」，保存后生效。</small>
          )}
          <div className={s.row}>
            <button className={s.primary} onClick={() => op("assign")}>
              保存排期
            </button>
            <button disabled={!r.slot?.history.length} onClick={() => op("undo")}>
              撤销调整
            </button>
            <button onClick={() => op(r.slot?.archived ? "restore" : "archive")}>
              {r.slot?.archived ? "恢复" : "归档"}
            </button>
          </div>
          <details>
            <summary>对照原句与回收条件 · {r.slot?.condition || "请先保存条件"}</summary>
            {r.slot?.closed && <blockquote>回收原句 · {r.slot.closed.quote}</blockquote>}
            <div className={s.row}>
              <select value={end} onChange={(e) => select(e.target.value)}>
                <option value="">选择回收章</option>
                {d.chapters.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.title}
                  </option>
                ))}
              </select>
              <input placeholder="粘贴正文中的逐字原句" value={quote} onChange={(e) => input(e.target.value)} />
              <button
                disabled={!end || !quote || !r.slot?.condition}
                onClick={() => {
                  if (confirm("确认原句满足已保存的回收条件？")) void op("close");
                }}
              >
                确认回收
              </button>
            </div>
            {r.slot?.history.map((h, i) => (
              <small key={i}>
                {h.time} · {h.target ?? "待安排"} · {h.condition}
              </small>
            ))}
          </details>
        </section>
      </div>
    </article>
  );
}

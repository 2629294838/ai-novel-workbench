import { useState } from "react";
import { Link, useBlocker, useParams, useSearchParams } from "react-router";
import { useCoverVolume } from "../../components/AppShell/book";
import { Coast, Icon } from "../../components/AppShell/Art";
import { getActiveVolume, listVolumes } from "../../features/storage/client";
import { studio } from "../../features/studio/client";
import { newCard, type Fields, type Card } from "../../features/studio/planning";
import { Frame, RequestButton } from "./Frame";
import { useStudio } from "./useStudio";
import s from "./Studio.module.css";
const keys = [
  "title",
  "expectedWordCount",
  "startState",
  "endState",
  "objective",
  "conflict",
  "pointOfView",
  "endingHook",
  "mustHappen",
  "forbiddenReveals",
  "acceptanceCriteria",
] as const;
const labels = [
  "章节标题",
  "目标字数",
  "开场状态",
  "结束状态",
  "章节目标",
  "核心冲突",
  "视角人物",
  "结尾钩子",
  "必须发生",
  "禁止提前揭示",
  "验收条件",
];
export default function PlanningPage() {
  const p = useParams().projectId!;
  const { data, error } = useStudio(p, async () => {
    const [volumes, active] = await Promise.all([listVolumes(p), getActiveVolume(p)]);
    return { volumes, active: active?.id };
  });
  const [params, set] = useSearchParams();
  const v = data?.volumes.find((x) => x.id === params.get("volume"))?.id ?? data?.active ?? data?.volumes[0]?.id;
  useCoverVolume(data?.volumes.find((x) => x.id === v)?.title);
  const path = "/projects/" + p;
  return (
    <Frame
      title="卷章规划"
      p={p}
      tabs={
        <>
          <Link to={path + "/volumes" + (v ? "?volume=" + v : "")}>卷纲与策划室</Link>
          <span aria-current="page">后续计划</span>
          <Link to={path + "/chapters"}>已有章节</Link>
        </>
      }
    >
      <div className={s.heading}>
        <div>
          <h2>卷章规划</h2>
          <small>从本卷的最后一章接续，逐章调整目标和起止状态。</small>
        </div>
        {!!data?.volumes.length && (
          <select aria-label="选择规划卷" value={v ?? ""} onChange={(e) => set({ volume: e.target.value })}>
            {data.volumes.map((x) => (
              <option key={x.id} value={x.id}>
                第 {x.number} 卷 · {x.title}
              </option>
            ))}
          </select>
        )}
      </div>
      {v ? (
        <Board key={v} p={p} v={v} />
      ) : (
        <p className={s.card}>
          {error || (!data ? "正在读取分卷…" : <Link to={path + "/volumes"}>前往卷管理创建第一卷</Link>)}
        </p>
      )}
    </Frame>
  );
}
function Board({ p, v }: { p: string; v: string }) {
  const { data, setData, act, error, busy, message, reload } = useStudio(v, () => studio("getPlanning", p, v));
  const [index, select] = useState(0),
    [count, setCount] = useState(3),
    [picked, pick] = useState<string[]>([]),
    [dirty, mark] = useState(false),
    [dest, move] = useState("");
  useBlocker(() => dirty && !window.confirm("提案尚未保存，确定放弃本次编辑并离开？"));
  if (!data) return <p>{error || "载入中…"}</p>;
  const { board, context, basis, future } = data;
  const cards = board.cards,
    c = cards[index];
  const previous = data.chapters.at(-1);
  const old = future.find((r) => r.chapterId === c?.target);
  const changed = old && keys.filter((k) => String(old[k] ?? "") !== String(c[k]));
  function update(next: Card[], i = index) {
    mark(true);
    setData({ ...data!, board: { ...board, cards: next } });
    select(i);
  }
  function patch(fields: Partial<Card>) {
    update(cards.map((x) => (x === c ? { ...x, ...fields } : x)));
  }
  function shift(n: number) {
    const a = [...cards];
    a.splice(index, 1);
    a.splice(index + n, 0, c);
    update(a, index + n);
  }
  const save = async () => {
    const result = await studio("changePlanning", p, v, board.version, { type: "save", cards });
    mark(false);
    return result;
  };
  const chosen = cards.filter((a) => !a.paused && picked.includes(a.target));
  const value = (k: keyof Fields) => (Array.isArray(c[k]) ? c[k].join("\n") : c[k]);
  const stale = c?.basis && c.basis !== basis;
  return (
    <div className={s.split}>
      <section className={s.left}>
        <div className={s.coast}>
          <Coast />
          <small>
            {context.volume} {previous ? "· 上章终点" : "· 卷首"}
          </small>
          <h3>
            {previous ? (
              <Link to={"/projects/" + p + "/workbench?chapterId=" + previous.id}>{previous.title}</Link>
            ) : (
              "从第一章开始"
            )}
          </h3>
          <p>{context.end || context.goal || "尚未填写本卷目标"}</p>
        </div>
        <details>
          <summary>本卷依据 · {context.quotes.length} 条讨论原话</summary>
          <blockquote>{context.outline || "尚未采纳卷纲，可先手排。"}</blockquote>
          <p>上章终点 · {context.end || "卷首"}</p>
          {context.quotes.map((r, i) => (
            <p key={i}>
              {r.state} · {r.quote}
            </p>
          ))}
        </details>
        <div className={s.row}>
          <select aria-label="提议章数" value={count} onChange={(e) => setCount(+e.target.value)}>
            {[3, 4, 5].map((n) => (
              <option key={n} value={n}>
                后续 {n} 章
              </option>
            ))}
          </select>
          <RequestButton
            p={p}
            job={{ type: "plan", volume: v, count }}
            label="从卷纲提议"
            disabled={dirty || busy || !context.outline.trim()}
            receive={async (r) => {
              if (r.plans) {
                const next = [...cards, ...r.plans.map((a) => ({ ...newCard(a), ...a }))];
                const d = await studio("changePlanning", p, v, board.version, { type: "save", cards: next });
                setData(d);
                select(cards.length);
              }
            }}
          />
          <button onClick={() => update([...cards, newCard()], cards.length)}>
            <Icon name="plus" />
            手排一章
          </button>
          <button disabled={!dirty || busy} onClick={() => act(save, "提案已保存，未创建正文。")}>
            保存提案
          </button>
          <button
            disabled={busy}
            onClick={() => {
              if (!dirty || confirm("放弃未保存的提案编辑？")) {
                mark(false);
                void reload();
              }
            }}
          >
            刷新
          </button>
        </div>
        {dirty && <small>提案尚未保存，离开前请保存。</small>}
        {error && <p role="alert">{error}</p>}
        {message && <p role="status">{message}</p>}
        <div className={s.between}>
          <h3>未来章节 · {cards.length}</h3>
          <small>点章名编辑，勾选确认</small>
        </div>
        <div className={s.proposals}>
          {cards.map((x, i) => (
            <div key={x.target} className={s.listItem}>
              <input
                type="checkbox"
                disabled={x.paused}
                aria-label={"选择计划 " + (i + 1)}
                checked={!x.paused && picked.includes(x.target)}
                onChange={(e) =>
                  pick(e.target.checked ? [...picked, x.target] : picked.filter((id) => id !== x.target))
                }
              />
              <button
                aria-pressed={index === i}
                onClick={() => {
                  select(i);
                  move("");
                }}
              >
                <b>{String(data.chapters.length + i + 1).padStart(2, "0")}</b>
                <div>
                  <strong>{x.title || "未命名章节"}</strong>
                  <small>
                    {x.objective || "尚未填写章节目标"} · {x.expectedWordCount} 字
                  </small>
                </div>
                <span className={x.revision && !x.paused && (!x.basis || x.basis === basis) ? s.tag : s.pending}>
                  {x.paused
                    ? "已搁置"
                    : x.basis && x.basis !== basis
                      ? "依据变化"
                      : x.revision
                        ? "已确认 v" + x.revision
                        : "待确认"}{" "}
                </span>
              </button>
            </div>
          ))}
        </div>
        <button
          className={s.primary + " " + s.confirm}
          disabled={busy || !chosen.length}
          onClick={() => {
            if (confirm("仅确认所选 " + chosen.length + " 章的执行计划？已有计划将更新，正文保持原样。"))
              void act(async () => {
                const d = dirty ? await save() : data;
                setData(d);
                const result = await studio("changePlanning", p, v, d.board.version, {
                  type: "accept",
                  basis,
                  targets: chosen.map((a) => a.target),
                  receipt: crypto.randomUUID(),
                });
                pick([]);
                return result;
              }, "已确认所选计划，没有创建空章节。");
          }}
        >
          <Icon name="check" />
          确认所选计划 · {chosen.length}
        </button>

        <small>只保存勾选的执行计划。未选的提案仍会保留，正文不会改变。</small>
      </section>
      <section className={s.card}>
        {!c ? (
          <p>用卷策划室的讨论和已采纳卷纲起草，或直接手动创建未来计划。</p>
        ) : (
          <>
            <div className={s.between}>
              <h3>
                第 {String(data.chapters.length + index + 1).padStart(2, "0")} 章 {c.title}
              </h3>
              <span className={s.tag}>
                {dirty ? "提案待保存" : c.paused ? "已搁置" : old ? "已确认计划" : "待确认"}
              </span>
            </div>
            <div className={s.bridge}>
              <p>前章终点 {index ? cards[index - 1].endState || "尚未设置" : context.end || "卷首"}</p>
              <p>本章开场 {c.startState || "待填写"}</p>
            </div>
            {c.quote ? <blockquote>讨论原话 · {c.quote}</blockquote> : <small>作者草案或推演 · 无直接引文</small>}
            {stale && <p role="alert">卷纲或讨论已变化，请重新提议，或删除过期项后手排。</p>}
            <div className={s.row}>
              <button disabled={!index} onClick={() => shift(-1)}>
                上移
              </button>
              <button disabled={index === cards.length - 1} onClick={() => shift(1)}>
                下移
              </button>
              <button
                onClick={() => {
                  const mid = Math.ceil(c.mustHappen.length / 2);
                  const next = [...cards];
                  next.splice(
                    index,
                    1,
                    { ...c, mustHappen: c.mustHappen.slice(0, mid), endState: "" },
                    {
                      ...newCard(c),
                      title: c.title + "（下）",
                      mustHappen: c.mustHappen.slice(mid),
                      startState: "",
                    },
                  );
                  update(next, index + 1);
                }}
              >
                拆分
              </button>
              <button onClick={() => patch({ paused: !c.paused })}>{c.paused ? "恢复" : "搁置"}</button>
              <RequestButton
                p={p}
                job={{ type: "plan", volume: v, count, target: c.target }}
                label="仅重做此章"
                disabled={dirty || busy}
                receive={(r) => {
                  if (r.plans) patch(r.plans[0]);
                }}
              />
              {old && <Link to={"/projects/" + p + "/workbench?plan=" + c.target}>按已确认版写作</Link>}
            </div>
            <div className={s.grid + " " + s.planFields}>
              {keys.map((k, i) => (
                <label key={k}>
                  {labels[i]}
                  {Array.isArray(c[k]) ? " · 每行一项" : ""}
                  {Array.isArray(c[k]) ? (
                    <textarea value={value(k)} onChange={(e) => patch({ [k]: e.target.value.split("\n") })} />
                  ) : (
                    <input
                      type={k === "expectedWordCount" ? "number" : "text"}
                      value={value(k)}
                      onChange={(e) =>
                        patch({ [k]: k === "expectedWordCount" ? +e.target.value : e.target.value })
                      }
                    />
                  )}
                  {old && changed?.includes(k) && (
                    <small>
                      <del>{String(old[k] ?? "空") || "空"}</del> → <ins>{String(c[k]) || "空"}</ins>
                    </small>
                  )}
                </label>
              ))}
            </div>
            {old && old.revision !== c.revision && (
              <p role="alert">
                其他页面已修改计划。
                <button
                  disabled={dirty}
                  onClick={() =>
                    act(() => studio("changePlanning", p, v, board.version, { type: "reload", target: c.target }))
                  }
                >
                  载入已保存版
                </button>
              </p>
            )}
            <div className={s.row}>
              {data.scheduled.includes(c.target) && (
                <label>
                  关联伏笔{" "}
                  <select value={dest} onChange={(e) => move(e.target.value)}>
                    <option value="">保留待安排</option>
                    {future
                      .filter((a) => a !== old)
                      .map((a) => (
                        <option key={a.id} value={a.chapterId}>
                          改到 {a.title}
                        </option>
                      ))}
                  </select>
                </label>
              )}
              <button
                className={s.danger}
                disabled={busy}
                onClick={() => {
                  if (
                    !confirm("移除本条提案" + (old ? "和已确认计划及场景" : "") + "？相关伏笔按所选方式重新安排。")
                  )
                    return;
                  if (!old && dirty && !c.revision) {
                    void act(async () => {
                      const saved = await studio("getPlanning", p, v);
                      if (saved.board.version !== board.version) throw Error("提案已变化，请刷新核对。");
                      if (!saved.board.cards.some((a) => a.target === c.target)) {
                        update(
                          cards.filter((x) => x !== c),
                          0,
                        );
                        return;
                      }
                      const result = await save();
                      return studio("changePlanning", p, v, result.board.version, {
                        type: "delete",
                        target: c.target,
                      });
                    });
                  } else
                    void act(async () => {
                      const d = dirty ? await save() : data;
                      return studio("changePlanning", p, v, d.board.version, {
                        type: "delete",
                        target: c.target,
                        reassign: dest || undefined,
                      });
                    });
                  select(0);
                }}
              >
                删除此项
              </button>
              <button
                className={s.primary}
                disabled={!dirty || busy}
                onClick={() => act(save, "提案已保存，未创建正文。")}
              >
                保存修改
              </button>
            </div>
          </>
        )}
      </section>
    </div>
  );
}

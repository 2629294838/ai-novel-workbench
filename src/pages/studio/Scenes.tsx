import { useState } from "react";
import { studio, type Result } from "../../features/studio/client";
import { RequestButton } from "./Frame";
import { useStudio } from "./useStudio";
import s from "./Studio.module.css";
export default function Scenes({ p, target }: { p: string; target: string }) {
  const [open, toggle] = useState(false);
  return (
    <div className={s.page} style={{ flex: "none" }}>
      <button aria-expanded={open} onClick={() => toggle(!open)}>
        {open ? "收起场景" : "先排场景"}
      </button>{" "}
      <small>可选 · 手排不调用模型，AI 排场景额外调用一次</small>
      {open && <Editor p={p} target={target} />}
    </div>
  );
}
function Editor({ p, target }: { p: string; target: string }) {
  const { data, setData, act, busy, error, message } = useStudio(target, () => studio("getScenes", p, target));
  if (!data) return <p>{error || "读取场景…"}</p>;
  const { stored, basis, stale } = data,
    rows = stored.items;
  function update(items: Result<"getScenes">["stored"]["items"]) {
    setData({ ...data!, stored: { ...stored, items } });
  }
  const save = (enabled: boolean, items = rows) =>
    act(
      () => studio("saveScenes", p, target, stored.version, basis, items, enabled),
      enabled ? "已启用，生成前请核对实际消息。" : "已跳过场景。",
    );
  return (
    <div>
      {stale && <p className={s.warn}>计划或前文已变化，请重排场景，核对后重新启用。</p>}
      <p>
        {stored.enabled ? "已启用" : "已跳过"} · 合计 {rows.reduce((n, r) => n + r.words, 0)} 字
      </p>
      {rows.map((r, i) => (
        <article key={i}>
          <h3>场景 {i + 1}</h3>
          <div className={s.grid}>
            {(["goal", "obstacle", "action", "result", "words", "end"] as const).map((k, j) => (
              <label key={k}>
                {["人物目标", "阻力", "动作", "结果", "预计字数", "终态"][j]}
                <input
                  type={k === "words" ? "number" : "text"}
                  value={r[k]}
                  onChange={(e) =>
                    update(
                      rows.map((x, n) =>
                        i === n ? { ...x, [k]: k === "words" ? Number(e.target.value) : e.target.value } : x,
                      ),
                    )
                  }
                />
              </label>
            ))}
          </div>
          <button onClick={() => update(rows.filter((_, n) => n !== i))}>移除场景</button>
        </article>
      ))}
      <div className={s.row}>
        <button
          onClick={() =>
            update([...rows, { goal: "", obstacle: "", action: "", result: "", words: 800, end: "" }])
          }
        >
          添加场景
        </button>
        <RequestButton
          p={p}
          job={{ type: "scenes", target }}
          label={rows.length ? "重排场景" : "AI 排场景"}
          receive={(d) => {
            if (d.scenes) update(d.scenes);
          }}
        />
        <button className={s.primary} disabled={busy || !rows.length} onClick={() => save(true)}>
          保存并启用
        </button>
        <button disabled={busy} onClick={() => save(false)}>
          跳过
        </button>
        <button
          disabled={busy}
          onClick={() => {
            if (confirm("清空本章场景？")) void save(false, []);
          }}
        >
          清空场景
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
    </div>
  );
}

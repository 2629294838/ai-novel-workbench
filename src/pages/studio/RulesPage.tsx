import { useState } from "react";
import { Link, useNavigate, useParams, useBlocker } from "react-router";
import { studio, type Result } from "../../features/studio/client";
import { stages, techniques, type Stage } from "../../features/studio/techniques";
import type { Rule } from "../../features/studio/rules";
import { Frame, RequestButton } from "./Frame";
import { useStudio } from "./useStudio";
import s from "./Studio.module.css";

export default function RulesPage() {
  const p = useParams().projectId ?? "";
  const navigate = useNavigate();
  return (
    <Frame title="写作规则" p={p}>
      <Library key={p} p={p} select={(id) => navigate(id ? "/projects/" + id + "/rules" : "/settings/rules")} />
    </Frame>
  );
}
function Library({ p, select }: { p: string; select: (p: string) => void }) {
  const { data, act, busy, error, message } = useStudio(p, () => studio("getRules", p));
  const [stage, tab] = useState<Stage>("writing");
  const [draft, edit] = useState<Rule>();
  const items = data?.items.filter((r) => r.stage === stage) ?? [];
  const r = draft ?? items[0];
  const saved = items.find((i) => i.id === r?.id);
  const dirty =
    !!draft &&
    (!saved || (["text", "name", "enabled", "voice", "pace"] as const).some((key) => draft[key] !== saved[key]));
  const leave = () => !dirty || window.confirm("这条写作规则尚未保存，确定放弃修改？");
  useBlocker(() => !leave());
  function change(part: Partial<Rule>) {
    if (r) edit({ ...r, ...part });
  }
  function save(value?: Rule) {
    if (!r || !data) return;
    void act(async () => {
      const next = await studio("changeRule", p, data.version, data.global, r.id, value);
      edit(next.items.find((i) => i.id === r.id));
      return next;
    }, "已更新，后续请求使用新版本。");
  }
  const local = saved?.source === (p ? "作品" : "全局");
  const preview =
    r?.text
      .replaceAll("{{口吻}}", () => r.voice || "{{口吻}}")
      .replaceAll("{{节奏}}", () => r.pace || "{{节奏}}") ?? "";
  return (
    <>
      <div className={s.heading}>
        <div>
          <h2>提示词与写作规则</h2>
          <small>
            作品规则优先。模型与方案在 <Link to="/settings/ai">AI 配置</Link> 中独立管理。
          </small>
        </div>
        <div className={s.row}>
          <select aria-label="规则范围" value={p} onChange={(e) => select(e.target.value)}>
            <option value="">全局默认</option>
            {data?.projects.map((b) => (
              <option value={b.id} key={b.id}>
                {b.title}
              </option>
            ))}
          </select>
          <button
            className={s.primary}
            onClick={() =>
              leave() &&
              edit({ stage, id: crypto.randomUUID(), text: "", enabled: true, name: "", voice: "", pace: "" })
            }
          >
            新增规则
          </button>
        </div>
      </div>
      <nav aria-label="写作阶段" className={s.tabs}>
        {(["writing", "planning", "review", "refine"] as Stage[]).map((key) => (
          <button
            key={key}
            aria-pressed={stage === key}
            onClick={() => {
              if (stage === key || !leave()) return;
              tab(key);
              edit(undefined);
            }}
          >
            {stages[key]}
          </button>
        ))}
      </nav>
      {error && <p role="alert">{error}</p>}
      <div role="status">{message}</div>
      <div className={s.split}>
        <section className={s.card}>
          <div className={s.between}>
            <h3>
              {stages[stage]}规则 · {items.length}
            </h3>
            <button
              disabled={!r}
              onClick={() => leave() && change({ id: crypto.randomUUID(), name: r!.name + " 副本" })}
            >
              复制
            </button>
          </div>
          {items.map((i) => (
            <div key={i.id} className={s.listItem}>
              <button
                aria-pressed={r?.id === i.id}
                onClick={() => {
                  if (i.id !== r?.id && leave()) edit(i);
                }}
              >
                {i.name}
                <small>
                  {i.source} · v{i.version} · {i.enabled ? "启用" : "停用"}
                </small>
              </button>
            </div>
          ))}
          {!r && <p>此阶段暂无规则，可从「新增规则」开始。</p>}
          {r && (
            <div className={s.ruleForm}>
              <label>
                名称
                <input value={r.name} onChange={(e) => change({ name: e.target.value })} />
              </label>
              <label>
                指导内容
                <textarea rows={6} value={r.text} onChange={(e) => change({ text: e.target.value })} />
              </label>
              <small>
                可粘贴纯文本，支持 {"{{口吻}}"} 和 {"{{节奏}}"}。程序固定输出格式与资料权限。
              </small>
              <label className={s.textImport}>
                导入纯文本指导 · TXT
                <input
                  aria-label="导入纯文本"
                  type="file"
                  accept=".txt,text/plain"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f)
                      void act(async () => {
                        if (!/\.txt$/i.test(f.name) || f.size > 7200) throw Error("仅支持小于 7200 字节的 txt。");
                        change({ text: await f.text() });
                      });
                  }}
                />
              </label>
              {r.text.includes("{{口吻}}") && (
                <label>
                  作者口吻
                  <input value={r.voice} onChange={(e) => change({ voice: e.target.value })} />
                </label>
              )}
              {r.text.includes("{{节奏}}") && (
                <label>
                  题材节奏
                  <input value={r.pace} onChange={(e) => change({ pace: e.target.value })} />
                </label>
              )}
              {dirty && <small>当前修改尚未保存，预览随编辑更新。</small>}
              <div className={s.row}>
                <label>
                  <input type="checkbox" checked={r.enabled} onChange={() => change({ enabled: !r.enabled })} />
                  启用
                </label>
                <button
                  className={s.primary}
                  disabled={busy || !r.name.trim() || !preview.trim() || /{{|}}/.test(preview)}
                  onClick={() => save(r)}
                >
                  保存规则
                </button>
                <button onClick={() => edit(saved)}>取消编辑</button>
              </div>
              {local && (
                <details>
                  <summary>{saved?.fallback ? "恢复默认" : "删除规则"}</summary>
                  <pre>
                    {saved?.fallback
                      ? saved.fallback.source + " · " + (saved.fallback.enabled ? saved.fallback.value : "停用")
                      : "删除后本条不再生效"}
                  </pre>
                  <button disabled={busy} className={s.danger} onClick={() => save()}>
                    确认删除当前层
                  </button>
                </details>
              )}
            </div>
          )}
        </section>
        <section className={s.card}>
          <div className={s.between}>
            <h3>保存后预览 · {stages[stage]}</h3>
            <span className={s.tag}>{p ? "当前作品" : "全局"}</span>
          </div>
          {r && (
            <>
              <pre>{r.enabled ? preview : "此条停用，不发送"}</pre>
              {/{{|}}/.test(preview) && <p role="alert">请补齐模板变量</p>}
            </>
          )}
          <h3>当前生效项</h3>
          {!items.some((i) => i.enabled) && <p>暂未启用任何规则。</p>}
          {items
            .filter((i) => i.enabled)
            .map((i) => (
              <p key={i.id}>
                <small>
                  {i.source} · {i.name} · v{i.version}
                </small>
                {i.value}
              </p>
            ))}
          <small>作品覆盖全局，全局覆盖内置。停用会屏蔽下层规则，历史请求不受影响。</small>
        </section>
      </div>
      {stage === "writing" &&
        (p && data ? (
          <Style p={p} chapters={data.chapters} />
        ) : (
          <p className={s.bar}>选择作品后可从定稿或授权样本归纳文风、试写对照。</p>
        ))}
    </>
  );
}
function Style({ p, chapters }: { p: string; chapters: Result<"getRules">["chapters"] }) {
  const [sample, type] = useState(""),
    [chapter, pick] = useState(""),
    [authorized, allow] = useState(false);
  const [choices, show] = useState<number[]>([]),
    [selected, select] = useState<number[]>([]);
  const [text, write] = useState(""),
    [results, set] = useState<Record<string, string>>({});
  const { act, busy, message, error } = useStudio(p, async () => {});
  function reset() {
    show([]);
    select([]);
    set({});
  }
  return (
    <details className={s.bar}>
      <summary>文风实验室 · 归纳技法与两稿对照</summary>
      <p>样本仅用于本次分析并留在生成记录中。只接受通用技法编号。试写仅发送试写段落和选中技法。</p>
      <select
        aria-label="样本来源"
        value={chapter}
        onChange={(e) => {
          pick(e.target.value);
          reset();
        }}
      >
        <option value="">获授权样本</option>
        {chapters.map((c) => (
          <option key={c.id} value={c.id}>
            {c.title}
          </option>
        ))}
      </select>
      {!chapter && (
        <>
          <textarea
            placeholder="粘贴已获授权的样本"
            value={sample}
            onChange={(e) => {
              type(e.target.value);
              reset();
            }}
          />
          <label>
            <input type="checkbox" checked={authorized} onChange={() => allow(!authorized)} />
            有权将此段发给所选模型
          </label>
        </>
      )}
      <div className={s.row}>
        <RequestButton
          p={p}
          label="提取技法"
          disabled={!chapter && (!authorized || !sample.trim())}
          job={{ type: "style", chapter: chapter || undefined, sample: chapter ? undefined : sample, authorized }}
          receive={(d) => {
            reset();
            show(d.choices ?? []);
          }}
        />
      </div>
      {choices.map((i) => (
        <p key={i}>
          <label>
            <input
              type="checkbox"
              checked={selected.includes(i)}
              onChange={() => select(selected.includes(i) ? selected.filter((n) => n !== i) : [...selected, i])}
            />
            {techniques[i]}
          </label>
        </p>
      ))}
      {choices.length > 0 && (
        <div className={s.row}>
          <button
            disabled={busy || !selected.length}
            onClick={() =>
              act(async () => {
                await studio("saveStyle", p, selected);
              }, "已存入资料库草稿，核准并授权后才可用于正文。")
            }
          >
            保存文风指南
          </button>
          <Link to={"/projects/" + p + "/library"}>前往资料库</Link>
          {message || error}
        </div>
      )}
      <textarea
        placeholder="同一段试写素材"
        value={text}
        onChange={(e) => {
          write(e.target.value);
          set({});
        }}
      />
      <div className={s.grid}>
        {["A", "B"].map((k) => (
          <section key={k}>
            <RequestButton
              p={p}
              job={{ type: "trial", text, preferences: selected }}
              label={"试写 " + k}
              disabled={!text.trim()}
              receive={(d) => set((prev) => ({ ...prev, [k]: d.trial ?? "" }))}
            />
            <pre>{results[k]}</pre>
          </section>
        ))}
      </div>
      <button
        onClick={() => {
          reset();
          write("");
          type("");
          allow(false);
          pick("");
        }}
      >
        清空实验
      </button>
    </details>
  );
}

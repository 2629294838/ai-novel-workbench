import { Link } from "react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  copyConfig, deleteConfig, deleteLegacyConfig, getLibrary, legacyConfigs, migrateConfirmed, savePlan, selectConfig, watchConfig,
} from "../features/ai/aiStore";
import { kinds, labels, planProfiles, removalBlock, resolveProfile,
  type Library, type Plan, type Profile, type Selection } from "../shared/gateway";
import { PresetEditor } from "./PresetEditor";
import styles from "./AISettingsPage.module.css";

type Mode = Selection["mode"];
type Old = Awaited<ReturnType<typeof legacyConfigs>>[number];
const hiddenNoticesKey = "workbench.ai.hiddenLegacyNotices";
const noticeId = (item: Old) => item.id + ":" + item.version;

function readHiddenNotices(): Set<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(hiddenNoticesKey) ?? "[]");
    if (Array.isArray(saved)) return new Set(saved.filter(id => typeof id === "string"));
  } catch { /* 浏览器可能禁用了本地存储。 */ }
  return new Set();
}

function useLegacyNotices(old: Old[]) {
  const [hidden, setHidden] = useState(readHiddenNotices);
  const visibleOld = old.filter(item => !hidden.has(noticeId(item)));
  const hiddenCount = old.length - visibleOld.length;
  const updateHidden = (item?: Old) => {
    // 只记录关闭过的提示 ID 和版本。重新查看时清除标记，不改动旧连接或凭据。
    const next = item ? new Set([...hidden, noticeId(item)]) : new Set<string>();
    setHidden(next);
    try {
      if (next.size) localStorage.setItem(hiddenNoticesKey, JSON.stringify([...next]));
      else localStorage.removeItem(hiddenNoticesKey);
    } catch { /* 存储受限时本页仍可关闭和恢复提示。 */ }
  };
  useEffect(() => {
    const syncNotices = (event: StorageEvent) => {
      if (event.key === hiddenNoticesKey || event.key === null) setHidden(readHiddenNotices());
    };
    window.addEventListener("storage", syncNotices);
    return () => window.removeEventListener("storage", syncNotices);
  }, []);
  return { visibleOld, hiddenCount, updateHidden };
}

const modes = { single: "单模型", plan: "方案" };
const groups = { single: "模型预设", plan: "使用方案" };
const message = (error: unknown) => error instanceof Error ? error.message : "操作失败，请稍后重试。";
const display = (p: Profile) => p.name === p.model ? p.name : p.name + " · " + p.model;
const temporary = (p: Profile) => p.storage === "session" && !p.restoresSystem;

function Current({ library, busy, activate, create }: {
  library: Library; busy: boolean; activate: (mode: Mode, id: string | null) => void; create: () => void;
}) {
  const { selection, profiles, plans } = library;
  const { mode, singleId, planId } = selection;
  const selected = mode === "single" ? singleId : planId;
  const plan = plans.find(p => p.id === planId);
  const active = kinds.map(kind => ({ kind, profile: resolveProfile(library, kind) }));
  const changeMode = (next: Mode) => {
    if (next === mode && selected) return;
    if (next === "plan" && !plans.length) { create(); return; }
    activate(next, next === "single" ? singleId ?? profiles[0].id : planId ?? plans[0].id);
  };
  return <section className={styles.current} aria-label="当前生效">
    <div className={styles.switchRow}>
      <h2>{selected ? "当前生效" : "尚未启用"}</h2>
      <div className={styles.modes} role="group" aria-label="全局模式">
        {(["single", "plan"] as const).map(key =>
          <button key={key} disabled={busy} aria-pressed={mode === key} onClick={() => changeMode(key)}>{modes[key]}模式</button>)}
      </div>
      <select aria-label="切换当前配置" value={selected ?? ""} disabled={busy}
        onChange={e => activate(mode, e.target.value)}>
        {!selected && <option value="" disabled>请选择{groups[mode]}</option>}
        {mode === "single" ? profiles.map(p => <option key={p.id} value={p.id}>{display(p)}</option>) :
          plans.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      {selected && <button className={styles.link} disabled={busy} onClick={() => {
        if (window.confirm("暂停所有作品的后续 AI 请求？正在进行的请求会继续。")) activate("single", null);
      }}>停用</button>}
    </div>
    {selected && <dl className={styles.assignments}>{active.map(({ kind, profile }) =>
      <div key={kind}>
        <dt>{labels[kind]}</dt>
        <dd title={profile && display(profile)}>{profile?.name ?? "不可用"}</dd>
        <dd title={profile?.model}>{profile && profile.model === profile.name
          ? profile.storage === "session" ? "临时预设" : mode === "single" ? "统一使用" :
            plan?.overrides[kind] ? "单独指定" : "跟随默认"
          : profile?.model ?? "请检查方案"}</dd>
      </div>)}</dl>}
    {active.some(x => x.profile?.storage === "session") && <p className={styles.hint}>
      当前使用临时配置。服务重启后，临时覆盖会恢复系统版本，仅本次新增的预设及关联方案会清除。
    </p>}
  </section>;
}

function PlanEditor({ id, current, profiles, busy, dirty, save }: {
  id: string; current?: Plan; profiles: Profile[]; busy: boolean; dirty: () => void;
  save: (action: () => Promise<Plan>) => void;
}) {
  const [name, setName] = useState(current?.name ?? "");
  const [defaultId, setDefault] = useState(current?.defaultId ?? profiles[0]?.id ?? "");
  const [overrides, setOverrides] = useState<Plan["overrides"]>(current?.overrides ?? {});
  const options = profiles.map(p => <option key={p.id} value={p.id}>{display(p)}</option>);
  const refs = planProfiles({ defaultId, overrides });
  const temporaryPlan = profiles.some(p => refs.has(p.id) && temporary(p));
  const original = current && planProfiles(current);
  const replacesSavedPlan = original && !profiles.some(p => original.has(p.id) && temporary(p));
  return <fieldset className={styles.form} disabled={busy} onChange={dirty}>
    <div className={styles.row}>
      <div className={styles.field}>
        <label htmlFor="planName">方案名称</label>
        <input id="planName" type="text" maxLength={120} value={name} onChange={e => setName(e.target.value)} placeholder="例如，长篇连载" />
      </div>
      <div className={styles.field}>
        <label htmlFor="planDefault">默认预设</label>
        <select id="planDefault" value={defaultId} onChange={e => setDefault(e.target.value)}>{options}</select>
      </div>
    </div>
    <p className={styles.hint}>未单独指定的任务跟随默认预设。修改预设会同步影响所有引用它的方案。</p>
    <div className={styles.mapping}>{kinds.map(kind => {
      const actual = profiles.find(p => p.id === (overrides[kind] ?? defaultId));
      return <div className={styles.task} key={kind}>
        <label htmlFor={kind}>{labels[kind]}</label>
        <select id={kind} value={overrides[kind] ?? ""} onChange={e => {
          const next = { ...overrides };
          if (e.target.value) next[kind] = e.target.value;
          else delete next[kind];
          setOverrides(next);
        }}>
          <option value="">跟随默认</option>
          {options}
        </select>
        <span title={actual && display(actual)}>{actual?.model ?? "预设已移除"}</span>
      </div>;
    })}</div>
    {temporaryPlan &&
      <p className={styles.security}>此方案包含临时预设，仅本次服务有效。保存会替换原方案，重启后此方案将清除。</p>}
    <div className={styles.actions}>
      <button className={styles.saveBtn} disabled={!name.trim() || !defaultId}
        onClick={() => {
          if (temporaryPlan && replacesSavedPlan && !window.confirm("此修改将把原方案改为临时方案，重启后会清除。要保留原方案，请取消并先复制方案。继续保存？")) return;
          save(() => savePlan(id, { name, defaultId, overrides, expectedVersion: current?.version ?? 0 }));
        }}>
        保存方案
      </button>
    </div>
  </fieldset>;
}

export default function AISettingsPage() {
  const [library, setLibrary] = useState<Library>();
  const [old, setOld] = useState<Old[]>([]);
  const { visibleOld, hiddenCount, updateHidden } = useLegacyNotices(old);
  const [group, setGroup] = useState<Mode>("single");
  const [editorId, setEditorId] = useState<string>();
  const [draftId, setDraftId] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [offline, setOffline] = useState("");
  const [edited, setEdited] = useState(false);
  const [resetKey, reset] = useState(0);
  const dirty = useRef(false);
  const revisionSeen = useRef<number | undefined>(undefined);
  const markEdited = (value: boolean) => { dirty.current = value; setEdited(value); };
  const request = useRef(0);

  const reload = useCallback(async (background = false) => {
    const seq = ++request.current;
    try {
      const [next, legacy] = await Promise.all([getLibrary(), legacyConfigs()]);
      if (seq !== request.current) return;
      if (background && dirty.current) {
        if (revisionSeen.current !== next.revision) setError("其他页面已更新配置。已保留当前输入，放弃修改可加载最新配置。");
        return;
      }
      revisionSeen.current = next.revision;
      setLibrary(next);
      setOld(legacy);
      setOffline("");
    } catch (e) { if (seq === request.current) setOffline(message(e)); }
  }, []);
  useEffect(() => {
    const stop = watchConfig(() => void reload(true));
    const guard = (event: BeforeUnloadEvent) => {
      if (dirty.current) { event.preventDefault(); event.returnValue = true; }
    };
    const initial = window.setTimeout(() => void reload(true), 0);
    window.addEventListener("beforeunload", guard);
    return () => {
      stop();
      window.clearTimeout(initial);
      window.removeEventListener("beforeunload", guard);
    };
  }, [reload]);

  const state = offline ? "服务不可用" : library ? "本机服务在线" : "连接中";
  const header = <div className={styles.heading}>
    <h1>AI 配置</h1><Link to="/settings/rules">创作指导与规则库</Link><span data-online={!!library && !offline}>{state}</span>
    {hiddenCount > 0 && <button type="button" className={styles.link} onClick={() => updateHidden()}>
      查看旧配置（{hiddenCount}）
    </button>}
  </div>;
  if (!library) return <div className={styles.page}>{header}
    {offline && <p role="alert" className={styles.security}>{offline} <button className={styles.link} onClick={() => reload()}>重新连接</button></p>}
  </div>;

  const { profiles, plans, selection, revision } = library;
  const active = selection.mode === "single" ? selection.singleId : selection.planId;
  const rows = group === "single" ? profiles : plans;
  const focus = group === "single" ? selection.singleId : selection.planId;
  const id = editorId === draftId ? draftId : rows.find(r => r.id === (editorId ?? focus))?.id ?? rows[0]?.id ?? draftId;
  const current = rows.find(item => item.id === id);
  const isActive = group === selection.mode && id === active;
  const noun = group === "single" ? "预设" : "方案";
  const block = removalBlock(library, group, id);
  const temporaryIds = new Set(profiles.filter(temporary).map(p => p.id));
  const changed = () => { markEdited(true); setNotice(""); setError(""); };
  const discard = () => !dirty.current || window.confirm("当前修改尚未保存，确认放弃修改？");
  const open = (next: Mode, target?: string, create = false) => {
    if (!discard()) return;
    markEdited(false);
    const uuid = crypto.randomUUID();
    setDraftId(uuid);
    setGroup(next);
    setEditorId(create ? uuid : target);
    setNotice(""); setError("");
  };
  const afterSave = async (next: Mode, target: string | undefined, text: string) => {
    markEdited(false);
    setGroup(next);
    setDraftId(crypto.randomUUID());
    setEditorId(target);
    setNotice(text);
    setError("");
    await reload();
    window.scrollTo(0, 0);
  };
  const perform = async (action: () => Promise<void>) => {
    setBusy(true);
    setNotice(""); setError("");
    try { await action(); } catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  };
  const activate = (mode: Mode, target: string | null) => {
    if (dirty.current) { setError("请先保存或放弃修改，再切换生效配置。"); return; }
    void perform(async () => {
      await selectConfig(mode, target, revision);
      await afterSave(mode, target ?? undefined, target ? "已切换，后续请求将使用新配置。会话内单独指定的模型保持不变。" : "已停用 AI。");
    });
  };
  const copy = () => {
    if (!current || !discard()) return;
    void perform(async () => {
      const saved = "model" in current ? await copyConfig(current.id, current.version) :
        await savePlan(crypto.randomUUID(), { name: current.name.slice(0, 115) + " 副本",
          defaultId: current.defaultId, overrides: current.overrides, expectedVersion: 0 });
      await afterSave(group, saved.id, noun + "已复制，当前生效配置未变。");
    });
  };
  const remove = () => {
    if (!current || block) return;
    const effect = "model" in current ? current.restoresSystem ? "将恢复此前的系统版本。" : "将一并删除对应凭据。指定了此预设的会话需要重选模型。" : "";
    if (!window.confirm("确认删除「" + current.name + "」？" + effect)) return;
    void perform(async () => {
      await deleteConfig(group, id, current.version);
      await afterSave(group, undefined, noun + "已删除。");
    });
  };
  const migrate = (item: Old) => {
    if (!discard() || !window.confirm(`将旧配置保存为独立预设并请求一次连接测试？\n目标地址 ${item.baseUrl}\n模型 ${item.model}\n验证成功后会移除浏览器中的这条旧配置。`)) return;
    void perform(async () => {
      const saved = await migrateConfirmed(item);
      await afterSave("single", saved.id, "连接验证通过，已清除这条旧配置。");
    });
  };

  return <div className={styles.page}>
    {header}
    <p className={styles.desc}>{profiles.length
      ? "这里设置所有作品的默认模型。创作助手和卷策划室可为单个会话另选对话或整理模型。"
      : "先保存一个模型预设。首个预设会自动用于所有作品的十类任务。"}</p>
    {offline && <p role="alert" className={styles.security}>{offline} <button className={styles.link} onClick={() => reload()}>重新连接</button></p>}
    {visibleOld.map(item => <div key={item.id} className={styles.security}>
      <div className={styles.legacyTitle}>
        <strong>浏览器中有旧配置 · {item.model}</strong>
        <button type="button" className={styles.dismiss} onClick={() => updateHidden(item)}
          aria-label="关闭旧配置提示" title="仅隐藏提示，旧配置和密钥仍保留在此浏览器中">
          <span aria-hidden="true">×</span> 关闭提示
        </button>
      </div>
      <p>{item.baseUrl}</p>
      <p>迁移会将密钥写入系统凭据库，测试通过后移除旧配置。关闭提示会保留原配置和密钥。</p>
      <button className={styles.testBtn} disabled={busy} onClick={() => migrate(item)}>确认迁移并测试</button>
      <button className={styles.danger} disabled={busy} onClick={() => {
        if (!window.confirm(`确定删除当前浏览器的旧配置「${item.name} · ${item.model}」及其本地密钥？已保存的服务预设和使用方案不受影响。`)) return;
        void perform(async () => {
          await deleteLegacyConfig(item);
          setOld(await legacyConfigs());
          setNotice("浏览器旧配置已删除。");
        });
      }}>删除旧配置</button>
    </div>)}
    {!!profiles.length && <Current library={library} busy={busy} activate={activate} create={() => open("plan", undefined, true)} />}
    {notice && <p role="status" className={styles.notice}>{notice}</p>}
    {error && <p role="alert" className={styles.problem}>{error}</p>}
    <div className={styles.tabs}>
      {(["single", "plan"] as const).map(key =>
        <button key={key} disabled={busy || (key === "plan" && !profiles.length)} aria-pressed={group === key}
          onClick={() => { if (group !== key) open(key); }}>{groups[key]} <small>{key === "single" ? profiles.length : plans.length}</small></button>)}
      {!!rows.length && <button className={styles.add} aria-label={"新增" + noun} disabled={busy} onClick={() => open(group, undefined, true)}>新增{noun}</button>}
    </div>
    <div className={styles.workspace}>
      <nav className={styles.tasks} aria-label={groups[group]}>
        {rows.map(item => <button key={item.id} disabled={busy} aria-pressed={item.id === id} title={item.name}
          onClick={() => { if (id !== item.id) open(group, item.id); }}>
          <span>{item.name}</span>
          {selection.mode === group && item.id === active && <em>生效中</em>}
          <small>{"model" in item ? (item.storage === "session" ? "临时 · " : "") + item.model :
            ([...planProfiles(item)].some(id => temporaryIds.has(id)) ? "临时 · " : "默认 · ") + profiles.find(p => p.id === item.defaultId)?.name}</small>
        </button>)}
        {!current && <div className={styles.newItem}>新{noun}<small>{group === "single" ? "一个预设对应一个模型" : "按任务分配预设"}</small></div>}
      </nav>
      <section className={styles.editor}>
        <div className={styles.editorTitle}>
          <h2>{current ? "编辑" : "新建"}{noun}</h2>
          {edited && <button className={styles.link} disabled={busy} onClick={() => {
            if (!discard()) return;
            markEdited(false);
            setError("");
            reset(v => v + 1);
            void reload();
          }}>放弃修改</button>}
          {current && <>
            {!isActive && <button disabled={busy} className={styles.enable} onClick={() => activate(group, id)}>
              {group === "single" ? "启用单模型" : "启用方案"}</button>}
            <button className={styles.link} disabled={busy} onClick={copy}>复制{noun}</button>
            <button className={styles.danger} title={block} disabled={busy || !!block} onClick={remove}>删除{noun}</button>
          </>}
        </div>
        {block && <p className={styles.block}>暂不能删除。{block}</p>}
        <div key={id + "-" + (current?.version ?? 0) + "-" + resetKey}>
          {group === "single" ? <PresetEditor id={id} current={profiles.find(p => p.id === id)} busy={busy}
            setBusy={setBusy} dirty={changed} onChanged={saved => afterSave(group, saved.id,
              profiles.length ? "预设已保存。" : "首个预设已保存并启用。")} /> :
            <PlanEditor id={id} current={plans.find(p => p.id === id)} profiles={profiles} busy={busy} dirty={changed}
              save={action => perform(async () => { await afterSave(group, (await action()).id, "方案已保存。"); })} />}
        </div>
      </section>
    </div>
  </div>;
}

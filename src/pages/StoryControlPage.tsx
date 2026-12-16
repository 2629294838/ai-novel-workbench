import {
  listVolumes, deleteStoryFact, listStoryFacts, setStoryFactStatus, upsertStoryFact,
} from "../features/storage/client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link,useParams } from "react-router";
import type { Volume } from "../features/workbench/workbenchTypes";
import { STORY_FACT_KIND_LABELS, STORY_FACT_STATUS_LABELS, type StoryFact, type StoryFactKind } from "../features/storyControl/storyTypes";
import styles from "./StoryControlPage.module.css";

type FactForm = {
  volumeId: string;
  effectiveChapterNumber: number;
  kind: StoryFactKind;
  subject: string;
  predicate: string;
  value: string;
  visibility?: StoryFact["visibility"];
  knownBy: string;
  notes: string;
};

const EMPTY_FORM: FactForm = {
  volumeId: "",
  effectiveChapterNumber: 1,
  kind: "event",
  subject: "",
  predicate: "",
  value: "",
  knownBy: "",
  notes: "",
};

function splitList(value: string): string[] {
  return value
    .split(/[，,、\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export default function StoryControlPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const [facts, setFacts] = useState<StoryFact[]>([]);
  const [volumes, setVolumes] = useState<Volume[]>([]);
  const [form, setForm] = useState<FactForm>(EMPTY_FORM);
  const [editing, setEditing] = useState<StoryFact>();
  const [filter, setFilter] = useState<"all" | StoryFact["status"]>("all");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const reload = useCallback(async () => {
    if (!projectId) return;
    const [nextFacts, nextVolumes] = await Promise.all([
      listStoryFacts(projectId),
      listVolumes(projectId),
    ]);
    setFacts(nextFacts);
    setVolumes(nextVolumes);
  }, [projectId]);

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    Promise.all([listStoryFacts(projectId), listVolumes(projectId)])
      .then(([nextFacts, nextVolumes]) => {
        if (cancelled) return;
        setFacts(nextFacts);
        setVolumes(nextVolumes);
        setForm((current) =>
          current.volumeId || !nextVolumes[0]
            ? current
            : { ...current, volumeId: nextVolumes[0].id }
        );
      })
      .catch(() => {
        if (!cancelled) setError("故事控制台加载失败");
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const visibleFacts = useMemo(
    () => facts.filter((fact) => filter === "all" || fact.status === filter),
    [facts, filter]
  );
  const confirmedCount = facts.filter((fact) => fact.status === "confirmed").length;
  const proposedCount = facts.filter((fact) => fact.status === "proposed").length;

  const resetForm = () => {
    setEditing(undefined);
    setForm({
      ...EMPTY_FORM,
      volumeId: volumes[0]?.id ?? "",
    });
  };

  const save = async (status: StoryFact["status"]) => {
    if (!projectId) return;
    setError("");
    setNotice("");
    try {
      const volume = volumes.find((item) => item.id === form.volumeId);
      const saved = await upsertStoryFact(
        projectId,
        {
          volumeId: form.volumeId || undefined,
          effectiveVolumeNumber: volume?.number ?? 1,
          effectiveChapterNumber: form.effectiveChapterNumber,
          kind: form.kind,
          subject: form.subject,
          predicate: form.predicate,
          value: form.value,
          visibility: form.visibility,
          knownBy: splitList(form.knownBy),
          status,
          notes: form.notes,
        },
        editing?.id,
        editing?.revision
      );
      setNotice(
        saved.status === "confirmed"
          ? "事实已确认，并已将受影响的后续章节加入复核队列。"
          : "事实提案已保存。请确认后设置可见范围。"
      );
      resetForm();
      await reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "事实保存失败");
    }
  };

  const beginEdit = (fact: StoryFact) => {
    setEditing(fact);
    setForm({
      volumeId: fact.volumeId ?? "",
      effectiveChapterNumber: fact.effectiveChapterNumber,
      kind: fact.kind,
      subject: fact.subject,
      predicate: fact.predicate,
      value: fact.value,
      visibility: fact.visibility,
      knownBy: fact.knownBy.join("、"),
      notes: fact.notes ?? "",
    });
    setNotice("");
    setError("");
  };

  const changeFactStatus = async (
    fact: StoryFact,
    status: StoryFact["status"]
  ) => {
    if (!projectId) return;
    setError("");
    setNotice("");
    try {
      await setStoryFactStatus(projectId, fact.id, status);
      setNotice(
        status === "confirmed"
          ? "事实已确认，并已标记后续章节待复核。"
          : "事实已标记为已替代；它不会再进入后续章节的生成上下文。"
      );
      await reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "事实状态更新失败");
    }
  };

  const removeFact = async (fact: StoryFact) => {
    if (!projectId) return;
    if (!window.confirm(`确定删除事实“${fact.subject} ${fact.predicate}”吗？`)) return;
    setError("");
    setNotice("");
    try {
      await deleteStoryFact(projectId, fact.id);
      setNotice("事实已删除；如它曾被确认，受影响章节已加入复核队列。");
      await reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "删除事实失败");
    }
  };

  if (!projectId) return null;

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div>
          <div className={styles.eyebrow}>STORY CONTROL</div>
          <h1>故事控制台</h1><Link to={"/projects/"+projectId+"/continuity"}>人物时间线与伏笔排期 →</Link>
          <p>把已经发生的事实、角色知情范围和伏笔状态从普通笔记中抽出来，成为可追溯的创作边界。</p>
        </div>
        <div className={styles.counters} aria-label="事实统计">
          <span><strong>{confirmedCount}</strong> 已确认</span>
          <span><strong>{proposedCount}</strong> 待确认</span>
        </div>
      </header>

      <div className={styles.grid}>
        <section className={styles.editor} aria-label="事实编辑器">
          <div className={styles.panelHead}>
            <div>
              <span className={styles.kicker}>{editing ? "EDIT FACT" : "NEW FACT"}</span>
              <h2>{editing ? "修订事实" : "登记事实提案"}</h2>
            </div>
            {editing && <button type="button" onClick={resetForm}>取消编辑</button>}
          </div>
          <p className={styles.hint}>“待确认”不会进入 AI 正文上下文；确认时会提醒此后章节重新复核。</p>
          <div className={styles.formGrid}>
            <label>
              事实类型
              <select
                value={form.kind}
                onChange={(event) => setForm((current) => ({ ...current, kind: event.target.value as StoryFactKind }))}
              >
                {Object.entries(STORY_FACT_KIND_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </label>
            <label>
              生效卷
              <select
                value={form.volumeId}
                onChange={(event) => setForm((current) => ({ ...current, volumeId: event.target.value }))}
              >
                <option value="">未指定卷</option>
                {volumes.map((volume) => (
                  <option key={volume.id} value={volume.id}>第 {volume.number} 卷 · {volume.title}</option>
                ))}
              </select>
            </label>
            <label>
              生效章节之后
              <input
                type="number"
                min="1"
                value={form.effectiveChapterNumber}
                onChange={(event) => setForm((current) => ({ ...current, effectiveChapterNumber: Number(event.target.value) || 1 }))}
              />
            </label>
            <label>生效章末的可见范围
              <select value={form.visibility ?? ""} onChange={e=>setForm({...form,visibility:(e.target.value || undefined) as StoryFact["visibility"]})}>
                <option value="">仅作者查阅</option><option value="listed">读者和指定知情者</option><option value="public">读者和所有角色</option>
              </select>
            </label>
            <label>
              知情者
              <input
                value={form.knownBy}
                onChange={(event) => setForm((current) => ({ ...current, knownBy: event.target.value }))}
                placeholder="如：沈砚、读者"
              />
            </label>
            <label>
              主体
              <input value={form.subject} onChange={(event) => setForm((current) => ({ ...current, subject: event.target.value }))} placeholder="如：沈砚" />
            </label>
            <label>
              关系 / 状态
              <input value={form.predicate} onChange={(event) => setForm((current) => ({ ...current, predicate: event.target.value }))} placeholder="如：已得知 / 持有 / 误以为" />
            </label>
          </div>
          <label className={styles.wideLabel}>
            事实内容
            <textarea value={form.value} onChange={(event) => setForm((current) => ({ ...current, value: event.target.value }))} rows={4} placeholder="只写已经发生或作者确认成立的内容。" />
          </label>
          <label className={styles.wideLabel}>
            作者备注
            <textarea value={form.notes} onChange={(event) => setForm((current) => ({ ...current, notes: event.target.value }))} rows={2} placeholder="可选：来源、限制、未来处理方式" />
          </label>
          <div className={styles.actions}>
            <button type="button" className={styles.quietButton} onClick={() => void save("proposed")}>保存为提案</button>
            <button type="button" className={styles.confirmButton} onClick={() => void save("confirmed")}>确认并写入事实账本</button>
          </div>
          {error && <div className={styles.error}>{error}</div>}
          {notice && <div className={styles.notice}>{notice}</div>}
        </section>

        <section className={styles.ledger} aria-label="事实账本">
          <div className={styles.ledgerHead}>
            <div>
              <span className={styles.kicker}>FACT LEDGER</span>
              <h2>事实账本</h2>
            </div>
            <select value={filter} onChange={(event) => setFilter(event.target.value as typeof filter)} aria-label="筛选事实状态">
              <option value="all">全部状态</option>
              <option value="proposed">待确认</option>
              <option value="confirmed">已确认</option>
              <option value="superseded">已替代</option>
            </select>
          </div>
          {visibleFacts.length === 0 ? (
            <div className={styles.empty}>还没有事实。先把本章最重要的一项已发生变化登记下来。</div>
          ) : (
            <div className={styles.factList}>
              {visibleFacts.map((fact) => (
                <article key={fact.id} className={styles.factCard}>
                  <div className={styles.factMeta}>
                    <span className={styles[fact.status]}>{STORY_FACT_STATUS_LABELS[fact.status]}</span>
                    <span>{STORY_FACT_KIND_LABELS[fact.kind]}</span>
                    <span>第 {fact.effectiveVolumeNumber} 卷 · 第 {fact.effectiveChapterNumber} 章后</span>
                  </div>
                  <h3>{fact.subject} <em>{fact.predicate}</em> {fact.value}</h3>
                  {fact.knownBy.length > 0 && <p>知情者：{fact.knownBy.join("、")}</p>}
                  {fact.needsReview && <p role="alert">章节顺序或来源已变，请编辑并核对生效卷章后重新保存。核对前暂停引用。</p>}
                  {fact.notes && <p className={styles.factNotes}>{fact.notes}</p>}
                  <div className={styles.factActions}>
                    {fact.status !== "confirmed" && (
                      <button type="button" onClick={() => void changeFactStatus(fact, "confirmed")}>确认</button>
                    )}
                    {fact.status === "confirmed" && (
                      <button type="button" onClick={() => void changeFactStatus(fact, "superseded")}>标记已替代</button>
                    )}
                    <button type="button" onClick={() => beginEdit(fact)}>编辑</button>
                    <button type="button" className={styles.dangerButton} onClick={() => void removeFact(fact)}>删除</button>
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

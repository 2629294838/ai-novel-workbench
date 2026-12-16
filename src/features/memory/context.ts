import { forbiddenPhrase } from "../../domain/chapterWriting.ts";
import { RetrievalPlanSchema } from "../ai/aiSchemas.ts";
import { readSettings, recallSettings, evidence, scopeOf } from "./settingRecall.ts";
import type { SettingChoice } from "./settings.ts";
import { diverse, ranking, type Span } from "../../domain/hybridRanking.ts";
import { getEngine } from "../storage/engine.ts";
import { factKey, fallback, reasonForRank, type Semantic, type Trace } from "./vectorTypes.ts";
import {readSchedule} from "../studio/schedule.ts";
import { db } from "#workbench-db";
import { allocate, contextBudget } from "../../domain/factVisibility.ts";
import { terms } from "../../domain/chineseText.ts";
import { previewIssue, validMemory } from "../../domain/writingRules.ts";
import { hashText } from "../../lib/contentHash.ts";
import { generateId } from "../../lib/id.ts";
import { estimateTokens } from "../../lib/estimateTokens.ts";
import { formatChapterPlan, getChapterPlan, isChapterPlanReady } from "../workbench/chapterPlanStore.ts";
import { assertVolumeWritable } from "../workbench/volumeStore.ts";
import { assertSourcesCurrent } from "../production/sourceValidation.ts";
import type { SourceRevisionRef } from "../production/productionTypes.ts";
import type { PreviewInput } from "../production/contextPreflight.ts";
import type { ContextBuildOptions } from "../workbench/contextBuilder.ts";
import type { ChapterPlan, ContextPack } from "../workbench/workbenchTypes.ts";
import { repository } from "./port.ts";
import { chronology, conflicts, identify, reason } from "./timeline.ts";
import type { RecordVersion } from "./types.ts";

export function redact(text: string, plan?: ChapterPlan, hidden: string[] = []) {
  return redactor(plan, hidden)(text);
}
function protectedTerms(plan?: ChapterPlan, hidden: string[] = []) {
  const forbidden = (plan?.forbiddenReveals ?? []).flatMap((line) => [
    line, forbiddenPhrase(line),
    ...line.split(/[：:=，,；。\s]+/u),
    ...(line.match(/[A-Za-z0-9_-]{4,}/g) ?? []),
  ]);
  return new Set([...forbidden, ...hidden].filter(Boolean).sort((a, b) => b.length - a.length));
}

// Mark protected spans before slicing so a selection or context edge cannot reveal part of a secret.
export function shieldManuscript(text:string,plan?:ChapterPlan,hidden:string[]=[]){
  const chars=text.split("");
  for(const word of protectedTerms(plan,hidden)){
    for(let i=text.indexOf(word);i!==-1;i=text.indexOf(word,i+1))chars.fill("\0",i,i+word.length);
  }
  return chars.join("");
}

export function redactor(plan?: ChapterPlan, hidden: string[] = []) {
  const words=protectedTerms(plan,hidden);
  return (text: string) => {
    for (const word of words) if (text.includes(word)) text = text.replaceAll(word, "〔保密〕");
    return text;
  };
}

type Selected = NonNullable<ContextPack["memory"]>["selections"][number];
type Option = {
  title: string;
  content: string;
  score: number;
  source: SourceRevisionRef;
  meta: Selected;
  required: boolean;
  tokens: number;
};
export async function reading(
  project: string,
  volumeId: string | undefined,
  targetId: string,
  authorPov?: string,
) {
  const [all, volumes, documents, ledger, plan] = await Promise.all([
    db.chapters.where("projectId").equals(project).toArray(),
    db.volumes.where("projectId").equals(project).toArray(),
    db.documents.where("projectId").equals(project).toArray(),
    db.storyFacts.where("projectId").equals(project).toArray(),
    getChapterPlan(targetId),
  ]);
  const volume = volumes.find((v) => v.id === volumeId);
  const peers = all.filter((c) => c.volumeId === volumeId).sort((a, b) => a.volumeNumber - b.volumeNumber);
  const target = all.find((c) => c.id === targetId);
  if (
    (volumeId && !volume) ||
    (target && target.volumeId !== volumeId) ||
    (plan && (plan.projectId !== project || plan.volumeId !== volumeId))
  )
    throw new Error("目标卷章与作品不匹配。");
  const cutoff = target?.volumeNumber ?? (peers.at(-1)?.volumeNumber ?? 0) + 1;
  const previous = peers.filter((c) => c.volumeNumber < cutoff).at(-1);
  const order = chronology(target ? all : [...all, { id: targetId, volumeId, volumeNumber: cutoff }], volumes);
  const t = order.get(targetId) ?? 0;
  const pov = authorPov?.trim() ?? plan?.pointOfView.trim() ?? "";
  const chapters = new Map(all.map((c) => [c.id, c]));
  const docs = new Map(documents.map((d) => [d.id, d]));
  const handover = docs.get(previous?.memoryDocumentId ?? "");
  const state = repository().load(project);
  const excluded = new Map<string, string>();
  const invalid = conflicts(state.facts, order);
  function check(f: RecordVersion & { stale: boolean }) {
    if (invalid.has(f.id)) return "互斥状态时间矛盾";
    const first = reason(f, order, t, pov, state.entities);
    if (first) return first;
    const source = f.sourceType === "document" ? docs.get(f.sourceId) : chapters.get(f.sourceId);
    if (!source || source.contentHash !== f.sourceHash || source.content.slice(f.start, f.end) !== f.quote)
      return "来源已变化";
    if (f.sourceType === "document") {
      const doc = docs.get(f.sourceId)!;
      if (doc.stale || doc.status === "archived" || doc.revision !== f.sourceRevision) return "资料已失效";
      if (
        doc.sourceRefs?.some(
          (ref) =>
            ref.sourceType === "chapter" &&
            (!chapters.has(ref.sourceId) ||
              chapters.get(ref.sourceId)?.contentHash !== ref.contentHash ||
              !(order.get(ref.sourceId)! < t)),
        )
      )
        return "关联章节已失效或尚未发生";
      if (
        doc.memoryRefs?.some(
          (r) =>
            !state.facts.some(
              (f) => f.id === r.id && f.revision === r.revision && !f.stale && f.status === "confirmed",
            ),
        )
      )
        return "卷总结引用的事实已失效";
      if (doc.type === "chapter_memory") {
        const owner = chapters.get(doc.sourceRefs?.find((s) => s.sourceType === "chapter")?.sourceId ?? "");
        if (!owner || !validMemory(doc, owner) || !(order.get(owner.id)! <= order.get(f.after)!))
          return "交接无效或在未来";
      } else if (doc.type === "volume_summary") {
        const owner = volumes.find((v) => v.id === doc.volumeId);
        if (
          !owner ||
          !volume ||
          owner.number >= volume.number ||
          owner.status === "archived" ||
          owner.summaryDocumentId !== doc.id ||
          doc.status !== "confirmed"
        )
          return "卷总结未经确认或尚未生效";
      } else if (doc.volumeId && doc.volumeId !== volumeId) return "非本卷资料";
    }
  }
  const schedule=readSchedule(project);
  const eligible = state.facts.filter((f) => {
    const slot=f.kind==="thread"?schedule.get(f.id):undefined;
    if(slot?.archived){excluded.set(f.id,"已归档");return false;}
    if(slot?.closed&&(order.get(slot.closed.chapter)??Infinity)<t&&chapters.get(slot.closed.chapter)?.revision===slot.closed.revision&&chapters.get(slot.closed.chapter)?.contentHash===slot.closed.hash){excluded.set(f.id,"已收束");return false;}
    if(slot)f.due=slot.target&&order.has(slot.target)?slot.target:undefined;
    const issue = check(f);
    if (issue) excluded.set(f.id, issue);
    return !issue;
  });
  for(const f of eligible){
    const slot=f.kind==="thread"?schedule.get(f.id):undefined;
    if(!slot)continue;
    if(slot.closed&&chapters.get(slot.closed.chapter)?.revision===slot.closed.revision&&chapters.get(slot.closed.chapter)?.contentHash===slot.closed.hash)f.resolved=slot.closed.chapter;
    if(f.resolved&&(order.get(f.resolved)??Infinity)<t)f.due=undefined;
  }
  const manual = ledger.filter((f) => {
    const owner = chapters.get(f.afterChapterId ?? "");
    if (
      !f.visibility ||
      !owner ||
      owner.volumeId !== f.volumeId ||
      f.needsReview ||
      f.status !== "confirmed" ||
      !(order.get(owner.id)! < t) ||
      (f.sourceChapterId &&
        (!f.sourceContentHash ||
          !(order.get(f.sourceChapterId)! <= order.get(owner.id)!) ||
          chapters.get(f.sourceChapterId)?.contentHash !== f.sourceContentHash))
    )
      return false;
    const who = identify(pov, state.entities);
    return (
      f.visibility === "public" ||
      pov === "全知" ||
      (!!who && f.knownBy.some((name) => identify(name, state.entities) === who))
    );
  });
  const settings = readSettings({
    project,
    volumeId,
    targetId,
    t,
    order,
    pov,
    entities: state.entities,
    documents,
    volumes,
    facts: [...eligible, ...manual],
  });
  const visible = [...eligible, ...manual]
    .map((f) => f.id + "@" + f.revision)
    .concat(settings.visible,eligible.flatMap(f=>schedule.has(f.id)?["排期"+f.id+"@"+schedule.get(f.id)!.version]:[]))
    .sort();
  const hidden = state.facts
    .filter((f) => excluded.has(f.id) && f.status === "confirmed")
    .flatMap((f) => [f.value, f.quote])
    .filter((v) => v.length >= 2 && !eligible.some((f) => f.value === v || f.quote === v));
  return {
    state,
    volume,
    peers,
    target,
    previous,
    handover,
    plan,
    order,
    t,
    pov,
    chapters,
    docs,
    eligible,
    manual,
    visible,
    excluded,
    settings,
    hidden: hidden.concat(
      settings.hidden.filter(
        (word) =>
          !eligible.some((f) => (f.includeQuote && f.quote.includes(word)) || f.value.includes(word)) &&
          !manual.some((f) => f.value.includes(word)),
      ),
    ),
  };
}

export async function buildMemoryPack(
  projectId: string,
  volumeId: string | undefined,
  userIdea: string,
  window: number,
  options: ContextBuildOptions,
) {
  if (options.retrievalPlan)
    options = { ...options, retrievalPlan: RetrievalPlanSchema.parse(options.retrievalPlan) };
  const targetId = options.targetId ?? generateId();
  const port = getEngine!().vectors;
  let viewStamp: string | undefined;
  const stamp = (v: Awaited<ReturnType<typeof reading>>) =>
    JSON.stringify([v.visible, v.state.knowledgeRevision, v.state.orderRevision, v.plan?.revision, v.pov, v.t]);
  let semantic: Semantic = fallback();
  if (options.retrieval !== "full" && port.enabled(projectId)) {
    const { query, allowed } = await db.transaction("r", db.chapters, async () => {
      const v = await reading(projectId, volumeId, targetId);
      const text = userIdea.trim() || [v.plan?.objective, ...(v.plan?.mustHappen ?? [])].join(" ");
      viewStamp = stamp(v);
      const scene = sceneQuery(userIdea, v.plan, options);
      return {
        query: redact(text, v.plan, v.hidden),
        allowed: v.eligible
          .filter((f) => !identity(f, v.state.entities, scene).excluded)
          .map((f) => factKey(f.id))
          .concat(
            port.includesSettings(projectId)
              ? v.settings.parts.filter((p) => p.rule.purpose !== "fixed").map((p) => p.key)
              : [],
          ),
      };
    });
    semantic = await port.query(projectId, query, allowed);
  } else if (options.retrieval === "hybrid") semantic = fallback("本书未启用本机语义检索");
  return db.transaction("rw", db.contextPacks, async () => {
    const view = await reading(projectId, volumeId, targetId);
    if (semantic.mode === "hybrid" && (viewStamp !== stamp(view) || !port.current(projectId, semantic)))
      semantic = fallback("视角、索引或授权已变化", semantic.elapsedMs);
    const pack = assemble(projectId, volumeId, targetId, userIdea, window, options, view, semantic);
    await db.contextPacks.add(pack);
    return pack;
  });
}

function sceneQuery(userIdea: string, plan: ChapterPlan | undefined, options: ContextBuildOptions) {
  return [
    userIdea,
    plan?.startState,
    plan?.endState,
    plan?.objective,
    plan?.conflict,
    ...(plan?.mustHappen ?? []),
    ...(options.retrievalPlan?.keywords ?? []),
    ...(options.retrievalPlan?.mustInclude ?? []),
  ].join(" ");
}
function identity(f: RecordVersion, entities: import("./types.ts").Entity[], query: string) {
  const names = entities.find((e) => e.id === f.entityId);
  const matched = [f.subject, ...(names?.aliases ?? [])].some(
    (name) => query.includes(name) && identify(name, entities) === f.entityId,
  );
  const ambiguous = entities.filter((e) => e.name === f.subject).length > 1;
  return { names, matched, ambiguous, excluded: ambiguous && !matched && query.includes(f.subject) && !f.pinned };
}
function assemble(
  projectId: string,
  volumeId: string | undefined,
  targetId: string,
  userIdea: string,
  window: number,
  options: ContextBuildOptions,
  view: Awaited<ReturnType<typeof reading>>,
  semantic: Semantic,
) {
  const hybrid = semantic.mode === "hybrid";
  const similarities = new Map(
    semantic.hits.filter((h) => h.id.startsWith("f:")).map((h) => [h.id.slice(2), h.similarity]),
  );
  const spans = new Map<string, Span>(),
    entity: string[] = [],
    textRoute: { id: string; rank: number; score: number }[] = [];
  const original = new Set<string>();
  const direct = new Set<string>();
  const {
    state,
    volume,
    target,
    previous,
    handover,
    plan,
    order,
    t,
    pov,
    eligible,
    manual,
    visible,
    excluded,
    hidden,
  } = view;
  const { knowledgeRevision, orderRevision } = state;
  const warnings: string[] = [],
    blockingWarnings: string[] = [],
    omitted: ContextPack["omitted"] = [];
  if (
    ![window, options.reservedOutputTokens ?? 0, options.promptOverheadTokens ?? 0].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    )
  )
    throw new Error("上下文窗口和预留量无效。");
  const overhead = Math.max(
    options.promptOverheadTokens ?? 0,
    Math.min(3000, Math.floor(window / 10)),
    estimateTokens(userIdea) + 350,
  );
  const budget = contextBudget(window, options.reservedOutputTokens, overhead);
  const required = options.retrievalPlan?.mustInclude ?? [];
  const query = sceneQuery(userIdea, plan, options);
  const keys = terms(query);
  const candidates: Option[] = [];
  const safe = redactor(plan, hidden);
  const add = (
    title: string,
    content: string,
    score: number,
    source: SourceRevisionRef,
    mandatory: boolean,
    why: string,
    f?: RecordVersion,
    extra?: Partial<Selected>,
  ) => {
    const text = safe(content);
    const tokens = estimateTokens("## " + title + "\n" + text + "\n\n");
    const pinned =
      mandatory || (source.sourceType !== "chapter_plan" && required.some((word) => text.includes(word)));
    const meta = {
      sectionId: generateId(),
      factId: f?.id,
      revision: f?.revision,
      sourceId: source.sourceId,
      paragraph: f?.paragraph,
      start: f?.start,
      end: f?.end,
      required: pinned,
      tokens,
      reason: why,
      ...extra,
    };
    candidates.push({ title, content: text, score, source, meta, required: pinned, tokens });
  };
  if (plan && isChapterPlanReady(plan)) {
    add(
      "本章执行计划",
      formatChapterPlan(plan),
      10000,
      {
        sourceType: "chapter_plan",
        sourceId: plan.id,
        revision: plan.revision,
        contentHash: plan.contentHash,
        title: "本章执行计划",
      },
      true,
      "作者已确认",
    );
  } else blockingWarnings.push("请先确认本章执行计划。");
  if (previous && !validMemory(handover, previous)) blockingWarnings.push(previewIssue(true, false, true)!);
  else if (previous && !eligible.some((f) => f.sourceId === handover?.id || f.sourceId === previous.id))
    warnings.push("上章交接已保存，尚无本视角可用的批注。可到记忆查证确认接续动作。");
  if (!pov) warnings.push("未指定视角，仅使用读者已知的公开事实。");
  for (const f of state.facts) {
    const why = excluded.get(f.id);
    if (!why) continue;
    omitted.push({ documentId: f.id, title: "记忆提案", reason: why });
    if (f.pinned && f.status === "confirmed" && (f.stale || f.issue || /变化|无效|失效|矛盾|锚点/.test(why)))
      blockingWarnings.push("钉选证据已失效，请到记忆查证重新核对或取消钉选。");
  }
  // Only approved quotes from eligible chapters can be returned to the writer.
  const searchable = eligible.filter((f) => f.includeQuote && f.sourceType === "chapter");
  const hits = repository().search(projectId, query, [...new Set(searchable.map((f) => f.sourceId))]);
  const seen = new Set<string>();
  const recent = eligible
    .filter((f) => previous && f.sourceId === previous.id && f.kind === "action")
    .map((f) => f.subject + " " + f.value)
    .join(" ");
  const scene = hybrid ? query + " " + recent : query;
  for (const f of eligible) {
    const doc = f.sourceType === "document" ? view.docs.get(f.sourceId) : undefined;
    const source = doc ?? view.chapters.get(f.sourceId)!;
    const last = !!previous && (f.sourceId === previous.id || f.sourceId === handover?.id);
    const action = last && (f.kind === "action" || !!doc);
    const due = f.kind === "thread" && !!f.due && order.get(f.due)! <= t;
    const { names, matched, ambiguous, excluded: unresolved } = identity(f, state.entities, query);
    if (unresolved) {
      omitted.push({ documentId: f.id, title: "同名实体", reason: "请使用唯一别名或钉选具体证据" });
      continue;
    }
    const score = keys.filter((key) =>
      (f.subject + f.value + (doc && f.includeQuote ? f.quote : "")).includes(key),
    ).length;
    const position = hits.findIndex((h) => h.chapter === f.sourceId && h.start <= f.start! && h.end > f.start!);
    const exact = f.includeQuote && position >= 0 && keys.some((k) => f.quote.includes(k));
    const label = action
      ? "上章交接与末尾动作"
      : due
        ? "到期线索"
        : f.kind === "thread"
          ? "伏笔"
          : pov === "全知"
            ? "读者已知"
            : "人物所知";
    const quote = f.includeQuote && (f.pinned || action || due || !seen.has(f.sourceId + ":" + f.start));
    const content =
      (ambiguous && names?.aliases.length ? f.subject + "（" + names.aliases[0] + "）" : f.subject) +
      " · " +
      f.predicate +
      " · " +
      f.value +
      (due?"\n本章请用可见行动推进这条线索。没有授权的谜底保持留白，回收由作者核对。":"")+
      (quote ? "\n" + (doc ? "资料摘录" : "原文") + "「" + f.quote + "」" : "");
    const must =
      view.settings.current.has(f.id) ||
      f.pinned ||
      due ||
      action ||
      (matched && ["item", "state"].includes(f.kind));
    const baseline =
      must || last || matched || exact || !!score || required.some((term) => content.includes(term));
    if (baseline) original.add(f.id);
    if (last || must) direct.add(f.id);
    const named =
      matched ||
      (recent.length > 0 &&
        [f.subject, ...(names?.aliases ?? [])].some(
          (name) => scene.includes(name) && identify(name, state.entities) === f.entityId,
        ));
    if (!baseline && !(hybrid && (similarities.has(f.id) || named))) {
      omitted.push({ documentId: f.id, title: label, reason: "与本场无直接关联" });
      continue;
    }
    if (quote && baseline) seen.add(f.sourceId + ":" + f.start);
    if (named) entity.push(f.id);
    if (exact || score) textRoute.push({ id: f.id, rank: exact ? position : Infinity, score });
    spans.set(f.id, { chapter: f.sourceId, start: f.start!, end: f.end! });
    const why = action
      ? "有效上章交接"
      : due
        ? "已到预计回收章"
        : f.pinned
          ? "作者钉选"
          : exact
            ? "中文全文命中已核准引文"
            : matched
              ? "实体或别名命中"
              : "已确认的可见叙述";
    add(
      label,
      content,
      Number(must) * 500 + Number(last) * 100 + Number(matched) * 50 + Number(exact) * 30 + score,
      {
        sourceType: doc ? "document" : "chapter",
        sourceId: source.id,
        revision: source.revision,
        contentHash: source.contentHash,
        title: label,
      },
      must,
      why,
      f,
    );
  }
  for (const f of manual) {
    const text = [f.subject, f.predicate, f.value].join(" · ");
    const score = keys.filter((k) => text.includes(k)).length;
    if (!view.settings.current.has(f.id) && !score && !required.some((term) => text.includes(term))) {
      omitted.push({ documentId: f.id, title: "手写事实", reason: "与本场无直接关联" });
      continue;
    }
    add(
      "作者确认的事实",
      text,
      score,
      {
        sourceType: "story_fact",
        sourceId: f.id,
        revision: f.revision,
        contentHash: f.contentHash,
        title: "手写事实",
      },
      view.settings.current.has(f.id),
      "已批准的事实与场景相关",
    );
  }
  const settings = recallSettings(view.settings, safe([query, recent].join(" ")), options, semantic, safe);
  warnings.push(...new Set(view.settings.warnings));
  blockingWarnings.push(...new Set(view.settings.blocking));
  omitted.push(...view.settings.omitted);
  const scoresForFull = new Map<string, number>();
  for (const row of settings.rows) {
    scoresForFull.set(row.part.key, row.baseScore);
    const { part: p } = row,
      fixed = p.rule.purpose === "fixed";
    add(
      (fixed ? "写作约束" : "相关设定") + " · " + p.source.title,
      p.text,
      row.score,
      p.source,
      row.required,
      row.reason,
      undefined,
      { ...evidence(p), scope: scopeOf(p.rule), fixed, duplicates: row.duplicates },
    );
  }
  if (
    [...view.settings.current].some(
      (id) =>
        !candidates.some(
          (c) => c.meta.factId === id || (c.source.sourceType === "story_fact" && c.source.sourceId === id),
        ),
    )
  )
    blockingWarnings.push("现状证据无法消歧，请核对人物与状态。");
  for (const word of required)
    if (
      !word.trim() ||
      !candidates.some((c) => c.source.sourceType !== "chapter_plan" && c.content.includes(word))
    )
      blockingWarnings.push("指定必读资料缺少可用证据，请核对时间、视角和来源。");
  candidates.sort((a, b) => b.score - a.score);
  const baseline = candidates.filter((c) =>
    c.meta.settingKey ? settings.baseline.has(c.meta.settingKey) : !c.meta.factId || original.has(c.meta.factId),
  );
  const fullScore = (item: Option) => scoresForFull.get(item.meta.settingKey ?? "") ?? item.score;
  const base = allocate(
    baseline.sort((a, b) => fullScore(b) - fullScore(a)),
    budget.available,
  );
  let chosen = base;
  const { mode, reason, elapsedMs, generation, digest, epoch, tokens } = semantic;
  const trace: Trace = {
    mode,
    reason,
    elapsedMs,
    generation,
    digest,
    epoch,
    tokens,
    ranked: [],
    added: [],
    removed: [],
  };
  if (hybrid) {
    const text = textRoute
      .sort((a, b) => a.rank - b.rank || b.score - a.score || a.id.localeCompare(b.id))
      .map((r) => r.id);
    const rows = ranking([entity, text, [...similarities.keys()]], new Set(spans.keys()));
    trace.ranked = diverse(rows, spans).map((r) => ({ ...r, similarity: similarities.get(r.id) }));
    const selected = candidates.filter((c) => {
      if (c.meta.settingKey) return settings.selected.has(c.meta.settingKey);
      const id = c.meta.factId;
      if (!id) return true;
      const rank = trace.ranked.find((r) => r.id === id);
      if (rank) {
        c.meta.reason += " · " + reasonForRank(rank, rank.similarity);
        if (!c.required && !direct.has(id)) c.score = 10 - trace.ranked.indexOf(rank);
      }
      if (rank || c.required || direct.has(id)) return true;
      omitted.push({ documentId: id, title: c.title, reason: "多路排序未入前十、引文重叠或同章限额" });
      return false;
    });
    chosen = allocate(
      selected.sort((a, b) => b.score - a.score),
      budget.available,
    );
    const ids = (list: Option[]) =>
      list.flatMap((c) => (c.meta.settingKey ? [c.meta.settingKey] : c.meta.factId ? [c.meta.factId] : []));
    trace.added = ids(chosen.kept.filter((c) => !base.kept.includes(c)));
    trace.removed = ids(base.kept.filter((c) => !chosen.kept.includes(c)));
  }
  trace.ranked.push(...settings.ranked);
  const { kept, skipped, blocked, used } = chosen;
  if (!hybrid && view.settings.parts.length && !kept.some((c) => c.meta.settingKey))
    warnings.push("未找到相关设定，可搜索补入。");
  if (hybrid && !kept.some((c) => c.source.sourceType !== "chapter_plan"))
    warnings.push("未找到依据。请核对相关记忆的时间、视角与确认状态。");
  if (blocked) blockingWarnings.push("必读资料已超过可用预算，请精简计划、交接或钉选内容。");
  for (const c of skipped)
    omitted.push({
      documentId: c.meta.settingKey ?? c.meta.factId ?? c.source.sourceId,
      title: c.title,
      reason: "可选内容超出资料预算",
    });
  const group = (c: Option) =>
    c.source.sourceType === "chapter_plan" ? 0 : c.meta.fixed ? 1 : c.meta.settingKey ? 2 : 3;
  kept.sort((a, b) => group(a) - group(b));
  const sections = kept.map((c) => ({
    id: c.meta.sectionId,
    title: c.title,
    content: c.content,
    sourceDocumentIds: c.source.sourceType === "document" ? [c.source.sourceId] : [],
    priority: c.required ? ("critical" as const) : ("medium" as const),
    matchReasons: [c.meta.reason],
  }));
  const pack: ContextPack = {
    id: generateId(),
    projectId,
    volumeId,
    chapterRequestId: generateId(),
    userIdea,
    memory: {
      trace,
      adjustments: settings.edits,
      knowledgeRevision,
      orderRevision,
      visible,
      pov,
      budget,
      omitted,
      selections: kept.map((c) => c.meta),
    },
    guard: {
      targetId,
      order: view.peers.map((c) => c.id),
      targetRevision: target?.revision ?? 0,
      volumeRevision: volume?.revision,
      previousMemoryId: handover?.id,
      previousMemoryRevision: handover?.revision,
      planId: plan?.id,
      planRevision: plan?.revision,
      confirmedFactIds: manual.map((f) => f.id),
    },
    selectedDocumentIds: sections.flatMap((s) => s.sourceDocumentIds),
    sourceRefs: kept.map((c) => c.source),
    sections,
    warnings,
    blockingWarnings,
    omitted,
    estimatedTokens: used,
    tokenBudget: budget.available,
    retrievalPlan: options.retrievalPlan,
    createdAt: new Date().toISOString(),
  };
  return pack;
}

export async function getSettingChoices(
  project: string,
  packId: string,
  filter = "",
  additionalOnly = false,
): Promise<SettingChoice[]> {
  const pack = await db.contextPacks.get(packId);
  if (!pack?.guard || pack.projectId !== project || !pack.memory) throw new Error("请重新预览");
  const v = await reading(project, pack.volumeId, pack.guard.targetId);
  if (
    JSON.stringify(v.visible) !== JSON.stringify(pack.memory.visible) ||
    v.plan?.revision !== pack.guard.planRevision
  )
    throw new Error("依据已变，请重新预览");
  const safe = redactor(v.plan, v.hidden);
  const used = new Set(
    pack.memory.selections.flatMap((s) => [s.settingKey, ...(s.duplicates?.map((d) => d.settingKey) ?? [])]),
  );
  const needle = filter.trim().toLowerCase(),
    out: SettingChoice[] = [];
  for (const p of v.settings.parts) {
    const r = p.rule;
    if ((additionalOnly && (r.purpose === "fixed" || used.has(p.key))) || safe(p.text) !== p.text) continue;
    const pos = p.text.toLowerCase().indexOf(needle);
    if (pos < 0 && ![p.source.title, ...(r.aliases ?? [])].some((a) => a.toLowerCase().includes(needle))) continue;
    const start = Math.max(0, pos - 24);
    out.push({
      key: p.key,
      sourceId: r.sourceId,
      kind: r.kind,
      title: p.source.title,
      excerpt: p.text.slice(start, start + 180),
      reason: pack.omitted.find((x) => x.documentId === p.key)?.reason ?? "合格片段",
      fixed: r.purpose === "fixed",
      scope: scopeOf(r),
      version: r.version,
      start: p.start,
      end: p.end,
      ruleId: r.id,
      revision: r.revision,
    });
    if (out.length >= 80) break;
  }
  return out;
}

export async function validateMemoryPack(
  pack: ContextPack,
  input: PreviewInput,
  rendered: string,
  adoption = false,
) {
  const { projectId, volumeId, targetId, contextPackText, removedSectionIds = [] } = input;
  await assertVolumeWritable(projectId, volumeId);
  const guard = pack.guard!,
    saved = pack.memory;
  const { t, target, plan, volume, handover, previous, state, visible, hidden, settings } = await reading(
    projectId,
    volumeId,
    targetId,
  );
  if (
    !saved ||
    settings.blocking.length > 0 ||
    (!adoption && saved.trace?.mode === "hybrid" && !getEngine!().vectors.current(projectId, saved.trace)) ||
    !plan ||
    !isChapterPlanReady(plan) ||
    plan.title !== (input.title?.trim() || "未命名章节") ||
    target?.id !== input.chapterId ||
    (target?.revision ?? 0) !== guard.targetRevision ||
    guard.volumeRevision !== volume?.revision ||
    plan.id !== guard.planId ||
    plan.revision !== guard.planRevision ||
    pack.userIdea !== input.userIdea ||
    handover?.id !== guard.previousMemoryId ||
    handover?.revision !== guard.previousMemoryRevision ||
    (previous && !validMemory(handover, previous)) ||
    state.knowledgeRevision !== saved.knowledgeRevision ||
    state.orderRevision !== saved.orderRevision ||
    JSON.stringify(visible) !== JSON.stringify(saved.visible) ||
    removedSectionIds.some((id) => !pack.sections.some((s) => s.id === id))
  )
    throw new Error(previewIssue(true, true, false));
  if (pack.sections.some((s) => redact(s.content, plan, hidden) !== s.content))
    throw new Error(previewIssue(true, true, false));
  const manual = contextPackText !== rendered;
  if (manual && !input.manualContextConfirmed) throw new Error("请明确确认手改的上下文原文。");
  if (manual && redact(contextPackText, plan, hidden) !== contextPackText)
    throw new Error("手改内容包含未获授权的信息，请移除后重新预览。");
  const sources: SourceRevisionRef[] = [];
  for (const [i, section] of pack.sections.entries()) {
    const kept = !removedSectionIds.includes(section.id) && (!manual || contextPackText.includes(section.content));
    if (!kept && saved.selections[i].required) throw new Error("必读内容被移除或改写，请重新构建上下文。");
    if (!removedSectionIds.includes(section.id)) sources.push(pack.sourceRefs![i]);
  }
  if (!contextPackText.trim() || estimateTokens(contextPackText) > pack.tokenBudget)
    throw new Error("资料为空或已超出预算。");
  await assertSourcesCurrent(projectId, sources);
  sources.push({
    sourceType: "manual_context",
    sourceId: pack.id,
    revision: 1,
    contentHash: hashText(contextPackText),
    title: "实际发送的上下文",
  });
  const memory = {
    ...saved,
    selections: saved.selections.filter((s) => !removedSectionIds.includes(s.sectionId)),
    omitted: [
      ...saved.omitted,
      ...saved.selections
        .filter((s) => removedSectionIds.includes(s.sectionId))
        .map((s) => ({
          documentId: s.factId ?? s.sourceId!,
          title: "可选资料",
          reason: "作者移除",
        })),
    ],
  };
  return {
    position: t, expectedWordCount: plan.expectedWordCount ?? 3000,
    text: contextPackText,
    sources,
    target,
    manual,
    safeIdea: redact(input.userIdea, plan, hidden),
    memory,
  };
}

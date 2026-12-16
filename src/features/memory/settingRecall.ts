import { ranking, diverse, type Rank } from "../../domain/hybridRanking.ts";
import type { NovelDocument } from "../documents/documentTypes.ts";
import type { ContextPack, Volume } from "../workbench/workbenchTypes.ts";
import type { ContextBuildOptions } from "../workbench/contextBuilder.ts";
import {
  adjustments,
  sourceText,
  supportsSetting,
  volumeFields,
  type Rule,
  type SettingPart,
  type Evidence,
} from "./settings.ts";
import { settings } from "./settingCommands.ts";
import { identify } from "./timeline.ts";
import type { Entity } from "./types.ts";
import { reasonForRank, type Semantic } from "./vectorTypes.ts";

type View = {
  project: string;
  volumeId?: string;
  targetId: string;
  t: number;
  order: Map<string, number>;
  pov: string;
  entities: Entity[];
  documents: NovelDocument[];
  volumes: Volume[];
  facts: { subject: string; predicate: string; id: string; value: string }[];
};
export function scopeOf(r: Rule) {
  return [
    r.ownerVolume || r.scopeVolume ? "本卷" : "全书",
    r.target ? "指定章" : r.after || r.until ? "限定章段" : "通用",
    r.pov && "限定视角",
    r.summary && "短版",
  ]
    .filter(Boolean)
    .join(" · ");
}
function outside(view: View, r: Rule) {
  const { order, t, volumeId, targetId, pov, entities } = view;
  const volume = r.ownerVolume ?? r.scopeVolume;
  if (volume && volume !== volumeId) return "其他卷或未来卷";
  if (r.target && r.target !== targetId) return "其他章节";
  if (r.disabled) return "引用已停用";
  if (r.issue) return r.issue;
  const after = r.after ? order.get(r.after) : 0,
    until = r.until ? order.get(r.until) : Infinity;
  if (after === undefined || until === undefined || until <= after) return "时间锚点缺失或顺序矛盾";
  if (t <= after || t > until) return "未在适用章段";
  if (r.pov && (!identify(pov, entities) || identify(r.pov, entities) !== identify(pov, entities)))
    return "视角不符";
}
// Keep unapproved parts out of both the planner's input and manual edits.
function hiddenText(view: View, valid: Rule[], allowed: string[]) {
  const ranges = new Map<string, Rule[]>(),
    hidden = new Set<string>();
  const key = (id: string, field?: string) => id + "/" + (field ?? "");
  for (const r of valid)
    if (!r.summary) {
      const k = key(r.sourceId, r.field);
      const list = ranges.get(k) ?? [];
      list.push(r);
      ranges.set(k, list);
    }
  function protect(raw: string) {
    if (!raw) return;
    for (const word of [...raw.split(/[\n，。！？；：,;]+/u), ...(raw.match(/[a-zA-Z0-9_-]{5,}/g) ?? [])]) {
      const text = word.trim();
      if (text.length >= 4 && !allowed.some((a) => a.includes(text))) hidden.add(text);
    }
  }
  function gaps(raw: string, id: string, field?: string) {
    let offset = 0;
    const list = ranges.get(key(id, field)) ?? [];
    for (const r of list.sort((a, b) => (a.start ?? 0) - (b.start ?? 0))) {
      protect(raw.slice(offset, r.start ?? 0));
      offset = Math.max(offset, r.end ?? raw.length);
    }
    protect(raw.slice(offset));
  }
  for (const d of view.documents)
    if (supportsSetting(d.type)) {
      gaps(d.content, d.id);
      for (const meta of [d.title, ...d.tags]) if (/[A-Za-z0-9_-]{5,}/.test(meta)) protect(meta);
    }
  for (const v of view.volumes)
    for (const f of Object.keys(volumeFields) as (keyof typeof volumeFields)[]) gaps(sourceText(v, f), v.id, f);
  return [...hidden];
}

export function readSettings(view: View) {
  const port = settings()!,
    { enabled, rules } = port.list(view.project);
  const omitted: ContextPack["omitted"] = [],
    blocking: string[] = [],
    warnings: string[] = [],
    visible: string[] = [];
  const current = new Set<string>(),
    valid = new Map<string, Rule>(),
    states = new Map<string, Rule>();
  const facts = new Map<string, View["facts"]>();
  for (const fact of view.facts) {
    const key = fact.subject + "·" + fact.predicate;
    const prior = facts.get(key) ?? [];
    prior.push(fact);
    facts.set(key, prior);
  }
  const granted = new Set(rules.filter((r) => r.kind === "document").map((r) => r.sourceId));
  for (const d of view.documents)
    if (supportsSetting(d.type) && d.content.trim() && !granted.has(d.id)) {
      omitted.push({ documentId: d.id, title: "设定", reason: "未授权或资料不可用" });
    }
  if (!enabled)
    warnings.push(
      "本书已暂停自动引用，包括 " +
        rules.filter((r) => r.purpose === "fixed" && !r.disabled).length +
        " 条固定设定。恢复后请重新预览。",
    );
  else if (!rules.length) warnings.push("尚未授权正文引用。可在资料库选择全书设定和卷纲。");
  for (const r of rules) {
    let reason = enabled ? outside(view, r) : "本书暂停自动引用";
    if (!reason && r.stateKey) {
      const latest = facts.get(r.stateKey);
      if (latest) {
        if (new Set(latest.map((f) => f.value)).size > 1)
          blocking.push("同一状态存在不同的有效事实，请到记忆查证核对。");
        for (const f of latest) current.add(f.id);
        reason = "已有生效事实，跳过初始状态";
      }
    }
    if (reason) {
      omitted.push({ documentId: r.id, title: "设定", reason });
      if (enabled && !r.disabled && r.purpose === "fixed" && (reason === r.issue || reason.includes("锚点")))
        blocking.push("固定设定失效，请在正文引用中重新核对或解除固定。");
      continue;
    }
    if (
      r.purpose === "fixed" &&
      (r.field === "goal" || r.type === "arc") &&
      r.start === undefined &&
      r.end === undefined
    ) {
      const other = states.get("volume-goal");
      if (other && (other.summary ?? other.hash) !== (r.summary ?? r.hash))
        blocking.push("存在不同的固定卷目标，请在正文引用中选择一份正式目标。");
      states.set("volume-goal", r);
    }
    if (r.purpose === "fixed" && r.stateKey) {
      const other = states.get(r.stateKey);
      if (other && (other.summary ?? other.hash) !== (r.summary ?? r.hash))
        blocking.push("同一状态存在互斥的固定设定，请核对正文引用。");
      states.set(r.stateKey, r);
    }
    valid.set(r.id, r);
    visible.push(r.id + "@" + [r.version, r.revision, r.hash].join("/"));
  }
  const parts = valid.size ? port.parts(view.project).filter((p) => valid.has(p.rule.id)) : [];
  const docs = new Map(view.documents.map((d) => [d.id, d]));
  for (const p of parts) {
    const r = p.rule,
      doc = docs.get(r.sourceId);
    if (doc && r.useLabels && !r.summary && r.start === undefined && r.end === undefined) {
      r.aliases = [
        ...new Set(
          [...(r.aliases ?? []), doc.title, ...doc.tags]
            .map((a) => a.trim())
            .filter((a) => a.length > 0 && a.length <= 256),
        ),
      ];
    }
  }
  const indexed = new Set(parts.map((p) => p.rule.id));
  for (const r of valid.values())
    if (!indexed.has(r.id) && r.purpose === "fixed") blocking.push("固定设定缺少片段，请重建设定索引。");
  const hidden = hiddenText(
    view,
    [...valid.values()],
    parts.map((p) => p.text),
  );
  for (const r of rules)
    if (r.summary && !valid.has(r.id) && !parts.some((p) => p.text === r.summary)) hidden.push(r.summary);
  return { project: view.project, parts, hidden, visible, blocking, warnings, omitted, current };
}
export function evidence(p: SettingPart): Evidence {
  return {
    settingKey: p.key,
    ruleId: p.rule.id,
    permission: p.rule.version,
    sourceId: p.rule.sourceId,
    hash: p.rule.hash,
    revision: p.rule.revision,
    start: p.start,
    end: p.end,
  };
}
export function recallSettings(
  view: ReturnType<typeof readSettings>,
  query: string,
  options: ContextBuildOptions,
  semantic: Semantic,
  safe: (s: string) => string,
) {
  const { parts, omitted, blocking, warnings, project } = view;
  query +=
    " " +
    parts
      .filter((p) => p.rule.purpose === "fixed" && ["keyCharacters", "keyLocations"].includes(p.rule.field ?? ""))
      .map((p) => safe(p.text))
      .join(" ");
  const keys = new Set(parts.map((p) => p.key));
  const edits = adjustments.parse(options.adjustments ?? {});
  const { include = [], exclude = [], pin = [] } = edits;
  if (
    [...include, ...pin, ...exclude].some((k) => !keys.has(k)) ||
    exclude.some((k) => pin.includes(k) || include.includes(k))
  )
    throw new Error("本次选择包含失效或不可用的设定，请恢复自动选择。");
  const names = new Map<string, Set<string>>();
  const plan = options.retrievalPlan;
  for (const p of parts)
    if (p.type === "character")
      for (const alias of p.rule.aliases ?? []) {
        const ids = names.get(alias) ?? new Set<string>();
        ids.add(p.rule.sourceId);
        names.set(alias, ids);
      }
  const preferred = new Set<string>(),
    direct = new Set<string>(),
    allowed = new Map<string, SettingPart>(),
    reasons = new Map<string, string>();
  const picked = (p: SettingPart) => pin.includes(p.key) || include.includes(p.key);
  const matches = (p: SettingPart) => (p.rule.aliases ?? []).filter((a) => query.includes(a));
  for (const p of parts) {
    const r = p.rule,
      aliases = matches(p);
    const bound = r.target || picked(p) || aliases.some((a) => names.get(a)?.size === 1);
    if (p.type === "character" && bound) preferred.add(r.sourceId);
  }
  for (const p of parts) {
    const { key, rule: r, text } = p,
      explicit = picked(p),
      fixed = r.purpose === "fixed",
      aliases = matches(p);
    const required = plan?.mustInclude.some((w) => text.includes(w));
    let reason = "";
    if (exclude.includes(key)) {
      if (fixed || required) throw new Error("必读设定不能移除，请先修改用途或检索计划。");
      reason = "本次已移除";
    } else if (!fixed && !explicit && plan?.avoid.some((w) => text.includes(w))) reason = "检索计划要求避开";
    else if (
      !explicit &&
      p.type === "character" &&
      !preferred.has(r.sourceId) &&
      (r.aliases ?? []).some((a) => (names.get(a)?.size ?? 0) > 1)
    ) {
      reason = "同名角色，请用唯一别名、限定目标章或手动补入";
      if (aliases.length) warnings.push(reason);
      if (fixed) blocking.push(reason);
    } else if (safe(text) !== text) {
      reason = "含禁揭示或受限内容";
      if (fixed || pin.includes(key)) blocking.push("必读设定包含保密内容，请改用安全短版。");
    }
    if (reason) {
      omitted.push({ documentId: key, title: "设定", reason });
      continue;
    }
    if (fixed || explicit || required) {
      direct.add(key);
      reasons.set(key, fixed ? "作者固定" : pin.includes(key) ? "本次钉选" : required ? "指定必读" : "本次补入");
    }
    allowed.set(key, p);
  }
  const optional = [...allowed.values()].filter((p) => !direct.has(p.key));
  const spans = new Map(optional.map((p) => [p.key, { chapter: p.rule.sourceId, start: p.start, end: p.end }]));
  const typeScore = (p: SettingPart) =>
    Number(plan?.neededTypes.some((t) => t === p.type || t === p.source.title));
  optional.sort((a, b) => typeScore(b) - typeScore(a) || b.weight - a.weight || a.start - b.start);
  // Give each named source a chance before taking a second chunk of any long biography.
  const occurrence = new Map<string, number>();
  const aliases = optional
    .filter((p) => matches(p).length)
    .map((p) => {
      const prev = occurrence.get(p.rule.sourceId) ?? 0;
      occurrence.set(p.rule.sourceId, prev + 1);
      return { key: p.key, prev };
    })
    .sort((a, b) => a.prev - b.prev)
    .map((p) => p.key);
  const text = settings()!.search(
    project,
    query,
    optional.map((p) => p.key),
  );
  const scores = new Map(semantic.hits.filter((h) => h.id.startsWith("s:")).map((h) => [h.id, h.similarity]));
  function rank(extra: string[]) {
    const rows = ranking([aliases, text, extra], new Set(spans.keys()));
    return diverse(
      rows.sort(
        (a, b) =>
          Number(!!b.ranks.entity) - Number(!!a.ranks.entity) ||
          typeScore(allowed.get(b.id)!) - typeScore(allowed.get(a.id)!) ||
          b.score - a.score,
      ),
      spans,
    );
  }
  const base = rank([]),
    hybrid = semantic.mode === "hybrid",
    ranked = hybrid ? rank([...scores.keys()]) : base;
  const ids = (rows: Rank[]) => new Set([...direct, ...rows.map((r) => r.id)]);
  const baseline = ids(base),
    selected = ids(ranked);
  const rows: {
    part: SettingPart;
    required: boolean;
    reason: string;
    score: number;
    baseScore: number;
    duplicates: Evidence[];
  }[] = [];
  const seen = new Map<string, (typeof rows)[number]>();
  const priority = (p: SettingPart) =>
    Number(p.rule.purpose === "fixed") * 4 + Number(pin.includes(p.key)) * 2 + Number(include.includes(p.key));
  for (const p of [...allowed.values()].sort(
    (a, b) => priority(b) - priority(a) || a.rule.id.localeCompare(b.rule.id) || a.start - b.start,
  )) {
    const { key, text, rule } = p;
    if (!selected.has(key) && !baseline.has(key)) {
      omitted.push({ documentId: key, title: p.source.title, reason: "无相关命中或未进入前十" });
      continue;
    }
    const existing = seen.get(text.trim());
    if (existing && existing.part.rule.id !== p.rule.id) {
      existing.duplicates.push(evidence(p));
      if (selected.has(key)) selected.add(existing.part.key);
      if (baseline.has(key)) baseline.add(existing.part.key);
      omitted.push({ documentId: key, title: p.source.title, reason: "重复原句，合并出处" });
      continue;
    }
    const idx = ranked.findIndex((row) => row.id === key);
    const rank = ranked[idx] ?? base.find((row) => row.id === key);
    if (!selected.has(key)) omitted.push({ documentId: key, title: p.source.title, reason: "混合排序未入前十" });
    const required = rule.purpose === "fixed" || pin.includes(key);
    const reason = reasons.get(key) ?? (rank ? reasonForRank(rank, scores.get(key)) : "相关设定");
    const score = (order: Rank[]) => {
      const i = order.findIndex((r) => r.id === key);
      return required ? 700 : include.includes(key) ? 400 : order[i]?.ranks.entity ? 70 - i : 20 - i;
    };
    const row = { part: p, required, reason, score: score(ranked), baseScore: score(base), duplicates: [] };
    rows.push(row);
    seen.set(text.trim(), row);
  }
  return { rows, edits, ranked: ranked.map((r) => ({ ...r, similarity: scores.get(r.id) })), selected, baseline };
}

import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { chunkVersion, splitChapter, terms } from "../../src/domain/chineseText.ts";
import {
  sourceText,
  settingOperation,
  selection,
  storedSetting,
  supportsSetting,
  volumeFields,
  type Selection,
  type Rule,
  type SettingsPort,
} from "../../src/features/memory/settings.ts";
import { DOCUMENT_TYPE_LABELS, type NovelDocument } from "../../src/features/documents/documentTypes.ts";
import type { Volume } from "../../src/features/workbench/workbenchTypes.ts";
import { ensureSettingFts } from "./settingSchema.ts";

function source(sql: DatabaseSync, project: string, r: Selection) {
  const row = sql
    .prepare("SELECT payload FROM " + (r.kind === "volume" ? "volumes" : "documents") + " WHERE id=? AND owner=?")
    .get(r.sourceId, project);
  if (!row) return;
  const item = JSON.parse(String(row.payload)) as NovelDocument | Volume;
  const doc = "content" in item ? item : undefined;
  if (!!doc === !!r.field || (doc && !supportsSetting(doc.type))) return;
  const raw = sourceText(item, r.field),
    start = r.start ?? 0,
    end = r.end ?? raw.length;
  if (
    !raw.trim() ||
    start >= end ||
    end > raw.length ||
    /[\uDC00-\uDFFF]/.test(raw[start]) ||
    /[\uDC00-\uDFFF]/.test(raw[end])
  )
    return;
  const text = raw.slice(start, end);
  if (!text.trim()) return;
  const hash = createHash("sha256").update(text).digest("hex");
  const ownerVolume = doc ? doc.volumeId : item.id;
  const type = doc?.type ?? "volume";
  const title = doc ? DOCUMENT_TYPE_LABELS[doc.type] : volumeFields[r.field!];
  const ref = {
    sourceType: r.kind,
    sourceId: r.sourceId,
    revision: item.revision,
    contentHash: doc?.contentHash ?? hash,
    title,
  };
  return { item, doc, ownerVolume, type, hash, text, ref };
}
function anchorIssue(sql: DatabaseSync, p: string, r: Selection, owner?: string) {
  if (owner && r.scopeVolume && owner !== r.scopeVolume) return "不允许跨卷引用本卷资料";
  const volume = owner ?? r.scopeVolume;
  if (
    volume &&
    !sql.prepare("SELECT 1 FROM volumes WHERE owner=? AND id=? AND payload->>'status'<>'archived'").get(p, volume)
  )
    return "所属卷不可用";
  if (r.target && (r.after || r.until)) return "请只选择一种时间范围";
  let previous: [number, number] | undefined;
  for (const key of [r.target, r.after, r.until]) {
    if (!key) continue;
    const match =
      sql.prepare("SELECT payload FROM chapters WHERE owner=? AND id=?").get(p, key) ??
      (key === r.target &&
        sql.prepare("SELECT payload FROM chapterPlans WHERE owner=? AND payload->>'chapterId'=?").get(p, key));
    if (!match || (volume && JSON.parse(String(match.payload)).volumeId !== volume))
      return "时间锚点缺失或不在适用卷";
    const anchor = JSON.parse(String(match.payload));
    const v =
      anchor.volumeId &&
      sql
        .prepare("SELECT payload FROM volumes WHERE owner=? AND id=? AND payload->>'status'<>'archived'")
        .get(p, anchor.volumeId);
    if (anchor.volumeId && !v) return "锚点所在卷不可用";
    const index = v ? JSON.parse(String(v.payload)).number : 0;
    if (previous && (previous[0] > index || (previous[0] === index && previous[1] >= anchor.volumeNumber)))
      return "时间锚点顺序矛盾";
    previous = [index, anchor.volumeNumber];
  }
}
function verify(sql: DatabaseSync, project: string, r: Rule, s: ReturnType<typeof source>) {
  if (!s || r.type !== s.type || r.hash !== s.hash || s.ownerVolume !== r.ownerVolume)
    return "原文或适用范围已变化，请重新核对";
  if (s.item.status === "archived" || (s.doc && (s.doc.status !== "confirmed" || s.doc.stale)))
    return "资料未确认、已归档或过期";
  return anchorIssue(sql, project, r, s.ownerVolume);
}
function writeRule(sql: DatabaseSync, project: string, r: Rule) {
  sql
    .prepare(
      `INSERT INTO setting_rules(id,project,kind,source,payload) VALUES(?,?,?,?,?)
 ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,dirty=1 WHERE project=excluded.project`,
    )
    .run(r.id, project, r.kind, r.sourceId, JSON.stringify({ ...r, issue: undefined }));
}
// Drain only the sources touched by this write, before committing the book transaction.
export function syncSettings(sql: DatabaseSync) {
  const dirty = sql.prepare("SELECT project,payload FROM setting_rules WHERE dirty=1").all();
  if (!dirty.length) return;
  const cleared = sql.prepare("SELECT 1 FROM setting_preferences WHERE project=? AND hasIndex=0");
  ensureSettingFts(sql);
  const put = sql.prepare(
    "INSERT INTO setting_passages(project,rule,chunk,start,end,content,tokens,version,ref,weight) VALUES(?,?,?,?,?,?,?,?,?,?)",
  );
  for (const row of dirty) {
    const p = String(row.project),
      r = JSON.parse(String(row.payload)) as Rule;
    const s = source(sql, p, r);
    const issue = verify(sql, p, r, s);
    sql.prepare("DELETE FROM setting_passages WHERE rule=?").run(r.id);
    if (!issue && s) r.revision = s.item.revision;
    sql
      .prepare("UPDATE setting_rules SET payload=?,dirty=0,issue=? WHERE id=?")
      .run(JSON.stringify(r), issue ?? null, r.id);
    if (issue || r.disabled || !s || cleared.get(p)) continue;
    const weight = ["low", "medium", "high", "critical"].indexOf(s.doc?.priority ?? "high");
    const base = r.summary ? 0 : (r.start ?? 0);
    for (const part of splitChapter(r.summary ?? s.text)) {
      put.run(
        p,
        r.id,
        "s:" + r.id + ":" + part.start,
        base + part.start,
        base + part.end,
        part.text,
        terms(part.text, true).join(" "),
        chunkVersion,
        JSON.stringify(s.ref),
        weight,
      );
    }
  }
}
export function createSettings(active: () => DatabaseSync): SettingsPort {
  return {
    export(p) {
      if (Number(active().prepare("PRAGMA user_version").get()?.user_version) < 4) return;
      const { enabled, rules } = this.list(p);
      return rules.length || !enabled ? { enabled, rules } : undefined;
    },
    import(p, input, map) {
      const sql = active();
      const data = z.object({ enabled: z.boolean(), rules: z.array(storedSetting) }).parse(input);
      sql.prepare("INSERT INTO setting_preferences(project,enabled) VALUES(?,?)").run(p, Number(data.enabled));
      for (const r of data.rules) {
        const remap = (id?: string) => (id ? map(id) : undefined);
        writeRule(sql, p, {
          ...r,
          id: map(r.id),
          sourceId: map(r.sourceId),
          ownerVolume: remap(r.ownerVolume),
          scopeVolume: remap(r.scopeVolume),
          target: remap(r.target),
          after: remap(r.after),
          until: remap(r.until),
        });
      }
      syncSettings(sql);
    },
    list(p) {
      const sql = active();
      const preferences = sql.prepare("SELECT enabled,hasIndex FROM setting_preferences WHERE project=?").get(p);
      const enabled = preferences?.enabled !== 0,
        indexed = preferences?.hasIndex !== 0;
      const rules = sql
        .prepare("SELECT payload,issue FROM setting_rules WHERE project=? ORDER BY rowid")
        .all(p)
        .map((row) => ({ ...JSON.parse(String(row.payload)), issue: row.issue ?? undefined }) as Rule);
      return {
        enabled,
        rules,
        indexed,
        chunks: Number(sql.prepare("SELECT count(*) n FROM setting_passages WHERE project=?").get(p)!.n),
      };
    },
    change(p, raw) {
      const op = settingOperation.parse(raw),
        sql = active();
      if (!sql.prepare("SELECT 1 FROM projects WHERE id=?").get(p)) throw new Error("作品不存在");
      const prior = (id: string, v?: number) => {
        const row = sql.prepare("SELECT payload FROM setting_rules WHERE project=? AND id=?").get(p, id);
        const r = row && (JSON.parse(String(row.payload)) as Rule);
        if (!r || r.version !== v) throw new Error("许可已变化，请刷新后重新核对");
        return r;
      };
      if (op.action === "clear") {
        sql.prepare("INSERT OR REPLACE INTO setting_preferences(project,enabled,hasIndex) VALUES(?,0,0)").run(p);
        sql.prepare("DELETE FROM setting_passages WHERE project=?").run(p);
        // Do not let a delayed build publish the withdrawn chunks. Keep the
        // previously approved history channel if it still has any sources.
        sql
          .prepare(
            `UPDATE vector_jobs SET settings=0,epoch=epoch+1,pending=NULL,
         enabled=CASE WHEN enabled=1 AND (EXISTS(SELECT 1 FROM chapters WHERE owner=?) OR EXISTS(SELECT 1 FROM evidence WHERE project=?)) THEN 1 ELSE 0 END,
         state='off',message=NULL WHERE project=? AND settings=1`,
          )
          .run(p, p, p);
        sql.prepare("UPDATE vector_jobs SET state='waiting' WHERE project=? AND enabled=1 AND state='off'").run(p);
      } else if (op.action === "automatic") {
        const restore = op.enabled && !this.list(p).indexed;
        sql
          .prepare(
            "INSERT INTO setting_preferences(project,enabled) VALUES(?,?) ON CONFLICT(project) DO UPDATE SET enabled=excluded.enabled",
          )
          .run(p, Number(op.enabled));
        if (restore) {
          sql.prepare("UPDATE setting_preferences SET hasIndex=1 WHERE project=?").run(p);
          sql.prepare("UPDATE setting_rules SET dirty=1 WHERE project=?").run(p);
        }
      } else if (op.action === "rebuild") {
        sql.prepare("UPDATE setting_preferences SET hasIndex=1 WHERE project=?").run(p);
        ensureSettingFts(sql);
        sql.prepare("UPDATE setting_rules SET dirty=1 WHERE project=?").run(p);
      } else if (op.action === "save") {
        for (const entry of op.items) {
          const old = entry.id ? prior(entry.id, entry.version) : undefined;
          const r = selection.parse(entry),
            s = source(sql, p, r);
          if (
            !s ||
            s.item.revision !== r.revision ||
            (old && (old.sourceId !== r.sourceId || old.kind !== r.kind))
          )
            throw new Error("资料已变化、类型不支持或摘录范围无效");
          const rule = {
            ...r,
            hash: s.hash,
            type: s.type,
            ownerVolume: s.ownerVolume,
            id: old?.id ?? randomUUID(),
            version: (old?.version ?? 0) + 1,
          };
          const issue = verify(sql, p, rule, s);
          if (issue) throw new Error(issue);
          writeRule(sql, p, rule);
        }
      } else {
        const r = prior(op.id, op.version);
        if (op.action === "delete") sql.prepare("DELETE FROM setting_rules WHERE project=? AND id=?").run(p, r.id);
        else writeRule(sql, p, { ...r, version: r.version + 1, disabled: op.disabled });
      }
      syncSettings(sql);
    },
    parts(p) {
      return active()
        .prepare(
          `SELECT chunk,start,end,content,ref,weight,r.payload FROM setting_passages s
       JOIN setting_rules r ON s.rule=r.id AND s.project=r.project WHERE s.project=? AND r.dirty=0 ORDER BY s.chunk`,
        )
        .all(p)
        .map((row) => {
          const rule = JSON.parse(String(row.payload)) as Rule;
          return {
            key: String(row.chunk),
            start: Number(row.start),
            end: Number(row.end),
            text: String(row.content),
            source: JSON.parse(String(row.ref)),
            type: rule.type,
            weight: Number(row.weight),
            rule,
          };
        });
    },
    search(p, query, keys) {
      const sql = active(),
        words = terms(query).slice(0, 64);
      if (!words.length || !keys.length) return [];
      const args = JSON.stringify(keys);
      const fts = sql.prepare("SELECT 1 FROM sqlite_master WHERE name='setting_fts'").get();
      const rows = fts
        ? sql
            .prepare(
              `SELECT chunk FROM setting_fts JOIN setting_passages s ON s.id=setting_fts.rowid
       WHERE project=? AND chunk IN (SELECT value FROM json_each(?)) AND setting_fts MATCH ? ORDER BY rank,weight DESC,chunk`,
            )
            .all(p, args, words.map((w) => '"' + w + '"').join(" OR "))
        : sql
            .prepare(
              `SELECT chunk FROM setting_passages WHERE project=? AND chunk IN (SELECT value FROM json_each(?))
       AND EXISTS(SELECT 1 FROM json_each(?) WHERE instr(' '||tokens||' ',' '||value||' ')) ORDER BY weight DESC,chunk`,
            )
            .all(p, args, JSON.stringify(words));
      return rows.map((r) => String(r.chunk));
    },
  };
}

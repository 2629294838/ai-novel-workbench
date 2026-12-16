import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { locate } from "../../src/domain/chineseText.ts";
import { hashText } from "../../src/lib/contentHash.ts";
import { anchors, chronology, overlapping, timeIssue } from "../../src/features/memory/timeline.ts";
import {
  archiveSchema,
  decision,
  entry,
  type Entry,
  type RecordVersion,
  type MemoryPort,
  type Entity,
} from "../../src/features/memory/types.ts";
import { search, maintain } from "./passages.ts";

function signature(data: Entry, hash: string) {
  return createHash("sha256")
    .update(JSON.stringify([data.sourceId, hash, data.kind, data.subject, data.predicate, data.value]))
    .digest("hex");
}
const latest = `SELECT v.payload,e.stale FROM evidence e JOIN fact_versions v ON e.fact=v.id
  WHERE e.project=? AND v.revision=(SELECT max(revision) FROM fact_versions WHERE id=e.fact)`;
function load(sql: DatabaseSync, project: string) {
  const clock = sql.prepare("SELECT * FROM memory_clock WHERE project=?").get(project);
  if (!clock) throw new Error("作品不存在");
  const facts = sql
    .prepare(latest)
    .all(project)
    .map((row) => ({
      ...(JSON.parse(String(row.payload)) as RecordVersion),
      stale: !!row.stale,
    }));
  const entities = sql
    .prepare(
      `SELECT id,e.name,json_group_array(a.name) FILTER(WHERE a.name IS NOT NULL) AS aliases
    FROM entities e LEFT JOIN aliases a ON e.id=a.entity WHERE project=? GROUP BY e.id`,
    )
    .all(project)
    .map((e) => ({ id: String(e.id), name: String(e.name), aliases: JSON.parse(String(e.aliases)) }) as Entity);
  return { facts, entities, knowledgeRevision: Number(clock.knowledge), orderRevision: Number(clock.ordering) };
}
function persist(sql: DatabaseSync, project: string, f: RecordVersion, stale = false, restoring = false) {
  sql.prepare("INSERT INTO fact_versions VALUES(?,?,?,?)").run(f.id, f.revision, project, JSON.stringify(f));
  sql
    .prepare(
      `INSERT INTO evidence VALUES(?,?,?,?,?) ON CONFLICT(fact) DO UPDATE SET
    source=excluded.source,stale=excluded.stale,signature=excluded.signature`,
    )
    .run(f.id, project, f.sourceId, +stale, f.signature);
  for (const table of ["dependencies", "knowledge_events", "threads"])
    sql.prepare("DELETE FROM " + table + " WHERE fact=?").run(f.id);
  for (const source of new Set([f.sourceId, ...anchors(f)]))
    sql.prepare("INSERT INTO dependencies VALUES(?,?)").run(f.id, source);
  for (const k of f.learned)
    sql.prepare("INSERT OR REPLACE INTO knowledge_events VALUES(?,?,?)").run(f.id, k.who, k.chapter);
  if (f.kind === "thread")
    sql
      .prepare("INSERT INTO threads VALUES(?,?,?,?,?)")
      .run(f.id, f.after, f.reveal ?? null, f.due ?? null, f.resolved ?? null);
  if (!restoring)
    sql
      .prepare(
        `UPDATE documents SET payload=json_set(payload,'$.stale',json('true'))
    WHERE owner=? AND payload->>'type'='volume_summary'
    AND EXISTS (SELECT 1 FROM json_each(payload,'$.memoryRefs') WHERE value->>'id'=? AND value->>'revision'<>?)`,
      )
      .run(project, f.id, f.revision);
  sql.prepare("UPDATE memory_clock SET knowledge=knowledge+1 WHERE project=?").run(project);
}

function syncEntities(sql: DatabaseSync, project: string) {
  sql.prepare("DELETE FROM entities WHERE project=?").run(project);
  const insert = sql.prepare("INSERT OR IGNORE INTO entities VALUES(?,?,?)");
  const alias = sql.prepare("INSERT OR IGNORE INTO aliases VALUES(?,?)");
  for (const { payload } of sql.prepare(latest).all(project)) {
    const f = JSON.parse(String(payload)) as RecordVersion;
    if (["archived", "rejected"].includes(f.status)) continue;
    insert.run(f.entityId, project, f.subject);
    for (const name of f.aliases) alias.run(f.entityId, name);
  }
}

function source(sql: DatabaseSync, project: string, data: Entry) {
  const row = sql
    .prepare(
      "SELECT payload FROM " +
        (data.sourceType === "chapter" ? "chapters" : "documents") +
        " WHERE owner=? AND id=?",
    )
    .get(project, data.sourceId);
  if (!row) return;
  return JSON.parse(String(row.payload)) as { content: string; revision: number; stale?: boolean; status: string };
}
function positions(sql: DatabaseSync, project: string) {
  const list = (table: string) =>
    sql
      .prepare("SELECT payload FROM " + table + " WHERE owner=?")
      .all(project)
      .map((r) => JSON.parse(String(r.payload)));
  return chronology(list("chapters"), list("volumes"));
}
export function createMemory(active: () => DatabaseSync): MemoryPort {
  return {
    load: (project) => load(active(), project),
    search: (project, text, eligible) => search(active(), project, text, eligible),
    maintain: (project, op) => maintain(active(), project, op),
    job(project, chapter, state) {
      const result = active()
        .prepare(
          "UPDATE memory_jobs SET extraction=? WHERE chapter=? AND project=? AND (extraction<>'running' OR ?<>'running')",
        )
        .run(state, chapter, project, state);
      if (!result.changes) throw new Error("章节已删除或正在提取");
    },
    history(project, id) {
      return active()
        .prepare("SELECT payload FROM fact_versions WHERE project=? AND id=? ORDER BY revision DESC")
        .all(project, id)
        .map((r) => JSON.parse(String(r.payload)));
    },
    review(project, input, origin = "manual") {
      const sql = active();
      const request = decision.parse(input);
      const { facts, entities } = load(sql, project);
      const old = facts.find((f) => f.id === request.id);
      if (request.id && (!old || old.revision !== request.revision)) throw new Error("提案已变化，请刷新后核对。");
      const updatedAt = new Date().toISOString();
      if (old && ["archived", "rejected"].includes(request.status)) {
        const result = { ...old, revision: old.revision + 1, status: request.status, updatedAt };
        persist(sql, project, result, old.stale);
        syncEntities(sql, project);
        return result;
      }
      const data = entry.parse(request.data ?? old);
      const doc = source(sql, project, data);
      if (!doc || doc.revision !== data.sourceRevision || doc.stale || doc.status === "archived")
        throw new Error("引文来源已变化或已归档，请重新定位。");
      const sourceHash = hashText(doc.content);
      const key = signature(data, sourceHash);
      if (!old && !request.distinct) {
        const repeat = facts.find((f) => f.signature === key);
        if (repeat) return repeat;
        if (origin === "extract-v1") {
          const past = sql
            .prepare("SELECT id FROM fact_versions WHERE project=? AND payload->>'signature'=? LIMIT 1")
            .get(project, key);
          if (past) return facts.find((f) => f.id === past.id)!;
        }
      }
      const position = locate(doc.content, data.paragraph, data.quote, data.offset);
      const order = positions(sql, project);
      const issue = position.issue || timeIssue(data, order);
      if (request.status === "confirmed" && data.sourceType === "document") {
        const doc = sql.prepare("SELECT payload FROM documents WHERE id=?").get(data.sourceId);
        const refs = JSON.parse(String(doc!.payload)).sourceRefs ?? [];
        for (const ref of refs)
          if (ref.sourceType === "chapter" && !(order.get(ref.sourceId)! <= order.get(data.after)!))
            throw new Error("引用的章节晚于生效章或缺少时间锚点。");
      }
      if (request.status === "confirmed" && issue) throw new Error(issue);
      const matching = entities.filter((e) => e.name === data.subject || e.aliases.includes(data.subject));
      if (data.entityId && data.entityId !== old?.entityId && !entities.some((e) => e.id === data.entityId))
        throw new Error("实体不属于本书。");
      if (!request.distinct && !data.entityId && matching.length > 1 && request.status === "confirmed")
        throw new Error("存在同名实体，请先指定身份。");
      const entityId = request.distinct
        ? randomUUID()
        : (data.entityId ?? (matching.length === 1 ? matching[0].id : randomUUID()));
      const next: RecordVersion = {
        ...data,
        id: old?.id ?? randomUUID(),
        revision: (old?.revision ?? 0) + 1,
        entityId,
        sourceHash,
        signature: key,
        ...position,
        issue,
        status: request.status,
        origin: old?.origin ?? origin,
        updatedAt,
      };
      if (next.status === "confirmed" && ["item", "state"].includes(next.kind)) {
        const start = order.get(next.after)!;
        const clash = facts.filter((f) => !f.stale && f.status === "confirmed" && overlapping(f, next, order));
        if (clash.length) {
          const previous = clash[0];
          if (request.replace && clash.length === 1 && order.get(previous.after)! < start) {
            persist(sql, project, { ...previous, until: next.after, revision: previous.revision + 1, updatedAt });
          } else {
            next.status = "conflict";
            next.conflictWith = previous.id;
          }
        }
      }
      persist(sql, project, next);
      syncEntities(sql, project);
      return next;
    },
    export(project) {
      const sql = active();
      if (sql.prepare("PRAGMA user_version").get()?.user_version === 1) return;
      const versions = sql
        .prepare("SELECT payload FROM fact_versions WHERE project=? ORDER BY revision")
        .all(project)
        .map((r) => JSON.parse(String(r.payload)));
      if (!versions.length) return;
      const stale = sql
        .prepare("SELECT fact FROM evidence WHERE project=? AND stale=1")
        .all(project)
        .map((r) => String(r.fact));
      return { versions, stale };
    },
    import(project, data, map) {
      const sql = active();
      const archive = archiveSchema.parse(data);
      const remap = (id?: string) => id && map(id);
      const entities = new Set(archive.versions.map((f) => f.entityId));
      for (const f of archive.versions.slice().sort((a, b) => a.revision - b.revision)) {
        const next = {
          ...f,
          id: map(f.id),
          entityId: map(f.entityId),
          sourceId: map(f.sourceId),
          after: map(f.after),
          until: remap(f.until),
          reader: remap(f.reader),
          reveal: remap(f.reveal),
          due: remap(f.due),
          resolved: remap(f.resolved),
          conflictWith: remap(f.conflictWith),
          learned: f.learned.map((k) => ({
            who: entities.has(k.who) ? map(k.who) : k.who,
            chapter: map(k.chapter),
          })),
        };
        next.signature = signature(next, next.sourceHash);
        const doc = source(sql, project, next);
        const at = locate(doc?.content ?? "", next.paragraph, next.quote, next.offset);
        persist(
          sql,
          project,
          next,
          archive.stale.includes(f.id) ||
            !doc ||
            hashText(doc.content) !== next.sourceHash ||
            !!at.issue ||
            next.start !== at.start ||
            next.end !== at.end,
          true,
        );
      }
      syncEntities(sql, project);
    },
  };
}

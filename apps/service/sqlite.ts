import { assistantArchive, installAssistant } from "./assistantArchive.ts";
import {installSettings,ensureSettingFts} from "./settingSchema.ts";
import {createSettings,syncSettings} from "./settingStore.ts";
import { installVectors, vectorTables } from "./vectorSchema.ts";
import { backupBeforeUpgrade, installMemory, ensureFts } from "./memorySchema.ts";
import { createMemory } from "./memoryStore.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { db as browserTables } from "../../src/features/storage/db.ts";

// Only the store operations used by shared domain commands are supported. Table and
// index names are closed over here. The HTTP API never accepts SQL or table names.
import {installStudio,studioStore} from "./studioStore.ts";
const tables = [
  "projects", "volumes", "documents", "chapters", "chapterGroups", "chapterVersions",
  "contextPacks", "generationRuns", "contextSnapshots", "productionRuns", "runArtifacts",
  "candidates", "adoptionReceipts", "workspaceDrafts", "postAdoptionTasks",
  "volumePlanningSessions", "chapterPlans", "storyFacts",
] as const;
type Name = typeof tables[number];
type Row = { id: string; [field: string]: unknown };
const unique: Partial<Record<Name, string>> = {
  chapterPlans: "chapterId", volumePlanningSessions: "volumeId", adoptionReceipts: "candidateId",
};
const indexes: Partial<Record<Name, string[]>> = {
  chapters: ["volumeId"], documents: ["volumeId"], chapterGroups: ["chapterId", "volumeId"],
  candidates: ["targetId"], productionRuns: ["targetId", "status"], postAdoptionTasks: ["chapterId", "status"],
  chapterPlans: ["volumeId"], storyFacts: ["volumeId"], workspaceDrafts: ["volumeId"],
};
function field(name: string) {
  if (name === "id") return "id";
  if (!["projectId", "volumeId", "chapterId", "candidateId", "targetId", "status", "updatedAt"].includes(name))
    throw new Error("不支持的查询字段");
  return `json_extract(payload, '$.${name}')`;
}

export function verifyDatabase(sql: DatabaseSync) {
  const version = Number(sql.prepare("PRAGMA user_version").get()?.user_version);
  if (![1,2,3,4,5,6].includes(version) ||
      sql.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" ||
      sql.prepare("PRAGMA foreign_key_check").get()) throw new Error("书库版本或完整性检查失败，已停止写入。");
  sql.prepare("SELECT id,digest,chapterId,revision FROM saveReceipts LIMIT 0").all();
  sql.prepare("SELECT token,execution,digest,recordId,checkpoint FROM executions LIMIT 0").all();
  sql.prepare("SELECT execution,seq,frame FROM runEvents LIMIT 0").all();
  if (version >= 6) sql.prepare("SELECT kind,project,scope,key,payload FROM studio_data LIMIT 0").all();
  if (version >= 5) sql.prepare("SELECT id,project,volume,kind,payload FROM assistant_data LIMIT 0").all();
  if (version >= 4) {
    sql.prepare('SELECT hasIndex FROM setting_preferences LIMIT 0').all();
    sql.prepare('SELECT settings FROM vector_jobs LIMIT 0').all();
    for(const name of ['setting_rules','setting_preferences','setting_passages']) sql.prepare(`SELECT * FROM ${name} LIMIT 0`).all();
  }
  if (version >= 3) for (const name of vectorTables) sql.prepare(`SELECT * FROM ${name} LIMIT 0`).all();
  if (version >= 2) for (const name of ["memory_clock","memory_jobs","entities","aliases","evidence","fact_versions","knowledge_events","threads","dependencies","passages"])
    sql.prepare(`SELECT * FROM ${name} LIMIT 0`).all();
  for (const table of tables) sql.prepare(`SELECT id, payload FROM ${table} LIMIT 0`).all();
}

function initialize(sql: DatabaseSync, directory: string) {
  const version = sql.prepare("PRAGMA user_version").get()?.user_version;
  if (version === 0) {
    if (sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table'").get()) throw new Error("无法识别已有书库。");
    sql.exec("BEGIN IMMEDIATE");
    try {
      for (const table of tables) {
        const parent = table === "chapterVersions" ? "chapters" : "projects";
        const key = table === "chapterVersions" ? "chapterId" : "projectId";
        const owner = table === "projects" ? "" :
          `, owner TEXT GENERATED ALWAYS AS (${field(key)}) STORED NOT NULL
             REFERENCES ${parent}(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED`;
        sql.exec(`CREATE TABLE ${table} (
          id TEXT PRIMARY KEY NOT NULL,
          payload TEXT NOT NULL CHECK(json_valid(payload) AND json_extract(payload,'$.id') IS id)
          ${owner}
        ) STRICT`);
        if (owner) sql.exec(`CREATE INDEX ${table}_owner ON ${table}(${field(key)})`);
        for (const key of indexes[table] ?? [])
          sql.exec(`CREATE INDEX ${table}_${key} ON ${table}(${field(key)})`);
        if (unique[table]) sql.exec(`CREATE UNIQUE INDEX ${table}_unique ON ${table}(${field(unique[table])})`);
      }
      sql.exec(`CREATE TABLE saveReceipts (
        id TEXT PRIMARY KEY, digest TEXT NOT NULL, chapterId TEXT REFERENCES chapters(id) ON DELETE CASCADE, revision INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE executions (
        token TEXT PRIMARY KEY, digest TEXT NOT NULL, execution TEXT UNIQUE NOT NULL,
        recordId TEXT REFERENCES productionRuns(id) ON DELETE CASCADE, checkpoint TEXT NOT NULL
      ) STRICT;
      CREATE TABLE runEvents (
        execution TEXT REFERENCES executions(execution) ON DELETE CASCADE,
        seq INTEGER, frame TEXT NOT NULL, PRIMARY KEY (execution,seq)
      ) STRICT;
      PRAGMA user_version = 1;
      COMMIT`);
    } catch (error) { sql.exec("ROLLBACK"); throw error; }
  }
  verifyDatabase(sql);
  if (Number(version)>0&&Number(version)<6) backupBeforeUpgrade(sql, directory, verifyDatabase);
  if (version === 0 || version === 1) installMemory(sql);
  ensureFts(sql);
  if (Number(version)<3) installVectors(sql);
  if (Number(version)<4) installSettings(sql);
  else ensureSettingFts(sql);
  if (Number(version)<5) installAssistant(sql);
  if (Number(version)<6) installStudio(sql);
  verifyDatabase(sql);
}

const current = new AsyncLocalStorage<BookDatabase>();
const inTransaction = new AsyncLocalStorage<BookDatabase>();
function active() {
  const db = current.getStore();
  if (!db) throw new Error("未打开书库");
  return db;
}

export class BookDatabase {
  sql: DatabaseSync;
  private tail = Promise.resolve();
  constructor(directory: string, snapshot?: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.sql = new DatabaseSync(snapshot ?? join(directory, "library.sqlite"), { readOnly: !!snapshot });
    try {
      this.sql.exec("PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON");
      if (snapshot) verifyDatabase(this.sql);
      else {
        this.sql.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
        initialize(this.sql, directory);
        this.sql.exec("BEGIN IMMEDIATE; ROLLBACK");
      }
    } catch (error) { this.sql.close(); throw error; }
  }
  run<T>(action: () => T) { return current.run(this, action); }
  // No model, network or filesystem I/O is allowed inside a domain transaction.
  // Nested domain operations participate in the same commit.
  async transact<T>(action: () => Promise<T>, write = true): Promise<T> {
    if (inTransaction.getStore() === this) return action();
    const start = this.tail;
    let release!: () => void;
    this.tail = new Promise(resolve => { release = resolve; });
    await start;
    try {
      this.sql.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
      const result = await this.run(() => inTransaction.run(this, action));
      if(write) syncSettings(this.sql);
      this.sql.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.sql.isTransaction) this.sql.exec("ROLLBACK");
      throw error;
    } finally { release(); }
  }
  async close() {
    await this.tail;
    this.sql.close();
  }
}

function parse(row: Record<string, unknown>) { return JSON.parse(String(row.payload)) as Row; }
function compare(a: unknown, b: unknown) {
  return a === b ? 0 : (a ?? "") > (b ?? "") ? 1 : -1;
}
class Query {
  table: Table;
  key: string;
  values?: string[];
  descending = false;
  predicates: ((row: Row) => boolean)[] = [];
  constructor(table: Table, key: string) { this.table = table; this.key = key; }
  equals(value: string) { return this.anyOf([value]); }
  anyOf(values: string[]) { this.values = values; return this; }
  reverse() { this.descending = !this.descending; return this; }
  filter(test: (row: Row) => boolean) { this.predicates.push(test); return this; }
  async toArray() {
    const values = this.values;
    if (values?.length === 0) return [];
    const key = field(this.key);
    const where = values ? `WHERE ${key} IN (SELECT value FROM json_each(?))` : "";
    const rows = active().sql.prepare(`SELECT payload FROM ${this.table.name} ${where} ORDER BY ${key},id`)
      .all(...(values ? [JSON.stringify(values)] : [])).map(parse).filter(row => this.predicates.every(p => p(row)));
    return this.descending ? rows.reverse() : rows;
  }
  async sortBy(key: string) {
    return (await this.toArray()).sort((a,b) => compare(a[key], b[key]) * (this.descending ? -1 : 1));
  }
  async first() { return (await this.toArray())[0]; }
  async primaryKeys() { return (await this.toArray()).map(r => r.id); }
  async count() { return (await this.toArray()).length; }
  async delete() { await this.table.bulkDelete(await this.primaryKeys()); }
  async modify(change: Partial<Row> | ((row: Row) => void)) {
    const rows = await this.toArray();
    for (const row of rows) {
      if (typeof change === "function") change(row);
      else Object.assign(row, change);
      await this.table.put(row);
    }
    return rows.length;
  }
}

class Table {
  name: Name;
  constructor(name: Name) { this.name = name; }
  where(key: string) { return new Query(this, key); }
  orderBy(key: string) { return this.where(key); }
  async get(id: string) {
    const row = active().sql.prepare(`SELECT payload FROM ${this.name} WHERE id=?`).get(id);
    return row && parse(row);
  }
  async bulkGet(ids: string[]) { return Promise.all(ids.map(id => this.get(id))); }
  private write(row: Row, update: boolean) {
    if (typeof row.id !== "string" || !row.id) throw new Error("记录缺少标识");
    const name = this.name;
    if (name !== "projects" && name !== "chapterVersions") {
      for (const [key, table] of [["volumeId","volumes"], ["chapterId","chapters"], ["targetId","chapters"],
        ["memoryDocumentId","documents"], ["summaryDocumentId","documents"], ["outlineDocumentId","documents"],
        ["contextPackId","contextPacks"], ["candidateId","candidates"], ["runId","productionRuns"]]) {
        const id = row[key];
        if (typeof id !== "string") continue;
        const ref = active().sql.prepare(`SELECT owner FROM ${table} WHERE id=?`).get(id);
        if (ref && ref.owner !== row.projectId) throw new Error("引用来自其他作品，已取消保存。");
      }
    }
    const conflict = update && name !== "chapterVersions" ? " ON CONFLICT(id) DO UPDATE SET payload=excluded.payload" +
      (name === "projects" ? "" : " WHERE owner=excluded.owner") : "";
    const result = active().sql.prepare(`INSERT INTO ${name}(id,payload) VALUES (?,?)${conflict}`)
      .run(row.id, JSON.stringify(row));
    if (!result.changes) throw new Error("记录归属已变化，已取消保存。");
    return row.id;
  }
  async add(row: Row) { return this.write(row, false); }
  async put(row: Row) { return this.write(row, true); }
  async bulkAdd(rows: Row[]) { for (const row of rows) this.write(row, false); }
  async update(id: string, changes: Partial<Row>) {
    const row = await this.get(id);
    if (!row) return 0;
    this.write({ ...row, ...changes, id }, true);
    return 1;
  }
  async delete(id: string) { active().sql.prepare(`DELETE FROM ${this.name} WHERE id=?`).run(id); }
  async bulkDelete(ids: string[]) { for (const id of ids) await this.delete(id); }
}

// Shared store signatures are typed against the browser tables. Only these domain
// modules import the adapter. No Dexie database is opened by Node.
export const db = {
  studio: studioStore(()=>active().sql),
  assistant: assistantArchive(() => active().sql),
  settings: createSettings(() => active().sql),
  memory: createMemory(() => active().sql),
  ...Object.fromEntries(tables.map(name => [name, new Table(name)])),
  transaction(mode: string, ...args: unknown[]) {
    return active().transact(args.at(-1) as () => Promise<unknown>, mode !== "r");
  },
} as unknown as typeof browserTables;

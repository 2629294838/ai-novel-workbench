import type { DatabaseSync } from "node:sqlite";
import {
  archive,
  scopes,
  type ArchivePort,
  type Thread,
  type Decision,
  type Receipt,
} from "../../src/shared/assistant.ts";

export function installAssistant(sql: DatabaseSync) {
  sql.exec("BEGIN IMMEDIATE");
  try {
    sql.exec(`CREATE TABLE IF NOT EXISTS assistant_data(
      id TEXT PRIMARY KEY NOT NULL,project TEXT REFERENCES projects(id) ON DELETE CASCADE,
      volume TEXT REFERENCES volumes(id) ON DELETE CASCADE,kind TEXT NOT NULL CHECK(kind IN ('thread','decision','receipt')),
      payload TEXT NOT NULL CHECK(json_valid(payload) AND json_extract(payload,'$.id') IS id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS assistant_scope ON assistant_data(project,kind);
    PRAGMA user_version=5; COMMIT`);
  } catch (error) {
    sql.exec("ROLLBACK");
    throw error;
  }
}
type Rows = { thread: Thread; decision: Decision; receipt: Receipt };
export function rows<K extends keyof Rows>(
  sql: DatabaseSync,
  kind: K,
  project?: string,
  id?: string,
): Rows[K][] {
  return sql
    .prepare(
      "SELECT payload FROM assistant_data WHERE project IS ? AND kind=?" +
        (id ? " AND id=?" : "") +
        " ORDER BY rowid DESC",
    )
    .all(project ?? null, kind, ...(id ? [id] : []))
    .map((row) => JSON.parse(String(row.payload)));
}
export function insert<K extends keyof Rows>(
  sql: DatabaseSync,
  kind: K,
  data: Rows[K],
  project?: string,
  volume?: string,
) {
  sql
    .prepare("INSERT INTO assistant_data VALUES(?,?,?,?,?)")
    .run(data.id, project ?? null, volume ?? null, kind, JSON.stringify(data));
}
// Only portable content is restored. Pending commands, permissions and change receipts must never be replayed.
export function assistantArchive(active: () => DatabaseSync): ArchivePort {
  return {
    export(project) {
      const sql = active();
      if (Number(sql.prepare("PRAGMA user_version").get()?.user_version) < 5) return;
      const threads = rows(sql, "thread", project),
        decisions = rows(sql, "decision", project);
      if (!threads.length && !decisions.length) return;
      return archive.parse({ threads, decisions });
    },
    import(project, data, map) {
      const sql = active(),
        parsed = archive.parse(data);
      for (const t of parsed.threads) {
        const volume = t.volumeId ? map(t.volumeId) : undefined;
        if (
          volume &&
          !sql
            .prepare(
              "SELECT id FROM volumePlanningSessions WHERE id=? AND owner=? AND payload->>'volumeId'=?",
            )
            .get(map(t.id), project, volume)
        )
          throw new Error("备份中卷会话归属无效。");
        insert(
          sql,
          "thread",
          {
            ...t,
            id: map(t.id),
            projectId: project,
            volumeId: volume,
            scope: scopes.parse({}),
            messages: volume ? [] : t.messages.map((m) => ({ ...m, id: map(m.id) })),
          },
          project,
          volume,
        );
      }
      for (const d of parsed.decisions)
        insert(
          sql,
          "decision",
          { ...d, id: map(d.id), thread: map(d.thread), messageId: map(d.messageId) },
          project,
        );
    },
  };
}

import { rows } from "./assistantArchive.ts";
import type { DatabaseSync } from "node:sqlite";
import type { RecordPort } from "../../src/features/studio/store.ts";
export function installStudio(sql: DatabaseSync) {
  sql.exec("BEGIN IMMEDIATE");
  try {
    sql.exec(`CREATE TABLE IF NOT EXISTS studio_data(
 kind TEXT NOT NULL, project TEXT REFERENCES projects(id) ON DELETE CASCADE,
 scope TEXT GENERATED ALWAYS AS (coalesce(project,'')) STORED, key TEXT NOT NULL,
 payload TEXT NOT NULL CHECK(json_valid(payload)), UNIQUE(kind,scope,key)
 ) STRICT;
 CREATE TRIGGER IF NOT EXISTS clean_published_manuscript AFTER DELETE ON projects
 BEGIN DELETE FROM studio_data WHERE kind='imports' AND scope='' AND json_extract(payload,'$.project')=OLD.id; END;
 PRAGMA user_version=6; COMMIT`);
  } catch (error) {
    sql.exec("ROLLBACK");
    throw error;
  }
}
export function studioStore(sql: () => DatabaseSync): RecordPort {
  function available() {
    return !!sql().prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='studio_data'").get();
  }
  return {
    get(kind, p, key) {
      if (kind === "dialogue") return rows(sql(), "thread", p, key)[0];
      if (!available()) return;
      const row = sql()
        .prepare("SELECT payload FROM studio_data WHERE kind=? AND scope=? AND key=?")
        .get(kind, p, key);
      return row ? JSON.parse(String(row.payload)) : undefined;
    },
    list(kind, p) {
      if (kind === "decision") return rows(sql(), "decision", p);
      if (!available()) return [];
      return sql()
        .prepare("SELECT payload FROM studio_data WHERE kind=? AND scope=? ORDER BY rowid")
        .all(kind, p)
        .map((r) => JSON.parse(String(r.payload)));
    },
    put(kind, p, key, item) {
      sql()
        .prepare(
          "INSERT INTO studio_data(kind,project,key,payload) VALUES(?,?,?,?) ON CONFLICT(kind,scope,key) DO UPDATE SET payload=excluded.payload",
        )
        .run(kind, p || null, key, JSON.stringify(item));
    },
    remove(kind, p, key) {
      sql().prepare("DELETE FROM studio_data WHERE kind=? AND scope=? AND key=?").run(kind, p, key);
    },
  };
}

import type { DatabaseSync } from "node:sqlite";
import { supportsFts } from "./memorySchema.ts";

export function ensureSettingFts(sql: DatabaseSync) {
  if (!supportsFts(sql)) return;
  if (
    sql
      .prepare(
        "SELECT count(*) n FROM sqlite_master WHERE name IN ('setting_fts','setting_fts_add','setting_fts_remove')",
      )
      .get()?.n === 3
  )
    return;
  sql.exec(`DROP TRIGGER IF EXISTS setting_fts_add; DROP TRIGGER IF EXISTS setting_fts_remove;
 CREATE VIRTUAL TABLE IF NOT EXISTS setting_fts USING fts5(tokens, content='setting_passages', content_rowid='id', tokenize='unicode61');
 INSERT INTO setting_fts(setting_fts) VALUES('rebuild');
 CREATE TRIGGER setting_fts_add AFTER INSERT ON setting_passages BEGIN
   INSERT INTO setting_fts(rowid,tokens) VALUES(new.id,new.tokens);
 END;
 CREATE TRIGGER setting_fts_remove AFTER DELETE ON setting_passages BEGIN
   INSERT INTO setting_fts(setting_fts,rowid,tokens) VALUES('delete',old.id,old.tokens);
 END;`);
}

export function installSettings(sql: DatabaseSync) {
  sql.exec("BEGIN IMMEDIATE");
  try {
    sql.exec(`ALTER TABLE vector_jobs ADD COLUMN settings INTEGER NOT NULL DEFAULT 0;
 CREATE TABLE setting_preferences(project TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,enabled INTEGER NOT NULL,hasIndex INTEGER NOT NULL DEFAULT 1) STRICT;
 CREATE TABLE setting_rules(id TEXT PRIMARY KEY,project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
   kind TEXT NOT NULL,source TEXT NOT NULL,payload TEXT NOT NULL CHECK(json_valid(payload)),dirty INTEGER DEFAULT 1,issue TEXT) STRICT;
 CREATE INDEX setting_source ON setting_rules(project,kind,source);
 CREATE INDEX setting_dirty ON setting_rules(dirty);
 CREATE TABLE setting_passages(id INTEGER PRIMARY KEY,project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
   rule TEXT NOT NULL REFERENCES setting_rules(id) ON DELETE CASCADE,chunk TEXT UNIQUE NOT NULL,
   start INTEGER NOT NULL,end INTEGER NOT NULL,content TEXT NOT NULL,tokens TEXT NOT NULL,version INTEGER NOT NULL,
   ref TEXT NOT NULL,weight INTEGER NOT NULL) STRICT;
 CREATE INDEX setting_book ON setting_passages(project,rule);
 CREATE INDEX setting_rule_ref ON setting_passages(rule);`);
    for (const [table, kind] of [
      ["documents", "document"],
      ["volumes", "volume"],
    ]) {
      sql.exec(`CREATE TRIGGER setting_${table}_edit AFTER UPDATE OF payload ON ${table} WHEN new.payload<>old.payload BEGIN
    UPDATE setting_rules SET dirty=1 WHERE project=old.owner AND kind='${kind}' AND source=old.id;
  END;
  CREATE TRIGGER setting_${table}_remove AFTER DELETE ON ${table} BEGIN
    DELETE FROM setting_rules WHERE project=old.owner AND kind='${kind}' AND source=old.id;
  END;`);
    }
    for (const [table, column] of [
      ["chapters", "id"],
      ["chapterPlans", "payload->>'chapterId'"],
      ["volumes", "id"],
    ]) {
      const fields = table === "volumes" ? ["scopeVolume", "ownerVolume"] : ["target", "after", "until"];
      for (const action of ["DELETE", "UPDATE OF payload"]) {
        const condition = fields.map((f) => "payload->>'" + f + "'=(old." + column + ")").join(" OR ");
        const when =
          action === "DELETE"
            ? ""
            : table === "volumes"
              ? "WHEN old.payload->>'status' IS NOT new.payload->>'status'"
              : "WHEN old.payload->>'volumeId' IS NOT new.payload->>'volumeId' OR old.payload->>'volumeNumber' IS NOT new.payload->>'volumeNumber'";
        sql.exec(`CREATE TRIGGER setting_anchor_${table}_${action.split(" ")[0]} AFTER ${action} ON ${table} ${when} BEGIN
     UPDATE setting_rules SET dirty=1 WHERE project=old.owner AND (${condition});
    END;`);
      }
    }
    for (const [action, row] of [
      ["INSERT", "new"],
      ["DELETE", "old"],
    ]) {
      sql.exec(`CREATE TRIGGER setting_vector_${action} AFTER ${action} ON setting_passages BEGIN
    UPDATE vector_jobs SET epoch=epoch+1,
    state=CASE WHEN enabled=1 AND state IN ('ready','building') THEN 'waiting' ELSE state END
    WHERE project=${row}.project AND settings=1;
    ${action === "DELETE" ? "DELETE FROM embeddings WHERE project=old.project AND chunk=old.chunk;" : ""}
  END;`);
    }
    ensureSettingFts(sql);
    sql.exec("PRAGMA user_version=4; COMMIT");
  } catch (err) {
    sql.exec("ROLLBACK");
    throw err;
  }
}

import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function backupBeforeUpgrade(sql: DatabaseSync, directory: string, verify: (sql: DatabaseSync) => void) {
  const folder = join(directory, "backups");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, randomUUID() + ".tmp");
  try {
    sql.prepare("VACUUM INTO ?").run(path);
    chmodSync(path, 0o600);
    const snapshot = new DatabaseSync(path, { readOnly: true });
    try {
      verify(snapshot);
    } finally {
      snapshot.close();
    }
    const hash = createHash("sha256").update(readFileSync(path)).digest("hex");
    renameSync(path, join(folder, "manual-" + Date.now() + "-" + hash + ".sqlite"));
  } finally {
    rmSync(path, { force: true });
  }
}

export function supportsFts(sql: DatabaseSync) {
  return !!sql.prepare("SELECT 1 FROM pragma_module_list WHERE name='fts5'").get();
}

export function installMemory(sql: DatabaseSync) {
  sql.exec("BEGIN IMMEDIATE");
  try {
    sql.exec(`
      CREATE TABLE memory_clock(project TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        knowledge INTEGER DEFAULT 0, ordering INTEGER DEFAULT 0) STRICT;
      INSERT INTO memory_clock(project) SELECT id FROM projects;
      CREATE TRIGGER project_clock AFTER INSERT ON projects BEGIN
        INSERT INTO memory_clock(project) VALUES(new.id);
      END;
      CREATE TABLE memory_jobs(chapter TEXT PRIMARY KEY REFERENCES chapters(id) ON DELETE CASCADE,
        project TEXT NOT NULL, pending INTEGER DEFAULT 1, extraction TEXT DEFAULT 'waiting') STRICT;
      CREATE INDEX pending_jobs ON memory_jobs(pending,project);
      INSERT INTO memory_jobs(chapter,project) SELECT id,owner FROM chapters;
      CREATE TABLE entities(id TEXT PRIMARY KEY,project TEXT REFERENCES projects(id) ON DELETE CASCADE,name TEXT) STRICT;
      CREATE INDEX names ON entities(project,name);
      CREATE TABLE aliases(entity TEXT REFERENCES entities(id) ON DELETE CASCADE,name TEXT,PRIMARY KEY(entity,name)) STRICT;
      CREATE TABLE fact_versions(id TEXT, revision INTEGER, project TEXT REFERENCES projects(id) ON DELETE CASCADE,
        payload TEXT NOT NULL CHECK(json_valid(payload)), PRIMARY KEY(id,revision)) STRICT;
      CREATE INDEX fact_book ON fact_versions(project,id);
      CREATE TABLE evidence(fact TEXT PRIMARY KEY, project TEXT REFERENCES projects(id) ON DELETE CASCADE,
        source TEXT, stale INTEGER DEFAULT 0, signature TEXT NOT NULL) STRICT;
      CREATE INDEX citations ON evidence(project,source);
      CREATE INDEX repeats ON evidence(project,signature);
      CREATE TABLE knowledge_events(fact TEXT REFERENCES evidence(fact) ON DELETE CASCADE,who TEXT,chapter TEXT,
        PRIMARY KEY(fact,who)) STRICT;
      CREATE TABLE threads(fact TEXT PRIMARY KEY REFERENCES evidence(fact) ON DELETE CASCADE,
        planted TEXT,reveal TEXT,due TEXT,resolved TEXT) STRICT;
      CREATE TABLE dependencies(fact TEXT REFERENCES evidence(fact) ON DELETE CASCADE,source TEXT,
        PRIMARY KEY(fact,source)) STRICT;
      CREATE INDEX reverse_dependencies ON dependencies(source);
      CREATE TABLE passages(id INTEGER PRIMARY KEY,project TEXT NOT NULL,chapter TEXT REFERENCES chapters(id) ON DELETE CASCADE,
        revision INTEGER,start INTEGER, end INTEGER, paragraphs TEXT, hash TEXT, content TEXT, tokens TEXT, version INTEGER) STRICT;
      CREATE INDEX by_chapter ON passages(chapter);
      CREATE INDEX by_project ON passages(project);
      CREATE TRIGGER new_chapter AFTER INSERT ON chapters BEGIN
        INSERT INTO memory_jobs(chapter,project) VALUES(new.id,new.owner);
      END;
      CREATE TRIGGER chapter_revision AFTER UPDATE ON chapters
      WHEN old.payload->>'revision' IS NOT new.payload->>'revision' BEGIN
        UPDATE passages SET revision=new.payload->>'revision' WHERE chapter=new.id;
      END;
      CREATE TRIGGER chapter_text AFTER UPDATE ON chapters
      WHEN old.payload->>'content' IS NOT new.payload->>'content' BEGIN
        DELETE FROM passages WHERE chapter=new.id;
        UPDATE memory_jobs SET pending=1,extraction='waiting' WHERE chapter=new.id;
      END;
    `);
    for (const table of ["chapters", "documents"]) {
      for (const action of ["DELETE", "UPDATE"]) {
        const test =
          table === "chapters"
            ? "old.payload->>'content' IS NOT new.payload->>'content'"
            : "old.payload->>'revision' IS NOT new.payload->>'revision' OR old.payload->>'stale' IS NOT new.payload->>'stale' OR new.payload->>'status'='archived'";
        sql.exec(`CREATE TRIGGER invalidate_${table}_${action} AFTER ${action} ON ${table}
          ${action === "UPDATE" ? "WHEN " + test : ""} BEGIN
          UPDATE evidence SET stale=1 WHERE project=old.owner AND fact IN (SELECT fact FROM dependencies WHERE source=old.id);
          UPDATE memory_clock SET knowledge=knowledge+1 WHERE project=old.owner;
        END;`);
      }
    }
    for (const table of ["chapters", "volumes", "storyFacts"]) {
      const column = table === "storyFacts" ? "knowledge" : "ordering";
      const test =
        table === "chapters"
          ? "old.payload->>'volumeNumber' IS NOT new.payload->>'volumeNumber' OR old.payload->>'volumeId' IS NOT new.payload->>'volumeId'"
          : table === "volumes"
            ? "old.payload->>'number' IS NOT new.payload->>'number' OR old.payload->>'status' IS NOT new.payload->>'status'"
            : "1";
      for (const action of ["INSERT", "DELETE", "UPDATE"])
        sql.exec(`CREATE TRIGGER tick_${table}_${action} AFTER ${action} ON ${table}
          ${action === "UPDATE" ? "WHEN " + test : ""} BEGIN
          UPDATE memory_clock SET ${column}=${column}+1 WHERE project=${action === "DELETE" ? "old" : "new"}.owner;
        END;`);
    }
    sql.exec("PRAGMA user_version=2; COMMIT");
  } catch (error) {
    sql.exec("ROLLBACK");
    throw error;
  }
}

// Only the derived token index depends on the local SQLite build.
export function ensureFts(sql: DatabaseSync) {
  const available = supportsFts(sql);
  const exists = sql.prepare("SELECT 1 FROM sqlite_master WHERE name='passage_fts'").get();
  if (
    available &&
    exists &&
    sql.prepare("SELECT count(*) n FROM sqlite_master WHERE name IN ('passage_add','passage_remove')").get()?.n ===
      2
  )
    return;
  sql.exec("SAVEPOINT ensure_fts");
  try {
    sql.exec("DROP TRIGGER IF EXISTS passage_add; DROP TRIGGER IF EXISTS passage_remove");
    if (available)
      sql.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS passage_fts USING fts5(tokens,content='passages',content_rowid='id',tokenize='unicode61');
      INSERT INTO passage_fts(passage_fts) VALUES('rebuild');
      CREATE TRIGGER passage_add AFTER INSERT ON passages BEGIN
        INSERT INTO passage_fts(rowid,tokens) VALUES(new.id,new.tokens);
      END;
      CREATE TRIGGER passage_remove AFTER DELETE ON passages BEGIN
        INSERT INTO passage_fts(passage_fts,rowid,tokens) VALUES('delete',old.id,old.tokens);
      END;
    `);
    sql.exec("RELEASE ensure_fts");
  } catch (error) {
    sql.exec("ROLLBACK TO ensure_fts; RELEASE ensure_fts");
    throw error;
  }
}

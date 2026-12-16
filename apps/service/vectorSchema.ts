import type { DatabaseSync } from "node:sqlite";

export const vectorTables = ["vector_jobs", "embeddings"] as const;
export function installVectors(sql: DatabaseSync) {
  sql.exec("BEGIN IMMEDIATE");
  try {
    sql.exec(`CREATE TABLE vector_jobs(
      project TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      enabled INTEGER NOT NULL, state TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 0,
      active TEXT, pending TEXT, published INTEGER, digest TEXT, config TEXT,
      total INTEGER DEFAULT 0, done INTEGER DEFAULT 0, cached INTEGER DEFAULT 0, tokens INTEGER DEFAULT 0,
      message TEXT, manifest TEXT
    ) STRICT;
    CREATE TABLE embeddings(
      project TEXT NOT NULL REFERENCES vector_jobs(project) ON DELETE CASCADE,
      generation TEXT NOT NULL, chunk TEXT NOT NULL, chapter TEXT, revision INTEGER NOT NULL,
      start INTEGER, end INTEGER, hash TEXT NOT NULL, version INTEGER NOT NULL, model TEXT NOT NULL,
      digest TEXT NOT NULL, dimension INTEGER NOT NULL, config TEXT NOT NULL, vector BLOB NOT NULL,
      PRIMARY KEY(project,generation,chunk), CHECK(length(vector)=dimension*4)
    ) STRICT;
    CREATE INDEX embedding_cache ON embeddings(project,generation,hash);
    CREATE INDEX embedding_source ON embeddings(project,chapter);
    `);
    // A changed source makes the entire published generation ineligible immediately.
    // Keep unchanged rows as a private, book-scoped cache for the next build.
    for (const table of ["passages", "evidence", "memory_jobs"]) {
      for (const action of ["INSERT", "UPDATE", "DELETE"]) {
        if (table === "memory_jobs" && action === "DELETE") continue;
        const row = action === "DELETE" ? "old" : "new";
        const when =
          table === "memory_jobs" && action === "UPDATE" ? "WHEN old.pending<>new.pending AND new.pending=1" : "";
        sql.exec(`CREATE TRIGGER vector_${table}_${action} AFTER ${action} ON ${table} ${when} BEGIN
          UPDATE vector_jobs SET epoch=epoch+1,
          state=CASE WHEN enabled=1 AND state IN ('ready','building') THEN 'waiting' ELSE state END
          WHERE project=${row}.project;
          ${action === "DELETE" && table === "passages" ? "DELETE FROM embeddings WHERE project=old.project AND chapter=old.chapter;" : ""}
        END;`);
      }
    }
    sql.exec("PRAGMA user_version=3; COMMIT");
  } catch (e) {
    sql.exec("ROLLBACK");
    throw e;
  }
}

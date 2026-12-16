import type { DatabaseSync } from "node:sqlite";
import { splitChapter, chunkVersion, terms } from "../../src/domain/chineseText.ts";
import type { Passage } from "../../src/features/memory/types.ts";
import { ensureFts, supportsFts } from "./memorySchema.ts";

export function indexPending(sql: DatabaseSync, project?: string, limit = 10) {
  const rows = sql
    .prepare(
      `SELECT chapter,owner,payload FROM memory_jobs JOIN chapters ON chapter=chapters.id
    WHERE pending=1 AND (? IS NULL OR project=?) LIMIT ?`,
    )
    .all(project ?? null, project ?? null, limit);
  if (!rows.length) return;
  const add =
    sql.prepare(`INSERT INTO passages(project,chapter,revision,start,end,paragraphs,hash,content,tokens,version)
    VALUES(?,?,?,?,?,?,?,?,?,?)`);
  for (const row of rows) {
    const chapter = JSON.parse(String(row.payload));
    sql.prepare("DELETE FROM passages WHERE chapter=?").run(row.chapter);
    for (const part of splitChapter(chapter.content))
      add.run(
        row.owner,
        row.chapter,
        chapter.revision,
        part.start,
        part.end,
        JSON.stringify(part.ids),
        part.hash,
        part.text,
        terms(part.text, true).join(" "),
        chunkVersion,
      );
    sql.prepare("UPDATE memory_jobs SET pending=0 WHERE chapter=?").run(row.chapter);
  }
}

export function maintain(sql: DatabaseSync, project: string, operation: string) {
  if (operation === "rebuild" || operation === "clear") {
    ensureFts(sql);
    sql.prepare("DELETE FROM passages WHERE project=?").run(project);
    sql.prepare("UPDATE memory_jobs SET pending=? WHERE project=?").run(operation === "clear" ? 2 : 1, project);
    if (operation === "rebuild") indexPending(sql, project, -1);
  }
  return {
    fts: supportsFts(sql),
    chunks: Number(sql.prepare("SELECT COUNT(*) n FROM passages WHERE project=?").get(project)!.n),
    pending: Number(
      sql.prepare("SELECT COUNT(*) n FROM memory_jobs WHERE project=? AND pending<>0").get(project)!.n,
    ),
    jobs: sql.prepare("SELECT chapter,extraction FROM memory_jobs WHERE project=?").all(project) as {
      chapter: string;
      extraction: string;
    }[],
  };
}

export function search(sql: DatabaseSync, project: string, text: string, eligible?: string[]): Passage[] {
  const keys = terms(text).slice(0, 64);
  if (!keys.length || (!eligible?.length && eligible !== undefined)) return [];
  indexPending(sql, project, -1);
  const fts = supportsFts(sql) && !!sql.prepare("SELECT 1 FROM sqlite_master WHERE name='passage_fts'").get();
  const sqlText = `SELECT chapter,revision,start,end,paragraphs,hash,content FROM passages
    ${fts ? "JOIN passage_fts ON passage_fts.rowid=passages.id" : ""}
    WHERE project=? ${eligible ? "AND chapter IN (SELECT value FROM json_each(?))" : ""}
    AND ${
      fts
        ? "passage_fts MATCH ? ORDER BY rank,chapter,start"
        : "EXISTS (SELECT 1 FROM json_each(?) WHERE instr(' '||tokens||' ',' '||value||' ')) ORDER BY chapter,start"
    }`;
  const matches = sql
    .prepare(sqlText)
    .all(
      project,
      ...(eligible ? [JSON.stringify(eligible)] : []),
      fts ? keys.map((k) => '"' + k + '"').join(" OR ") : JSON.stringify(keys),
    );
  const found = new Set<string>();
  return matches
    .map((row) => ({ ...row, paragraphs: JSON.parse(String(row.paragraphs)) }) as Passage)
    .sort((a, b) => Number(b.content.includes(text)) - Number(a.content.includes(text)))
    .filter((p) => {
      const key = p.chapter + "/" + p.hash;
      if (found.has(key)) return false;
      found.add(key);
      return true;
    });
}

import { createHash, randomUUID } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import { z } from "zod";
import type { BookDatabase } from "./sqlite.ts";
import { indexPending } from "./passages.ts";
import { encode, ollama, type Encoder } from "./localEncoder.ts";
import { VectorScoring } from "./vectorScoring.ts";
import { chunkVersion } from "../../src/domain/chineseText.ts";
import {
  factKey,
  passageKey,
  vectorDimension,
  localModel,
  threshold,
  fallback,
  type VectorPort,
  type VectorStatus,
  type VectorAction,
  type Semantic,
} from "../../src/features/memory/vectorTypes.ts";
import { dot } from "../../src/domain/hybridRanking.ts";
import type { RecordVersion, Passage } from "../../src/features/memory/types.ts";

export const encoding = "qwen-local/raw-l2-f32/v1/chunks-" + chunkVersion;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const id = z.string().min(1).max(256);
const batchSize = 12;
type Job = {
  project: string;
  enabled: number;
  settings: number;
  state: VectorStatus["state"];
  epoch: number;
  active: string | null;
  pending: string | null;
  published: number | null;
  digest: string | null;
  config: string | null;
  total: number;
  done: number;
  cached: number;
  tokens: number;
  message: string | null;
  manifest: string | null;
};
type Part = {
  key: string;
  chapter: string;
  revision: number;
  start: number;
  end: number;
  text: string;
  hash: string;
};
type VectorRow = { chunk: string; vector: Uint8Array; hash: string };
function vector(row: VectorRow) {
  if (row.vector.byteLength !== 4 * vectorDimension) throw new Error("向量维度不符，请重建索引");
  const values = new Float32Array(Uint8Array.from(row.vector).buffer);
  const norm = dot(values, values);
  if (!Number.isFinite(norm) || Math.abs(norm - 1) > 1e-4) throw new Error("索引向量校验失败，请重建");
  return values;
}
function fingerprint(parts: Part[]) {
  return sha(JSON.stringify(parts.map((p) => [p.key, p.revision, p.hash, p.chapter, p.start, p.end])));
}
function message(err: unknown) {
  return err instanceof Error && /[\u4e00-\u9fff]/.test(err.message)
    ? err.message
    : "本机向量服务不可用，请检查模型后重试";
}
export class Vectors implements VectorPort {
  private books: BookDatabase;
  private encoder: Encoder;
  private scorer = new VectorScoring();
  private active?: { project: string; abort: AbortController; promise: Promise<void> };
  private queries = new Map<AbortController, string>();
  private stopping = false;
  private timer?: NodeJS.Timeout;
  constructor(books: BookDatabase, encoder: Encoder = ollama) {
    this.books = books;
    this.encoder = encoder;
  }
  private get sql() {
    return this.books.sql;
  }
  private job(project: string) {
    return this.sql.prepare("SELECT * FROM vector_jobs WHERE project=?").get(project) as Job | undefined;
  }
  enabled(project: string) {
    return !!this.job(id.parse(project))?.enabled;
  }
  includesSettings(project: string) {
    return !!this.job(project)?.settings;
  }
  private usable(job?: Job) {
    return (
      !!job?.enabled && !!job.active && job.published === job.epoch && job.config === encoding && !!job.digest
    );
  }
  private facts(project: string) {
    return this.sql
      .prepare(
        `SELECT v.payload FROM evidence e JOIN fact_versions v ON e.fact=v.id AND e.project=v.project
      WHERE e.project=? AND e.stale=0 AND v.revision=(SELECT max(revision) FROM fact_versions WHERE id=e.fact)
      AND v.payload->>'status'='confirmed' ORDER BY e.fact`,
      )
      .all(project)
      .map((r) => JSON.parse(String(r.payload)) as RecordVersion);
  }
  // Author lookup indexes the whole chapter. Writer lookup only scores
  // the approved excerpt or summary, never its unapproved neighbours.
  private parts(project: string) {
    const rows = this.sql
      .prepare(
        "SELECT chapter,revision,start,end,content,version FROM passages WHERE project=? ORDER BY chapter,start",
      )
      .all(project);
    const parts: Part[] = rows.map((row) => {
      const text = String(row.content),
        chapter = String(row.chapter),
        start = Number(row.start);
      if (Number(row.version) !== chunkVersion) throw new Error("分块版本已变化，请先重建全文索引");
      return {
        key: passageKey(chapter, start),
        chapter,
        revision: Number(row.revision),
        start,
        end: Number(row.end),
        text,
        hash: sha(text),
      };
    });
    for (const f of this.facts(project)) {
      const text = f.includeQuote ? f.quote : [f.subject, f.predicate, f.value].join(" · ");
      parts.push({
        key: factKey(f.id),
        chapter: f.sourceId,
        revision: f.revision,
        start: f.start!,
        end: f.end!,
        text,
        hash: sha(text),
      });
    }
    if (this.includesSettings(project)) {
      const rows = this.sql
        .prepare("SELECT chunk,content,start,end,version,ref FROM setting_passages WHERE project=? ORDER BY chunk")
        .all(project);
      for (const row of rows) {
        if (Number(row.version) !== chunkVersion) throw new Error("请先重建设定索引");
        const ref = JSON.parse(String(row.ref)),
          text = String(row.content);
        parts.push({
          key: String(row.chunk),
          text,
          chapter: ref.sourceId,
          revision: ref.revision,
          start: Number(row.start),
          end: Number(row.end),
          hash: sha(text),
        });
      }
    }
    return parts;
  }
  status(project: string): VectorStatus {
    id.parse(project);
    if (!this.sql.prepare("SELECT 1 FROM projects WHERE id=?").get(project)) throw new Error("作品不存在");
    const job = this.job(project);
    const summary = this.sql
      .prepare("SELECT count(*) n, sum(length(content)) chars FROM passages WHERE project=?")
      .get(project)!;
    const waiting = this.sql
      .prepare(
        "SELECT sum(length(c.payload->>'content')) n FROM chapters c JOIN memory_jobs j ON c.id=j.chapter WHERE j.project=? AND j.pending=1",
      )
      .get(project);
    const facts = this.facts(project);
    const settings = this.sql
      .prepare("SELECT count(*) n,sum(length(content)) chars FROM setting_passages WHERE project=?")
      .get(project)!;
    return {
      enabled: !!job?.enabled,
      settingCount: Number(settings.n),
      settingCharacters: Number(settings.chars),
      includeSettings: !!job?.settings,
      state: job?.state ?? "off",
      generation: job?.active ?? undefined,
      digest: job?.digest ?? undefined,
      done: job?.done ?? 0,
      total: job?.total ?? 0,
      cached: job?.cached ?? 0,
      tokens: job?.tokens ?? 0,
      epoch: job?.epoch ?? 0,
      message: job?.message ?? undefined,
      passages: Number(summary.n),
      approved: facts.length,
      characters:
        Number(waiting?.n ?? 0) +
        Number(summary.chars) +
        facts.reduce(
          (n, f) => n + (f.includeQuote ? f.quote.length : f.subject.length + f.predicate.length + f.value.length),
          0,
        ),
      bytes: Number(
        this.sql.prepare("SELECT sum(length(vector)) n FROM embeddings WHERE project=?").get(project)?.n ?? 0,
      ),
    };
  }
  abort(project: string) {
    if (this.active?.project === project) this.active.abort.abort();
    for (const [ctrl, p] of this.queries) if (project === p) ctrl.abort();
  }
  async change(project: string, action: VectorAction) {
    id.parse(project);
    z.enum(["enableSettings", "excludeSettings", "enable", "disable", "cancel", "clear", "rebuild"]).parse(action);
    const result = await this.books.transact(async () => {
      const old = this.job(project);
      if (action === "excludeSettings") {
        if (!old?.settings) throw new Error("本书未启用设定向量");
        this.abort(project);
        this.sql
          .prepare("DELETE FROM embeddings WHERE project=? AND (chunk LIKE 's:%' OR generation IS NOT ?)")
          .run(project, old.active);
        const status = this.status(project);
        const resume = old.enabled && !!(status.characters || status.approved);
        this.sql
          .prepare(
            "UPDATE vector_jobs SET settings=0,enabled=?,epoch=epoch+1,pending=NULL,state=?,message=NULL WHERE project=?",
          )
          .run(Number(resume), resume ? "waiting" : "off", project);
      } else if (action === "enable" || action === "rebuild" || action === "enableSettings") {
        if (action === "rebuild" && !old?.enabled) throw new Error("请先为本书启用本机语义检索");
        if (old?.state === "building" || old?.state === "waiting") throw new Error("索引正在构建");
        indexPending(this.sql, project, -1);
        const status = this.status(project);
        const settings = action === "enableSettings" || (action === "rebuild" && !!old?.settings);
        if (action === "enableSettings" && !status.settingCount) throw new Error("请先在资料库确认正文引用");
        if (!settings && old?.settings)
          this.sql.prepare("DELETE FROM embeddings WHERE project=? AND chunk LIKE 's:%'").run(project);
        if (!status.passages && !status.approved && !(settings && status.settingCount))
          throw new Error("暂无可索引内容，请保存正文或重建全文索引");
        this.sql
          .prepare(
            `INSERT INTO vector_jobs(project,enabled,state,settings) VALUES(?,1,'waiting',?)
          ON CONFLICT(project) DO UPDATE SET enabled=1,state='waiting',message=NULL,
          epoch=epoch+(settings<>excluded.settings),settings=excluded.settings`,
          )
          .run(project, Number(settings));
      } else {
        if (action === "cancel" && (!old || !["building", "waiting"].includes(old.state)))
          throw new Error("没有正在构建的索引");
        this.abort(project);
        if (action === "clear") this.sql.prepare("DELETE FROM vector_jobs WHERE project=?").run(project);
        else if (old) {
          if (old.pending)
            this.sql.prepare("DELETE FROM embeddings WHERE project=? AND generation=?").run(project, old.pending);
          this.sql
            .prepare("UPDATE vector_jobs SET enabled=?,state=?,pending=NULL,message=? WHERE project=?")
            .run(
              action === "disable" ? 0 : old.enabled,
              action === "disable" ? "off" : "cancelled",
              action === "disable" ? null : "已取消，保留可用的上一代索引",
              project,
            );
        }
      }
      return this.status(project);
    });
    if (result.state === "waiting") this.pump();
    return result;
  }
  async resume() {
    await this.books.transact(async () => {
      for (const row of this.sql.prepare("SELECT project FROM vector_jobs").all()) {
        const p = String(row.project),
          job = this.job(p)!;
        this.sql.prepare("DELETE FROM embeddings WHERE project=? AND generation IS NOT ?").run(p, job.active);
        if (job.pending || job.state === "building") {
          this.sql
            .prepare(
              "UPDATE vector_jobs SET state='cancelled',pending=NULL,message='上次构建已中断，可手动重建' WHERE project=?",
            )
            .run(p);
        }
        if (this.usable(job)) {
          try {
            this.verify(p, job.active!, job.digest!, this.parts(p), job.manifest!);
          } catch {
            this.sql
              .prepare(
                "UPDATE vector_jobs SET published=NULL,state='failed',message='索引清单校验失败，请重建' WHERE project=?",
              )
              .run(p);
          }
        }
      }
    });
    const ready = this.sql.prepare("SELECT project FROM vector_jobs WHERE enabled=1 AND state='ready'").all();
    if (ready.length) {
      // Only probe the local catalog for opted-in books. No manuscript leaves
      // the service at startup. Every later encode rechecks the digest.
      const digest = await this.encoder.digest(AbortSignal.timeout(2000)).catch(() => undefined);
      if (digest)
        await this.books.transact(async () => {
          this.sql
            .prepare(
              `UPDATE vector_jobs SET state='failed',message='模型或编码配置已变化，请重建向量'
          WHERE enabled=1 AND state='ready' AND (digest IS NOT ? OR config IS NOT ?)`,
            )
            .run(digest, encoding);
        });
    }
    this.timer = setInterval(() => this.pump(), 1200).unref();
    this.pump();
  }
  private pump() {
    if (this.stopping || this.active) return;
    const row = this.sql
      .prepare("SELECT project FROM vector_jobs WHERE enabled=1 AND state='waiting' ORDER BY rowid LIMIT 1")
      .get();
    if (!row) return;
    const project = String(row.project),
      abort = new AbortController();
    const promise = this.build(project, abort.signal).then(
      () => {
        this.active = undefined;
        if (!this.stopping) this.pump();
      },
      () => {
        // Even recording the failure could not commit. Do not spin on I/O errors.
        this.active = undefined;
        this.stopping = true;
        console.error("向量索引的失败状态无法保存，请检查磁盘并重启本机服务。");
      },
    );
    this.active = { project, abort, promise };
  }
  async idle() {
    this.pump();
    while (this.active) await this.active.promise;
  }
  stop() {
    this.stopping = true;
    clearInterval(this.timer);
    this.active?.abort.abort();
    for (const ctrl of this.queries.keys()) ctrl.abort();
  }
  async close() {
    this.stop();
    await this.idle();
    await this.scorer.close();
  }
  private verify(project: string, generation: string, digest: string, parts: Part[], manifest: string) {
    if (!parts.length || fingerprint(parts) !== manifest) throw new Error("来源清单已变化");
    const rows = this.sql
      .prepare(
        `SELECT chunk,hash,revision,chapter,start,end,vector FROM embeddings
      WHERE project=? AND generation=? AND digest=? AND config=? AND dimension=? AND version=? AND model=?`,
      )
      .all(project, generation, digest, encoding, vectorDimension, chunkVersion, localModel);
    if (rows.length !== parts.length) throw new Error("索引未完整构建");
    const lookup = new Map(rows.map((r) => [r.chunk, r]));
    for (const p of parts) {
      const r = lookup.get(p.key);
      if (
        !r ||
        r.revision !== p.revision ||
        r.hash !== p.hash ||
        r.chapter !== p.chapter ||
        r.start !== p.start ||
        r.end !== p.end
      )
        throw new Error("来源修订与向量不匹配");
      vector(r as VectorRow);
    }
  }
  private async build(project: string, signal: AbortSignal) {
    const generation = randomUUID();
    try {
      const work = await this.books.transact(async () => {
        const old = this.job(project);
        if (!old?.enabled || old.state !== "waiting") return;
        indexPending(this.sql, project, -1);
        this.sql
          .prepare("DELETE FROM embeddings WHERE project=? AND generation IS NOT ?")
          .run(project, old.active);
        const parts = this.parts(project);
        this.sql
          .prepare(
            "UPDATE vector_jobs SET state='building',pending=?,total=?,done=0,cached=0,tokens=0 WHERE project=?",
          )
          .run(generation, parts.length, project);
        return { job: this.job(project)!, parts };
      });
      if (!work) return;
      const { job, parts } = work;
      if (!parts.length) throw new Error("没有可索引内容");
      const manifest = fingerprint(parts);
      const fresh = () => {
        signal.throwIfAborted();
        const latest = this.job(project);
        if (!latest?.enabled || latest.epoch !== job.epoch || latest.pending !== generation)
          throw new Error("来源变化，停止本次构建");
      };
      fresh();
      const digest = await this.encoder.digest(signal);
      const cache = this.sql
        .prepare(`SELECT chunk,hash,vector FROM embeddings WHERE project=? AND generation IN (?,?)
        AND hash=? AND digest=? AND config=? AND dimension=? AND version=? AND model=? LIMIT 1`);
      const put = this.sql.prepare("INSERT INTO embeddings VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
      let cached = 0,
        tokens = 0;
      for (let i = 0; i < parts.length; i += batchSize) {
        fresh();
        const batch = parts.slice(i, i + batchSize);
        const values = new Map<string, Float32Array>(),
          missing = new Map<string, string>();
        for (const part of batch) {
          if (missing.has(part.hash) || values.has(part.hash)) continue;
          const row = cache.get(
            project,
            job.active,
            generation,
            part.hash,
            digest,
            encoding,
            vectorDimension,
            chunkVersion,
            localModel,
          );
          if (row) {
            try {
              values.set(part.hash, vector(row as VectorRow));
              continue;
            } catch {
              /* Replace invalid cache rows. */
            }
          }
          missing.set(part.hash, part.text);
        }
        if (missing.size) {
          const result = await encode(this.encoder, [...missing.values()], digest, signal);
          tokens += result.tokens;
          [...missing.keys()].forEach((key, n) => values.set(key, result.vectors[n]));
        }
        cached += batch.length - missing.size;
        await this.books.transact(async () => {
          fresh();
          for (const p of batch) {
            const v = values.get(p.hash)!;
            put.run(
              project,
              generation,
              p.key,
              p.chapter,
              p.revision,
              p.start,
              p.end,
              p.hash,
              chunkVersion,
              localModel,
              digest,
              vectorDimension,
              encoding,
              Buffer.from(v.buffer, v.byteOffset, v.byteLength),
            );
          }
          this.sql
            .prepare("UPDATE vector_jobs SET done=?,cached=?,tokens=? WHERE project=?")
            .run(i + batch.length, cached, tokens, project);
        });
        await nextTurn();
      }
      fresh();
      if ((await this.encoder.digest(signal)) !== digest) throw new Error("模型版本变化，请重建索引");
      await this.books.transact(async () => {
        fresh();
        this.verify(project, generation, digest, this.parts(project), manifest);
        this.sql
          .prepare(
            `UPDATE vector_jobs SET state='ready',active=?,published=epoch,digest=?,config=?,manifest=?,
          pending=NULL,message=NULL WHERE project=?`,
          )
          .run(generation, digest, encoding, manifest, project);
        this.sql.prepare("DELETE FROM embeddings WHERE project=? AND generation<>?").run(project, generation);
      });
    } catch (err) {
      await this.books.transact(async () => {
        this.sql.prepare("DELETE FROM embeddings WHERE project=? AND generation=?").run(project, generation);
        this.sql
          .prepare(
            `UPDATE vector_jobs SET pending=NULL,state=CASE WHEN state='waiting' AND pending IS NOT NULL
          THEN 'waiting' ELSE 'failed' END,message=? WHERE project=? AND (pending=? OR (pending IS NULL AND state='waiting' AND ?=0))`,
          )
          .run(message(err), project, generation, Number(signal.aborted));
      });
    }
  }
  current(project: string, result: Pick<Semantic, "generation" | "epoch" | "digest">) {
    const job = this.job(project);
    return (
      this.usable(job) &&
      job?.active === result.generation &&
      job?.epoch === result.epoch &&
      job?.digest === result.digest
    );
  }
  passages(project: string, keys: string[]) {
    return this.sql
      .prepare(
        `SELECT chapter,revision,start,end,paragraphs,hash,content FROM passages
      WHERE project=? AND 'p:'||chapter||':'||start IN (SELECT value FROM json_each(?))`,
      )
      .all(project, JSON.stringify(keys))
      .map((row) => ({ ...row, paragraphs: JSON.parse(String(row.paragraphs)) }) as Passage);
  }
  async query(project: string, text: string, allowed?: string[]): Promise<Semantic> {
    const start = performance.now(),
      elapsed = () => Math.round(performance.now() - start);
    const job = this.job(id.parse(project));
    if (!job?.enabled || this.stopping) return fallback("未启用本机语义检索");
    if (!this.usable(job)) return fallback(job.message ?? "索引尚未就绪或来源已变化");
    if (!text.trim() || allowed?.length === 0) return fallback("暂无可检索的线索或可见证据");
    if (text.length > 4000 || this.queries.size >= 2) return fallback("查询过长或本机模型繁忙");
    const ctrl = new AbortController();
    this.queries.set(ctrl, project);
    try {
      const result: Semantic = {
        mode: "hybrid",
        generation: job.active!,
        epoch: job.epoch,
        digest: job.digest!,
        elapsedMs: 0,
        hits: [],
      };
      const { vectors, tokens } = await encode(this.encoder, [text], job.digest!, ctrl.signal);
      const valid = () => !ctrl.signal.aborted && this.current(project, result);
      if (!valid()) return fallback("索引或授权已变化", elapsed());
      // An approved short quote can locate its containing passage even when
      // unrelated paragraphs dilute the whole passage's semantic score.
      const links = new Map<string, string>();
      if (!allowed) {
        const locate = this.sql.prepare(`SELECT start FROM passages WHERE project=? AND chapter=?
          AND start<=? AND end>? ORDER BY start DESC LIMIT 1`);
        for (const f of this.facts(project)) {
          if (!f.includeQuote || f.sourceType !== "chapter") continue;
          const span = locate.get(project, f.sourceId, f.start!, f.start!);
          if (span) links.set(factKey(f.id), passageKey(f.sourceId, Number(span.start)));
        }
      }
      const rows = this.sql
        .prepare(
          `SELECT chunk,vector FROM embeddings WHERE project=? AND generation=? AND model=?
        AND digest=? AND config=? AND dimension=? AND version=? AND ` +
            (allowed
              ? "chunk IN (SELECT value FROM json_each(?))"
              : "(chunk LIKE 'p:%' OR chunk IN (SELECT value FROM json_each(?)))"),
        )
        .all(
          project,
          job.active,
          localModel,
          job.digest,
          encoding,
          vectorDimension,
          chunkVersion,
          JSON.stringify(allowed ?? [...links.keys()]),
        );
      const block = new Float32Array(rows.length * vectorDimension);
      rows.forEach((row, i) => block.set(vector(row as VectorRow), i * vectorDimension));
      const scores = await this.scorer.score(vectors[0], block);
      if (!valid()) return fallback("索引或授权已变化", elapsed());
      const best = new Map<string, number>();
      rows.forEach((row, i) => {
        const key = String(row.chunk),
          id = links.get(key) ?? key;
        if (scores[i] >= threshold && scores[i] > (best.get(id) ?? -1)) best.set(id, scores[i]);
      });
      const ordered = [...best]
        .map(([id, similarity]) => ({ id, similarity }))
        .sort((a, b) => b.similarity - a.similarity || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      result.hits = [
        ...ordered.filter((h) => !h.id.startsWith("s:")).slice(0, 20),
        ...ordered.filter((h) => h.id.startsWith("s:")).slice(0, 20),
      ];
      return { ...result, tokens, elapsedMs: elapsed() };
    } catch (err) {
      return fallback(message(err), elapsed());
    } finally {
      this.queries.delete(ctrl);
    }
  }
}

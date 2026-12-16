import {studioOps} from "../../src/features/studio/operations.ts";
import {WebSearch} from "./webSearch.ts";
import {Assistant} from "./assistant.ts";
import {Vectors} from "./vectors.ts";
import type {Encoder} from "./localEncoder.ts";
import { indexPending } from "./passages.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { commands } from "../../src/features/storage/commands.ts";
import { installEngine, type Engine } from "../../src/features/storage/engine.ts";
import { commandSchema, consume, type Checkpoint, type Frame, type Kind, type ProfileId } from "../../src/shared/gateway.ts";
import { GatewayError } from "../../src/features/ai/gateway.ts";
import { markError, persist, recoverable, UncertainRun, type Frozen, type Running } from "../../src/features/production/gatewayRun.ts";
import { taskState } from "../../src/domain/writingRules.ts";
import type { PostAdoptionTask } from "../../src/features/production/productionTypes.ts";
import { Fault, type Providers } from "./providers.ts";
import type { Runs, Journal } from "./runs.ts";
import { BookDatabase, db } from "./sqlite.ts";

const services = new AsyncLocalStorage<Workspace>();
installEngine(() => {
  const service = services.getStore();
  if (!service) throw new Error("书库尚未连接");
  return service;
});

import { planExtensions } from "../../src/domain/chapterWriting.ts";

const external = new Set(["changeVectors", "lookupMemory", "buildLocalContextPack", "extractMemory", "completePlanning", "prepareChapter", "prepareChapterReview", "prepareRefinement", "completedCandidate", "generateRetrievalPlan", "summarizeChapterMemory",
  "generateVolumeSummary", "saveVolumeSummary", "continueVolumePlanningConversation", "generateVolumePlanningDraft",
  "runChapterMemoryTask"]);
const ownCommit = new Set(["saveDraft", "saveCandidateEdit", "adoptChapterCandidate"]);
const body = z.strictObject({ requestId: z.uuid().optional(), args: z.array(z.unknown()).max(12) });
const id = z.string().min(1).max(256);
const revision = z.int().nonnegative();
const saveInput = z.looseObject({
  pendingPlan: planExtensions.optional(),
  projectId: id, targetId: id, volumeId: id.optional(), expectedRevision: revision,
  title: z.string(), content: z.string(), userIdea: z.string(), contextPackText: z.string(),
  removedSectionIds: z.array(z.string()), draftRevision: revision.optional(), planRevision: revision.optional(),
});
const stamp = z.object({ sessionId: id, sequence: revision, revision });
const draft = z.looseObject({
  pendingPlan: planExtensions.optional(),
  chapterContent: z.string(), chapterTitle: z.string(), userIdea: z.string(), timestamp: z.number(),
  baseRevision: revision.optional(), targetChapterId: id.optional(), chapterId: id.optional(), volumeId: id.optional(),
});
function validate(name: keyof typeof commands, args: unknown[]) {
  switch (name) {
    case "createProject": z.string().trim().min(1).parse(args[0]); break;
    case "saveChapter": saveInput.parse(args[0]); break;
    case "saveDraft": z.tuple([id, draft, stamp]).parse(args); break;
    case "saveCandidateEdit": z.tuple([id, id, z.string(), stamp]).parse(args); break;
    case "adoptChapterCandidate": id.parse(args[0]); id.parse(args[1]); break;
    case "restoreVersion": id.parse(args[0]); id.parse(args[1]); id.parse(args[2]); revision.parse(args[3]); break;
    case "importPackage": validatePackage(args[0]); break;
  }
}
const book = z.looseObject({
  version: z.int().min(1).max(5),
  project: z.looseObject({ id: z.string().min(1), title: z.string().min(1) }),
  chapterPlans: z.array(planExtensions.extend({ id, chapterId: id })).optional(),
  chapters: z.array(z.looseObject({ id: z.string().min(1), content: z.string(), title: z.string() })).optional(),
  documents: z.array(z.looseObject({ id: z.string().min(1), content: z.string() })).optional(),
});
function validatePackage(data: unknown) {
  const parsed = book.safeParse(data);
  if (!parsed.success) throw new Error("项目包字段无效 " + parsed.error.issues[0].path.join("."));
  const { project } = parsed.data;
  for (const [key, rows] of Object.entries(parsed.data)) {
    if (!Array.isArray(rows)) continue;
    const ids = new Set();
    rows.forEach((row, i) => {
      if (!row || typeof row.id !== "string" || !row.id || ids.has(row.id) ||
        (row.projectId !== undefined && row.projectId !== project.id))
        throw new Error(`项目包 ${key}[${i}] 标识重复、缺失或归属不符。`);
      ids.add(row.id);
    });
  }
}

export class Workspace implements Engine, Journal {
  assistant = new Assistant(this);
  search: WebSearch;
  vectors: Vectors;
  books: BookDatabase;
  providers: Providers;
  runs: Runs;
  private jobs = new Map<string, Promise<unknown>>();
  private writes = new Map<string, Promise<unknown>>();
  private closing = false;
  private instance = randomUUID();
  private lastProgress = new Map<string, number>();
  private failed = new Set<string>();
  private indexing?: NodeJS.Timeout;
  private timer?: NodeJS.Timeout;

  constructor(directory: string, providers: Providers, runs: Runs, encoder?:Encoder, search = new WebSearch(directory)) {
    this.search = search;
    this.books = new BookDatabase(directory);
    this.vectors=new Vectors(this.books,encoder);
    this.providers = providers;
    this.runs = runs;
    runs.journal = this;
  }
  run<T>(callback: () => T) { return services.run(this, () => this.books.run(callback)); }
  profile(kind: Kind) { return this.providers.resolve(kind); }

  // This durable receipt precedes any external I/O. Requests with unknown delivery
  // can be inspected after restart, but the token can never issue a second request.
  begin(token: string, digest: string, execution: string, state: Checkpoint, recordId?: string) {
    if (this.closing) throw new Fault(503, "busy");
    const result = this.books.sql.prepare("INSERT OR IGNORE INTO executions VALUES(?,?,?,?,?)")
      .run(token, digest, execution, recordId ?? null, JSON.stringify(state));
    if (!result.changes) throw new Fault(409, "conflict");
  }
  frame(execution: string, state: Checkpoint, event: Frame, recordId?: string) {
    if (this.closing || !recordId) return;
    try {
      this.books.sql.prepare("INSERT INTO runEvents VALUES(?,?,?)").run(execution, event.seq, JSON.stringify(event));
      if (event.type !== "end" && Date.now() - (this.lastProgress.get(recordId) ?? 0) < 300) return;
      const saved = structuredClone(state);
      this.books.sql.prepare("UPDATE executions SET checkpoint=? WHERE execution=?").run(JSON.stringify(saved), execution);
      if (event.type === "end") this.lastProgress.delete(recordId);
      else this.lastProgress.set(recordId, Date.now());
      const write = this.run(async () => {
        const run = await db.productionRuns.get(recordId);
        if (run && recoverable(run)) await persist(run, saved);
      });
      this.writes.set(recordId, write);
      void write.catch(() => this.failed.add(recordId)).finally(() => {
        if (this.writes.get(recordId) === write) this.writes.delete(recordId);
      });
    } catch { this.failed.add(recordId); }
  }
  archived(project: string, id: string, attempt?: string) {
    if (!attempt) return;
    const execution = [project, id, attempt].join(":");
    const stored = this.books.sql.prepare("SELECT checkpoint FROM executions WHERE execution=? AND recordId IS NOT NULL").get(execution);
    if (!stored) return;
    let checkpoint = JSON.parse(String(stored.checkpoint)) as Checkpoint;
    for (const row of this.books.sql.prepare("SELECT frame FROM runEvents WHERE execution=? AND seq>? ORDER BY seq").all(execution, checkpoint.seq))
      checkpoint = consume(checkpoint, JSON.parse(String(row.frame)));
    return checkpoint;
  }
  async start({ run, command }: Frozen, assistantPreset?: ProfileId) {
    if (!command) return;
    try { await this.runs.create(run.projectId, commandSchema.parse(command), run.id, assistantPreset); }
    catch (error) {
      const failure = error instanceof Fault ? new GatewayError(error.code, error.status) : new GatewayError("upstream");
      await markError(run, failure, !(error instanceof Fault));
      throw failure;
    }
  }
  async wait(run: Running) {
    if (run.status === "running") {
      const execution = this.runs.get(run.projectId, run.logicalRunId, run.attemptId);
      if (execution.state.status === "running") await new Promise<void>(resolve => {
        const done = (frame: Frame) => {
          if (frame.type !== "end") return;
          execution.listeners.delete(done);
          resolve();
        };
        execution.listeners.add(done);
      });
    }
    await this.writes.get(run.id)?.catch(() => {});
    const latest = await db.productionRuns.get(run.id);
    if (!latest || recoverable(latest) || this.failed.has(run.id)) throw new UncertainRun();
    if (latest.status === "cancelled") throw new DOMException("已停止", "AbortError");
    if (latest.status !== "succeeded") throw new GatewayError(latest.errorCode ?? "upstream", undefined, latest.retryAfter);
    return latest as Running;
  }

  private job(task: PostAdoptionTask, automatic: boolean, verified?: { attemptId?: string }) {
    const existing = this.jobs.get(task.id);
    if (existing) return existing;
    const profile = this.profile("chapter_summary");
    if (!profile) throw new GatewayError("provider");
    const promise = this.run(() => commands.runChapterMemoryTask(profile, task.projectId, task.id, verified, automatic))
      .finally(() => this.jobs.delete(task.id));
    this.jobs.set(task.id, promise);
    return promise;
  }
  private async drain() {
    if (this.closing || !this.profile("chapter_summary")) return;
    const rows = await db.postAdoptionTasks.where("status").anyOf(["pending", "running"]).toArray();
    for (const task of rows) {
      if (this.jobs.size >= 2 || this.closing) return;
      if (task.automatic && taskState(task) === "pending")
        void this.job(task, true).catch(() => {});
    }
  }
  async resume() {
    await this.run(async () => {
      this.assistant.resume();
      await this.vectors.resume();
      const pending = await db.productionRuns.where("status").equals("running").toArray();
      for (const run of pending) {
        if (!recoverable(run)) continue;
        const saved = this.archived(run.projectId, run.logicalRunId, run.attemptId);
        if (saved) await persist(run, saved);
        if (!saved || saved.status === "running") await markError(run, new UncertainRun(), true);
      }
      this.books.sql.exec("UPDATE memory_jobs SET extraction='failed' WHERE extraction='running'");
      this.indexing = setInterval(() => {
        if (!this.closing && this.books.sql.prepare("SELECT 1 FROM memory_jobs WHERE pending=1 LIMIT 1").get())
          void this.books.transact(async () => indexPending(this.books.sql)).catch(() => {});
      }, 750).unref();
      await this.drain();
      this.timer = setInterval(() => { void this.drain().catch(() => {}); }, 5000).unref();
    });
  }
  stop() { this.search.close(); this.vectors.stop(); this.closing = true; clearInterval(this.timer); clearInterval(this.indexing); }
  async close() {
    await this.assistant.close();
    await Promise.allSettled([...this.jobs.values(), ...this.writes.values()]);
    await this.vectors.close();
    await this.books.close();
  }
  async dispatch(name: keyof typeof commands, args: unknown[], requestId?: string) {
    validate(name, args);
    if (requestId && name === "saveChapter") {
      const digest = createHash("sha256").update(JSON.stringify(args)).digest("hex");
      return this.books.transact(async () => {
        const prior = this.books.sql.prepare("SELECT * FROM saveReceipts WHERE id=?").get(requestId);
        if (prior) {
          const chapter = await db.chapters.get(String(prior.chapterId));
          if (prior.digest !== digest || chapter?.revision !== prior.revision) throw new Error("提交与当前版本冲突。");
          return chapter;
        }
        const chapter = await commands.saveChapter(args[0] as Parameters<typeof commands.saveChapter>[0]);
        this.books.sql.prepare("INSERT INTO saveReceipts VALUES(?,?,?,?)").run(requestId, digest, chapter.id, chapter.revision);
        return chapter;
      });
    }
    if (name === "runChapterMemoryTask") {
      const task = await db.postAdoptionTasks.get(String(args[2]));
      if (!task || task.projectId !== args[1]) throw new Error("章后任务不存在");
      return this.job(task, false, args[3] as { attemptId?: string } | undefined);
    }
    const action = () => (commands[name] as (...args: unknown[]) => Promise<unknown>)(...args);
    if (external.has(name) || ownCommit.has(name)) {
      const result = await action();
      if (name === "adoptChapterCandidate") void this.drain().catch(() => {});
      return result;
    }
    const read = name !== "getVolumePlanningSession" && /^(get|list|read|check|count|preflight|load|running|pack|projectPackage|manuscript)/.test(name);
    const result=await this.books.transact(action,!read);
    if(name==="deleteProject")this.vectors.abort(String(args[0]));
    return result;
  }
  register(app: FastifyInstance) {
    app.post("/v1/workspace/studio/:action",{bodyLimit:64*1024*1024},async(req,reply)=>{
      const {action} = req.params as {action:keyof typeof studioOps};
      if(!Object.hasOwn(studioOps,action))throw new Fault(404,"endpoint_missing");
      const {args}=body.parse(req.body);
      const invoke=async()=> (studioOps[action] as (...args:unknown[])=>Promise<unknown>)(...args.map(v=>v===null?undefined:v));
      try{
        const value=await this.run(()=>action==="startJob"?invoke():this.books.transact(invoke,!action.startsWith("get")));
        return {value};
      }catch(error){
        if(error instanceof Fault)throw error;
        const message=error instanceof z.ZodError?"请检查输入字段 "+error.issues[0].path.join("."):
          error instanceof Error&&!(error instanceof TypeError)&&!("code" in error)?error.message:"操作失败，请检查本机服务和输入。";
        return reply.code(422).send({code:"workspace",message});
      }
    });
    app.post("/v1/workspace/assistant", async (req, reply) => {
      try {return await this.assistant.execute(req.body);}
      catch(error){
        if(error instanceof Fault||error instanceof z.ZodError)throw error;
        const message=error instanceof Error&&!("code" in error)&&!(error instanceof TypeError)?error.message:"会话操作失败，请刷新后核对。";
        return reply.code(422).send({code:"workspace",message});
      }
    });
    app.get("/v1/workspace/version", async () => ({
      version: this.instance + "-" + this.books.sql.prepare("SELECT total_changes() AS n").get()!.n,
    }));
    app.post("/v1/workspace/:name", { bodyLimit: 64 * 1024 * 1024 }, async (req, reply) => {
      const { name } = req.params as { name: keyof typeof commands };
      if (!Object.hasOwn(commands, name)) throw new Fault(404, "endpoint_missing");
      const parsed = body.parse(req.body);
      const args = parsed.args.map(item => item === null ? undefined : item);
      try {
        const value = await this.run(() => this.dispatch(name, args, parsed.requestId));
        return { value };
      } catch (error) {
        if (error instanceof Fault || error instanceof z.ZodError) throw error;
        if (error instanceof GatewayError) throw new Fault(error.status || 422, error.code);
        const safe = error instanceof Error && !(error instanceof TypeError || error instanceof z.ZodError) &&
          !("code" in error && String(error.code).startsWith("ERR_"));
        const message = safe ? error.message : "书库操作失败，请检查磁盘空间和输入内容。";
        const conflict = /更新|变化|过期|冲突|其他页面|已处理|已修改/.test(message);
        const input = args[0] as { targetId?: string } | undefined;
        const current = conflict && name === "saveChapter" && typeof input?.targetId === "string"
          ? await this.run(() => db.chapters.get(input.targetId!)) : undefined;
        return reply.code(conflict ? 409 : safe ? 422 : 500).send({ code: "workspace", message,
          name: safe ? error.name : "Error", current });
      }
    });
  }
}

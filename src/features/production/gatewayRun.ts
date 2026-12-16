import { parseRefinement } from "./refinement.ts";
import { readReview } from "./reviewEvidence.ts";
import { getEngine } from "../storage/engine.ts";
import { z } from "zod";
import { checkpointSchema, consume, errorText, identifier, meterSchema,
  type Checkpoint, type Command, type Frame, type Kind } from "../../shared/gateway.ts";
import { hashText } from "../../lib/contentHash.ts";
import { generateId } from "../../lib/id.ts";
import { db } from "#workbench-db";
import { AIError, assertMessagesFitContextWindow } from "../ai/aiClient.ts";
import type { AIProviderConfig, ChatMessage } from "../ai/aiTypes.ts";
import { activeProfile } from "../ai/aiStore.ts";
import { api, GatewayError, readEvents } from "../ai/gateway.ts";
import type { ChapterCandidate, ContextSnapshot, ProductionRun, RunArtifact, SourceRevisionRef } from "./productionTypes.ts";
import { assertSourcesCurrent } from "./sourceValidation.ts";

type Spec = {
  studio?: ContextSnapshot["studio"];
  refinement?:ContextSnapshot["refinement"];
  review?: ContextSnapshot["review"];
  memory?: ContextSnapshot["memory"];
  config: AIProviderConfig; projectId: string; targetId: string; kind: Kind; messages: ChatMessage[];
  sources?: Array<Omit<SourceRevisionRef, "title"> & { title?: string }>;
  seed?: ProductionRun["seed"]; manualContextText?: string; removedSectionIds?: string[];
  logicalRunId?: string; attemptId?: string;
};
export type Running = ProductionRun & { logicalRunId: string; attemptId: string };
export type Frozen = { run: Running; command?: Command };
type Options = { signal?: AbortSignal; onChunk?: (chunk: string) => void };

export class UncertainRun extends AIError {
  constructor() { super("结果待核对。请到生成记录恢复输出，确认前请勿重发。"); }
}
export function recoverable(run: ProductionRun): run is Running {
  return !!run.attemptId && !!run.logicalRunId && (run.status === "running" || run.status === "verify");
}

export const freezeTables = [db.contextSnapshots, db.productionRuns, db.runArtifacts, db.chapters,
  db.volumes, db.documents, db.storyFacts, db.chapterPlans];

// 在调用方的写事务中冻结，跨窗口同时提交相同指令时只有首个窗口负责 POST。
export async function freezeRun(spec: Spec): Promise<Frozen> {
  const { projectId, targetId, kind, messages, seed, manualContextText, removedSectionIds } = spec;
  const profile = spec.config.overrides?.[kind] ?? spec.config;
  const estimatedInputTokens = assertMessagesFitContextWindow(profile, messages);
  const budget = spec.memory?.budget;
  if (budget && estimatedInputTokens + profile.maxTokens + budget.safety > Math.min(profile.contextWindow,budget.window))
    throw new AIError("最终消息与输出预留已占用安全余量，请缩短输入或按当前模型重新预览。");
  const sources = (spec.sources ?? []).map(s => ({ ...s, title: s.title ?? "" }));
  await assertSourcesCurrent(projectId, sources);
  const previous = (await db.productionRuns.where("targetId").equals(targetId)
    .filter(r => r.projectId === projectId && r.kind === kind && r.providerId === profile.id &&
      r.providerVersion === profile.version && (!spec.logicalRunId || spec.logicalRunId === r.logicalRunId))
    .sortBy("createdAt")).reverse();
  let logicalRunId = spec.logicalRunId;
  for (const prior of previous) {
    if (!prior.logicalRunId || prior.seed?.baseRevision !== seed?.baseRevision) continue;
    const snapshot = await db.contextSnapshots.get(prior.contextSnapshotId);
    if (JSON.stringify(snapshot?.messages) !== JSON.stringify(messages) ||
      JSON.stringify(snapshot?.sources) !== JSON.stringify(sources)) continue;
    if (recoverable(prior) && !spec.attemptId) {
      if (prior.status === "verify") throw new UncertainRun();
      return { run: prior };
    }
    if (prior.status !== "succeeded") logicalRunId ??= prior.logicalRunId;
    break;
  }
  const now = new Date().toISOString();
  const id = generateId();
  const snapshot: ContextSnapshot = { studio:spec.studio, refinement:spec.refinement, review:spec.review, memory: spec.memory, id: generateId(), version: 1, projectId, targetId, messages,
    contextPackId: seed?.contextPackId, manualContextText, removedSectionIds, sources, estimatedInputTokens, createdAt: now };
  const run: Running = {
    id, version: 1, projectId, targetId, kind, logicalRunId: logicalRunId ?? generateId(),
    attemptId: spec.attemptId ?? generateId(), seq: 0, seed,
    operation: kind === "chapter_generation" ? "chapter_generate" : kind,
    skillId: kind === "chapter_generation" ? "chapter.generate" : kind, skillVersion: "2.0.0",
    status: "running", model: profile.model, providerName: profile.name, providerId: profile.id, providerVersion: profile.version,
    maxTokens: profile.maxTokens, contextSnapshotId: snapshot.id, artifactId: generateId(),
    startedAt: now, createdAt: now, updatedAt: now,
  };
  await db.contextSnapshots.add(snapshot);
  await db.runArtifacts.add({ id: run.artifactId, version: 1, projectId, runId: id, kind: "stream_output",
    content: "", isPartial: true, createdAt: now, updatedAt: now });
  await db.productionRuns.add(run);
  return { run, command: { runId: run.logicalRunId, attemptId: run.attemptId, idempotencyKey: run.attemptId,
    targetId, kind, providerId: profile.id, providerVersion: profile.version, messages, maxTokens: profile.maxTokens } };
}

function chapterText(raw: string) {
  return raw.replace(/^(好的[，,]?\s*(以下是|本章)[\s\S]*?[。！\n])/, "").replace(/^(以下是[^\n]*\n)/, "").replace(/^[\r\n]+/, "").trimEnd();
}

export async function persist(run: Running, data: Frame[] | Checkpoint) {
  return db.transaction("rw", [db.productionRuns, db.runArtifacts, db.candidates, db.contextSnapshots], async () => {
    const current = await db.productionRuns.get(run.id);
    const artifact = await db.runArtifacts.get(run.artifactId);
    if (!current || !artifact || current.attemptId !== run.attemptId) throw new Error("运行已移除");
    if (!recoverable(current)) return { done: true, text: artifact.content, seq: current.seq ?? 0 };
    const initial: Checkpoint = { runId: run.logicalRunId, attemptId: run.attemptId, seq: current.seq ?? 0,
      text: artifact.content, status: "running", meter: current.meter };
    const next = Array.isArray(data) ? data.reduce(consume, initial) : data;
    if (next.runId !== initial.runId || next.attemptId !== initial.attemptId ||
        next.seq < initial.seq || !next.text.startsWith(initial.text)) throw new Error("检查点不匹配");
    const now = new Date().toISOString();
    const done = next.status !== "running";
    let candidate: ChapterCandidate | undefined;
    if (next.status === "succeeded" && current.seed && current.kind === "chapter_generation") {
      const content = chapterText(next.text);
      if (content) {
        candidate = { ...current.seed, id: generateId(), projectId: current.projectId, targetId: current.targetId,
          version: 1, runId: current.id, contextSnapshotId: current.contextSnapshotId, status: "pending",
          content, candidateContentHash: hashText(content), createdAt: now, updatedAt: now };
        await db.candidates.add(candidate);
      } else { next.status = "failed"; next.code = "invalid_response"; }
    }
    // Persist the verified anchors with the terminal checkpoint. A malformed
    // review must not turn a completed upstream request into a retry.
    let chapterReview: RunArtifact["chapterReview"];
    if (next.status === "succeeded" && current.kind === "chapter_review") {
      const basis = (await db.contextSnapshots.get(current.contextSnapshotId))?.review;
      if (basis) {
        try { chapterReview = { result: readReview(basis,next.text) }; }
        catch (e) { chapterReview = { error:e instanceof Error ? e.message : "审稿解析失败。" }; }
      }
    }
    let refinement:RunArtifact["refinement"];
    if(next.status==="succeeded" && (current.kind==="chapter_refine"||current.kind==="chapter_review")){
      const snapshot=await db.contextSnapshots.get(current.contextSnapshotId);
      if(snapshot?.refinement) {
        refinement=parseRefinement(snapshot.refinement,next.text,snapshot.messages);
        const redo=snapshot.refinement.points[0]?.redo;
        if(redo && refinement.suggestions?.[0]?.text.trim()){
          const prior=await db.productionRuns.get(redo.runId);
          const choice=prior?.decisions?.[redo.id];
          if(prior?.kind==="chapter_refine"&&prior.projectId===current.projectId&&prior.targetId===current.targetId&&
             !choice?.applied && (choice?.revision??0)===redo.revision){
            await db.productionRuns.update(prior.id,{decisions:{...prior.decisions,[redo.id]:{
              ...choice,revision:redo.revision+1,rejected:true,selected:false
            }}});
          }
        }
      }
    }
    await db.runArtifacts.update(artifact.id, { refinement, chapterReview, content: next.text, isPartial: next.status !== "succeeded", updatedAt: now });
    await db.productionRuns.update(current.id, { seq: next.seq, status: next.status,
      meter: next.meter, candidateId: candidate?.id, updatedAt: now, retryAfter: next.retryAfter,
      errorCode: next.code, errorMessage: next.code ? errorText[next.code] : undefined,
      finishedAt: done ? now : undefined, finishReason: next.code ?? (done ? "stop" : undefined) });
    return { done, text: next.text, seq: next.seq };
  });
}

function path(run: Running) {
  return "/v1/projects/" + identifier.parse(run.projectId) + "/runs/" + identifier.parse(run.logicalRunId);
}

export async function markError(run: Running, error: unknown, uncertain: boolean) {
  const code = error instanceof GatewayError ? error.code : "offline";
  const now = new Date().toISOString();
  await db.transaction("rw", db.productionRuns, async () => {
    const current = await db.productionRuns.get(run.id);
    if (!current || !recoverable(current) || current.attemptId !== run.attemptId) return;
    await db.productionRuns.update(run.id, { status: uncertain ? "verify" : "failed",
      errorCode: code, errorMessage: error instanceof UncertainRun ? error.message : errorText[code], updatedAt: now, finishedAt: uncertain ? undefined : now });
  });
}

export async function cancelRun(run: Running) {
  const checkpoint = checkpointSchema.parse(await api(path(run) + "/cancel", "POST", { attemptId: run.attemptId }));
  await persist(run, checkpoint);
}

export async function finishVerified(run: Running) {
  await db.transaction("rw", db.productionRuns, async () => {
    const current = await db.productionRuns.get(run.id);
    if (current?.status !== "verify" || current.attemptId !== run.attemptId) return;
    const now = new Date().toISOString();
    await db.productionRuns.update(run.id, { status: "interrupted", errorMessage: "已人工核对并结束，保留原输出。",
      finishedAt: now, updatedAt: now });
  });
}

async function follow(run: Running, startWithCheckpoint: boolean, options: Options = {}) {
  let cursor = run.seq ?? 0;
  let shown = 0;
  const accept = async (data: Frame[] | Checkpoint) => {
    const saved = await persist(run, data);
    cursor = saved.seq;
    if (saved.text.length > shown) options.onChunk?.(saved.text.slice(shown));
    shown = saved.text.length;
    return saved.done;
  };
  const query = "?attemptId=" + run.attemptId;
  let checkpoint = startWithCheckpoint;
  let failures = 0;
  for (;;) {
    const start = cursor;
    try {
      if (checkpoint && await accept(checkpointSchema.parse(await api(path(run) + query)))) return;
      await readEvents(path(run) + "/events" + query, cursor, accept);
      return;
    } catch (error) {
      if (cursor > start) failures = 0;
      if (++failures > 3) { await markError(run, error, true); return; }
      checkpoint = failures >= 2 || (error instanceof GatewayError && error.code === "replay");
      await new Promise(resolve => setTimeout(resolve, 200 * failures));
    }
  }
}

export async function recoverRun(run: Running) {
  await follow(run, true);
  if ((await db.productionRuns.get(run.id))?.status === "verify") throw new UncertainRun();
}

const accepted = z.object({ runId: identifier, attemptId: identifier, meter: meterSchema });
export async function executeFrozen({ run, command }: Frozen, options: Options = {}) {
  if (getEngine) {
    const engine = getEngine();
    await engine.start({ run, command });
    return engine.wait(run);
  }
  let followExisting = !command;
  if (command) {
    try {
      const created = accepted.parse(await api("/v1/projects/" + identifier.parse(run.projectId) + "/runs", "POST", command));
      if (created.runId !== run.logicalRunId || created.attemptId !== run.attemptId) throw new UncertainRun();
      await db.productionRuns.where("id").equals(run.id).filter(r => r.status === "running" && !r.seq)
        .modify({ meter: created.meter });
    } catch (error) {
      // 不确定 POST 结果时只读检查点。明确被服务拒绝的请求无需再查询。
      if (error instanceof GatewayError && error.status !== undefined && error.status !== 500) {
        await markError(run, error, false);
        throw error;
      }
      followExisting = true;
    }
  }
  const cancel = () => { void cancelRun(run).catch(() => markError(run, new GatewayError("offline"), true)); };
  if (options.signal?.aborted) cancel();
  else options.signal?.addEventListener("abort", cancel, { once: true });
  try { await follow(run, followExisting, options); }
  finally { options.signal?.removeEventListener("abort", cancel); }
  const latest = await db.productionRuns.get(run.id);
  if (!latest || recoverable(latest)) throw new UncertainRun();
  if (latest.status === "cancelled") throw new DOMException("已停止", "AbortError");
  if (latest.status !== "succeeded") throw new GatewayError(latest.errorCode ?? "upstream", undefined, latest.retryAfter);
  return latest;
}

export async function runText(spec: Spec, prepareSources?: () => Promise<Spec["sources"]>) {
  const config = await activeProfile(spec.kind);
  const frozen = await db.transaction("rw", [...freezeTables, db.postAdoptionTasks], async () => {
    // 任务认领后可能恰好定稿。派发标记和实际来源快照必须一起提交或回滚。
    const sources = prepareSources ? await prepareSources() : spec.sources;
    return freezeRun({ ...spec, config, sources });
  });
  const run = await executeFrozen(frozen);
  return (await db.runArtifacts.get(run.artifactId))!.content;
}

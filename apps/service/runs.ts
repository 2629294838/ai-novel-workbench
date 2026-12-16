import { assistantProfile } from "../../src/shared/assistant.ts";
import { requestHeaders } from "../../src/shared/relay.ts";
import { createHash } from "node:crypto";
import { estimate, inputTokens, type Command, type Profile, type ProfileId, type Meter, type Checkpoint,
  type Frame, type ErrorCode } from "../../src/shared/gateway.ts";
import { AIError, AICompletionError, createChatCompletionDetailed, streamChatCompletionDetailed } from "./upstream.ts";
import { classify, Fault, type Connection, type Providers } from "./providers.ts";

export type Journal = {
  begin(token: string, digest: string, execution: string, state: Checkpoint, recordId?: string): void;
  frame(execution: string, state: Checkpoint, frame: Frame, recordId?: string): void;
};
type Subscriber = (event: Frame) => void;
type Log = (item: { runId: string; attemptId: string; status: string; elapsedMs: number; meter?: Meter }) => void;
const lifetime = 600_000;

export class Execution {
  state: Checkpoint;
  events: { time: number; frame: Frame }[] = [];
  listeners = new Set<Subscriber>();
  controller = new AbortController();
  finished?: number;
  record?: (state: Checkpoint, frame: Frame) => void;
  private started = Date.now();
  private input: number;
  private usage?: Record<string, number>;
  private log: Log;
  private limit: number;

  constructor(cmd: Command, profile: Profile, log: Log, limit: number) {
    this.input = inputTokens(cmd.messages);
    if (this.input + cmd.maxTokens > profile.contextWindow) throw new Fault(422, "context_overflow");
    this.log = log;
    this.limit = limit;
    this.state = { runId: cmd.runId, attemptId: cmd.attemptId, text: "", status: "running", seq: 0,
      meter: { input: this.input, output: 0, estimated: true } };
  }

  prune(now = Date.now()) {
    while (this.events.length > this.limit || (this.events[0] && this.events[0].time <= now - lifetime)) this.events.shift();
  }

  private emit(frame: Frame) {
    this.record?.(this.state, frame);
    this.events.push({ time: Date.now(), frame });
    this.prune();
    for (const notify of this.listeners) notify(frame);
  }

  private next() {
    return { runId: this.state.runId, attemptId: this.state.attemptId, seq: ++this.state.seq };
  }

  private append(text: string) {
    if (!text || this.state.status !== "running") return;
    if (this.state.text.length + text.length > 1_000_000) throw new AIError("输出过长", undefined, { code: "too_large" });
    this.state.text += text;
    this.emit({ ...this.next(), type: "delta", text });
  }

  private end(code?: ErrorCode, retryAfter?: number) {
    if (this.state.status !== "running") return;
    const u = this.usage;
    const input = u?.prompt_tokens ?? u?.input_tokens ?? this.input;
    const output = u?.completion_tokens ?? u?.output_tokens ?? estimate(this.state.text);
    const cached = u?.cached_tokens === undefined ? undefined : Math.min(input, u.cached_tokens);
    const estimated = (u?.prompt_tokens ?? u?.input_tokens) === undefined || (u?.completion_tokens ?? u?.output_tokens) === undefined;
    const status = !code ? "succeeded" : code === "length" ? "truncated" :
      code === "cancelled" || code === "interrupted" ? code : "failed";
    this.finished = Date.now();
    const meter: Meter = { input, output, cached, estimated, elapsedMs: Math.max(0, this.finished - this.started) };
    const event: Frame = { ...this.next(), type: "end", status, code, retryAfter, meter };
    Object.assign(this.state, { status, code, retryAfter, meter });
    this.emit(event);
    this.log({ runId: this.state.runId, attemptId: this.state.attemptId, status, elapsedMs: this.finished - this.started, meter });
  }

  cancel() {
    if (this.state.status !== "running") return;
    this.controller.abort();
    this.end("cancelled");
  }

  async execute(connection: Connection, cmd: Command) {
    const heartbeat = setInterval(() => {
      if (this.state.status === "running") this.emit({ ...this.next(), type: "heartbeat" });
    }, 5000);
    // 上游错误只映射错误码。若供应商正文意外回显密钥，也不写入作品。
    let held = "";
    const secrets = [connection.apiKey, ...Object.values(requestHeaders(connection.extraHeaders)).filter(v => v.length >= 6)]
      .sort((a, b) => b.length - a.length);
    const append = (text: string, flush = false) => {
      let safe = held + text;
      for (const key of secrets) safe = safe.replaceAll(key, "[已隐藏]");
      held = "";
      if (!flush && safe) {
        for (let split = Math.max(0, safe.length - secrets[0].length + 1); split < safe.length; split++) {
          if (!secrets.some(key => key[0] === safe[split] && key.startsWith(safe.slice(split)))) continue;
          held = safe.slice(split);
          safe = safe.slice(0, split);
          break;
        }
      }
      this.append(safe);
    };
    try {
      const options = { maxTokens: cmd.maxTokens, signal: this.controller.signal,
        onUsage: (usage: Record<string, number>) => { this.usage = usage; } };
      if (connection.supportsStreaming) {
        await streamChatCompletionDetailed(connection, cmd.messages, { ...options, onChunk: text => append(text) });
        append("", true);
      } else {
        const result = await createChatCompletionDetailed(connection, cmd.messages, options);
        append(result.text, true);
      }
      this.end(this.state.text.trim() ? undefined : "invalid_response");
    } catch (error) {
      try { append(error instanceof AICompletionError ? error.partialText : "", true); }
      catch { this.end("too_large"); return; }
      const code = classify(error);
      this.end(code === "upstream" && this.state.text ? "interrupted" : code, error instanceof AIError ? error.retryAfter : undefined);
    } finally { clearInterval(heartbeat); }
  }
}

type Lock = { digest: string; execution: string };
export class Runs {
  private entries = new Map<string, Execution>();
  private locks = new Map<string, Lock>();
  private active = new Map<string, string>();
  private providers: Providers;
  journal?: Journal;
  private log: Log;
  private limit: number;

  constructor(providers: Providers, log: Log, eventLimit = 2000) {
    this.providers = providers;
    this.log = log;
    this.limit = eventLimit;
  }

  prune() {
    const now = Date.now();
    for (const [key, run] of this.entries) {
      run.prune(now);
      if (run.finished && run.finished <= now - lifetime) this.entries.delete(key);
    }
  }

  async create(projectId: string, cmd: Command, recordId?: string, assistantPreset?: ProfileId) {
    const identity = projectId + ":" + cmd.runId;
    const lock = projectId + ":" + cmd.idempotencyKey;
    const execution = identity + ":" + cmd.attemptId;
    const digest = createHash("sha256").update(JSON.stringify({
      kind: cmd.kind, target: cmd.targetId, provider: cmd.providerId, version: cmd.providerVersion,
      messages: cmd.messages, maxTokens: cmd.maxTokens,
    })).digest("hex");
    const replay = () => {
      const existing = this.locks.get(lock);
      if (!existing) return;
      if (existing.digest !== digest) throw new Fault(409, "conflict");
      const run = this.entries.get(existing.execution);
      if (!run) throw new Fault(410, "missing");
      return run;
    };
    this.prune();
    const found = replay();
    if (found) return found;
    const selected = () => {
      // Only the service can supply an override from a saved conversation.
      const profile = assistantPreset
        ? assistantProfile(this.providers.library(), cmd.kind, recordId ? projectId : undefined, assistantPreset)
        : this.providers.resolve(cmd.kind);
      if (!profile || profile.id !== cmd.providerId || profile.version !== cmd.providerVersion ||
        (profile.projectId && profile.projectId !== projectId) || cmd.maxTokens > profile.maxTokens)
        throw new Fault(422, "provider");
      return profile;
    };
    const connection = await this.providers.connection(selected().id);
    const duplicate = replay();
    if (duplicate) return duplicate;
    const profile = selected();
    if (connection.version !== profile.version) throw new Fault(422, "provider");
    const prior = this.active.get(identity);
    if (this.entries.has(execution) || (prior && this.entries.get(prior)?.state.status === "running")) throw new Fault(409, "conflict");
    if (this.entries.size >= 256 || this.locks.size >= 50000) throw new Fault(503, "busy");
    const run = new Execution(cmd, profile, this.log, this.limit);
    this.journal?.begin(lock, digest, execution, run.state, recordId);
    run.record = (state, frame) => this.journal?.frame(execution, state, frame, recordId);
    this.entries.set(execution, run);
    this.active.set(identity, execution);
    this.locks.set(lock, { digest, execution });
    void run.execute(connection, cmd);
    return run;
  }

  get(projectId: string, runId: string, attemptId?: string) {
    this.prune();
    const identity = projectId + ":" + runId;
    const run = this.entries.get(attemptId ? identity + ":" + attemptId : this.active.get(identity) ?? "");
    if (!run) throw new Fault(404, "missing");
    return run;
  }

  stop() { for (const run of this.entries.values()) run.cancel(); }
}

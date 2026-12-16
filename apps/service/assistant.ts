import {guidance} from "../../src/features/studio/rules.ts";
import type { WebResult } from "../../src/shared/webSearch.ts";
import { randomUUID } from "node:crypto";
import type { Workspace } from "./workspace.ts";
import { db } from "./sqlite.ts";
import {
  assistantKind,
  assistantProfile,
  request,
  scopes,
  type AssistantRequest as Req,
  type Thread,
  type Room,
  type Summary,
  type Message,
  type Proposal,
  type Reference,
} from "../../src/shared/assistant.ts";
import { errorText, type Command, type Checkpoint, type ProfileId } from "../../src/shared/gateway.ts";
import { freezeRun, type Frozen } from "../../src/features/production/gatewayRun.ts";
import { getVolumePlanningSession } from "../../src/features/volumePlanning/volumePlanningStore.ts";
import { rows, insert } from "./assistantArchive.ts";
import {
  bookState,
  applyMaterials,
  digest,
  impacts,
  legacyProposal,
  makeProposal,
  selectItems,
} from "./assistantMaterials.ts";
import {activeDecisions,compressedHistory,digestFor,summaries} from "../../src/features/studio/conversation.ts";
import { collect, buildDiscussion } from "./assistantContext.ts";
import { Fault } from "./providers.ts";

function now(previous = "") {
  return new Date(Math.max(Date.now(), (Date.parse(previous) || 0) + 1)).toISOString();
}
function input(r: Req) {
  if (!r.text) throw new Error("内容不能为空。");
  return r.text;
}
function summary(t: Thread): Summary {
  const { id, title, volumeId, projectId, updatedAt, archived, pinned, running } = t;
  return { id, title, volumeId, projectId, updatedAt, archived, pinned, running, count: t.messages.length };
}
function message(role: Message["role"], content: string): Message {
  return { id: randomUUID(), role, content, createdAt: now() };
}
type Job = {
  t: Thread;
  cmd: Command;
  frozen?: Frozen;
  override?: ProfileId;
  web?: WebResult[];
  selected: Set<string>;
  sources: Reference[];
  base: string;
  evidence: string;
};
export class Assistant {
  private service: Workspace;
  private jobs = new Set<Promise<void>>();
  constructor(service: Workspace) {
    this.service = service;
  }
  private get sql() {
    return this.service.books.sql;
  }
  resume() {
    this.sql
      .exec(`UPDATE assistant_data SET payload=json_set(json_remove(payload,'$.running'),'$.error','服务重启，结果待核对。未自动重发。')
   WHERE kind='thread' AND payload->'running' IS NOT NULL`);
  }
  async close() {
    await Promise.allSettled(this.jobs);
  }
  private evidence(t: Thread, threads: Thread[]) {
    return digest([
      rows(this.sql, "decision", t.projectId),
      t.scope,
      t.scope.references.map((id) => threads.find((o) => o.id === id)?.updatedAt),
    ]);
  }
  private async list(project?: string) {
    const list = rows(this.sql, "thread", project);
    if (project) {
      for (const session of await db.volumePlanningSessions.where("projectId").equals(project).toArray()) {
        const existing = list.find((t) => t.id === session.id);
        const volume = await db.volumes.get(session.volumeId);
        if (!volume || volume.projectId !== project) continue;
        const t: Thread = existing ?? {
          id: session.id,
          title: "卷策划 · " + volume.title,
          projectId: project,
          volumeId: volume.id,
          messages: [],
          updatedAt: session.updatedAt,
          scope: scopes.parse({}),
        };
        if (existing && session.updatedAt !== t.updatedAt) {
          delete t.proposal;
          t.updatedAt = session.updatedAt;
        }
        t.messages = session.messages;
        if (!existing) list.push(t);
      }
    }
    for (const t of list)
      t.scope.references = t.scope.references.filter((id) =>
        list.some((o) => o.id === id && !o.archived && o !== t),
      );
    return list.sort(
      (a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt.localeCompare(a.updatedAt),
    );
  }
  private async save(t: Thread, clearDraft = false) {
    t.updatedAt = now(t.updatedAt);
    if (t.volumeId) {
      const s = await db.volumePlanningSessions.get(t.id);
      if (!s || s.volumeId !== t.volumeId || s.projectId !== t.projectId)
        throw new Error("卷策划会话已变化。");
      s.messages = t.messages;
      s.updatedAt = t.updatedAt;
      if (clearDraft) {
        delete s.draft;
        delete s.draftSourceRefs;
        delete s.adoptedAt;
        delete s.adoptedVolumeRevision;
      }
      await db.volumePlanningSessions.put(s);
    }
    const digest=digestFor(t,rows(this.sql,"decision",t.projectId));
    if(digest)summaries.save(t.projectId??"",digest,t.id);
    else summaries.remove(t.projectId??"",t.id);
    const payload = JSON.stringify(t.volumeId ? { ...t, messages: [] } : t);
    this.sql
      .prepare(
        `INSERT INTO assistant_data VALUES(?,?,?,'thread',?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload
    WHERE assistant_data.project IS excluded.project AND assistant_data.kind='thread'`,
      )
      .run(t.id, t.projectId ?? null, t.volumeId ?? null, payload);
  }
  private async inspect(p?: string, id?: string): Promise<Room> {
    const book = p ? await db.projects.get(p) : undefined;
    if (p && !book) throw new Error("作品不存在。");
    const all = await this.list(p);
    const thread = id ? all.find((t) => t.id === id) : undefined;
    if (id && !thread) throw new Error("会话不存在或不属于当前作品。");
    const decisions = rows(this.sql, "decision", p);
    const changes = p ? rows(this.sql, "receipt", p).filter((r) => r.thread === id) : [];
    if (thread?.running) {
      try {
        thread.partial = this.service.runs.get(
          p ?? "idea-" + thread.id,
          thread.running.id,
          thread.running.id,
        ).state.text;
      } catch {
        /* waiting for dispatch */
      }
    }
    const volume = thread?.volumeId ? (await db.volumes.get(thread.volumeId))?.title : undefined;
    return { digest:thread?digestFor(thread,decisions):undefined,threads: all.map(summary), thread, decisions, changes, book: book?.title, volume };
  }
  private verify(t: Thread | undefined, r: Req): asserts t is Thread {
    if (!t || r.revision !== t.updatedAt) throw new Error("会话已变化，请刷新后核对。");
    if (t.running && r.action !== "stop") throw new Error("正在生成，请先停止或等待完成。");
  }
  private async change(r: Req) {
    const p = r.project;
    if (p && !(await db.projects.get(p))) throw new Error("作品不存在。");
    if (r.action === "new") {
      if (r.volume) throw new Error("请从卷管理进入。");
      const t: Thread = {
        id: randomUUID(),
        projectId: p,
        title: r.text?.slice(0, 120) || "新对话",
        messages: [],
        updatedAt: now(),
        scope: scopes.parse({}),
      };
      await this.save(t);
      return this.inspect(p, t.id);
    }
    if (r.action === "open" && r.volume) {
      if (!p) throw new Error("请先选择作品。");
      const s = await getVolumePlanningSession(p, r.volume);
      r.thread = s.id;
    }
    if (r.action === "list" || r.action === "open") {
      const result = await this.inspect(p, r.thread);
      const t = result.thread;
      if (t?.volumeId && !t.proposal && !t.running) {
        const session = await db.volumePlanningSessions.get(t.id);
        if (session?.draft && !session.adoptedAt) {
          t.proposal = legacyProposal(session);
          await this.save(t);
          return this.inspect(p, t.id);
        }
      }
      return result;
    }
    const threads = await this.list(p),
      t = threads.find((t) => t.id === r.thread);
    this.verify(t, r);
    const m = t.messages.find((m) => m.id === r.target);
    const drop = (id: string) =>
      this.sql.prepare("DELETE FROM assistant_data WHERE project IS ? AND id=?").run(p ?? null, id);
    let clear = false;
    switch (r.action) {
      case "archive":
        t.archived = !t.archived;
        break;
      case "pin":
        t.pinned = !t.pinned;
        break;
      case "rename":
        t.title = input(r).slice(0, 120);
        break;
      case "remove":
        summaries.remove(p??"",t.id);
        if (t.volumeId) await db.volumePlanningSessions.delete(t.id);
        drop(t.id);
        return this.inspect(p);
      case "clear":
        t.messages = [];
        delete t.error;
        delete t.partial;
        delete t.sources;
        delete t.notice;
        clear = true;
        break;
      case "discard":
        clear = true;
        break;
      case "branch": {
        if (!m) throw new Error("找不到分支起点。");
        const fork: Thread = {
          id: randomUUID(),
          title: (t.title + " · 分支").slice(-120),
          updatedAt: now(),
          projectId: p,
          messages: t.messages.slice(0, t.messages.indexOf(m) + 1).map((v) => ({ ...v, id: randomUUID() })),
          scope: scopes.parse({}),
        };
        await this.save(fork);
        return this.inspect(p, fork.id);
      }
      case "edit":
      case "delete":
      case "star":
      case "dismiss": {
        if (!m) throw new Error("原消息已删除。");
        if (r.action === "star") m.pinned = !m.pinned;
        else {
          if (r.action === "edit") m.content = input(r);
          else if (r.action === "delete") t.messages = t.messages.filter((n) => n !== m);
          else m.dismissed = !m.dismissed;
          clear = true;
        }
        break;
      }
      case "decide": {
        if (!p || !m || m.dismissed) throw new Error("仅能确认本书有效消息。");
        const content = input(r);
        if (!m.content.includes(content)) throw new Error("请选择这条消息中的原话。");
        if (!rows(this.sql, "decision", p).some((d) => d.content === content))
          insert(
            this.sql,
            "decision",
            { id: randomUUID(), thread: t.id, messageId: m.id, content, createdAt: now() },
            p,
          );
        break;
      }
      case "forget": {
        const d = rows(this.sql, "decision", p).find((d) => d.id === r.target);
        if (!d) throw new Error("决定不存在。");
        drop(d.id);
        break;
      }
      case "model": {
        if (t.archived || !r.purpose || r.profileId === undefined)
          throw new Error("请先恢复会话并选择模型。");
        const kind = assistantKind(t.volumeId, r.purpose);
        if (r.profileId && !assistantProfile(this.service.providers.library(), kind, p, r.profileId))
          throw new Error("这个预设不可用，请检查 AI 配置或选择其他预设。");
        t.models ??= {};
        if (r.profileId) t.models[r.purpose] = r.profileId;
        else delete t.models[r.purpose];
        break;
      }
      case "scope": {
        if (
          !r.scope ||
          !p ||
          r.scope.references.some((id) => !threads.some((o) => o.id === id && o !== t && !o.archived))
        )
          throw new Error("请选择本书的其他会话。");
        t.scope = r.scope;
        break;
      }
      case "stop": {
        if (!t.running) throw new Error("请求已结束。");
        this.service.runs.get(p ?? "idea-" + t.id, t.running.id, t.running.id).cancel();
        return this.inspect(p, t.id);
      }
      case "review":
      case "apply": {
        const proposal = t.proposal;
        if (!proposal || t.archived) throw new Error("没有可采纳的草案。");
        const b = await bookState(p);
        if (proposal.legacy) throw new Error("旧版草案缺少逐条依据，请重新整理后采纳。");
        if (proposal.base !== (b?.base ?? "") || proposal.evidence !== this.evidence(t, threads))
          throw new Error("资料、章节或讨论依据已变化，请重新整理并核对。");
        const items = selectItems(proposal, r.edits);
        const preview = { ...proposal, items, impact: await impacts(b, items) };
        const token = digest([preview, t.updatedAt, r.title]);
        if (r.action === "review")
          return { ...(await this.inspect(p, t.id)), preview, previewTitle: r.title, token };
        if (token !== r.token) throw new Error("方案已变化，请重新预览。");
        const receipt = await applyMaterials(t, b, items, r.title);
        if (!p) {
          summaries.remove("",t.id);
          drop(t.id);
          t.projectId = receipt.projectId;
        }
        insert(this.sql, "receipt", receipt, t.projectId);
        delete t.proposal;
        t.lastApplied = receipt.id;
        t.notice = p ? "已写入所选资料。" : "作品已创建，讨论已随作品保存。";
        await this.save(t, true);
        return this.inspect(t.projectId, t.id);
      }
      default:
        throw new Error("不支持的操作。");
    }
    const keepLegacy = t.proposal?.legacy && ["edit", "delete", "dismiss"].includes(r.action);
    if (clear && !keepLegacy) {
      delete t.proposal;
      delete t.notice;
    }
    await this.save(t, clear && !keepLegacy);
    return this.inspect(p, t.id);
  }
  private async generate(r: Req) {
    const p = r.project;
    const all = await this.service.books.transact(() => this.list(p), false);
    const t = all.find((v) => v.id === r.thread);
    this.verify(t, r);
    if (t.archived) throw new Error("先恢复会话再继续。");
    const organize = r.action === "organize" || (r.action === "preview" && r.purpose === "draft");
    const purpose = organize ? "draft" : "chat";
    const kind = assistantKind(t.volumeId, purpose);
    const override = t.models?.[purpose];
    const profile = assistantProfile(this.service.providers.library(), kind, p, override);
    if (!profile)
      throw new Error(
        override
          ? "当前会话指定的预设不可用，请重新选择或恢复跟随 AI 配置。"
          : "请在 AI 配置选择适用于本次讨论的预设。",
      );
    const b = await this.service.books.transact(() => bookState(p), false);
    const decisions = activeDecisions(rows(this.sql, "decision", p),all);
    const evidence = this.evidence(t, all);
    const query =
      (!organize ? r.text : undefined) ??
      [...t.messages].reverse().find((m) => m.role === "user" && !m.dismissed)?.content ??
      "";
    const { refs, mode } = await collect(t, b, decisions, all, query);
    const history = t.messages.slice();
    if (r.action === "send" || (r.action === "preview" && !organize))
      history.push(message("user", r.action === "preview" ? query || "讨论作品" : input(r)));
    if (r.action === "retry") {
      if (history.at(-1)?.role === "assistant") history.pop();
      if (history.at(-1)?.role !== "user") throw new Error("请先发送一条消息。");
    }
    const web = r.web && this.service.search.selected(r.web, t.id, p);
    const roll=organize?{history}:compressedHistory(t,decisions,history);
    if("notes" in roll && roll.notes?.length){
      const kept=roll.notes.filter(n=>!refs.some(r=>r.label==="已确认决定"&&r.content===n.quote));
      if(kept.length)refs.unshift({key:"digest-"+t.id,label:"前文摘要 · 待定内容不算决定",content:JSON.stringify(kept)});
    }
    const { messages, used, selected } = buildDiscussion(t, roll.history, refs, profile, organize, web,guidance(t.projectId??"","planning"));
    const referenceToken = digest([profile.id, profile.version, kind, messages]);
    if (r.action === "preview") {
      const room = await this.inspect(p, t.id);
      this.verify(room.thread, r);
      return {
        ...room,
        mode,
        purpose: organize ? ("draft" as const) : ("chat" as const),
        referenceToken,
        sources: refs,
        selected: used.map((r) => r.key),
      };
    }
    if (r.referenceToken && r.referenceToken !== referenceToken)
      throw new Error("取材、输入或模型已变化，请重新预览参考资料。");
    const cmdId = randomUUID();
    const cmd: Command = {
      kind,
      messages,
      providerId: profile.id,
      providerVersion: profile.version,
      maxTokens: profile.maxTokens,
      targetId: t.volumeId ?? t.id,
      runId: cmdId,
      attemptId: cmdId,
      idempotencyKey: cmdId,
    };
    const job = await this.service.books.transact(async () => {
      const latest = await this.list(p);
      this.verify(
        latest.find((o) => o.id === t.id),
        r,
      );
      if (b?.base !== (await bookState(p))?.base || evidence !== this.evidence(t, latest))
        throw new Error("参考资料有变化，请重新预览。");
      const current = assistantProfile(this.service.providers.library(), kind, p, override);
      if (current?.id !== profile.id || current.version !== profile.version)
        throw new Error("模型配置已变化，请重新核对后再发送。");
      const frozen = p
        ? await freezeRun({
            config: profile,
            kind,
            messages,
            projectId: p,
            targetId: cmd.targetId,
            logicalRunId: cmdId,
            attemptId: cmdId,
            sources: used.flatMap((ref) => {
              if (!ref.sourceId || !ref.revision) return [];
              const d = b?.documents.find((d) => d.id === ref.sourceId),
                c = b?.chapters.find((c) => c.id === ref.sourceId),
                v = b?.volumes.find((v) => v.id === ref.sourceId);
              const fact = b?.facts.find((f) => f.id === ref.sourceId);
              if (!d && !c && !v && !fact) return [];
              return [
                {
                  sourceId: ref.sourceId,
                  sourceType: d
                    ? ("document" as const)
                    : c
                      ? ("chapter" as const)
                      : fact
                        ? ("story_fact" as const)
                        : ("volume" as const),
                  revision: ref.revision,
                  title: ref.label,
                  contentHash: d?.contentHash ?? c?.contentHash ?? fact?.contentHash ?? String(ref.revision),
                },
              ];
            }),
          })
        : undefined;
      if (r.action === "send") {
        t.messages = history;
        if (t.title === "新对话") t.title = query.slice(0, 32);
        delete t.proposal;
      }
      if (r.action === "retry") delete t.proposal;
      t.sources = used.map((v) => v.label);
      t.running = { id: cmdId, kind: organize ? "draft" : "chat", model: profile.model, run: frozen?.run.id };
      delete t.notice;
      delete t.error;
      delete t.partial;
      await this.save(t, !organize);
      return { t, cmd, frozen, override, web, selected, sources: used, base: b?.base ?? "", evidence };
    });
    if (r.web) this.service.search.drop(r.web.ticket);
    const work = this.finish(job);
    this.jobs.add(work);
    void work.catch(() => {}).finally(() => this.jobs.delete(work));
    return this.inspect(p, t.id);
  }
  private async finish(job: Job) {
    const { cmd, t, frozen } = job,
      p = t.projectId;
    let state: Checkpoint | undefined, error: string | undefined;
    try {
      if (frozen) {
        await this.service.start(frozen, job.override);
        const execution = this.service.runs.get(p!, cmd.runId, cmd.attemptId);
        state = execution.state;
        await this.service.wait(frozen.run);
      } else {
        const execution = await this.service.runs.create("idea-" + t.id, cmd, undefined, job.override);
        state = execution.state;
        if (state.status === "running")
          await new Promise<void>((resolve) => {
            const done = (event: { type: string }) => {
              if (event.type === "end") {
                execution.listeners.delete(done);
                resolve();
              }
            };
            execution.listeners.add(done);
          });
      }
      if (state.status !== "succeeded") error = errorText[state.code ?? "upstream"];
    } catch (reason) {
      error =
        reason instanceof Fault
          ? errorText[reason.code]
          : reason instanceof Error
            ? reason.message
            : "请求未完成，请核对生成记录。";
    }
    await this.service.books.transact(async () => {
      const threads = await this.list(p);
      const latest = threads.find((c) => c.id === t.id);
      if (!latest || latest.running?.id !== cmd.runId) return;
      const running = latest.running;
      delete latest.running;
      latest.meter = state?.meter;
      if (latest.updatedAt !== t.updatedAt) error = "会话已变化，未写入旧回复。";
      if (!error && state) {
        if (running.kind === "chat") {
          if (cmd.kind.endsWith("_chat") && latest.messages.at(-1)?.role === "assistant")
            latest.messages.pop();
          latest.messages.push({
            ...message("assistant", state.text),
            model: running.model,
            sources: t.sources,
            web: job.web,
          });
        } else {
          try {
            const book = await bookState(p);
            if (job.base !== (book?.base ?? "") || job.evidence !== this.evidence(latest, threads))
              throw new Error("整理期间依据已变化，请重新整理。");
            const proposal: Proposal = makeProposal(
              state.text,
              latest,
              book,
              new Set(job.sources.map((s) => s.sourceId ?? s.key)),
              job.selected,
            );
            proposal.evidence = job.evidence;
            proposal.impact = await impacts(book, proposal.items);
            latest.proposal = proposal;
            latest.notice = t.volumeId ? "策划草案已生成，请核对原话。" : "已整理讨论，请先核对原话。";
          } catch (e) {
            error =
              e instanceof Error && !(e instanceof SyntaxError) ? e.message : "无法识别整理结果，请重试。";
          }
        }
      }
      if (error) {
        latest.error = error;
        latest.partial = state?.text;
      }
      await this.save(latest, !error && running.kind === "draft");
    });
  }
  async execute(body: unknown): Promise<Room> {
    const r = request.parse(body);
    return this.service.run(() =>
      ["send", "retry", "organize", "preview"].includes(r.action)
        ? this.generate(r)
        : this.service.books.transact(() => this.change(r), r.action !== "list"),
    );
  }
}

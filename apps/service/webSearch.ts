import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  credential,
  keyedEngine,
  searchQuery,
  webResult,
  type EngineName,
  type KeyedEngine,
  type KeyState,
  type SearchQuery,
  type WebResult,
  type WebSelection,
} from "../../src/shared/webSearch.ts";
import { Fault, system, type Vault } from "./providers.ts";
import type { Workspace } from "./workspace.ts";

const maxBytes = 1024 * 1024;
const ttl = 15 * 60_000;
type Batch = Pick<SearchQuery, "project" | "thread"> & { expires: number; results: WebResult[] };

function clean(value: string, limit: number) {
  return value
    .replace(/<[^>]{0,512}>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&(?:nbsp|#160);/g, " ")
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
    .trim()
    .slice(0, limit);
}
const abstract = z.record(z.string(), z.array(z.number()));
function excerpt(index: z.infer<typeof abstract> | null | undefined) {
  const words: string[] = [];
  for (const [word, positions] of Object.entries(index ?? {}))
    for (const i of positions) if (Number.isInteger(i) && i >= 0 && i < 600) words[i] = word.slice(0, 600);
  return words.join(" ");
}
const row = z.object({
  title: z.string().nullish(),
  name: z.string().nullish(),
  id: z.unknown().optional(),
  doi: z.string().nullish(),
  url: z.string().nullish(),
  content: z.string().nullish(),
  summary: z.string().nullish(),
  snippet: z.string().nullish(),
  published_date: z.string().nullish(),
  datePublished: z.string().nullish(),
  publication_date: z.string().nullish(),
  abstract_inverted_index: abstract.nullish(),
});
const envelope = z.object({
  results: z.array(z.unknown()).optional(),
  data: z.object({ webPages: z.object({ value: z.array(z.unknown()) }).nullish() }).nullish(),
  code: z.union([z.string(), z.number()]).optional(),
});

export function parseResults(provider: EngineName, body: unknown, key?: string) {
  const data = envelope.safeParse(body);
  if (!data.success) throw new Fault(502, "search_response");
  const root = data.data;
  if (provider === "bocha" && root.code !== undefined && Number(root.code) !== 200)
    throw new Fault(502, "search_failed");
  const items =
    provider === "bocha" ? (root.data?.webPages === null ? [] : root.data?.webPages?.value) : root.results;
  if (!items) throw new Fault(502, "search_response");
  const results: WebResult[] = [];
  const urls = new Set<string>();
  const checked = new Date().toISOString();
  for (const item of items.slice(0, 32)) {
    const parsed = row.safeParse(item);
    if (!parsed.success) continue;
    const r = parsed.data;
    const published = r.publication_date || r.datePublished || r.published_date;
    const result = webResult.safeParse({
      provider,
      checked,
      title: clean(r.title || r.name || "", 180),
      url: provider === "openalex" ? r.doi || r.id : r.url,
      excerpt: clean(
        provider === "openalex"
          ? excerpt(r.abstract_inverted_index)
          : r.summary || r.snippet || r.content || "",
        600,
      ),
      published: published ? clean(published, 40) : undefined,
    });
    if (!result.success || (key && JSON.stringify(result.data).includes(key))) continue;
    const url = new URL(result.data.url);
    url.hash = "";
    if (urls.has(url.href)) continue;
    urls.add(url.href);
    results.push(result.data);
    if (results.length === 8) break;
  }
  if (items.length && !results.length) throw new Fault(502, "search_response");
  return results;
}

async function readJson(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Fault(502, "search_response");
  const decoder = new TextDecoder();
  let size = 0,
    text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) throw new Fault(502, "too_large");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  try {
    return JSON.parse(text + decoder.decode()) as unknown;
  } catch {
    throw new Fault(502, "search_response");
  }
}

// Only fixed vendor endpoints receive the approved query. Never fetch URLs from result pages.
function lookup(
  provider: EngineName,
  query: string,
  key: string | undefined,
  signal: AbortSignal,
  send: typeof fetch,
) {
  const init = { redirect: "error" as const, signal };
  if (provider === "openalex") {
    const url = new URL("https://api.openalex.org/works");
    url.search = new URLSearchParams({
      search: query,
      per_page: "8",
      select: "id,title,doi,publication_date,abstract_inverted_index",
    }).toString();
    return send(url, init);
  }
  const bocha = provider === "bocha";
  return send(bocha ? "https://api.bochaai.com/v1/web-search" : "https://api.tavily.com/search", {
    ...init,
    method: "POST",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify(
      bocha
        ? { query, count: 8, summary: true }
        : { query, max_results: 8, search_depth: "basic", include_answer: false, include_raw_content: false },
    ),
  });
}

export class WebSearch {
  private batches = new Map<string, Batch>();
  private session = new Map<KeyedEngine, string>();
  private writing = new Set<KeyedEngine>();
  private shutdown = new AbortController();
  private scope: string;
  private vault: Vault;
  private send: typeof fetch;
  constructor(directory: string, vault: Vault = system, send: typeof fetch = fetch) {
    this.scope = "search-" + createHash("sha256").update(directory).digest("hex").slice(0, 32) + "-";
    this.vault = vault;
    this.send = send;
  }
  close() {
    this.shutdown.abort();
    this.batches.clear();
    this.session.clear();
  }
  private async read(provider: KeyedEngine) {
    const temp = this.session.get(provider);
    if (temp) return temp;
    try {
      return await this.vault.read(this.scope + provider);
    } catch {
      throw new Fault(503, "vault");
    }
  }
  async state(provider: KeyedEngine): Promise<KeyState> {
    return {
      storage: this.session.has(provider) ? "session" : (await this.read(provider)) ? "system" : "none",
    };
  }
  async change(provider: KeyedEngine, input?: z.infer<typeof credential>): Promise<KeyState> {
    if (this.writing.has(provider)) throw new Fault(409, "busy");
    this.writing.add(provider);
    const slot = this.scope + provider;
    try {
      if (!input) {
        if (!this.session.delete(provider)) await this.vault.remove(slot);
      } else if (input.storage === "session") {
        this.session.set(provider, input.key);
      } else {
        await this.vault.put(slot, input.key);
        if ((await this.vault.read(slot)) !== input.key) throw new Fault(503, "vault");
        this.session.delete(provider);
      }
      return await this.state(provider);
    } catch {
      throw new Fault(503, "vault");
    } finally {
      this.writing.delete(provider);
    }
  }
  prune() {
    for (const [id, b] of this.batches) if (b.expires <= Date.now()) this.batches.delete(id);
  }
  async find(input: SearchQuery, signal: AbortSignal) {
    const { provider, query, thread, project } = searchQuery.parse(input);
    const key = provider === "openalex" ? undefined : await this.read(provider);
    if (provider !== "openalex" && !key) throw new Fault(422, "search_key");
    const timeout = AbortSignal.timeout(15000);
    const cancel = AbortSignal.any([signal, timeout, this.shutdown.signal]);
    try {
      cancel.throwIfAborted();
      const response = await lookup(provider, query, key ?? undefined, cancel, this.send);
      if (!response.ok) {
        await response.body?.cancel();
        if ([401, 403].includes(response.status)) throw new Fault(502, "search_auth");
        if (response.status === 429) throw new Fault(429, "search_limit");
        throw new Fault(502, "search_failed");
      }
      const results = parseResults(provider, await readJson(response), key ?? undefined);
      cancel.throwIfAborted();
      const ticket = randomUUID();
      this.prune();
      if (this.batches.size >= 64) this.batches.delete(this.batches.keys().next().value!);
      if (results.length) this.batches.set(ticket, { results, thread, project, expires: Date.now() + ttl });
      return { ticket, results };
    } catch (error) {
      if (error instanceof Fault) throw error;
      throw new Fault(502, timeout.aborted ? "timeout" : cancel.aborted ? "cancelled" : "search_failed");
    }
  }
  selected(web: WebSelection, thread: string, project?: string) {
    this.prune();
    const batch = this.batches.get(web.ticket);
    if (
      !batch ||
      batch.thread !== thread ||
      batch.project !== project ||
      web.indices.some((i) => !batch.results[i])
    )
      throw new Fault(422, "search_expired");
    return web.indices.map((i) => batch.results[i]);
  }
  drop(ticket: string) {
    this.batches.delete(ticket);
  }
}

export function registerSearch(app: FastifyInstance, workspace: Workspace) {
  const search = workspace.search;
  const path = "/v1/search/keys/:provider";
  const provider = (params: unknown) => z.object({ provider: keyedEngine }).parse(params).provider;
  app.get(path, (req) => search.state(provider(req.params)));
  app.put(path, (req) => search.change(provider(req.params), credential.parse(req.body)));
  app.delete(path, (req) => search.change(provider(req.params)));
  app.delete("/v1/search/results/:ticket", async (req) => {
    search.drop(z.object({ ticket: z.uuid() }).parse(req.params).ticket);
    return { ok: true };
  });
  app.post("/v1/search", { bodyLimit: 4096 }, async (req, reply) => {
    const input = searchQuery.parse(req.body);
    const controller = new AbortController();
    const stop = () => controller.abort();
    reply.raw.once("close", stop);
    try {
      const room = await workspace.assistant
        .execute({ action: "list", project: input.project, thread: input.thread })
        .catch(() => {
          throw new Fault(422, "search_thread");
        });
      if (!room.thread || room.thread.archived || room.thread.running) throw new Fault(422, "search_thread");
      return await search.find(input, controller.signal);
    } finally {
      reply.raw.off("close", stop);
    }
  });
}

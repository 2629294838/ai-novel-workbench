import Fastify, { type FastifyReply } from "fastify";
import serveStatic from "@fastify/static";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { discoverSchema, commandSchema, editPlanSchema, selectSchema, identifier, profileId, putSchema, type Frame } from "../../src/shared/gateway.ts";
import { Fault, Providers, classify, type Connection, type Vault } from "./providers.ts";
import { discoverModels } from "./models.ts";
import { Backups } from "./backups.ts";
import { registerSearch, WebSearch } from "./webSearch.ts";
import { Workspace } from "./workspace.ts";
import { Runs } from "./runs.ts";
import { AIError, CONNECTION_TEST_TIMEOUT_MS, createChatCompletionDetailed, streamChatCompletionDetailed } from "./upstream.ts";

const base = "/v1/projects/:projectId/runs";
const route = z.object({ projectId: identifier, runId: identifier });
const attempt = z.strictObject({ attemptId: identifier });
const testBody = z.union([z.strictObject({ version: z.int().positive() }), putSchema]);

export async function buildService(options: {
  directory: string; vault?: Vault; searchFetch?: typeof fetch; staticRoot?: string; proxyPorts?: number[];
  eventLimit?: number; log?: ConstructorParameters<typeof Runs>[1];
}) {
  const app = Fastify({ logger: false, bodyLimit: 2_097_152 });
  const providers = new Providers(options.directory, options.vault);
  await providers.load();
  const log = options.log ?? (() => {});
  const runs = new Runs(providers, log, options.eventLimit);
  const search = new WebSearch(options.directory, options.vault, options.searchFetch);
  const workspace = new Workspace(options.directory, providers, runs, undefined, search);
  const backups = new Backups(options.directory, workspace.books);
  const session = randomUUID();
  const timer = setInterval(() => { runs.prune(); search.prune(); }, 30_000).unref();
  app.addHook("onListen", async () => { await workspace.resume(); backups.start(); });
  app.addHook("preClose", async () => { clearInterval(timer); workspace.stop(); runs.stop(); });
  app.addHook("onClose", async () => { await backups.close(); await workspace.close(); });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof Fault) return reply.code(error.status).send({ code: error.code });
    const status = (error as {statusCode?: number}).statusCode;
    if (status === 413) return reply.code(413).send({ code: "too_large" });
    if (error instanceof z.ZodError || status && status < 500) return reply.code(400).send({ code: "invalid" });
    return reply.code(500).send({ code: "upstream" });
  });
  app.addHook("onRequest", async request => {
    const { host, origin, "sec-fetch-site": site } = request.headers;
    const address = app.server.address();
    const ports = [address && typeof address !== "string" ? address.port : request.raw.socket.localPort, ...options.proxyPorts ?? []];
    if (!ports.some(port => port && (host === "127.0.0.1:" + port || host === "localhost:" + port)) ||
        origin && origin !== "http://" + host || site && site !== "same-origin" && site !== "none") {
      throw new Fault(403, "session");
    }
  });
  app.addHook("onRequest", async (request, reply) => {
    const path = request.routeOptions.url;
    if (!path?.startsWith("/v1/")) return;
    reply.header("cache-control", "no-store");
    if (path === "/v1/health") return;
    if (path === "/v1/session" ? request.headers["x-workbench"] !== "1" :
      request.headers["x-local-session"] !== session) throw new Fault(403, "session");
  });
  workspace.register(app);
  registerSearch(app, workspace);
  backups.register(app);
  app.get("/v1/health", async () => ({ version: "6.5.0", contract: 2, capabilities: ["studio", "chapter_refine", "chapter_review", "web_search", "assistant_models", "creative_assistant", "setting_retrieval", "local_embeddings", "hybrid_retrieval", "structured_memory", "chinese_search", "backup_management", "sqlite", "durable_runs", "profiles", "plans", "selection", "models", "relay_parameters", "sse", "checkpoint", "meter"] }));
  app.get("/v1/session", async () => ({ session }));
  app.get("/v1/providers", async () => providers.list());
  app.get("/v1/library", async () => providers.library());
  app.put("/v1/selection", async req => {
    const { mode, id, expectedRevision } = selectSchema.parse(req.body);
    return providers.select(mode, id, expectedRevision);
  });
  const planPath = "/v1/plans/:id";
  const planId = z.object({ id: z.uuid() });
  const version = z.strictObject({ expectedVersion: z.int().positive() });
  app.put(planPath, async req => providers.savePlan(planId.parse(req.params).id, editPlanSchema.parse(req.body)));
  app.delete(planPath, async req => providers.remove("plan", planId.parse(req.params).id, version.parse(req.body).expectedVersion));
  const providerPath = "/v1/providers/:id";
  const param = z.object({ id: profileId });
  app.post(providerPath + "/models", async req => {
    const input = discoverSchema.parse(req.body);
    const credentials = await providers.credentials(param.parse(req.params).id, input);
    return discoverModels(credentials, !!input.apiKey);
  });
  app.put(providerPath, async req => providers.save(param.parse(req.params).id, putSchema.parse(req.body)));
  app.delete(providerPath, async req => providers.remove("single", param.parse(req.params).id, version.parse(req.body).expectedVersion));
  app.post(providerPath + "/copy", async req => providers.copy(param.parse(req.params).id, version.parse(req.body).expectedVersion));
  async function testConnection(connection: Connection, reply: FastifyReply) {
    const started = Date.now();
    const testId = randomUUID();
    let status = "connected";
    try {
      const send = connection.supportsStreaming ? streamChatCompletionDetailed : createChatCompletionDetailed;
      const result = await send(connection, [{ role: "user", content: "只回复 OK" }], {
        timeoutMs: CONNECTION_TEST_TIMEOUT_MS, maxTokens: Math.min(512, connection.maxTokens),
      });
      if (!result.text.trim()) throw new Fault(502, "invalid_response");
      return { ok: true, elapsedMs: Date.now() - started };
    } catch (error) {
      status = classify(error);
      if (error instanceof AIError && error.retryAfter) reply.header("retry-after", String(error.retryAfter));
      throw new Fault(status === "rate_limit" ? 429 : 502, classify(error));
    } finally { log({ runId: "test", attemptId: testId, status, elapsedMs: Date.now() - started }); }
  }
  app.post(providerPath + "/migrate", async (req, reply) => {
    const input = putSchema.parse(req.body);
    if (!input.apiKey || input.storage !== "system" || input.expectedVersion !== 0) throw new Fault(400, "invalid");
    return providers.save(z.uuid().parse(param.parse(req.params).id), input, connection => testConnection(connection, reply));
  });
  app.post(providerPath + "/test", async (req, reply) => {
    const id = param.parse(req.params).id;
    const body = testBody.parse(req.body);
    const connection = "version" in body ? await providers.connection(id) : await providers.prepare(id, body);
    if ("version" in body && connection.version !== body.version) throw new Fault(409, "conflict");
    const result = await testConnection(connection, reply);
    if ("version" in body && providers.list().find(p => p.id === id)?.version !== body.version) throw new Fault(409, "conflict");
    return result;
  });
  app.post(base, async (req, reply) => {
    const { projectId } = route.pick({ projectId: true }).parse(req.params);
    const { state: {runId, attemptId, meter} } = await runs.create(projectId, commandSchema.parse(req.body));
    return reply.code(202).send({ runId, attemptId, meter,
      events: `/v1/projects/${projectId}/runs/${runId}/events?attemptId=${attemptId}` });
  });
  app.get(base + "/:runId", async req => {
    const { projectId, runId } = route.parse(req.params);
    const id = attempt.partial().parse(req.query).attemptId;
    try { return runs.get(projectId, runId, id).state; }
    catch (error) {
      const saved = workspace.archived(projectId, runId, id);
      if (saved && saved.status !== "running") return saved;
      throw error;
    }
  });
  app.post(base + "/:runId/cancel", async req => {
    const { projectId, runId } = route.parse(req.params);
    const run = runs.get(projectId, runId, attempt.parse(req.body).attemptId);
    run.cancel();
    return run.state;
  });
  app.get(base + "/:runId/events", async (req, reply) => {
    const { projectId, runId } = route.parse(req.params);
    const run = runs.get(projectId, runId, attempt.parse(req.query).attemptId);
    const cursor = z.coerce.number().int().nonnegative().parse(req.headers["last-event-id"] ?? 0);
    if (cursor > run.state.seq || cursor < (run.events[0]?.frame.seq ?? run.state.seq + 1) - 1)
      throw new Fault(409, "replay");
    reply.hijack();
    const stream = reply.raw;
    stream.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store",
      "x-accel-buffering": "no" });
    stream.flushHeaders();
    const send = (frame: Frame) => {
      if (stream.destroyed || stream.writableEnded) return;
      stream.write("id: " + frame.seq + "\ndata: " + JSON.stringify(frame) + "\n\n");
      if (frame.type === "end") stream.end();
    };
    for (const { frame } of run.events) if (frame.seq > cursor) send(frame);
    if (run.state.status !== "running") { if (!stream.writableEnded) stream.end(); return; }
    run.listeners.add(send);
    stream.once("close", () => run.listeners.delete(send));
  });

  if (options.staticRoot) await app.register(serveStatic, { root: options.staticRoot });
  app.setNotFoundHandler((req, reply) => {
    if (options.staticRoot && req.method === "GET" && !req.url.startsWith("/v1/") && req.headers.accept?.includes("text/html"))
      return reply.sendFile("index.html");
    return reply.code(404).send({ code: "endpoint_missing" });
  });
  return app;
}

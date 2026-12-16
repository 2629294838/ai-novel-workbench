import { getEngine } from "../storage/engine.ts";
import { z } from "zod";
import { db } from "#workbench-db";
import { api, GatewayError } from "./gateway.ts";
import type { AIProviderConfig, GenerationRun, LegacyProvider } from "./aiTypes.ts";
import { catalogSchema, discoverSchema, type DiscoverInput, kinds, publicSchema, putSchema,
  librarySchema, planSchema, resolveProfile, type EditPlan, type Kind, type Selection, type ProfileId, type SaveProvider } from "../../shared/gateway.ts";

export async function profiles() {
  return z.array(publicSchema).parse(await api("/v1/providers"));
}

const changes = typeof window === "undefined" ? undefined : new BroadcastChannel("workbench-ai-library");

export function watchConfig(refresh: () => void) {
  changes?.addEventListener("message", refresh);
  window.addEventListener("focus", refresh);
  return () => {
    changes?.removeEventListener("message", refresh);
    window.removeEventListener("focus", refresh);
  };
}

async function mutate(path: string, method: string, body: unknown) {
  const result = await api(path, method, body);
  changes?.postMessage("refresh");
  return result;
}

export async function getLibrary() {
  return librarySchema.parse(await api("/v1/library"));
}

export async function activeProfile(kind: Kind) {
  const profile = getEngine ? getEngine().profile(kind) : resolveProfile(await getLibrary(), kind);
  if (!profile) throw new GatewayError("provider");
  return profile;
}

export async function getActiveConfig(): Promise<AIProviderConfig | undefined> {
  const library = await getLibrary().catch(() => undefined);
  if (!library) return;
  const chapter = resolveProfile(library, "chapter_generation");
  if (!chapter) return;
  const overrides = Object.fromEntries(kinds.map(kind => [kind, resolveProfile(library, kind)]));
  return { ...chapter, overrides };
}

export async function selectConfig(mode: Selection["mode"], id: string | null, expectedRevision: number) {
  await mutate("/v1/selection", "PUT", { mode, id, expectedRevision });
}

export async function savePlan(id: string, data: EditPlan) {
  return planSchema.parse(await mutate("/v1/plans/" + id, "PUT", data));
}

export async function copyConfig(id: string, expectedVersion: number) {
  return publicSchema.parse(await mutate("/v1/providers/" + id + "/copy", "POST", { expectedVersion }));
}

function validate(data: SaveProvider) {
  const parsed = putSchema.safeParse(data);
  if (!parsed.success) throw new GatewayError("invalid");
  return parsed.data;
}

export async function discoverModels(id: ProfileId, input: DiscoverInput) {
  const parsed = discoverSchema.safeParse(input);
  if (!parsed.success) throw new GatewayError("invalid");
  return catalogSchema.parse(await api("/v1/providers/" + id + "/models", "POST", parsed.data));
}

export async function saveConfig(data: SaveProvider, id: ProfileId = crypto.randomUUID()) {
  return publicSchema.parse(await mutate("/v1/providers/" + id, "PUT", validate(data)));
}
export async function testConfig(id: ProfileId, input: SaveProvider | { version: number }) {
  return z.object({ ok: z.literal(true), elapsedMs: z.number() }).parse(
    await api("/v1/providers/" + id + "/test", "POST", "version" in input ? input : validate(input)));
}
export async function deleteConfig(mode: Selection["mode"], id: string, expectedVersion: number) {
  const path = mode === "single" ? "/v1/providers/" : "/v1/plans/";
  await mutate(path + id, "DELETE", { expectedVersion });
}

type LegacySummary = Pick<LegacyProvider, "id" | "version" | "model" | "baseUrl" | "name">;
export async function legacyConfigs(): Promise<LegacySummary[]> {
  return (await db.aiConfigs.toArray()).map(({ id, version, name, model, baseUrl }) => ({ id, version, name, model, baseUrl }));
}

export async function deleteLegacyConfig(summary: LegacySummary) {
  await db.transaction("rw", db.aiConfigs, async () => {
    const latest = await db.aiConfigs.get(summary.id);
    if (!latest || latest.version !== summary.version || latest.model !== summary.model ||
        latest.baseUrl !== summary.baseUrl || latest.name !== summary.name)
      throw new Error("旧配置已变化，请重新核对。");
    await db.aiConfigs.delete(summary.id);
  });
  changes?.postMessage("refresh");
}

export async function migrateConfirmed(summary: LegacySummary) {
  const old = await db.aiConfigs.get(summary.id);
  if (!old?.apiKey || old.baseUrl !== summary.baseUrl || old.version !== summary.version || old.model !== summary.model)
    throw new Error("旧配置已变更，请重新确认。");
  const data = validate({
    name: old.name, baseUrl: old.baseUrl, model: old.model, temperature: old.temperature,
    apiKey: old.apiKey, storage: "system", expectedVersion: 0, contextWindow: old.contextWindow ?? 128000,
    maxTokens: old.maxTokens ?? 32000, supportsStreaming: old.supportsStreaming ?? true,
    reasoningEffort: old.reasoningEffort, extraBody: old.extraBody, tokenLimitParam: old.tokenLimitParam,
    omitTemperature: old.omitTemperature, timeoutMs: old.timeoutMs, idleTimeoutMs: old.idleTimeoutMs,
    excludeBody: old.excludeBody, extraHeaders: old.extraHeaders,
  });
  const saved = publicSchema.parse(await mutate("/v1/providers/" + crypto.randomUUID() + "/migrate", "POST", data));
  if (saved.storage !== "system" || !saved.hasKey || saved.baseUrl !== old.baseUrl.trim()) throw new GatewayError("vault");
  await db.transaction("rw", db.aiConfigs, async () => {
    const latest = await db.aiConfigs.get(old.id);
    if (JSON.stringify(latest) !== JSON.stringify(old)) throw new Error("旧配置已变更，已保留原记录。");
    await db.aiConfigs.delete(old.id);
  });
  return saved;
}

export async function listRunsByProject(
  projectId: string,
  limit: number = 100
): Promise<GenerationRun[]> {
  const all = await db.generationRuns
    .where("projectId")
    .equals(projectId)
    .toArray();
  return all
    .sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    )
    .slice(0, limit);
}

export async function getRun(
  id: string
): Promise<GenerationRun | undefined> {
  return db.generationRuns.get(id);
}

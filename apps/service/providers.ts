import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { kinds, planProfiles, planSchema, publicSchema, removalBlock, resolveProfile, selectionSchema, settingsSchema,
  type Library, type Plan, type Selection, type EditPlan, type Kind, type ErrorCode, type Profile, type ProfileId,
  type DiscoverInput, type SaveProvider } from "../../src/shared/gateway.ts";
import { requestHeaders } from "../../src/shared/relay.ts";
import { AICompletionError, AIError, AIStreamError } from "./upstream.ts";

export class Fault extends Error {
  status: number;
  code: ErrorCode;
  constructor(status: number, code: ErrorCode) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export function classify(error: unknown): ErrorCode {
  if (error instanceof Fault) return error.code;
  if (error instanceof AIStreamError || error instanceof AICompletionError) {
    if (error.finishReason === "length" || error.finishReason === "content_filter" || error.finishReason === "invalid_response")
      return error.finishReason;
    return "interrupted";
  }
  if (error instanceof AIError) {
    if (error.status === 429) return "rate_limit";
    if (error.status === 401 || error.status === 403) return "auth";
    if (!error.status && (error.code === "timeout" || error.code === "idle_timeout" || error.code === "context_overflow")) return error.code;
    if (error.code === "invalid_response" || error.code === "too_large") return error.code;
  }
  return "upstream";
}

export interface Vault {
  put(id: string, value: string): Promise<void>;
  read(id: string): Promise<string | null>;
  remove(id: string): Promise<unknown>;
}

async function entry(id: string) {
  const { AsyncEntry } = await import("@napi-rs/keyring");
  return new AsyncEntry("ai-novel-workbench", id);
}
export const system: Vault = {
  async put(id, value) { await (await entry(id)).setPassword(value); },
  async read(id) { return (await entry(id)).getPassword(); },
  async remove(id) { return (await entry(id)).deleteCredential(); },
};

const stored = z.object({ profile: publicSchema, slot: z.uuid() });
const savedLibrary = z.object({
  format: z.literal(2), providers: z.array(stored), plans: z.array(planSchema),
  selection: selectionSchema, revision: z.int().nonnegative(),
});
type Persisted = z.infer<typeof stored>;
export type Credentials = { baseUrl: string; apiKey: string; extraHeaders?: string };
export type Connection = Profile & Credentials;

export class Providers {
  private directory: string;
  private vault: Vault;
  private disk = new Map<ProfileId, Persisted>();
  private session = new Map<ProfileId, Connection>();
  private plans: Plan[] = [];
  private selection: Selection = { mode: "single" };
  private revision = 0;
  private writing = false;

  constructor(directory: string, vault: Vault = system) {
    this.directory = directory;
    this.vault = vault;
  }

  async load() {
    try {
      const raw = await readFile(join(this.directory, "providers.json"), "utf8");
      const data = JSON.parse(raw);
      if (Array.isArray(data)) {
        // 保留旧 ID 和凭据槽。直到第一次修改才替换旧文件。
        for (const row of z.array(stored).parse(data)) this.disk.set(row.profile.id, row);
        const defaultId = this.disk.has("default") ? "default" : this.disk.keys().next().value;
        if (!defaultId) return;
        const configured = this.disk.has("default");
        if (configured) this.selection.singleId = defaultId;
        const custom = kinds.filter(kind => this.disk.has(kind));
        if (custom.length) {
          const plan: Plan = { id: randomUUID(), name: "原任务分配", defaultId, version: 1,
            overrides: Object.fromEntries(custom.map(kind => [kind, kind])) };
          this.plans.push(plan);
          // 旧版没有默认连接时 AI 未启用，不能擅自将一个专用模型用于其他任务。
          if (configured) this.selection = { ...this.selection, mode: "plan", planId: plan.id };
        }
      } else {
        const saved = savedLibrary.parse(data);
        for (const row of saved.providers) this.disk.set(row.profile.id, row);
        this.plans = saved.plans;
        this.selection = saved.selection;
        this.revision = saved.revision;
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Fault(500, "vault");
    }
  }

  list(): Profile[] {
    const rows = new Map([...this.disk].map(([id, row]) => [id, row.profile]));
    for (const [id, conn] of this.session) rows.set(id, publicSchema.parse(conn));
    return [...rows.values()];
  }

  library(): Library {
    return { profiles: this.list(), plans: this.plans, selection: this.selection, revision: this.revision };
  }

  resolve(kind: Kind) { return resolveProfile(this.library(), kind); }

  async connection(id: ProfileId): Promise<Connection> {
    const temporary = this.session.get(id);
    if (temporary) return temporary;
    const saved = this.disk.get(id);
    if (!saved) throw new Fault(422, "provider");
    try {
      const raw = await this.vault.read(saved.slot);
      if (!raw) throw new Error();
      const secret = JSON.parse(raw);
      if (secret.baseUrl !== saved.profile.baseUrl || !secret.apiKey) throw new Error();
      requestHeaders(secret.extraHeaders);
      return { ...saved.profile, apiKey: secret.apiKey, extraHeaders: secret.extraHeaders };
    } catch { throw new Fault(503, "vault"); }
  }

  async credentials(id: ProfileId, input: DiscoverInput): Promise<Credentials> {
    const { baseUrl, expectedVersion } = input;
    const source = this.list().find(p => p.id === id);
    if (expectedVersion !== undefined && expectedVersion !== (source?.version ?? 0)) throw new Fault(409, "stale");
    const same = source && source.baseUrl === baseUrl && source.projectId === input.projectId &&
      !(source.storage === "session" && input.storage === "system");
    let apiKey = input.apiKey?.trim();
    let extraHeaders = input.extraHeaders;
    if (!apiKey || (same && source.hasExtraHeaders && extraHeaders === undefined)) {
      if (!same) throw new Fault(422, "provider");
      const previous = await this.connection(source.id);
      if (previous.version !== source.version) throw new Fault(409, "conflict");
      apiKey ||= previous.apiKey;
      extraHeaders ??= previous.extraHeaders;
    }
    return { baseUrl, apiKey, extraHeaders: extraHeaders?.trim() ? extraHeaders : undefined };
  }

  async prepare(id: ProfileId, input: SaveProvider): Promise<Connection> {
    const config = settingsSchema.strip().parse(input);
    const current = this.list().find(p => p.id === id);
    const credentials = await this.credentials(id, input);
    const confidential = [credentials.apiKey, ...Object.values(requestHeaders(credentials.extraHeaders))];
    if (confidential.some(value => value.length >= 6 && JSON.stringify(config).includes(value))) throw new Fault(422, "invalid");
    return { ...config, ...credentials, id, version: Math.max(Date.now(), (current?.version ?? 0) + 1), hasKey: true,
      ...(credentials.extraHeaders && { hasExtraHeaders: true }) };
  }

  private async write<T>(action: () => Promise<T>) {
    if (this.writing) throw new Fault(409, "busy");
    this.writing = true;
    try { return await action(); }
    catch (error) {
      if (error instanceof Fault) throw error;
      throw new Fault(503, "vault");
    } finally { this.writing = false; }
  }

  private async commit({ disk = this.disk, plans = this.plans, selection = this.selection }:
    { disk?: Map<ProfileId, Persisted>; plans?: Plan[]; selection?: Selection }) {
    // 只持久化重启后仍然完整的方案。临时选择失效时保持未启用，不能擅自换模型。
    const durable = plans.filter(plan => [...planProfiles(plan)].every(id => disk.has(id)));
    const saved = { ...selection };
    if (saved.singleId && !disk.has(saved.singleId)) delete saved.singleId;
    if (saved.planId && !durable.some(p => p.id === saved.planId)) {
      delete saved.planId;
    }
    const revision = this.revision + 1;
    if (disk.size || this.disk.size) {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const temp = join(this.directory, randomUUID() + ".tmp");
      const file = { format: 2, providers: [...disk.values()], plans: durable, selection: saved, revision };
      await writeFile(temp, JSON.stringify(file), { mode: 0o600, flag: "wx" });
      await rename(temp, join(this.directory, "providers.json"));
    }
    this.disk = disk;
    this.plans = plans;
    this.selection = selection;
    this.revision = revision;
  }

  private async store(connection: Connection, verify?: (connection: Connection) => Promise<unknown>) {
    const { id } = connection;
    const profile = publicSchema.parse(connection);
    const old = this.disk.get(id);
    const selection: Selection = this.disk.size || this.session.size ? this.selection : { mode: "single", singleId: id };
    if (connection.storage === "session") {
      if (old) connection.restoresSystem = true;
      this.session.set(id, connection);
      this.selection = selection;
      this.revision++;
      return publicSchema.parse(connection);
    }
    const slot = randomUUID();
    const encoded = JSON.stringify({ baseUrl: profile.baseUrl, apiKey: connection.apiKey, extraHeaders: connection.extraHeaders });
    try {
      await this.vault.put(slot, encoded);
      if (await this.vault.read(slot) !== encoded) throw new Error();
      await verify?.(connection);
      await this.commit({ disk: new Map(this.disk).set(id, { profile, slot }), selection });
    } catch (error) {
      await this.vault.remove(slot).catch(() => {});
      throw error;
    }
    this.session.delete(id);
    if (old) await this.vault.remove(old.slot).catch(() => {});
    return profile;
  }

  save(id: ProfileId, input: SaveProvider, verify?: (connection: Connection) => Promise<unknown>) {
    return this.write(async () => this.store(await this.prepare(id, input), verify));
  }

  copy(id: ProfileId, expectedVersion: number) {
    return this.write(async () => {
      const source = await this.connection(id);
      if (source.version !== expectedVersion) throw new Fault(409, "stale");
      const config = settingsSchema.strip().parse(source);
      return this.store({ ...config, name: source.name.slice(0, 115) + " 副本", id: randomUUID(),
        version: Date.now(), hasKey: true, apiKey: source.apiKey,
        ...(source.extraHeaders && { extraHeaders: source.extraHeaders, hasExtraHeaders: true }) });
    });
  }

  savePlan(id: string, { expectedVersion, ...data }: EditPlan) {
    return this.write(async () => {
      const current = this.plans.find(p => p.id === id);
      if ((current?.version ?? 0) !== expectedVersion) throw new Fault(409, "stale");
      const ids = new Set(this.list().map(p => p.id));
      if (![...planProfiles(data)].every(ref => ids.has(ref))) throw new Fault(422, "provider");
      const plan = { ...data, id, version: expectedVersion + 1 };
      const plans = current ? this.plans.map(p => p.id === id ? plan : p) : [...this.plans, plan];
      await this.commit({ plans });
      return plan;
    });
  }

  select(mode: Selection["mode"], id: string | null, expectedRevision: number) {
    return this.write(async () => {
      if (this.revision !== expectedRevision) throw new Fault(409, "stale");
      const rows = mode === "single" ? this.list() : this.plans;
      if (!(mode === "single" && id === null) && !rows.some(item => item.id === id)) throw new Fault(422, "provider");
      const selection = { ...this.selection, mode };
      if (mode === "single") selection.singleId = id ?? undefined;
      else selection.planId = id!;
      await this.commit({ selection });
      return selection;
    });
  }

  remove(type: Selection["mode"], id: string, expectedVersion: number) {
    return this.write(async () => {
      const rows = type === "single" ? this.list() : this.plans;
      if (rows.find(p => p.id === id)?.version !== expectedVersion) throw new Fault(409, "stale");
      if (removalBlock(this.library(), type, id)) throw new Fault(409, "in_use");
      const selection = { ...this.selection };
      if (type === "plan") {
        if (selection.planId === id) delete selection.planId;
        await this.commit({ plans: this.plans.filter(p => p.id !== id), selection });
      } else if (this.session.has(id) && this.disk.has(id)) {
        // 移除临时覆盖后恢复同 ID 的系统版本。
        this.session.delete(id);
        this.revision++;
      } else {
        if (selection.singleId === id) delete selection.singleId;
        const old = this.disk.get(id);
        const disk = new Map(this.disk);
        disk.delete(id);
        await this.commit({ disk, selection });
        this.session.delete(id);
        if (old) await this.vault.remove(old.slot);
      }
      return { ok: true };
    });
  }
}

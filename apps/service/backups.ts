import { rows, insert } from "./assistantArchive.ts";
import { scopes } from "../../src/shared/assistant.ts";
import { backup, DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, readFileSync, renameSync, rmSync, writeFileSync, unlinkSync, lstatSync } from "node:fs";
import { chmod, mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { BookDatabase, verifyDatabase } from "./sqlite.ts";
import { commands } from "../../src/features/storage/commands.ts";

const filename = /^(auto|manual)-(\d{13})-([a-f0-9]{64})\.sqlite$/;
const selected = z.strictObject({ id: z.string().regex(filename), projectId: z.string().min(1).optional(), ideaId: z.uuid().optional() });
const target = selected.pick({ id: true });
const label = z.string().trim().max(60);
const preferences = z.strictObject({ automatic: z.boolean(), labels: z.record(z.string().regex(filename), label) });
const update = z.union([target.extend({ label }), z.strictObject({ automatic: z.boolean() })]);
const day = 86_400_000;
async function checksum(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

// Keep the newest valid snapshot per day for seven days and per week for four
// older weeks. Manual copies are retained until explicitly removed by the owner.
export function expired(names: string[], now: number) {
  const kept = new Set<string>();
  return [...names].sort().reverse().filter(name => {
    const match = name.match(filename);
    if (match?.[1] !== "auto") return false;
    const age = Math.floor(now / day) - Math.floor(Number(match[2]) / day);
    if (age < 0) return false;
    const key = age < 7 ? "day" + age : "week" + Math.floor((age - 7) / 7);
    if (age >= 35 || kept.has(key)) return true;
    kept.add(key);
    return false;
  });
}

export class Backups {
  directory: string;
  books: BookDatabase;
  error = "";
  private pending?: Promise<string>;
  private timer?: NodeJS.Timeout;
  private lastChanges = 0;
  private settingsPath: string;
  private settings: z.infer<typeof preferences> = { automatic: true, labels: {} };
  private settingsError = "";
  constructor(home: string, books: BookDatabase) {
    this.directory = join(home, "backups");
    this.books = books;
    this.settingsPath = join(home, "backup-settings.json");
    try {
      this.settings = preferences.parse(JSON.parse(readFileSync(this.settingsPath, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        this.settingsError = "无法读取备份设置，暂按默认策略自动备份。请检查 backup-settings.json。";
    }
  }

  private saveSettings(next: typeof this.settings) {
    if (this.settingsError) throw new Error(this.settingsError);
    const temp = this.settingsPath + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
      renameSync(temp, this.settingsPath);
      this.settings = next;
    } finally { rmSync(temp, { force: true }); }
  }

  private snapshotFile(id: string) {
    if (id.match(filename)?.[0] !== id) throw new Error("无效的快照名称。");
    const path = join(this.directory, id);
    if (!lstatSync(path).isFile()) throw new Error("快照不是普通文件。");
    return path;
  }

  configure(change: z.infer<typeof update>) {
    const input = update.parse(change);
    if ("automatic" in input) {
      this.saveSettings({ ...this.settings, automatic: input.automatic });
      return;
    }
    this.snapshotFile(input.id);
    const labels = { ...this.settings.labels };
    if (input.label) labels[input.id] = input.label;
    else delete labels[input.id];
    this.saveSettings({ ...this.settings, labels });
  }

  remove(id: string) {
    // A damaged snapshot must also be removable. Never accept an arbitrary path.
    const path = this.snapshotFile(id);
    unlinkSync(path);
    if (Object.hasOwn(this.settings.labels, id)) {
      const labels = { ...this.settings.labels };
      delete labels[id];
      try { this.saveSettings({ ...this.settings, labels }); }
      catch { this.error = "快照已删除，名称清理失败，请检查备份设置文件。"; }
    }
  }
  private async names() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    return (await readdir(this.directory)).filter(name => filename.test(name))
      .sort((a,b) => Number(b.match(filename)![2]) - Number(a.match(filename)![2]));
  }
  async list() {
    const items = (await this.names()).map(id => {
      const [, kind, createdAt] = id.match(filename)!;
      return { id, kind, createdAt: Number(createdAt), label: this.settings.labels[id] ?? "" };
    });
    return { items, automatic: this.settings.automatic, error: this.settingsError || this.error };
  }
  private async publish(manual: boolean) {
    const now = Date.now();
    const temp = join(this.directory, randomUUID() + ".tmp");
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await backup(this.books.sql, temp);
      await chmod(temp, 0o600);
      const copy = new DatabaseSync(temp);
      try {
        copy.exec("PRAGMA journal_mode=DELETE");
        verifyDatabase(copy);
      } finally { copy.close(); }
      const hash = await checksum(temp);
      const id = `${manual ? "manual" : "auto"}-${now}-${hash}.sqlite`;
      await rename(temp, join(this.directory, id));
      this.error = "";
      if (!manual) {
        for (const old of expired(await this.names(), now))
          try { this.remove(old); }
          catch { this.error = "快照已生成，但旧备份清理失败。请检查备份目录。"; }
      }
      return id;
    } catch {
      this.error = "最近一次备份失败，请检查磁盘空间和备份目录。已有快照保留。";
      throw new Error(this.error);
    } finally { await rm(temp, { force: true }).catch(() => {}); }
  }
  async create(manual = true): Promise<string> {
    if (this.pending) {
      if (!manual) return this.pending;
      await this.pending;
      return this.create(true);
    }
    this.pending = this.publish(manual);
    try { return await this.pending; }
    finally { this.pending = undefined; }
  }
  async inspect(id: string, projectId?: string, ideaId?: string) {
    const path = this.snapshotFile(id);
    if (await checksum(path) !== id.match(filename)![3]) throw new Error("备份校验失败");
    const snapshot = new BookDatabase(this.directory, path);
    try {
      if (projectId && ideaId) throw new Error("每次只能恢复一项。");
      if (!projectId) {
        const version = Number(snapshot.sql.prepare("PRAGMA user_version").get()?.user_version);
        const ideas = version >= 5 ? rows(snapshot.sql, "thread", undefined, ideaId) : [];
        if (!ideaId) return {
          projects: await snapshot.run(() => commands.listProjects()),
          ideas: ideas.map(({id, title}) => ({id, title})),
        };
        const idea = ideas[0];
        if (!idea || idea.projectId || idea.volumeId) throw new Error("快照中找不到这条自由构思。");
        // Restore content only. A restored copy can never resume a pending command.
        const thread = {
          id: randomUUID(), title: idea.title.slice(0, 112) + "（恢复副本）",
          scope: scopes.parse({}), updatedAt: new Date().toISOString(),
          messages: idea.messages.map(m => ({...m, id: randomUUID()})),
        };
        await this.books.transact(async () => insert(this.books.sql, "thread", thread));
        return { ideaId: thread.id };
      }
      const data = await snapshot.run(() => commands.projectPackage(projectId));
      data.project.title += "（恢复副本）";
      return { projectId: await this.books.transact(() => commands.importPackage(data)) };
    } finally { await snapshot.close(); }
  }
  async auto() {
    if (!this.settings.automatic) return;
    const changes = Number(this.books.sql.prepare("SELECT total_changes() AS n").get()!.n);
    if (this.lastChanges === changes || !this.books.sql.prepare("SELECT 1 FROM projects UNION ALL SELECT 1 FROM assistant_data UNION ALL SELECT 1 FROM studio_data LIMIT 1").get()) return;
    await this.create(false);
    this.lastChanges = changes;
  }
  start() {
    this.timer = setInterval(() => { void this.auto().catch(() => {}); }, 10 * 60_000).unref();
  }
  async close() {
    clearInterval(this.timer);
    await this.pending?.catch(() => {});
    await this.auto().catch(() => {});
  }
  register(app: FastifyInstance) {
    app.get("/v1/workspace/backups", async () => this.list());
    app.post("/v1/workspace/backups", async (_, reply) => {
      try { return { id: await this.create() }; }
      catch { return reply.status(503).send({ code: "workspace", message: this.error }); }
    });
    app.put("/v1/workspace/backups", async (req, reply) => {
      const change = update.parse(req.body);
      try { this.configure(change); return { ok: true }; }
      catch { return reply.code(409).send({ code: "workspace", message: "修改失败，请检查备份是否存在及目录权限。" }); }
    });
    app.delete("/v1/workspace/backups", async (req, reply) => {
      const { id } = target.parse(req.body);
      try { this.remove(id); return { ok: true }; }
      catch { return reply.code(409).send({ code: "workspace", message: "无法删除快照，请刷新列表并检查文件权限。" }); }
    });
    app.post("/v1/workspace/restore", async (req, reply) => {
      const { id, projectId, ideaId } = selected.parse(req.body);
      try { return await this.inspect(id, projectId, ideaId); }
      catch { return reply.status(422).send({ code: "workspace", message: "备份不可用或校验失败，未覆盖原作品。" }); }
    });
  }
}

import assert from "node:assert/strict";
import { mkdtemp, cp, symlink, readdir, rm, mkdir, copyFile, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { buildService } from "../apps/service/server.ts";
const source = process.argv[2];
if (!source) throw Error("请提供可信的本项目 6.4.0 源码目录。");
const root = await mkdtemp(join(tmpdir(), "studio-upgrade-")),
  book = join(root, "upgrade"),
  rollback = join(root, "rollback"),
  old = join(root, "old");
const steps = [];
async function boot(create, directory, expected, check) {
  const app = await create({ directory });
  const server = await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    const { version } = await (await fetch(server + "/v1/health")).json();
    assert.equal(version, expected);
    const { session } = await (await fetch(server + "/v1/session", { headers: { "x-workbench": "1" } })).json();
    const call = async (name, ...args) => {
      const r = await fetch(server + "/v1/workspace/" + name, {
        method: "POST",
        headers: { "x-local-session": session, "content-type": "application/json" },
        body: JSON.stringify({ args }),
      });
      assert.equal(r.status, 200);
      return (await r.json()).value;
    };
    await check(call);
  } finally {
    await app.close();
  }
  await assert.rejects(fetch(server + "/v1/health"));
  steps.push(expected + " started, verified and stopped");
}
try {
  await mkdir(old);
  for (const name of ["src", "apps", "package.json"])
    await cp(join(source, name), join(old, name), { recursive: true });
  await symlink(resolve("node_modules"), join(old, "node_modules"), "dir");
  const previous = await import(pathToFileURL(join(old, "apps/service/server.ts")).href);
  let p, chapter;
  await boot(previous.buildService, book, "6.4.0", async (call) => {
    p = (await call("createProject", "跨版本回退验证")).id;
    const v = await call("createVolume", p, { title: "渡河" });
    chapter = await call("createChapter", p, {
      title: "雨夜",
      volumeId: v.id,
      userIdea: "出发",
      content: "船靠岸了。",
    });
  });
  async function check(call) {
    assert.equal((await call("listProjects"))[0].id, p);
    assert.deepEqual((await call("listChaptersByProject", p))[0], chapter);
  }
  await boot(buildService, book, "6.5.0", async (call) => {
    await check(call);
    assert.equal((await call("studio/getRules", p)).items.length, 10);
  });
  const file = (await readdir(join(book, "backups"))).find((name) => name.startsWith("manual-"));
  const path = join(book, "backups", file);
  const checksum = createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
  assert.ok(file.endsWith(checksum + ".sqlite"));
  const schema = (directory) => {
    const db = new DatabaseSync(join(directory, "library.sqlite"), { readOnly: true });
    try {
      return Number(db.prepare("PRAGMA user_version").get().user_version);
    } finally {
      db.close();
    }
  };
  assert.equal(schema(book), 6);
  await assert.rejects(previous.buildService({ directory: book }), /书库版本|完整性/);
  steps.push("6.4.0 refused schema 6");
  await mkdir(rollback);
  await copyFile(path, join(rollback, "library.sqlite"));
  assert.equal(schema(rollback), 5);
  await boot(previous.buildService, rollback, "6.4.0", check);
  await boot(buildService, book, "6.5.0", check);
  const data = {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    steps,
    snapshotSHA256: checksum,
    upgraded: schema(book),
    rolledBackCopy: schema(rollback),
  };
  if (process.env.STUDIO_SHOTS)
    await writeFile(join(process.env.STUDIO_SHOTS, "upgrade.json"), JSON.stringify(data, null, 2) + "\n");
  console.log("✓", data);
} finally {
  await rm(root, { recursive: true, force: true });
}

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer as http } from "node:http";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, createConnection, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const cwd = resolve(import.meta.dirname, "..");
const host = "127.0.0.1";
const main = "apps/service/main.ts";

async function listen(port = 0) {
  const server = createServer((s) => s.destroy()).listen(port, host);
  await once(server, "listening");
  return server;
}
const release = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));
function port(server: Server) {
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
}
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "anw-start-"));
  const listeners = await Promise.all([listen(), listen()]);
  const [web, api] = listeners.map(port);
  await Promise.all(listeners.map(release));
  const directory = join(root, "library");
  const url = "http://" + host + ":" + web;
  const jobs: { child: import("node:child_process").ChildProcess; closed: Promise<unknown> }[] = [];
  function launch(args: string[], home = directory) {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", ...args], {
      cwd,
      env: { ...process.env, WORKBENCH_HOME: home, PORT: String(web), WORKBENCH_SERVICE_PORT: String(api) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (b) => (output += b));
    child.stderr.on("data", (b) => (output += b));
    const closed = once(child, "close");
    async function until(condition: () => boolean) {
      const deadline = Date.now() + 14000;
      while (!condition()) {
        if (Date.now() > deadline || child.exitCode !== null || child.signalCode)
          assert.fail("进程未按预期运行 " + output);
        await delay(25);
      }
    }
    const job = {
      child,
      closed,
      read: () => output,
      until,
      async ready() {
        await until(() => output.includes(args.includes("--api-only") ? "本机网关 http" : "小说工作台 http"));
      },
      async ended(code = 0) {
        await until(() => child.exitCode !== null || !!child.signalCode);
        const [actual] = await closed;
        assert.equal(actual, code, output);
      },
    };
    jobs.push(job);
    return job;
  }
  t.after(async () => {
    for (const job of jobs)
      if (job.child.exitCode === null && !job.child.signalCode) job.child.kill("SIGKILL");
    await Promise.all(jobs.map((j) => j.closed));
    await rm(root, { recursive: true, force: true });
  });
  const cli = (flag: string, home?: string) => launch([main, flag], home);
  const free = async () => {
    for (const n of [web, api]) await release(await listen(n));
  };
  async function session() {
    const res = await fetch(url + "/v1/session", { headers: { "x-workbench": "1", connection: "close" } });
    assert.equal(res.status, 200);
    return (await res.json()).session as string;
  }
  async function call(name: string, ...args: unknown[]) {
    const res = await fetch(url + "/v1/workspace/" + name, {
      method: "POST",
      headers: {
        "x-local-session": await session(),
        "content-type": "application/json",
        connection: "close",
      },
      body: JSON.stringify({ args }),
    });
    assert.equal(res.status, 200);
    return (await res.json()).value;
  }
  return { api, web, root, directory, url, cli, launch, free, session, call };
}

test("开发启动 · 连续启动真正更换实例，旧服务完成退出备份，Ctrl+C 同时释放两个端口", async (t) => {
  const f = await fixture(t);
  const first = f.cli("--dev");
  await first.ready();
  const old = await f.session();
  const { id } = await f.call("createProject", "重启测试");
  const second = f.cli("--dev");
  await second.ready();
  await first.ended();
  assert.notEqual(await f.session(), old);
  assert.equal((await f.call("listProjects"))[0].id, id);
  assert.ok((await readdir(join(f.directory, "backups"))).some((name) => name.startsWith("auto-")));
  assert.match(await (await fetch(f.url + "/")).text(), /\/@vite\/client/);
  second.child.kill("SIGINT");
  await second.ended();
  await f.free();
});

test("开发启动 · 接管分别启动的前后端，停止命令重复执行也成功", async (t) => {
  const f = await fixture(t);
  const api = f.cli("--api-only"),
    web = f.cli("--web-only");
  await Promise.all([api.ready(), web.ready()]);
  const old = await f.session();
  const full = f.cli("--dev");
  await full.ready();
  await Promise.all([api.ended(), web.ended()]);
  assert.notEqual(await f.session(), old);
  await f.cli("--stop").ended();
  await full.ended();
  await f.free();
  const again = f.cli("--stop");
  await again.ended();
  assert.match(again.read(), /没有运行/);
});

test("开发启动 · 单独调试时结束页面会通知网关关闭，同时停两端不会互相等待", async (t) => {
  const f = await fixture(t);
  for (const both of [false, true]) {
    const api = f.cli("--api-only"),
      web = f.cli("--web-only");
    await Promise.all([api.ready(), web.ready()]);
    web.child.kill("SIGTERM");
    if (both) api.child.kill("SIGTERM");
    await Promise.all([api.ended(), web.ended()]);
    await f.free();
  }
});

test("开发启动 · 其他程序占端口不被终止，启动失败不打开书库、不遗留监听", async (t) => {
  const f = await fixture(t);
  for (const n of [f.api, f.web]) {
    const foreign = await listen(n);
    try {
      const dev = f.cli("--dev");
      await dev.ended(1);
      assert.match(dev.read(), new RegExp("端口 " + n + " 被其他程序占用"));
      assert.equal(foreign.listening, true);
      assert.equal(existsSync(f.directory), false);
    } finally {
      await release(foreign);
    }
    await f.free();
  }
});

test("开发启动 · 相同端口的另一书库不能接管原实例，残留网关可由本书库重启接管", async (t) => {
  const f = await fixture(t);
  const api = f.cli("--api-only");
  await api.ready();
  const other = join(f.root, "other");
  await f.cli("--stop", other).ended();
  await f.cli("--dev", other).ended(1);
  assert.equal(api.child.exitCode, null);
  assert.equal(existsSync(other), false);
  const dev = f.cli("--dev");
  await dev.ready();
  await api.ended();
  dev.child.kill("SIGHUP");
  await dev.ended();
  await f.free();
});

test("开发启动 · 强制中断后可清理失效控制通道并重启", async (t) => {
  const f = await fixture(t);
  const dev = f.cli("--dev");
  await dev.ready();
  dev.child.kill("SIGKILL");
  await dev.closed;
  await f.free();
  const again = f.cli("--dev");
  await again.ready();
  assert.ok(await f.session());
  await f.cli("--stop").ended();
  await again.ended();
  await f.free();
});

test("开发启动 · 页面或网关监听意外关闭时另一端也会停机", async (t) => {
  const f = await fixture(t);
  for (const key of ["PORT", "WORKBENCH_SERVICE_PORT"]) {
    // 在隔离子进程中取得实际 HTTP 监听，模拟单端意外关闭。
    const script = [
      'import { Server } from "node:http";',
      "const listen=Server.prototype.listen; let selected;",
      "Server.prototype.listen=function(...args){",
      ' this.once("listening",()=>{if(this.address().port===Number(process.env.' + key + "))selected=this});",
      " return listen.apply(this,args);",
      "};",
      'await import("./apps/service/main.ts");',
      "selected.close();",
    ].join("\n");
    const dev = f.launch(["--input-type=module", "--eval", script, "--", "--dev"]);
    await dev.ended(1);
    assert.match(dev.read(), /监听异常结束/);
    await f.free();
  }
});

test("开发启动 · 有生成请求时重启会断开上游，已存消息保留且不重发", async (t) => {
  const f = await fixture(t);
  let count = 0;
  const upstream = http((req) => {
    count++;
    req.resume();
  }).listen(0, host);
  await once(upstream, "listening");
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  const dev = f.cli("--dev");
  await dev.ready();
  const token = await f.session();
  const response = await fetch(f.url + "/v1/providers/" + randomUUID(), {
    method: "PUT",
    headers: { "x-local-session": token, "content-type": "application/json" },
    body: JSON.stringify({
      name: "临时测试",
      apiKey: "mock-key",
      baseUrl: "http://" + host + ":" + port(upstream) + "/v1",
      model: "dev-test",
      temperature: 0.4,
      maxTokens: 500,
      contextWindow: 16000,
      supportsStreaming: false,
      storage: "session",
    }),
  });
  assert.equal(response.status, 200);
  const ask = async (body: object) => {
    const res = await fetch(f.url + "/v1/workspace/assistant", {
      method: "POST",
      headers: {
        "x-local-session": await f.session(),
        "content-type": "application/json",
        connection: "close",
      },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200);
    return (await res.json()).thread;
  };
  const thread = await ask({ action: "new" });
  await ask({ action: "send", thread: thread.id, revision: thread.updatedAt, text: "讨论开头" });
  await dev.until(() => count === 1);
  const next = f.cli("--dev");
  await next.ready();
  await dev.ended();
  const saved = await ask({ action: "open", thread: thread.id });
  assert.equal(saved.messages[0].content, "讨论开头");
  assert.equal(saved.running, undefined);
  assert.equal(count, 1);
  next.child.kill("SIGTERM");
  await next.ended();
  await f.free();
});

test("开发启动 · 未发完的 HTTP 请求不会让网关一直占用端口", async (t) => {
  const f = await fixture(t);
  const dev = f.cli("--dev");
  await dev.ready();
  const connection = createConnection(f.api, host);
  connection.on("error", () => {});
  t.after(() => {
    connection.destroy();
  });
  await once(connection, "connect");
  connection.write("GET /v1/health HTTP/1.1\r\nHost: localhost");
  await f.cli("--stop").ended();
  await dev.ended();
  await f.free();
});

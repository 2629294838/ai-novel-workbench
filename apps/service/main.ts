import { createServer } from "node:http";
import { createServer as probeServer } from "node:net";
import { once } from "node:events";
import { resolve } from "node:path";
import { control, directory, stopDevelopment, type DevMode } from "./devControl.ts";
import type { buildService } from "./server.ts";
import type { ViteDevServer } from "vite";

const host = "127.0.0.1";
const mode: DevMode | undefined = process.argv.includes("--dev")
  ? "dev"
  : process.argv.includes("--api-only")
    ? "api"
    : process.argv.includes("--web-only")
      ? "web"
      : undefined;

function port(value: string | undefined, fallback: number) {
  const n = Number(value || fallback);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error("端口号须为 1 至 65535 的整数。");
  return n;
}

// 先排除端口冲突，避免一次失败的启动打开书库、执行升级或恢复任务。
async function checkPort(port: number) {
  const probe = probeServer((socket) => socket.destroy());
  probe.listen(port, host);
  await once(probe, "listening");
  await new Promise<void>((resolve) => probe.close(() => resolve()));
}

async function run() {
  if (process.argv.includes("--stop")) {
    console.info((await stopDevelopment()) ? "开发工作台已停止。" : "当前没有运行中的开发工作台。");
    return;
  }
  const webPort = port(process.env.PORT, 5173);
  const servicePort = mode ? port(process.env.WORKBENCH_SERVICE_PORT, 4317) : webPort;
  if (mode && servicePort === webPort) throw new Error("前端和网关需要使用不同端口。");

  const web = mode === "dev" || mode === "web" ? createServer() : undefined;
  let app: Awaited<ReturnType<typeof buildService>> | undefined;
  let vite: ViteDevServer | undefined;
  let release: (() => void) | undefined;
  let closing: Promise<void> | undefined;
  let stage = "检查运行实例";
  let activePort = servicePort;

  async function start() {
    if (mode) {
      if (mode === "dev" && (await stopDevelopment())) console.info("旧开发实例已停止，正在重新启动。");
      if (closing) return;
      release = await control(mode, shutdown);
    }
    if (closing) return;
    stage = "检查端口";
    if (mode !== "web") await checkPort(servicePort);
    if (web) {
      activePort = webPort;
      await checkPort(webPort);
    }
    if (closing) return;
    if (web) {
      stage = "加载 Vite";
      // 由本进程管理 HTTP 和信号，Vite 重载配置时只重建中间件和 HMR。
      vite = await (
        await import("vite")
      ).createServer({
        server: { middlewareMode: { server: web }, hmr: { server: web }, port: webPort },
      });
      web.on("request", vite.middlewares);
    }
    if (closing) return;
    if (mode !== "web") {
      stage = "打开本机书库";
      const { buildService } = await import("./server.ts");
      app = await buildService({
        directory,
        proxyPorts: mode ? [webPort] : [],
        staticRoot: mode ? undefined : resolve("dist"),
        log: (entry) => console.info(JSON.stringify(entry)),
      });
      if (closing) return;
      stage = "启动本机网关";
      activePort = servicePort;
      await app.listen({ port: servicePort, host });
      app.server.once("close", unexpectedClose);
      app.server.on("error", unexpectedClose);
    }
    if (closing) return;
    if (web) {
      stage = "启动页面";
      activePort = webPort;
      web.listen(webPort, host);
      await once(web, "listening");
      web.once("close", unexpectedClose);
      web.on("error", unexpectedClose);
    }
    if (closing) return;
    if (mode !== "web") console.info("本机网关 http://127.0.0.1:" + servicePort);
    if (mode !== "api") console.info("小说工作台 http://localhost:" + webPort);
    if (mode === "dev") console.info("按 Ctrl+C 同时停止前端与网关，或在其他终端运行 npm run dev:stop。");
  }

  function unexpectedClose() {
    if (closing) return;
    console.error("监听异常结束，正在停止工作台。");
    process.exitCode = 1;
    stopPair();
  }

  function stopPair() {
    if (closing) return;
    // 不让两端同时收到信号时各自等待对方的停机回执。
    if (mode === "web" || mode === "api") {
      void stopDevelopment(mode === "api" ? "web" : "api").catch(() => {
        console.error("另一端没有确认停机，可用 npm run dev:stop 再次检查。");
        process.exitCode = 1;
      });
    }
    void shutdown().catch(() => {});
  }

  function shutdown() {
    return (closing ??= (async () => {
      // 启动中收到 Ctrl+C 或重启通知时，等已经开始的初始化返回再统一释放。
      await starting.catch(() => {});
      const closePage = web?.listening
        ? new Promise<void>((resolve) => {
            web.close(() => resolve());
            web.closeAllConnections();
          })
        : undefined;
      // 断开的浏览器可能留下不完整的 HTTP 请求。只清理连接，仍等待书库提交与退出备份。
      const drain = setTimeout(() => app?.server.closeAllConnections(), 2000).unref();
      const results = await Promise.allSettled([closePage, vite?.close(), app?.close()]);
      clearTimeout(drain);
      release?.();
      if (results.some((r) => r.status === "rejected")) {
        console.error("部分资源未能正常关闭，请检查本机书库与备份状态。");
        process.exitCode = 1;
        throw new Error("停机未完成");
      }
      if (app || vite) console.info("工作台已停止。");
    })());
  }

  const starting = start();
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, stopPair);
  try {
    await starting;
  } catch (reason) {
    await shutdown();
    const code = (reason as NodeJS.ErrnoException).code;
    if (code === "EADDRINUSE") {
      if (stage === "检查运行实例")
        throw new Error("另一条启动命令正在运行，请查看对应终端。", { cause: reason });
      throw new Error(
        "端口 " +
          activePort +
          " 被其他程序占用，已保留该进程。可调整 " +
          (activePort === webPort ? "PORT" : "WORKBENCH_SERVICE_PORT") +
          " 后再启动。",
        { cause: reason },
      );
    }
    if (stage === "检查运行实例") throw reason;
    throw new Error(
      stage +
        "失败" +
        (code ? "（" + code + "）" : "") +
        (stage === "打开本机书库"
          ? "，请检查数据目录权限、书库版本和完整性，保留原文件和备份。"
          : "，请检查端口、依赖及构建目录。"),
      { cause: reason },
    );
  }
}

await run().catch((reason) => {
  console.error(reason instanceof Error ? reason.message : "工作台启动失败。");
  process.exitCode = 1;
});

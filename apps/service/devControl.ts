import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync, unlinkSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

export type DevMode = "dev" | "api" | "web";
const modes: DevMode[] = ["dev", "api", "web"];
export const directory = resolve(process.env.WORKBENCH_HOME || join(homedir(), ".ai-novel-workbench"));

// 本机控制通道与 HTTP 端口分离。只接管同一用户、同一份代码、同一书库的开发进程。
function channel(mode: DevMode) {
  const key = createHash("sha256")
    .update(
      JSON.stringify([
        process.getuid?.() ?? homedir(),
        realpathSync(join(import.meta.dirname, "../..")),
        directory,
      ]),
    )
    .digest("hex")
    .slice(0, 24);
  const name = key + "-" + mode;
  if (process.platform === "win32") return "\\\\.\\pipe\\anw-" + name;
  // Darwin 的 unix socket 路径上限为 103 字节。
  const root = Buffer.byteLength(tmpdir()) > 50 ? "/tmp" : tmpdir();
  const folder = join(root, "anw-" + process.getuid!());
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const stat = lstatSync(folder);
  if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0) {
    throw new Error("工作台临时目录权限不正确，请检查 " + folder);
  }
  return join(folder, name);
}

const command = "ai-novel-workbench/dev/stop/1";
const ack = "stopped";

async function stopOne(mode: DevMode) {
  const path = channel(mode);
  const file = process.platform !== "win32" && lstatSync(path, { throwIfNoEntry: false });
  return new Promise<boolean>((resolve, reject) => {
    const socket = createConnection(path);
    // 两个独立终端同时退出时，对端可能在 connect 和 write 之间已完成关闭。
    const released = () => process.platform !== "win32" && !existsSync(path);
    let response = "";
    socket.setEncoding("utf8");
    socket.setTimeout(30_000, () =>
      socket.destroy(new Error("旧实例未能在 30 秒内完成停机，请检查原终端。")),
    );
    socket.once("connect", () => socket.end(command));
    socket.on("data", (chunk) => {
      response += chunk;
    });
    socket.once("end", () => {
      if (response === ack || (!response && released())) resolve(true);
      else reject(new Error("旧实例没有确认停机，请检查原终端。"));
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return resolve(false);
      if ((error.code === "EPIPE" || error.code === "ECONNRESET") && released()) return resolve(true);
      if (error.code === "ECONNREFUSED" && file && file.isSocket()) {
        // 上次进程被强制终止，只有旧路径仍指向同一个失效 socket 时才清理。
        try {
          const current = lstatSync(path, { throwIfNoEntry: false });
          if (current?.ino === file.ino && current.dev === file.dev) unlinkSync(path);
          return resolve(false);
        } catch (reason) {
          reject(reason);
          return;
        }
      }
      reject(error);
    });
  });
}

export async function stopDevelopment(only?: DevMode) {
  const stopped = await Promise.all((only ? [only] : modes).map(stopOne));
  return stopped.some(Boolean);
}

export async function control(mode: DevMode, shutdown: () => Promise<void>) {
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let input = "";
    socket.setEncoding("utf8");
    socket.on("error", () => socket.destroy());
    socket.setTimeout(3000, () => socket.destroy());
    socket.on("data", (chunk) => {
      input += chunk;
      if (!command.startsWith(input)) socket.destroy();
    });
    socket.once("end", () => {
      if (input !== command) return socket.destroy();
      socket.setTimeout(0);
      void shutdown().then(
        () => socket.end(ack),
        () => socket.end("failed"),
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(channel(mode), () => {
      server.off("error", reject);
      resolve();
    });
  });
  // 先关闭监听，等调用者收到确认后连接自然结束，避免互相等待。
  return () => server.close();
}

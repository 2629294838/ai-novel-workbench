import { z } from "zod";
import { errorText, eventSchema, type ErrorCode, type Frame } from "../../shared/gateway.ts";
import { AIError } from "./aiClient.ts";

let session: Promise<string> | undefined;
async function bootstrap() {
  const response = await fetch("/v1/session", {
    headers: { "x-workbench": "1" }, mode: "same-origin", redirect: "error", signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) throw new Error();
  return z.object({ session: z.uuid() }).parse(await response.json()).session;
}

export class GatewayError extends AIError {
  declare code: ErrorCode;
  constructor(code: ErrorCode, status?: number, retryAfter?: number) {
    super(errorText[code] + (retryAfter ? ` 建议 ${retryAfter} 秒后重试。` : ""), status, { code, retryAfter });
  }
}

export async function request(path: string, method: string, body?: unknown, cursor?: number, retryAuth = true, signal?: AbortSignal): Promise<Response> {
  if (!path.startsWith("/v1/")) throw new GatewayError("invalid");
  let token: string;
  try { token = await (session ??= bootstrap()); }
  catch { session = undefined; throw new GatewayError("offline", 0); }
  const headers = new Headers({ "x-local-session": token });
  const payloadBody = JSON.stringify(body);
  const limit = path.startsWith("/v1/workspace/") ? 64 * 1024 * 1024 : 2_097_152;
  if (payloadBody && new TextEncoder().encode(payloadBody).length > limit) throw new GatewayError("too_large", 413);
  if (body !== undefined) headers.set("content-type", "application/json");
  if (cursor !== undefined) headers.set("Last-Event-ID", String(cursor));
  const longTask = /^\/v1\/workspace\/(generate|completePlanning|continueVolume|summarize|runChapterMemory|saveVolumeSummary)/.test(path);
  const response = await fetch(path, {
    method, headers, mode: "same-origin", redirect: "error", body: payloadBody,
    signal: signal ?? AbortSignal.timeout(longTask ? 3_610_000 : method === "GET" ? 6000 : 75_000),
  }).catch(() => { throw new GatewayError("offline"); });
  if (response.ok) return response;
  const payload = await response.json().catch(() => null);
  const code = payload?.code;
  // 只有会话校验明确拒绝、还没进入处理函数时才更新会话。
  if (response.status === 403 && code === "session" && retryAuth) {
    session = undefined;
    return request(path, method, body, cursor, false, signal);
  }
  // 2.0 网关把所有未注册路由也标记为 missing。只有运行查询才需要核对结果。
  if(response.status===404&&path.startsWith("/v1/workspace/studio/"))throw Error("本机服务尚未支持创作工作台。请保存草稿，等任务结束后用 npm run dev 重启。");
  if (response.status === 404 && !path.startsWith("/v1/projects/"))
    throw new GatewayError("endpoint_missing", response.status);
  if (path.startsWith("/v1/workspace/") && code === "workspace") {
    throw Object.assign(new Error(payload.message), { name: payload.name, status: response.status, current: payload.current });
  }
  if (!Object.hasOwn(errorText, code)) throw new GatewayError("offline");
  throw new GatewayError(code, response.status, Number(response.headers.get("retry-after")) || undefined);
}

export async function api(path: string, method = "GET", body?: unknown): Promise<unknown> {
  const response = await request(path, method, body);
  try { return await response.json(); }
  catch { throw new GatewayError("offline"); }
}

export async function readEvents(path: string, cursor: number, accept: (events: Frame[]) => Promise<boolean>) {
  // 服务每 5 秒发心跳，只在连续丢失心跳时重新订阅。
  const controller = new AbortController();
  const timeout = () => setTimeout(() => controller.abort(), 15_000);
  let timer = timeout();
  let pending = "";
  try {
    const response = await request(path, "GET", undefined, cursor, true, controller.signal);
    const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
    if (!reader) throw new GatewayError("offline");
    while (true) {
      const { done, value } = await reader.read();
      clearTimeout(timer);
      timer = timeout();
      const lines = (pending + (value ?? "")).split("\n");
      pending = done ? "" : lines.pop()!;
      const events = lines.filter(line => line.startsWith("data:")).map(line => eventSchema.parse(JSON.parse(line.slice(5))));
      if (events.length && await accept(events)) return;
      if (done) throw new GatewayError("offline");
    }
  } finally { clearTimeout(timer); controller.abort(); }
}

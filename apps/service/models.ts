import { requestHeaders } from "../../src/shared/relay.ts";
import { Fault, type Credentials } from "./providers.ts";
import { upstreamHeaders } from "./upstream.ts";

const maxBytes = 4 * 1024 * 1024;

async function readList(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Fault(502, "models_unavailable");
  const decoder = new TextDecoder();
  let bytes = 0, text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Fault(502, "too_large");
      text += decoder.decode(value, { stream: true });
    }
  } finally { await reader.cancel().catch(() => {}); }
  try { return JSON.parse(text + decoder.decode()) as unknown; }
  catch { throw new Fault(502, "models_unavailable"); }
}

function modelIds(body: unknown, credentials: Credentials) {
  const entries = Array.isArray(body) ? body : body && typeof body === "object" &&
    ("data" in body ? body.data : "models" in body && body.models);
  if (!Array.isArray(entries)) throw new Fault(502, "models_unavailable");
  const ids = new Set<string>();
  const privateValues = [credentials.apiKey, ...Object.values(requestHeaders(credentials.extraHeaders))];
  for (const item of entries) {
    const id = typeof item === "string" ? item : item?.id ?? item?.name;
    if (typeof id !== "string" || !id.trim() || id.length > 200 || /\p{Cc}/u.test(id)) continue;
    if (privateValues.some(value => id.trim() === value || (value.length >= 6 && id.includes(value)))) continue;
    ids.add(id.trim());
    if (ids.size > 10000) throw new Fault(502, "too_large");
  }
  if (!ids.size) throw new Fault(422, "models_empty");
  return [...ids].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

// 只向显式选择的地址请求目录。裸域名缺少 /models 时尝试同站 /v1/models。
export async function discoverModels(credentials: Credentials, allowVersionFallback: boolean) {
  const signal = AbortSignal.timeout(15_000);
  let baseUrl = credentials.baseUrl;
  const fetchList = () => fetch(baseUrl.replace(/\/+$/, "") + "/models", {
    method: "GET", redirect: "error", signal,
    headers: { Accept: "application/json", ...upstreamHeaders(credentials) },
  });
  try {
    let response = await fetchList();
    if (allowVersionFallback && new URL(baseUrl).pathname === "/" && [404, 405].includes(response.status)) {
      await response.body?.cancel();
      baseUrl = baseUrl.replace(/\/+$/, "") + "/v1";
      response = await fetchList();
    }
    if (!response.ok) {
      await response.body?.cancel();
      if ([401, 403].includes(response.status)) throw new Fault(502, "auth");
      if (response.status === 429) throw new Fault(429, "rate_limit");
      throw new Fault(502, "models_unavailable");
    }
    return { baseUrl, models: modelIds(await readList(response), credentials) };
  } catch (error) {
    if (error instanceof Fault) throw error;
    throw new Fault(502, signal.aborted ? "timeout" : "upstream");
  }
}

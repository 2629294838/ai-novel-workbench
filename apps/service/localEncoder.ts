import { z } from "zod";
import { localModel, vectorDimension } from "../../src/features/memory/vectorTypes.ts";
import { normalize } from "../../src/domain/hybridRanking.ts";

export type Encoder = {
  digest(signal: AbortSignal): Promise<string>;
  embed(input: string[], signal: AbortSignal): Promise<{ vectors: number[][]; tokens: number }>;
};
const address = "http://127.0.0.1:11434/api/";
const catalog = z.object({
  models: z.array(
    z.object({
      name: z.string(),
      digest: z.string(),
      remote_model: z.string().optional(),
      remote_host: z.string().optional(),
    }),
  ),
});
const response = z.object({
  model: z.literal(localModel),
  embeddings: z.array(z.array(z.number())),
  prompt_eval_count: z.int().nonnegative().optional(),
});
async function local(path: "tags" | "embed", stop: AbortSignal, input?: string[]) {
  const signal = AbortSignal.any([
    stop,
    AbortSignal.timeout(path === "tags" ? 1800 : input?.length === 1 ? 8000 : 30000),
  ]);
  try {
    const res = await fetch(address + path, {
      signal,
      redirect: "error",
      method: input ? "POST" : "GET",
      headers: { "content-type": "application/json" },
      body: input ? JSON.stringify({ model: localModel, input, truncate: false }) : undefined,
    });
    if (res.status === 429) throw new Error("本机模型繁忙，已停止本次操作");
    if (!res.ok) throw new Error("Ollama 未能完成本次操作");
    return await res.json();
  } catch (err) {
    if (signal.aborted) throw new Error(stop.aborted ? "操作已取消" : "本机模型响应超时", { cause: err });
    if (err instanceof TypeError || err instanceof SyntaxError)
      throw new Error("无法连接本机 Ollama，请检查服务是否运行", { cause: err });
    throw err;
  }
}
export const ollama: Encoder = {
  async digest(signal) {
    const parsed = catalog.safeParse(await local("tags", signal));
    const model = parsed.success && parsed.data.models.find((m) => m.name === localModel);
    if (!model || model.remote_host || model.remote_model || !/^[a-f0-9]{64}$/i.test(model.digest))
      throw new Error("本机缺少 " + localModel + "，请先在 Ollama 中安装");
    return model.digest;
  },
  async embed(input, signal) {
    const result = response.safeParse(await local("embed", signal, input));
    if (!result.success) throw new Error("本机模型返回的向量格式错误");
    return { vectors: result.data.embeddings, tokens: result.data.prompt_eval_count ?? 0 };
  },
};
export async function encode(encoder: Encoder, input: string[], digest: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if ((await encoder.digest(signal)) !== digest) throw new Error("嵌入模型版本已变化，请重建索引");
  signal.throwIfAborted();
  const { vectors, tokens } = await encoder.embed(input, signal);
  signal.throwIfAborted();
  if (vectors.length !== input.length) throw new Error("返回的向量数量不符");
  if ((await encoder.digest(signal)) !== digest) throw new Error("嵌入模型版本已变化，请重建索引");
  signal.throwIfAborted();
  return { vectors: vectors.map((v) => normalize(v, vectorDimension)), tokens };
}

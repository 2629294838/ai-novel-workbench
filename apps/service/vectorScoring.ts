import { Worker } from "node:worker_threads";

export class VectorScoring {
  private worker?: Worker;
  private serial = 0;
  private pending = new Map<number, { resolve: (s: Float32Array) => void; reject: (e: Error) => void }>();
  async score(query: Float32Array, block: Float32Array) {
    if (!query.length || block.length % query.length) throw new Error("向量维度不符");
    if (!this.worker) {
      const thread = new Worker(new URL("./vectorWorker.ts", import.meta.url), { execArgv: [] });
      thread.on("message", ({ token, scores }) => {
        this.pending.get(token)?.resolve(scores);
        this.pending.delete(token);
        if (!this.pending.size) thread.unref();
      });
      const failed = () => {
        if (thread !== this.worker) return;
        this.worker = undefined;
        for (const p of this.pending.values()) p.reject(new Error("本地打分线程不可用"));
        this.pending.clear();
      };
      thread.on("error", failed);
      thread.on("exit", failed);
      this.worker = thread;
    }
    const token = ++this.serial;
    return new Promise<Float32Array>((resolve, reject) => {
      this.pending.set(token, { resolve, reject });
      this.worker!.ref();
      this.worker!.postMessage({ token, query, block }, [block.buffer as ArrayBuffer]);
    });
  }
  async close() {
    await this.worker?.terminate();
  }
}

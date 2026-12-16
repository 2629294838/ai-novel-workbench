import { parentPort } from "node:worker_threads";
import { dot } from "../../src/domain/hybridRanking.ts";

parentPort!.on(
  "message",
  ({ token, query, block }: { token: number; query: Float32Array; block: Float32Array }) => {
    const scores = new Float32Array(block.length / query.length);
    for (let i = 0; i < scores.length; i++) scores[i] = dot(query, block, i * query.length);
    parentPort!.postMessage({ token, scores }, [scores.buffer]);
  },
);

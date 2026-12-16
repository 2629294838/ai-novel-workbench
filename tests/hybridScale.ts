import { writeFile } from "node:fs/promises";
import { cpus, totalmem, platform, arch } from "node:os";
import assert from "node:assert/strict";
import type { library } from "./memoryHarness.ts";
import { localModel, vectorDimension } from "../src/features/memory/vectorTypes.ts";
import { VectorScoring } from "../apps/service/vectorScoring.ts";
import type { Chapter } from "../src/features/workbench/workbenchTypes.ts";

function stats(times: number[]) {
  const t = times.slice().sort((a, b) => a - b);
  return { p50: +t[Math.ceil(t.length * 0.5) - 1].toFixed(2), p95: +t[Math.ceil(t.length * 0.95) - 1].toFixed(2) };
}
const rss = () => +(process.memoryUsage.rss() / 2 ** 20).toFixed(1);
export async function hybridScale(
  { call, workspace, p, write }: Awaited<ReturnType<typeof library>>,
  target: Chapter,
  increment: Chapter,
) {
  const before = rss();
  const start = performance.now();
  await call("changeVectors", p, "enable");
  await workspace.vectors.idle();
  const buildMs = Math.round(performance.now() - start);
  const built = await call("getVectorStatus", p);
  assert.equal(built.state, "ready", built.message);
  const full: number[] = [],
    writer: number[] = [],
    query: number[] = [],
    author: number[] = [],
    tokens: number[] = [];
  const text = "雪色高楼旁的旧约";
  const options = { targetId: target.id, reservedOutputTokens: 6000, promptOverheadTokens: 3000 };
  for (let i = -10; i < 100; i++) {
    const a = performance.now();
    await call("buildLocalContextPack", p, target.volumeId, text, 32000, { ...options, retrieval: "full" });
    const b = performance.now();
    const pack = await call("buildLocalContextPack", p, target.volumeId, text, 32000, options);
    const c = performance.now();
    const result = await call("lookupMemory", p, text, undefined, "hybrid");
    const d = performance.now();
    assert.equal(result.mode, "hybrid", result.reason);
    const trace = pack.memory!.trace!;
    assert.equal(trace.mode, "hybrid", trace.reason);
    assert.deepEqual(pack.blockingWarnings, []);
    if (i >= 0) {
      full.push(b - a);
      writer.push(c - b);
      query.push(trace.elapsedMs);
      author.push(d - c);
      tokens.push(trace.tokens ?? 0);
    }
  }
  const edited = await write(increment.content + "雁阵远去。", increment.volumeId, increment);
  const inc = performance.now();
  assert.equal((await call("getVectorStatus", p)).state, "waiting");
  await workspace.vectors.idle();
  const delta = await call("getVectorStatus", p);
  assert.equal(delta.state, "ready", delta.message);
  const incrementalMs = Math.round(performance.now() - inc);
  assert.equal((await call("getChapter", edited.id))!.contentHash, edited.contentHash);
  const scorer = new VectorScoring(),
    bench: number[] = [];
  const preWorker = rss(),
    block = new Float32Array(5000 * vectorDimension).fill(1 / 32),
    q = block.slice(0, vectorDimension);
  try {
    for (let i = -10; i < 100; i++) {
      const matrix = block.slice();
      const t = performance.now();
      const scores = await scorer.score(q, matrix);
      if (i >= 0) bench.push(performance.now() - t);
      assert.equal(scores[4999], 1);
    }
  } finally {
    await scorer.close();
  }
  const ollama = await (await fetch("http://127.0.0.1:11434/api/version", { redirect: "error" })).json();
  // Measure uncached local encoding separately from the highly repetitive M+ corpus.
  const other = (await call("createProject", "多样文本")).id;
  const volume = (await call("createVolume", other, { title: "开篇" })).id;
  const varied = Array.from({ length: 12 }, (_, i) =>
    Array.from(
      { length: 50 },
      (_, j) =>
        ["雨落在桐叶上。", "黄昏将至，", "白鹭掠过船舷。", "雪地里亮起一盏灯。"][(i + j) % 4] +
        "第" +
        (i + 1) +
        "日的第" +
        (j + 1) +
        "次更鼓传来，船夫翻开旧册，低声念出那行字。",
    ).join("\n"),
  );
  for (const content of varied) await call("createChapter", other, { content, volumeId: volume, userIdea: "" });
  await call("manageIndex", other, "rebuild");
  const fresh = performance.now();
  await call("changeVectors", other, "enable");
  await workspace.vectors.idle();
  const sample = await call("getVectorStatus", other);
  assert.equal(sample.state, "ready", sample.message);
  const variedSample = {
    chapters: varied.length,
    characters: varied.join("").length,
    chunks: sample.total,
    cached: sample.cached,
    buildMs: Math.round(performance.now() - fresh),
    tokens: sample.tokens,
    tokensPerChapter: sample.tokens / varied.length,
  };
  const result = {
    variedSample,
    cpu: cpus()[0].model,
    os: platform() + " " + arch(),
    ramGiB: totalmem() / 2 ** 30,
    node: process.version,
    ollama,
    localModel,
    digest: built.digest,
    sample: "M+ synthetic, repeated prose",
    chapters: 500,
    legacyFacts: 1000,
    confirmed: built.approved,
    passages: built.passages,
    characters: 1000008,
    vectorBytes: built.bytes,
    cached: built.cached,
    buildMs,
    buildTokens: built.tokens,
    meanBuildTokensPerChapter: built.tokens / 500,
    query: text,
    warmup: 10,
    iterations: 100,
    fullPackMs: stats(full),
    writerPackMs: stats(writer),
    semanticMs: stats(query),
    authorSearchMs: stats(author),
    queryTokens: stats(tokens),
    incrementalMs,
    incrementTokens: delta.tokens,
    incrementCached: delta.cached,
    rssBeforeMiB: before,
    rssBeforeWorkerMiB: preWorker,
    worker5000x1024Ms: stats(bench),
    workerMatrixBytes: block.byteLength,
    nodePeakMiB: +(process.resourceUsage().maxRSS / 1024).toFixed(1),
  };
  console.log(result);
  await writeFile(new URL("fixtures/hybrid-scale.json", import.meta.url), JSON.stringify(result, null, 2) + "\n");
}

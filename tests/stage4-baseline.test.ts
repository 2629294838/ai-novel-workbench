import test from "node:test";
import { createHash } from "node:crypto";
import { buildLegacyPack } from "../src/features/workbench/contextBuilder.ts";
import { coverage } from "../src/domain/hybridRanking.ts";
import { localModel, threshold, vectorDimension } from "../src/features/memory/vectorTypes.ts";
import { encoding } from "../apps/service/vectors.ts";
const hybrid = !!process.env.WRITE_HYBRID;
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { library, example } from "./memoryHarness.ts";
import { renderContext } from "../src/features/production/contextPreflight.ts";
import { db } from "../apps/service/sqlite.ts";

type Question = {
  id: string;
  group: string;
  split: string;
  project: string;
  target: string;
  pov: string;
  query: string;
  subject: string;
  alias: string;
  quote: string;
  mode: string;
  answer: boolean;
  groups: string[][];
  required: string[];
  forbidden: string[];
};
const questions: Question[] = (
  await readFile(new URL("fixtures/fulltext-questions.jsonl", import.meta.url), "utf8")
)
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));

test("S4→5 固定合成题 B，独立故事，分组与保留集无交叉", async (t) => {
  const { call, workspace, p: other, v: otherVolume } = await library(t);
  assert.equal(new Set(questions.map((q) => q.project)).size, 100);
  const groups = [...new Set(questions.map((q) => q.group))];
  assert.equal(groups.length, 5);
  assert.ok(questions.filter((q) => !q.answer).length >= 5);
  let digest: string | undefined;
  const results: {
    legacyA?: string[];
    recall?: number;
    packed?: number;
    evidence?: unknown;
    elapsedMs?: number;
    id: string;
    split: string;
    group: string;
    answer: boolean;
    top10: string[];
    hit: boolean;
    included: string[];
    excluded: string[];
    tokens: number;
  }[] = [];
  for (const group of groups) {
    const rows = questions.filter((q) => q.group === group);
    assert.equal(rows.length, 20);
    assert.equal(rows.filter((q) => q.split === "tune").length, 8);
    for (const q of rows) {
      const p = (await call("createProject", q.project)).id;
      const v1 = (await call("createVolume", p, { title: "上" })).id;
      const v2 = (await call("createVolume", p, { title: "下" })).id;
      const write = (content: string, v = v1) => call("createChapter", p, { content, volumeId: v, userIdea: "" });
      const wrong = await call("createChapter", other, {
        content: "异书答案" + q.subject,
        volumeId: otherVolume,
        userIdea: "",
      });
      await call("reviewMemory", other, {
        status: "confirmed",
        data: { ...example(wrong), kind: "event", subject: q.subject },
      });
      if (q.mode === "改稿") {
        const old = await write("旧版失效" + q.subject);
        await call("reviewMemory", p, {
          status: "confirmed",
          data: { ...example(old), kind: "event", subject: q.subject },
        });
        await call("saveChapter", {
          projectId: p,
          targetId: old.id,
          expectedRevision: 1,
          volumeId: v1,
          title: old.title,
          userIdea: "",
          contextPackText: "",
          removedSectionIds: [],
          content: "新修订",
        });
      }
      const source = await write(q.quote);
      const f = await call("reviewMemory", p, {
        status: "confirmed",
        data: {
          ...example(source, "留有记载"),
          subject: q.subject,
          kind: "event",
          predicate: "经历",
          aliases: q.alias ? [q.alias] : [],
          public: false,
          pinned: q.required.length > 0,
          learned: [{ who: q.mode === "未知" ? "旁观者" : q.pov, chapter: source.id }],
        },
      });
      const noise = await write("盐商清点货单。");
      await call("reviewMemory", p, {
        status: "confirmed",
        data: { ...example(noise, "记账"), kind: "event", subject: "盐商" },
      });
      const target = await write("本章", v2);
      const future = await write("未来答案" + q.subject, v2);
      await call("reviewMemory", p, {
        status: "confirmed",
        data: { ...example(future), kind: "event", subject: q.subject },
      });
      await call("upsertChapterPlan", p, {
        chapterId: target.id,
        title: target.title,
        volumeId: v2,
        status: "ready",
        pointOfView: q.pov,
        objective: "推演",
        mustHappen: ["核实"],
        conflict: "分歧",
        endingHook: "转机",
        forbiddenReveals: [],
        acceptanceCriteria: [],
      });
      let legacyA: string[] | undefined;
      if (hybrid) {
        const oldPack = await workspace.run(() =>
          workspace.books.transact(() => buildLegacyPack(p, v2, q.query, 32000, { targetId: target.id })),
        );
        legacyA = renderContext(oldPack).includes(q.quote) ? ["e1"] : [];
        await call("changeVectors", p, "enable");
        await workspace.vectors.idle();
        const status = await call("getVectorStatus", p);
        assert.equal(status.state, "ready", status.message);
        digest ??= status.digest;
        assert.equal(digest, status.digest);
      }
      const pack = await call("buildLocalContextPack", p, v2, q.query, 32000, { targetId: target.id });
      assert.deepEqual(pack.blockingWarnings, []);
      const text = renderContext(pack);
      assert.ok(!q.forbidden.some((s) => text.includes(s)), q.id);
      const ids: string[] = pack
        .memory!.selections.filter((s) => s.factId)
        .map((s) => (s.factId === f.id ? "e1" : "other"));
      assert.ok(q.required.every((id) => ids.includes(id)));
      const trace = pack.memory!.trace!;
      if (hybrid) assert.equal(trace.mode, "hybrid", trace.reason);
      const evidence = trace.ranked.map((r) => ({ ...r, id: r.id === f.id ? "e1" : "other" }));
      const top10 = hybrid
        ? [...new Set([...ids.filter((id) => q.required.includes(id)), ...evidence.map((r) => r.id)])].slice(0, 10)
        : ids.slice(0, 10);
      const hit = !!coverage(q.groups, top10);
      results.push({
        id: q.id,
        split: q.split,
        group: q.group,
        answer: q.answer,
        top10,
        ...(hybrid
          ? {
              legacyA,
              evidence,
              recall: coverage(q.groups, top10),
              packed: coverage(q.groups, ids),
              elapsedMs: trace.elapsedMs,
            }
          : {}),
        hit,
        included: ids,
        excluded: pack.omitted.map((o) => o.reason),
        tokens: pack.estimatedTokens,
      });
    }
  }
  const stats = ["tune", "holdout"].map((split) => {
    const rows = results.filter((r) => r.split === split);
    const positive = rows.filter((r) => r.answer);
    const hits = positive.filter((r) => r.hit).length;
    return {
      split,
      total: rows.length,
      answerable: positive.length,
      hits,
      recall10: hits / positive.length,
      falsePositives: rows.filter((r) => !r.answer && r.included.length > 0).length,
    };
  });
  if (hybrid) {
    const baseline = JSON.parse(await readFile(new URL("fixtures/fulltext-B.json", import.meta.url), "utf8"));
    assert.deepEqual(
      baseline.results.map((r: { id: string }) => r.id),
      results.map((r) => r.id),
    );
    const byGroup = ["tune", "holdout"].flatMap((split) =>
      [...groups, "合计"].map((group) => {
        const rows = results.filter((r) => r.split === split && (r.group === group || group === "合计"));
        const positive = rows.filter((r) => r.answer);
        const old = baseline.results.filter((r: (typeof rows)[number]) =>
          rows.some((row) => row.id === r.id),
        ) as typeof rows;
        const average = (n: number) => (positive.length ? n / positive.length : null);
        return {
          group,
          split,
          n: rows.length,
          answers: positive.length,
          A: average(positive.filter((r) => r.legacyA?.includes("e1")).length),
          B: average(old.filter((r) => r.hit).length),
          C: average(positive.reduce((n, r) => n + r.recall!, 0)),
          included: average(positive.reduce((n, r) => n + r.packed!, 0)),
          falseB: old.filter((r) => !r.answer && r.included.length > 0).length,
          falseC: rows.filter((r) => !r.answer && r.included.length > 0).length,
        };
      }),
    );
    console.table(byGroup);
    const sha256 = createHash("sha256")
      .update(await readFile(new URL("fixtures/fulltext-questions.jsonl", import.meta.url)))
      .digest("hex");
    const report = {
      version: 1,
      synthetic: true,
      humanReviewed: false,
      window: 32000,
      sha256,
      encoding,
      localModel,
      digest,
      vectorDimension,
      threshold,
      rrf: 60,
      byGroup,
      results,
    };
    await writeFile(new URL("fixtures/hybrid-C.json", import.meta.url), JSON.stringify(report, null, 2) + "\n");
  } else {
    assert.ok(stats.every((s) => s.falsePositives === 0));
    if (!process.env.WRITE_BENCHMARK) {
      const frozen = JSON.parse(await readFile(new URL("fixtures/fulltext-B.json", import.meta.url), "utf8"));
      assert.deepEqual(
        results.map((r) => [r.id, r.included, r.tokens]),
        frozen.results.map((r: (typeof results)[number]) => [r.id, r.included, r.tokens]),
      );
    }
  }
  assert.ok(await workspace.run(async () => (await db.projects.orderBy("id").count()) >= 101));
  if (!hybrid && process.env.WRITE_BENCHMARK)
    await writeFile(
      new URL("fixtures/fulltext-B.json", import.meta.url),
      JSON.stringify(
        { version: 1, synthetic: true, humanReviewed: false, window: 32000, stats, results },
        null,
        2,
      ) + "\n",
    );
});

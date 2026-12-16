// Explicit opt-in. Only synthetic data is submitted to the local Ollama encoder.
import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { cpus, totalmem } from "node:os";
import { library, example } from "./memoryHarness.ts";
import { db } from "../apps/service/sqlite.ts";
import { hashText } from "../src/lib/contentHash.ts";
import { renderContext } from "../src/features/production/contextPreflight.ts";
import type { Chapter } from "../src/features/workbench/workbenchTypes.ts";
import type { Selection } from "../src/features/memory/settings.ts";
import type { DocumentType } from "../src/features/documents/documentTypes.ts";
import { threshold, localModel } from "../src/features/memory/vectorTypes.ts";
type Book = Awaited<ReturnType<typeof library>>;
const topics = [
  ["知夏", "竹林", "竹林里细雨落在翠叶上", "翠绿的竹海听雨", "探访沙漠里的古城"],
  ["青衣", "琴室", "琴室只有一架断弦的古琴", "弹奏七弦乐器的屋子", "空港的航班"],
  ["姜临", "药铺", "药铺卖治风寒的汤剂", "去店里买驱寒草药", "深海潜艇"],
  ["陆蘅", "茶山", "茶山盛产春季新茶", "春日去山坡采嫩叶", "冬天如何凿冰"],
  ["秦芷", "盐井", "盐井的卤水可以煮盐", "从地下汲取咸水", "勘探火山岩"],
  ["温砚", "驿馆", "驿馆可供官差换马借宿", "官差更换坐骑的地方", "如何修补渔网"],
  ["石澜", "灯楼", "灯楼夜间用火光为船只导航", "夜海中指引方向的高塔", "河谷中的矿井"],
  ["林音", "绣坊", "绣坊的姑娘用丝线绣花", "用彩线在布上做出花纹", "冰川里的动物"],
  ["叶沅", "书楼", "书楼专门收藏古代典籍", "保存古代文献的高阁", "侦察森林火灾"],
  ["闻秋", "雪谷", "雪谷终年覆盖深厚的积雪", "整年白雪皑皑的山间低地", "马厩里的草料"],
];
const groups = ["开篇设定", "人物与地点", "跨卷计划", "设定与剧情冲突", "无答案"];
const distractors = [
  "鹤在檐边停留",
  "新炉须添炭",
  "铜壶映出红日",
  "柳絮落在枕边",
  "小满过后麦穗低垂",
  "翠玉佩上刻有篆字",
  "客人留下一枚印章",
  "裁缝今日休息",
  "西街只在早晨开市",
  "屋檐悬着红灯笼",
  "木匠的刨子不见了",
  "老宅门口有棵榕树",
];
async function document(b: Book, text: string, type: DocumentType = "note", volumeId?: string) {
  const d = await b.call("createDocument", b.p, {
    type,
    volumeId,
    title: "合成样本",
    content: text,
    status: "confirmed",
  });
  return { kind: "document", sourceId: d.id, revision: d.revision, purpose: "related" } as Selection;
}
async function enable(b: Book) {
  await b.call("changeVectors", b.p, "enableSettings");
  await b.workspace.vectors.idle();
  const s = await b.call("getVectorStatus", b.p);
  assert.equal(s.state, "ready", s.message);
  return s;
}
function stats(ms: number[]) {
  const sorted = ms.slice().sort((a, b) => a - b);
  return {
    p50: +sorted[Math.ceil(ms.length * 0.5) - 1].toFixed(2),
    p95: +sorted[Math.ceil(ms.length * 0.95) - 1].toFixed(2),
  };
}
const rss = () => +(process.memoryUsage.rss() / 2 ** 20).toFixed(1);
const metrics: unknown[] = [];
const report: Record<string, unknown> = {
  node: process.version,
  model: localModel,
  threshold,
  cpu: cpus()[0].model,
  ramGiB: totalmem() / 2 ** 30,
  metrics,
};
test("5I 独立合成题，按故事 4/6 隔离，固定和相关分开计", async (t) => {
  const rows = [];
  for (const [g, group] of groups.entries())
    for (const [i, [person, place, content, paraphrase, negative]] of topics.entries()) {
      const b = await library(t),
        { p, v, call, volume, write, plan } = b;
      const target = crypto.randomUUID(),
        next = await volume("后卷"),
        targetVolume = g === 2 ? next : v;
      const id = "D" + (g + 1) + "-" + (i + 1),
        split = i < 4 ? "dev" : "holdout";
      const query = [paraphrase, person + "抵达" + place, place + "的午后", person + "现在的身份", negative][g];
      const required = ["叙述使用短句" + id],
        forbidden = ["FUTURE", "PRIVATE", "OUTDATED"];
      const items: Selection[] = [
        { ...(await document(b, required[0], "style_guide")), purpose: "fixed" },
        await document(b, "FUTURE" + place, "volume_outline", g === 2 ? v : next),
      ];
      const expected: string[] = [];
      for (const x of distractors) items.push(await document(b, x));
      const related = await document(b, content, "location", targetVolume);
      items.push(related);
      if (g < 3) expected.push(content);
      if (g === 1 || g === 3) {
        const bio = person + "一向谨慎";
        expected.push(bio);
        items.push({ ...(await document(b, bio + "PRIVATE", "character")), aliases: [person], end: bio.length });
      }
      if (g === 2) {
        const goal = person + "解开谜题";
        required.push(goal);
        items.push({ ...(await document(b, goal, "volume_outline", next)), purpose: "fixed" });
        const previous = await write(person + "答应归还竹简。");
        await call("reviewMemory", p, {
          status: "confirmed",
          data: {
            ...example(previous, "归还竹简"),
            kind: "event",
            subject: person,
            predicate: "承诺",
            pinned: true,
          },
        });
        required.push(previous.content);
      }
      if (g === 3) {
        const first = await write(person + "已成为掌柜。");
        await call("reviewMemory", p, {
          status: "confirmed",
          data: { ...example(first, "现任掌柜"), kind: "state", subject: person, predicate: "身份" },
        });
        items.push({ ...(await document(b, "OUTDATED 学徒")), stateKey: person + "·身份", purpose: "fixed" });
        required.push("现任掌柜");
      }
      await plan({ id: target, title: "考题", volumeId: targetVolume } as Chapter, person);
      await call("changeSettings", p, { action: "save", items });
      report.digest = (await enable(b)).digest;
      for (const retrieval of ["full", "hybrid"] as const) {
        const pack = await call("buildLocalContextPack", p, targetVolume, query, 32000, {
          targetId: target,
          retrieval,
        });
        const trace = pack.memory!.trace!,
          text = renderContext(pack);
        assert.equal(trace.mode, retrieval, trace.reason);
        const ranked = new Set(
          trace.ranked
            .filter((r) => r.id.startsWith("s:"))
            .slice(0, 10)
            .map((r) => r.id),
        );
        const parts = await call("getSettingChoices", p, pack.id);
        const recalled = expected.filter((q) => parts.some((c) => c.excerpt === q && ranked.has(c.key)));
        const used = pack.memory!.selections.flatMap((s, j) =>
          s.settingKey && !s.required ? [pack.sections[j].content] : [],
        );
        const falsePositives = used.filter((x) => !expected.includes(x));
        const missing = required.filter((s) => !text.includes(s)),
          leaks = forbidden.filter((s) => text.includes(s));
        rows.push({
          id,
          group,
          split,
          retrieval,
          query,
          expected,
          required,
          recalled,
          used,
          falsePositives,
          missing,
          leaks,
          blocked: pack.blockingWarnings,
          tokens: pack.estimatedTokens,
        });
        assert.deepEqual(leaks, []);
        assert.deepEqual(missing, []);
        assert.deepEqual(pack.blockingWarnings, []);
      }
    }
  const summary = [];
  for (const split of ["dev", "holdout"])
    for (const retrieval of ["full", "hybrid"])
      for (const group of [...groups, "合计"]) {
        const r = rows.filter(
          (q) => q.split === split && q.retrieval === retrieval && (q.group === group || group === "合计"),
        );
        summary.push({
          split,
          retrieval,
          group,
          n: r.length,
          fixed: r.flatMap((x) => x.required).length,
          missing: r.flatMap((x) => x.missing).length,
          relevant: r.flatMap((x) => x.expected).length,
          recall10: r.flatMap((x) => x.recalled).length,
          inPack: r.flatMap((x) => x.expected.filter((e) => x.used.includes(e))).length,
          extras: r.flatMap((x) => x.falsePositives).length,
          falseAnswers: r.filter((x) => !x.expected.length && x.falsePositives.length).length,
          blocked: r.filter((x) => x.blocked.length).length,
        });
      }
  console.table(summary);
  Object.assign(report, { rows, summary });
});
for (const count of [0, 500])
  test("5I 规模，" + count + " 章与多样设定", async (t) => {
    const b = await library(t),
      { call, p, v, workspace, plan } = b;
    const initial = rss();
    const vs = [v];
    for (let i = 1; i < 5; i++) vs.push(await b.volume("卷" + (i + 1)));
    if (count) {
      const base = {
        projectId: p,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        version: 1,
        revision: 1,
      };
      const text = "山川远阔雨打在青石板上".repeat(200);
      const chapters = Array.from({ length: count - 1 }, (_, i) => ({
        ...base,
        id: "ch" + i,
        volumeId: vs[Math.floor(i / 100)],
        volumeNumber: (i % 100) + 1,
        globalNumber: i + 1,
        content: text,
        contentHash: hashText(text),
        title: "章" + i,
        status: "final" as const,
        wordCount: text.length,
        userIdea: "赶路",
      }));
      await workspace.run(() => workspace.books.transact(() => db.chapters.bulkAdd(chapters)));
      await call("manageIndex", p, "rebuild");
    }
    const current = vs[4];
    if (count) await b.write("到达边城", current);
    const targetId = crypto.randomUUID();
    await plan({ id: targetId, title: "开场", volumeId: current } as Chapter);
    const items: Selection[] = [];
    for (let i = 0; i < 200; i++) {
      const [name, place, scene] = topics[i % topics.length];
      const type = i % 2 ? "character" : "location",
        line = type === "character" ? name + "的旧友在第" + i + "日寄来消息" : place + "附近的第" + i + "处遗迹";
      items.push(await document(b, line + "。" + distractors[i % distractors.length] + "。" + scene, type));
    }
    for (let i = 0; i < 5; i++)
      items.push(
        await document(
          b,
          Array.from(
            { length: 120 },
            (_, j) =>
              "第" +
              (i + 1) +
              "卷第" +
              (j + 1) +
              "场。" +
              topics[j % 10][2] +
              "。" +
              distractors[(j + i) % 12] +
              "。",
          ).join("\n"),
          "volume_outline",
          vs[i],
        ),
      );
    items.push(
      { ...(await document(b, "本卷只写清晨")), purpose: "fixed" },
      await document(b, "藏经阁有七层", "location"),
    );
    const start = performance.now();
    const indexed = await call("changeSettings", p, { action: "save", items });
    const formed = performance.now(),
      built = await enable(b),
      end = performance.now();
    const full: number[] = [],
      hybrid: number[] = [],
      query: number[] = [],
      tokens: number[] = [],
      budget: number[] = [];
    for (let n = -10; n < 100; n++) {
      const a = performance.now();
      const before = await call("buildLocalContextPack", p, current, "宗门存放秘籍的高楼", 32000, {
        targetId,
        retrieval: "full",
      });
      const b = performance.now();
      const pack = await call("buildLocalContextPack", p, current, "宗门存放秘籍的高楼", 32000, {
        targetId,
        retrieval: "hybrid",
      });
      const c = performance.now(),
        trace = pack.memory!.trace!;
      assert.deepEqual(pack.blockingWarnings, []);
      assert.equal(trace.mode, "hybrid", trace.reason);
      assert.match(renderContext(pack), /藏经阁有七层/);
      assert.match(renderContext(before), /本卷只写清晨/);
      if (n >= 0) {
        full.push(b - a);
        hybrid.push(c - b);
        query.push(trace.elapsedMs);
        tokens.push(trace.tokens!);
        budget.push(pack.estimatedTokens);
      }
    }
    const delta = performance.now();
    await call(
      "saveSettingDocument",
      p,
      await call("createDocument", p, { type: "location", title: "山脚", content: "古道穿过一片新松林" }),
      "related",
    );
    await workspace.vectors.idle();
    const inc = await call("getVectorStatus", p);
    const result = {
      chapters: (await call("listChaptersByProject", p)).length,
      sources: items.length,
      chunks: indexed.chunks,
      characters: built.settingCharacters,
      fullIndexMs: Math.round(formed - start),
      vectorIndexMs: Math.round(end - formed),
      buildTokens: built.tokens,
      buildCached: built.cached,
      incrementMs: Math.round(performance.now() - delta),
      incrementTokens: inc.tokens,
      warmups: 10,
      iterations: 100,
      window: 32000,
      fullPackMs: stats(full),
      hybridPackMs: stats(hybrid),
      semanticMs: stats(query),
      queryTokens: stats(tokens),
      packTokens: stats(budget),
      rssBeforeMiB: initial,
      rssAfterMiB: rss(),
      peakMiB: +(process.resourceUsage().maxRSS / 1024).toFixed(1),
    };
    assert.equal(result.chapters, count);
    assert.equal(inc.state, "ready", inc.message);
    console.log(result);
    metrics.push(result);
  });
test("保存独立评测报告", async () => {
  assert.equal(metrics.length, 2);
  await writeFile(
    new URL("fixtures/settings-evaluation.json", import.meta.url),
    JSON.stringify(report, null, 2) + "\n",
  );
});

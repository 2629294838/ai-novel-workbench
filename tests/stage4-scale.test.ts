import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { db } from "../apps/service/sqlite.ts";
import { library, example } from "./memoryHarness.ts";
import { hashText } from "../src/lib/contentHash.ts";
import { renderContext } from "../src/features/production/contextPreflight.ts";
import type { Chapter } from "../src/features/workbench/workbenchTypes.ts";
import type { StoryFact } from "../src/features/storyControl/storyTypes.ts";
import type { NovelDocument } from "../src/features/documents/documentTypes.ts";

for (const plus of [false, true])
  test("S4 规模 " + (plus ? "M+ 原句" : "M 仅记忆") + " 5卷500章、千条事实、32K", async (t) => {
    const book = await library(t);
    const { p, v, volume, workspace, call, plan } = book;
    const vs = [v];
    for (let j = 2; j <= 5; j++) vs.push(await volume("旅程" + j));
    const chapters: Chapter[] = [],
      docs: NovelDocument[] = [],
      facts: StoryFact[] = [];
    const now = new Date().toISOString();
    const base = { version: 1, projectId: p, createdAt: now, updatedAt: now, revision: 1 };
    for (let i = 0; i < 500; i++) {
      const vi = Math.floor(i / 100),
        j = (i % 100) + 1,
        volumeId = vs[vi];
      const content = (plus && i === 20 ? "白塔下的承诺。\n" : "") + "秋雨落在河面上了没有".repeat(200);
      const c: Chapter = {
        ...base,
        id: "ch" + i,
        volumeId,
        volumeNumber: j,
        globalNumber: i + 1,
        content,
        title: "第" + (i + 1) + "章",
        memoryDocumentId: "mem" + i,
        status: "final",
        reviewStatus: "clear",
        userIdea: "旅程",
        wordCount: 2000,
        contentHash: hashText(content),
      };
      chapters.push(c);
      const text = "秋雨落在河面上了没有".repeat(20) + (i === 20 ? "白塔" : "");
      docs.push({
        ...base,
        id: "mem" + i,
        volumeId,
        title: c.title + "记忆",
        type: "chapter_memory",
        tags: [],
        priority: "high",
        status: "confirmed",
        content: text,
        contentHash: hashText(text),
        sourceRefs: [{ sourceType: "chapter", sourceId: c.id, revision: 1, contentHash: c.contentHash }],
      });
      for (let k = 0; k < 2; k++) {
        const f: StoryFact = {
          ...base,
          id: "fact" + i + "-" + k,
          volumeId,
          subject: "旅人" + i,
          predicate: "收到",
          value: "船家送的第" + k + "封来自远方的信件",
          kind: "item",
          knownBy: ["船家", "旅人" + i],
          status: "confirmed",
          effectiveVolumeNumber: vi + 1,
          effectiveChapterNumber: j,
          sourceChapterId: c.id,
          sourceContentHash: c.contentHash,
          contentHash: "",
        };
        f.contentHash = hashText(JSON.stringify(f));
        facts.push(f);
      }
    }
    await workspace.run(() =>
      workspace.books.transact(async () => {
        await db.chapters.bulkAdd(chapters);
        await db.documents.bulkAdd(docs);
        await db.storyFacts.bulkAdd(facts);
      }),
    );
    const target = chapters[499],
      first = chapters[20];
    await plan(target);
    const data = { ...example(first, "曾赴约"), kind: "event" as const, subject: "旅人", predicate: "行踪" };
    await call("reviewMemory", p, {
      status: "confirmed",
      data: plus ? data : { ...data, sourceType: "document", sourceId: "mem20", quote: "白塔" },
    });
    const started = performance.now();
    const index = await call("manageIndex", p, "rebuild");
    const built = performance.now();
    const hits = await call("searchMemory", p, "白塔");
    const pack = await call("buildLocalContextPack", p, vs[4], "白塔", 32000, {
      reservedOutputTokens: 6000,
      promptOverheadTokens: 3000,
      targetId: target.id,
    });
    const done = performance.now();
    const input = {
      projectId: p,
      volumeId: vs[4],
      targetId: target.id,
      chapterId: target.id,
      title: target.title,
      userIdea: "白塔",
      contextPackId: pack.id,
      contextPackText: renderContext(pack),
    };
    await call("preflightChapter", input);
    assert.deepEqual(pack.blockingWarnings, []);
    assert.equal(pack.tokenBudget, 20000);
    assert.equal(hits.length, plus ? 1 : 0);
    assert.match(input.contextPackText, plus ? /原文「白塔下的承诺。」/ : /资料摘录「白塔」/);
    assert.equal(pack.sections.length, 2);
    assert.equal(pack.sourceRefs![1].sourceId, plus ? "ch20" : "mem20");
    const report = {
      sample: plus ? "M+" : "M",
      chapters: 500,
      ledger: facts.length,
      characters: chapters.reduce((n, c) => n + c.content.length, 0),
      chunks: index.chunks,
      fts5: index.fts,
      buildMs: Math.round(built - started),
      searchAndPackMs: Math.round(done - built),
      rawHits: hits.map((h) => h.chapter),
      budget: pack.memory!.budget,
      used: pack.estimatedTokens,
      blocking: pack.blockingWarnings,
      included: pack.memory!.selections.map((s, i) => ({
        title: pack.sections[i].title,
        reason: s.reason,
        source: i ? s.sourceId : "targetPlan",
        paragraph: s.paragraph,
        required: s.required,
        tokens: s.tokens,
      })),
      preview: input.contextPackText,
    };
    console.log(report.sample, index.chunks, report.buildMs, report.searchAndPackMs, report.used);
    if (plus && process.env.WRITE_HYBRID)
      await (await import("./hybridScale.ts")).hybridScale(book, target, chapters[495]);
    if (process.env.WRITE_BENCHMARK)
      await writeFile(
        new URL("fixtures/scale-" + (plus ? "plus" : "base") + ".json", import.meta.url),
        JSON.stringify(report, null, 2) + "\n",
      );
  });

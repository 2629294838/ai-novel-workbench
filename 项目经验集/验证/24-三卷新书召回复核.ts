// 5.0.0 的行为记录。只构建正文请求，不执行模型调用。
// 进入补充开发后保留这组旧数据的可见性测试，另建已授权资料的正向验收用例。
import assert from "node:assert/strict";
import test from "node:test";
import { hashText } from "../../src/lib/contentHash.ts";
import { example, library } from "../../tests/memoryHarness.ts";
import { renderContext } from "../../src/features/production/contextPreflight.ts";
import { chapterGenerationPrompt } from "../../src/features/ai/prompts.ts";

test("5.0.0 基线 · 三卷已规划，零正文，首章与第二章对照", async (t) => {
  let probes = 0;
  const offline = async (): Promise<never> => {
    probes++;
    throw new Error("本复核禁止调用嵌入服务");
  };
  const { p, v, volume, call } = await library(t, { digest: offline, embed: offline });
  const second = await volume("宗门大比");
  const third = await volume("魔族入侵");
  await call("setActiveVolume", p, v);
  await call("updateVolume", v, {
    title: "初入宗门",
    goal: "林凡领取外门腰牌",
    keyCharacters: ["林凡", "柳清雪"],
    keyLocations: ["藏经阁"],
  });
  const firstOutline = "入阁前须登记借阅令";
  const future = ["第二卷才揭晓的玉佩主人", "第三卷才出现的黑潮"];
  for (const [i, id] of [v, second, third].entries()) {
    const item = await call("getVolume", id);
    assert.ok(item?.outlineDocumentId);
    await call("updateDocument", item.outlineDocumentId, {
      content: [firstOutline, ...future][i],
      status: "confirmed",
      priority: "critical",
    });
  }

  const setting = {
    outline: "全书主线是追回失落的剑谱",
    style_guide: "动作描写用短句",
    note: "宗门以木简代替银钱",
    character: "林凡惯用左手",
    power_system: "灵力耗尽后须静坐一夜",
  } as const;
  const docs = await call("listDocumentsByProject", p);
  for (const [type, content] of Object.entries(setting)) {
    const seeded = docs.find((d) => !d.volumeId && d.type === type);
    assert.ok(seeded);
    await call("updateDocument", seeded.id, { content, status: "confirmed", priority: "critical" });
  }
  const extra = ["柳清雪只用木剑", "藏经阁有七层"];
  for (const [i, type] of (["character", "location"] as const).entries())
    await call("createDocument", p, {
      type,
      title: ["柳清雪", "藏经阁"][i],
      content: extra[i],
      priority: "critical",
      status: "confirmed",
    });

  const expected = ["林凡领取外门腰牌", firstOutline, ...Object.values(setting), ...extra];
  const idea = "林凡初入藏经阁，遇见柳清雪。";
  async function plan(title: string) {
    const chapterId = crypto.randomUUID();
    await call("upsertChapterPlan", p, {
      chapterId,
      volumeId: v,
      title,
      objective: "林凡寻找剑谱",
      conflict: "借阅受阻",
      pointOfView: "林凡",
      mustHappen: ["遇见柳清雪"],
      forbiddenReveals: [],
      endingHook: "楼上传来脚步声",
      acceptanceCriteria: [],
      status: "ready",
    });
    return { title, chapterId };
  }
  async function preview(label: string, target: Awaited<ReturnType<typeof plan>>) {
    const pack = await call("buildLocalContextPack", p, v, idea, 32000, { targetId: target.chapterId });
    assert.deepEqual(pack.blockingWarnings, []);
    const checked = await call("preflightChapter", {
      projectId: p,
      volumeId: v,
      targetId: target.chapterId,
      title: target.title,
      userIdea: idea,
      contextPackId: pack.id,
      contextPackText: renderContext(pack),
    });
    const messages = chapterGenerationPrompt(checked.text, checked.safeIdea);
    const text = messages.map((m) => m.content).join("\n");
    const found = expected.filter((s) => text.includes(s));
    console.log(label, { sections: pack.sections.map((s) => s.title), found, total: expected.length });
    assert.ok(text.includes("借阅受阻"));
    assert.ok(!text.includes("已有上章交接"));
    assert.ok(future.every((s) => !text.includes(s)));
    assert.deepEqual(found, [], "旧资料未声明可供正文使用，不能默认为已授权");
    return text;
  }

  assert.equal(expected.length, 9);
  assert.equal((await call("listChaptersByProject", p)).length, 0);
  assert.equal((await call("getVectorStatus", p)).characters, 0);
  await assert.rejects(call("changeVectors", p, "enable"), /暂无可索引内容/);
  const opening = await plan("入阁");
  await preview("首章", opening);
  const quote = "林凡将青铜钥匙藏在袖中。";
  const first = await call("saveChapter", {
    projectId: p,
    targetId: opening.chapterId,
    expectedRevision: 0,
    volumeId: v,
    title: opening.title,
    content: quote,
    userIdea: idea,
    contextPackText: "",
    removedSectionIds: [],
    memory: { content: "已有上章交接", sourceHash: hashText(quote) },
  });
  assert.equal(first.id, opening.chapterId);
  const next = await plan("再遇");
  assert.ok(!(await preview("续写 · 仅有交接", next)).includes(quote));
  await call("reviewMemory", p, {
    status: "confirmed",
    data: { ...example(first, "保管青铜钥匙"), kind: "event", subject: "林凡", predicate: "行动" },
  });
  assert.ok((await preview("续写 · 另行核准引文", next)).includes(quote));
  assert.equal(probes, 0);
});

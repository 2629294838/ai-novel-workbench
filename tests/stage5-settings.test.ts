import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { BookDatabase } from "../apps/service/sqlite.ts";
import { sourceOffset } from "../src/domain/chineseText.ts";
import { library, example } from "./memoryHarness.ts";
import { VolumePlanningDraftSchema, RetrievalPlanSchema } from "../src/features/ai/aiSchemas.ts";
import { renderContext } from "../src/features/production/contextPreflight.ts";
import { chapterGenerationPrompt } from "../src/features/ai/prompts.ts";
import type { ContextBuildOptions } from "../src/features/workbench/contextBuilder.ts";
import type { ContextPack } from "../src/features/workbench/workbenchTypes.ts";
import type { Selection } from "../src/features/memory/settings.ts";
import type { DocumentType } from "../src/features/documents/documentTypes.ts";
import { vectorDimension } from "../src/features/memory/vectorTypes.ts";

class Local {
  calls: string[] = [];
  offline = false;
  pause?: () => Promise<void>;
  async digest() {
    return "b".repeat(64);
  }
  async embed(input: string[]) {
    this.calls.push(...input);
    await this.pause?.();
    if (this.offline) throw new Error("模拟断连");
    return {
      vectors: input.map((text) => {
        const v = Array(vectorDimension).fill(0);
        v[/藏经阁|秘籍/.test(text) ? 0 : 1] = 1;
        return v;
      }),
      tokens: input.length,
    };
  }
}
async function book(t: TestContext) {
  const model = new Local(),
    b = await library(t, model),
    { p, v, call } = b;
  const targetId = crypto.randomUUID();
  async function plan(chapterId: string = targetId, volumeId = v, pov = "林凡") {
    return call("upsertChapterPlan", p, {
      chapterId,
      volumeId,
      title: "入阁",
      objective: "寻找剑谱",
      conflict: "借阅受阻",
      pointOfView: pov,
      mustHappen: ["索取令牌"],
      forbiddenReveals: ["BANNED_ANSWER"],
      endingHook: "脚步声",
      acceptanceCriteria: [],
      status: "ready",
    });
  }
  await plan();
  async function doc(
    content: string,
    type: DocumentType = "note",
    volumeId?: string,
    status: "confirmed" | "draft" = "confirmed",
  ) {
    const d = await call("createDocument", p, {
      type,
      title: "PRIVATE_TITLE",
      tags: ["PRIVATE_TAG"],
      priority: "critical",
      content,
      volumeId,
      status,
    });
    return { sourceId: d.id, revision: d.revision, purpose: "fixed", kind: "document" } as Selection;
  }
  const save = (...items: Selection[]) => call("changeSettings", p, { action: "save", items });
  const preview = (
    idea = "林凡初入藏经阁，遇见柳清雪。",
    opt: ContextBuildOptions = {},
    volumeId = v,
    size = 32000,
  ) => call("buildLocalContextPack", p, volumeId, idea, size, { targetId, ...opt });
  const input = (pack: ContextPack) => ({
    projectId: p,
    volumeId: pack.volumeId,
    targetId: pack.guard!.targetId,
    title: "入阁",
    userIdea: pack.userIdea,
    contextPackId: pack.id,
    contextPackText: renderContext(pack),
  });
  const check = (pack: ContextPack) => call("preflightChapter", input(pack));
  return { ...b, model, plan, doc, save, preview, input, check, targetId };
}
test("S5D-01/02/03、S5F-01 快速首章 9/9，旧资料默认关闭，同名绑定和全书、三卷隔离", async (t) => {
  const { call, p, v, doc, save, preview, check, model, targetId, volume } = await book(t);
  const v2 = await volume("二"),
    v3 = await volume("三");
  const goal = await call("updateVolume", v, { goal: "林凡领取外门腰牌" });
  const base = [
    "全书主线是追回失落的剑谱",
    "动作描写用短句",
    "宗门以木简代替银钱",
    "灵力耗尽后须静坐一夜",
    "入阁前须登记借阅令",
  ];
  const fixed = await Promise.all(
    (["outline", "style_guide", "note", "power_system", "volume_outline"] as const).map((type, i) =>
      doc(base[i], type, i === 4 ? v : undefined),
    ),
  );
  const people = ["林凡惯用左手", "柳清雪只用木剑", "藏经阁有七层"];
  const expected = [goal.goal, ...base, ...people];
  const existing = await preview();
  assert.equal(existing.sections.length, 1);
  const other = await call("createProject", "另一本");
  await call("createDocument", other.id, {
    type: "location",
    title: "藏经阁",
    content: "OTHER_BOOK",
    status: "confirmed",
  });
  const rules = await save(
    ...fixed,
    { kind: "volume", sourceId: v, revision: goal.revision, field: "goal", purpose: "fixed" },
    {
      ...(await doc(people[0] + " SECRET_ID", "character")),
      end: people[0].length,
      purpose: "related",
      aliases: ["林凡"],
      target: targetId,
    },
    { ...(await doc(people[1], "character")), purpose: "related", aliases: ["柳清雪"] },
    { ...(await doc(people[2], "location")), purpose: "related", aliases: ["藏经阁"] },
    { ...(await doc("SAME_NAME 林凡", "character")), purpose: "related", aliases: ["林凡"] },
    { ...(await doc("UNRELATED", "character")), purpose: "related", aliases: ["素月"] },
    await doc("FUTURE_TWO", "volume_outline", v2),
    await doc("FUTURE_THREE", "volume_outline", v3),
  );
  assert.equal(rules.chunks, 13);
  const pack = await preview(),
    checked = await check(pack),
    messages = JSON.stringify(chapterGenerationPrompt(checked.text, checked.safeIdea));
  assert.deepEqual(pack.blockingWarnings, []);
  assert.equal((await call("listChaptersByProject", p)).length, 0);
  assert.equal(pack.memory!.selections.filter((s) => s.fixed).length, 6);
  assert.equal(pack.memory!.selections.filter((s) => s.settingKey && !s.fixed).length, 3);
  assert.deepEqual(
    expected.filter((x) => messages.includes(x)),
    expected,
  );
  assert.doesNotMatch(messages, /SECRET|FUTURE|SAME_NAME|UNRELATED|OTHER_BOOK|PRIVATE|BANNED/);
  assert.deepEqual(model.calls, []);
  assert.equal((await call("getSettingChoices", p, pack.id, "FUTURE")).length, 0);
  await assert.rejects(check(existing));
});
test("S5D-04、S5F-05 限定章与视角，跨卷接续与回改，仅合格原句进入续写", async (t) => {
  const { p, v, call, doc, save, write, plan, preview, targetId, volume } = await book(t);
  const first = await write("林凡将青铜钥匙藏在袖中。");
  const v2 = await volume("二");
  const next = crypto.randomUUID();
  await plan(next, v2, "全知");
  await plan(first.id, v, "全知");
  await save(
    { ...(await doc("私有视角")), pov: "林凡" },
    { ...(await doc("章后才允许揭示")), after: first.id },
    await doc("卷二边界", "note", v2),
    { ...(await doc("指定章安排")), target: targetId },
  );
  await call("reviewMemory", p, {
    status: "confirmed",
    data: { ...example(first, "保管钥匙"), kind: "action", subject: "林凡", predicate: "动作" },
  });
  const text = renderContext(await preview());
  for (const x of ["私有视角", "章后才允许揭示", "指定章安排", first.content]) assert.ok(text.includes(x), x);
  assert.ok(!text.includes("卷二边界"));
  await call("setActiveVolume", p, v2);
  const second = renderContext(await preview("林凡", { targetId: next }, v2));
  assert.match(second, /卷二边界/);
  assert.match(second, /青铜钥匙/);
  assert.doesNotMatch(second, /私有视角|指定章安排/);
  const revised = renderContext(await preview("林凡", { targetId: first.id }));
  assert.doesNotMatch(revised, /青铜钥匙|私有视角|章后才允许|卷二边界|指定章安排/);
  await write("另一次相逢", v, first);
  assert.doesNotMatch(renderContext(await preview()), /青铜钥匙/);
  await call("createChapter", p, { volumeId: v, userIdea: "无交接", content: "无交接" });
  assert.match((await preview()).blockingWarnings.join(), /交接|记忆/);
});
test("S5E-01/02、S5H-02 卷策划、草稿原子确认、换版失效、修改、删除及重建", async (t) => {
  const { p, v, call, save, preview, check } = await book(t);
  const draft = VolumePlanningDraftSchema.parse({ goal: "采纳卷目标", outline: "采纳卷纲" });
  await call("saveVolumePlanningDraft", p, v, draft);
  const { volume } = await call("adoptVolumePlanningDraft", p, v, draft);
  const outline = (await call("getDocument", volume.outlineDocumentId!))!;
  const items: Selection[] = [
    { kind: "volume", sourceId: v, purpose: "fixed", field: "goal", revision: volume.revision },
    { kind: "document", purpose: "fixed", sourceId: outline.id, revision: outline.revision },
  ];
  await assert.rejects(save(...items), /未确认/);
  assert.equal((await call("getSettings", p)).chunks, 0);
  const state = await call("changeSettings", p, { action: "save", items }, true);
  assert.equal(state.chunks, 2);
  const pack = await preview();
  await check(pack);
  assert.match(renderContext(pack), /采纳卷目标/);
  assert.equal(renderContext(pack).split("采纳卷纲").length, 2);
  await call("updateDocument", outline.id, { tags: ["标签"] });
  await assert.rejects(check(pack));
  const prev = await preview();
  await check(prev);
  await call("updateDocument", outline.id, { status: "archived" });
  assert.equal((await call("getSettings", p)).chunks, 1);
  assert.ok((await preview()).blockingWarnings.length);
  await assert.rejects(check(prev));
  await call("updateDocument", outline.id, { status: "confirmed" });
  assert.equal((await call("getSettings", p)).chunks, 2);
  const changed = await call("updateVolume", v, { goal: "新卷目标" });
  assert.ok((await preview()).blockingWarnings.length);
  const revised = await call("changeSettings", p, {
    action: "save",
    items: [{ ...state.rules[0], revision: changed.revision }],
  });
  assert.match(renderContext(await preview()), /新卷目标/);
  await assert.rejects(
    call("changeSettings", p, { action: "toggle", id: revised.rules[0].id, version: 1, disabled: true }),
    /变化/,
  );
  await call("deleteDocument", outline.id, p);
  assert.equal((await call("changeSettings", p, { action: "rebuild" })).chunks, 1);
  const batch = await call("getVolumeRemoval", p, v);
  await call("deleteVolume", p, v, batch.stamp);
  assert.equal((await call("getSettings", p)).rules.length, 0);
});
test("S5E-03 UTF-16 与重复出处，短版不带原句，手改不可绕过", async (t) => {
  const { call, doc, save, preview, input } = await book(t);
  const imported = "🌙\r\n\r\n公开段\r\n第二行\n第三行\rPRIVATE";
  const displayed = imported.replace(/\r\n?/g, "\n");
  for (let i = 0; i <= displayed.length; i++) {
    const offset = sourceOffset(imported, i);
    assert.equal(imported.slice(0, offset).replace(/\r\n?/g, "\n"), displayed.slice(0, i));
    assert.equal(imported.slice(offset).replace(/\r\n?/g, "\n"), displayed.slice(i));
  }
  const text = "松风🌙".repeat(230) + "。",
    raw = "密笺暗号" + text + "PRIVATE_END";
  const one = await doc(raw),
    two = await doc(text);
  await save({ ...one, start: 4, end: 4 + text.length }, two, {
    ...(await doc("隐藏身份 SECRET_ORIGINAL")),
    summary: "云游者",
  });
  const pack = await preview(),
    body = renderContext(pack);
  const parts = pack.memory!.selections.flatMap((s) => (s.duplicates?.length ? [s, ...s.duplicates] : []));
  assert.ok(parts.length >= 4);
  for (const part of parts)
    assert.ok(body.includes((part.sourceId === one.sourceId ? raw : text).slice(part.start, part.end)));
  assert.match(body, /云游者/);
  assert.doesNotMatch(body, /暗号|PRIVATE|SECRET/);
  await assert.rejects(
    call("preflightChapter", {
      ...input(pack),
      manualContextConfirmed: true,
      contextPackText: body + "SECRET_ORIGINAL",
    }),
    /未获授权/,
  );
  await assert.rejects(save({ ...one, start: 7, end: 15 }), /无效/);
});
test("S5E-04 导入按新 ID 重映射，不能恢复缺失锚点或继承本机向量许可", async (t) => {
  const { p, call, doc, save, targetId, workspace } = await book(t);
  await save({ ...(await doc("仅本章")), target: targetId });
  await call("changeVectors", p, "enableSettings");
  await workspace.vectors.idle();
  const data = await call("projectPackage", p);
  const cloned = await call("importPackage", structuredClone(data));
  const copy = await call("getSettings", cloned);
  assert.equal(copy.chunks, 1);
  assert.notEqual(copy.rules[0].target, targetId);
  assert.equal(copy.rules[0].target, copy.plans[0].chapterId);
  assert.equal((await call("getVectorStatus", cloned)).includeSettings, false);
  data.settings!.rules[0].target = "missing";
  const missing = await call("getSettings", await call("importPackage", data));
  assert.equal(missing.chunks, 0);
  assert.match(missing.rules[0].issue!, /锚点/);
});
test("S5E-04 旧 schema 3 先备份再升级，正文和旧嵌入授权范围不变", async (t) => {
  const { books, call, p, write, workspace } = await book(t);
  await write("渡河");
  await call("changeVectors", p, "enable");
  await workspace.vectors.idle();
  const dir = await mkdtemp(join(tmpdir(), "s5i-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  books.sql.prepare("VACUUM INTO ?").run(join(dir, "library.sqlite"));
  const copy = new BookDatabase(dir);
  for (const row of copy.sql
    .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'setting_%'")
    .all())
    copy.sql.exec("DROP TRIGGER " + row.name);
  copy.sql.exec(
    "DROP TABLE setting_fts;DROP TABLE setting_passages;DROP TABLE setting_rules;DROP TABLE setting_preferences;ALTER TABLE vector_jobs DROP COLUMN settings;PRAGMA user_version=3",
  );
  await copy.close();
  const current = new BookDatabase(dir),
    backup = join(dir, "backups"),
    old = new BookDatabase(dir, join(backup, (await readdir(backup))[0]));
  try {
    assert.equal(old.sql.prepare("pragma user_version").get()?.user_version, 3);
    assert.equal(current.sql.prepare("pragma user_version").get()?.user_version, 6);
    for (const table of ["chapters", "documents", "embeddings"])
      assert.deepEqual(
        current.sql.prepare("SELECT * FROM " + table).all(),
        old.sql.prepare("SELECT * FROM " + table).all(),
      );
    assert.equal(current.sql.prepare("SELECT settings FROM vector_jobs").get()!.settings, 0);
  } finally {
    await old.close();
    await current.close();
  }
});
test("S5F-02 唯一别名、同名消歧、禁止越界必读以及避开项", async (t) => {
  const { preview, save, doc, volume, check } = await book(t);
  const future = await volume("后卷");
  await save(
    { ...(await doc("林凡来自江北", "character")), purpose: "related", aliases: ["林凡", "青衣客"] },
    { ...(await doc("林凡来自江南", "character")), purpose: "related", aliases: ["林凡", "红衣客"] },
    { ...(await doc("藏经阁的古钟")), purpose: "related" },
    await doc("未公开答案", "volume_outline", future),
  );
  const ambiguous = await preview();
  assert.doesNotMatch(renderContext(ambiguous), /来自江/);
  assert.match(ambiguous.warnings.join(), /同名/);
  const precise = await preview("林凡", {
    retrievalPlan: RetrievalPlanSchema.parse({
      keywords: ["青衣客"],
      neededTypes: ["character"],
      avoid: ["古钟"],
    }),
  });
  assert.match(renderContext(precise), /来自江北/);
  assert.doesNotMatch(renderContext(precise), /江南|古钟/);
  const denied = await preview("林凡", {
    retrievalPlan: RetrievalPlanSchema.parse({ mustInclude: ["未公开答案"] }),
  });
  await assert.rejects(check(denied), /缺少可用证据/);
});
test("S5F-03 现状替代开书状态，同键固定冲突不能发送", async (t) => {
  const { call, p, save, doc, preview, check, write } = await book(t);
  const key = "林凡·修为";
  await save({ ...(await doc("尚未入门")), stateKey: key }, await doc("惯用左手"));
  const first = await write("林凡已入门。");
  await call("reviewMemory", p, {
    status: "confirmed",
    data: { ...example(first, "入门一层"), kind: "state", subject: "林凡", predicate: "修为" },
  });
  const text = renderContext(await preview("观山"));
  assert.match(text, /入门一层/);
  assert.match(text, /惯用左手/);
  assert.doesNotMatch(text, /尚未入门/);
  await save({ ...(await doc("姓陈")), stateKey: "师父·姓氏" }, { ...(await doc("姓王")), stateKey: "师父·姓氏" });
  await assert.rejects(check(await preview()), /互斥/);
});
test("S5F-04、S5H-01 同一预算，手选、钉选和撤销，不允许伪造选择或删除必读", async (t) => {
  const { call, p, doc, save, preview, v, check } = await book(t);
  await save(await doc("基础写作约束"), { ...(await doc("竹叶".repeat(260))), purpose: "related" });
  const pack = await preview(),
    choice = (await call("getSettingChoices", p, pack.id, "竹叶"))[0];
  assert.ok(choice);
  assert.doesNotMatch(renderContext(pack), /竹叶/);
  const key = choice.key,
    opts = { adjustments: { include: [key] } };
  const added = await preview("行路", opts);
  assert.match(renderContext(added), /竹叶/);
  assert.ok(added.estimatedTokens > pack.estimatedTokens);
  const small = await preview("行路", opts, v, 960);
  assert.doesNotMatch(renderContext(small), /竹叶/);
  assert.ok(small.omitted.some((x) => x.reason.includes("预算")));
  const pinned = await preview("行路", { adjustments: { pin: [key] } }, v, 960);
  assert.match(renderContext(pinned), /竹叶/);
  await assert.rejects(check(pinned), /超出|超过/);
  const denied = pack.memory!.selections.find((s) => s.fixed)!.settingKey!;
  await assert.rejects(preview("行路", { adjustments: { exclude: [denied] } }), /必读/);
  await assert.rejects(preview("行路", { adjustments: { pin: ["fake"] } }), /不可用/);
  const removed = await preview("竹叶", { adjustments: { exclude: [key] } });
  assert.doesNotMatch(renderContext(removed), /竹叶/);
  assert.match(renderContext(await preview("竹叶")), /竹叶/);
});
test("S5G-01/03 零章单独开启，短版编码、同义召回、断连回退、停用与清理", async (t) => {
  const { call, p, doc, save, workspace, model, preview, check, books } = await book(t);
  const state = await save(
    { ...(await doc("SECRET_ORIGINAL")), summary: "藏经阁有七层", purpose: "related" },
    await doc("动作使用短句"),
  );
  assert.doesNotMatch(renderContext(await preview("秘籍高楼")), /七层/);
  assert.deepEqual(model.calls, []);
  await assert.rejects(call("changeVectors", p, "enable"), /暂无/);
  await call("changeVectors", p, "enableSettings");
  await workspace.vectors.idle();
  assert.deepEqual(model.calls.sort(), ["动作使用短句", "藏经阁有七层"].sort());
  const hybrid = await preview("秘籍高楼");
  assert.equal(hybrid.memory!.trace!.mode, "hybrid", hybrid.memory!.trace!.reason);
  assert.match(renderContext(hybrid), /七层/);
  assert.equal(hybrid.memory!.trace!.added.length, 1);
  assert.doesNotMatch(renderContext(await preview("秘籍高楼", { retrieval: "full" })), /七层/);
  model.offline = true;
  const fallback = await preview("藏经阁");
  assert.equal(fallback.memory!.trace!.mode, "full");
  assert.match(renderContext(fallback), /七层/);
  await check(fallback);
  const n = model.calls.length;
  await call("changeVectors", p, "excludeSettings");
  await workspace.vectors.idle();
  assert.equal((await call("getVectorStatus", p)).bytes, 0);
  await preview("秘籍高楼");
  assert.equal(model.calls.length, n);
  assert.equal(books.sql.prepare("SELECT count(*) n FROM setting_passages").get()!.n, 2);
  assert.deepEqual((await call("getSettings", p)).rules, state.rules);
});
test("S5G-02 旧正文授权不会扩大，缩回范围后正文通道继续工作", async (t) => {
  const { call, p, doc, save, write, workspace, model, preview, books } = await book(t);
  await write("已保存章节");
  await call("changeVectors", p, "enable");
  await workspace.vectors.idle();
  await save({ ...(await doc("藏经阁的书架")), purpose: "related" });
  await workspace.vectors.idle();
  assert.match(renderContext(await preview()), /书架/);
  assert.deepEqual(model.calls, ["已保存章节"]);
  await call("changeVectors", p, "enableSettings");
  await workspace.vectors.idle();
  assert.ok(model.calls.includes("藏经阁的书架"));
  await call("changeVectors", p, "excludeSettings");
  await workspace.vectors.idle();
  assert.equal((await call("getVectorStatus", p)).state, "ready");
  assert.equal(books.sql.prepare("SELECT count(*) n FROM embeddings WHERE chunk LIKE 's:%'").get()!.n, 0);
  assert.equal((await call("getVectorStatus", p)).bytes, 4096);
});
test("S5G-03 构建期间改稿，迟到响应不能复活旧原文，取消与重建", async (t) => {
  const { call, p, doc, save, workspace, model, books, preview } = await book(t);
  const old = await doc("旧资料");
  await save(old);
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    return { promise, resolve };
  }
  const started = deferred(),
    finish = deferred();
  model.pause = async () => {
    started.resolve();
    await finish.promise;
  };
  await call("changeVectors", p, "enableSettings");
  await started.promise;
  try {
    await call("updateDocument", old.sourceId, { content: "修订资料" });
    await call("changeVectors", p, "cancel");
  } finally {
    model.pause = undefined;
    finish.resolve();
  }
  await workspace.vectors.idle();
  assert.equal((await call("getVectorStatus", p)).bytes, 0);
  assert.doesNotMatch(renderContext(await preview()), /旧资料/);
  const r = (await call("getSettings", p)).rules[0];
  const revised = await call("changeSettings", p, { action: "save", items: [{ ...r, revision: 2 }] });
  await call("changeVectors", p, "rebuild");
  await workspace.vectors.idle();
  assert.equal((await call("getVectorStatus", p)).state, "ready");
  await call("changeVectors", p, "clear");
  assert.equal(books.sql.prepare("SELECT count(*) n FROM embeddings").get()!.n, 0);
  assert.deepEqual((await call("getSettings", p)).rules, revised.rules);
});
test("S5H-02 多窗口修改、暂停和恢复、撤销许可均需重新预览", async (t) => {
  const { call, p, doc, save, preview, check } = await book(t);
  const d = await doc("木简代银");
  const {
    rules: [r],
  } = await save(d);
  const first = await preview();
  await check(first);
  await call("changeSettings", p, { action: "automatic", enabled: false });
  await assert.rejects(check(first));
  const paused = await preview();
  await check(paused);
  assert.match(paused.warnings.join(), /1 条固定/);
  assert.doesNotMatch(renderContext(paused), /木简/);
  await call("changeSettings", p, { action: "automatic", enabled: true });
  await assert.rejects(check(paused));
  const restored = await preview();
  assert.match(renderContext(restored), /木简/);
  await call("changeSettings", p, { action: "toggle", id: r.id, version: 1, disabled: true });
  await assert.rejects(check(restored));
  assert.doesNotMatch(renderContext(await preview()), /木简/);
  await call("changeSettings", p, { action: "toggle", id: r.id, version: 2, disabled: false });
  const last = await preview();
  await check(last);
  await call("changeSettings", p, { action: "delete", id: r.id, version: 3 });
  await assert.rejects(check(last));
  assert.equal((await call("getDocument", d.sourceId))!.content, "木简代银");
});
test("S5E-02 清除设定索引后不因改稿复活，恢复时不重新授权嵌入", async (t) => {
  const { p, call, doc, save, preview, workspace, model } = await book(t);
  const d = await doc("卷首标记");
  const original = await save(d);
  await call("changeVectors", p, "enableSettings");
  await workspace.vectors.idle();
  const n = model.calls.length;
  const cleared = await call("changeSettings", p, { action: "clear" });
  assert.equal(cleared.enabled, false);
  assert.equal(cleared.chunks, 0);
  assert.equal(cleared.indexed, false);
  assert.deepEqual(cleared.rules, original.rules);
  await call("updateDocument", d.sourceId, { title: "改名" });
  assert.equal((await call("getSettings", p)).chunks, 0);
  assert.doesNotMatch(renderContext(await preview()), /卷首标记/);
  await call("changeSettings", p, { action: "automatic", enabled: true });
  assert.match(renderContext(await preview()), /卷首标记/);
  await workspace.vectors.idle();
  const status = await call("getVectorStatus", p);
  assert.equal(status.bytes, 0);
  assert.equal(status.includeSettings, false);
  assert.equal(model.calls.length, n);
});
test("S5D-04/S5E-02 调序和删除使章段失效，其他作品不能补入", async (t) => {
  const { p, v, call, doc, save, preview, write, plan } = await book(t);
  const a = await write("借船"),
    b = await write("渡河");
  await plan(b.id);
  const r = await doc("只在渡河时可见");
  await assert.rejects(save({ ...r, after: b.id, until: a.id }), /顺序/);
  await save({ ...r, after: a.id, until: b.id });
  const pack = await preview("渡河", { targetId: b.id });
  assert.match(renderContext(pack), /只在渡河时/);
  const other = await call("createProject", "另一本");
  await assert.rejects(call("getSettingChoices", other.id, pack.id));
  await assert.rejects(call("changeSettings", other.id, { action: "save", items: [r] }));
  await call("moveChapterWithinVolume", p, b.id, "up");
  const invalid = await call("getSettings", p);
  assert.equal(invalid.chunks, 0);
  assert.match(invalid.rules[0].issue!, /顺序/);
  await call("moveChapterWithinVolume", p, b.id, "down");
  assert.equal((await call("getSettings", p)).chunks, 1);
  const current = (await call("getChapter", a.id))!;
  await call("deleteChapter", a.id, p, current.revision);
  assert.equal((await call("getSettings", p)).chunks, 0);
  assert.equal((await call("getVolume", v))!.projectId, p);
});
test("S5F-03 同目标合并出处，固定卷目标矛盾需核对，更新标签即时生效", async (t) => {
  const { p, v, call, doc, save, preview, check } = await book(t);
  const arc = await doc("渡河", "arc", v);
  await save(arc, { kind: "volume", sourceId: v, field: "goal", purpose: "fixed", revision: 1 });
  const pack = await preview();
  assert.equal(pack.sections.filter((s) => s.content === "渡河").length, 1);
  assert.equal(pack.memory!.selections.find((s) => s.fixed)?.duplicates?.length, 1);
  const material = await call("createDocument", p, {
    type: "character",
    title: "老黄",
    content: "喜欢山茶花",
    tags: ["采花客"],
  });
  const saved = await call("saveSettingDocument", p, material, "related");
  assert.match(renderContext(await preview("采花客")), /喜欢山茶花/);
  await call("updateDocument", saved.id, { tags: ["另一别名"] });
  assert.doesNotMatch(renderContext(await preview("采花客")), /喜欢山茶花/);
  const recent = await preview("另一别名");
  assert.match(renderContext(recent), /喜欢山茶花/);
  await call("deleteDocument", saved.id, p);
  await assert.rejects(check(recent));
  assert.doesNotMatch(renderContext(await preview("另一别名")), /喜欢山茶花/);
  await save(await doc("闭关修行", "arc", v));
  await assert.rejects(check(await preview()), /固定卷目标/);
});
test("S5E-01/02 短版独立授权，重建前全文后备可用，归档与恢复即时生效", async (t) => {
  const { p, call, doc, save, preview, books } = await book(t);
  const d = await doc("绝密咒语", "note");
  await save({ ...d, summary: "小镇有茶馆", purpose: "related" });
  books.sql.exec("DROP TRIGGER setting_fts_add;DROP TRIGGER setting_fts_remove;DROP TABLE setting_fts");
  assert.match(renderContext(await preview("茶馆")), /小镇有茶馆/);
  await call("changeSettings", p, { action: "rebuild" });
  assert.match(renderContext(await preview("茶馆")), /小镇有茶馆/);
  await call("updateDocument", d.sourceId, { status: "archived" });
  assert.equal((await call("getSettings", p)).chunks, 0);
  await call("updateDocument", d.sourceId, { status: "confirmed" });
  assert.match(renderContext(await preview("茶馆")), /小镇有茶馆/);
});

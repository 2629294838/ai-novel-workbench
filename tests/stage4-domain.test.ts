import test from "node:test";
import assert from "node:assert/strict";
import { visible, allocate, contextBudget } from "../src/domain/factVisibility.ts";
import { locate, terms, splitChapter } from "../src/domain/chineseText.ts";

const fact = { confirmed: true, current: true, after: 21, readerAfter: 21, learnedAfter: { 船家: 21, 雨生: 108 } };
test("S4-U01 当章开场未发生", () => {
  assert.deepEqual(
    [21, 22].map((t) => visible(fact, t, "船家")),
    [false, true],
  );
});
test("S4-U02 第二卷雨生的知情边界", () => {
  assert.deepEqual(
    [105, 108, 109].map((t) => visible(fact, t, "雨生")),
    [false, false, true],
  );
});
test("S4-U03 来源、角色、读者和全知边界", () => {
  assert.equal(visible(fact, 109, "路人"), false);
  for (const patch of [{ current: false }, { confirmed: false }, { readerAfter: undefined }, { readerAfter: 109 }])
    for (const pov of ["全知", "雨生"]) assert.equal(visible({ ...fact, ...patch }, 109, pov), false);
  assert.ok(visible({ ...fact, public: true }, 22, "路人"));
  assert.ok(visible(fact, 22, "全知"));
});
test("S4-U04 章末状态切换", () => {
  assert.deepEqual(
    [115, 116].map((t) => visible({ ...fact, untilAfter: 115 }, t, "雨生")),
    [true, false],
  );
});
test("S4-U05 引文须唯一且逐字匹配，偏移为 UTF-16", () => {
  const text = "🚣\r\n白塔白塔";
  assert.match(locate(text, "p3", "白塔").issue!, /不存在/);
  assert.match(locate(text, "p2", "灯塔").issue!, /没有/);
  assert.match(locate(text, "p2", "白塔").issue!, /重复/);
  assert.deepEqual(locate(text, "p2", "白塔", 2), { start: 6, end: 8 });
});
test("S4-U08 分场、长段、两字专名", () => {
  const content = "“望白塔。”\n***\n" + "🚣雨".repeat(600);
  const parts = splitChapter(content);
  assert.equal(parts[0].text, "“望白塔。”");
  assert.ok(
    parts.every(
      (p) =>
        p.text === content.slice(p.start, p.end) &&
        p.text.length <= 600 &&
        Buffer.from(p.text).toString() === p.text,
    ),
  );
  assert.ok(terms(content).includes("白塔"));
});
test("S4-U09 保留必读，超限阻断", () => {
  const { available } = contextBudget(32000, 6000, 3000);
  assert.equal(available, 20000);
  const result = allocate(
    [
      { tokens: 5000, required: false },
      { tokens: 18000, required: true },
    ],
    available,
  );
  assert.equal(result.used, 18000);
  assert.equal(result.skipped.length, 1);
  assert.equal(allocate([{ tokens: 20001, required: true }], available).blocked, true);
});
test("S4-U11 线索揭示和回收章末生效", () => {
  assert.deepEqual(
    [110, 111, 112, 113].map((t) => visible({ ...fact, revealAfter: 110, resolvedAfter: 112 }, t, "雨生")),
    [false, true, true, false],
  );
});

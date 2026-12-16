import assert from "node:assert/strict";
import test from "node:test";
import { matchingChapters, rememberChapter, writingUrl } from "../src/components/AppShell/chapterLinks.ts";

test("工作台 · 按作品独立记住已打开的正文或计划，新章清除旧定位", () => {
  const map = new Map<string, string>();
  const store = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
  rememberChapter("a", "ch1", undefined, store);
  rememberChapter("b", undefined, "plan2", store);
  assert.equal(writingUrl("a", store), "/projects/a/workbench?chapterId=ch1");
  assert.equal(writingUrl("b", store), "/projects/b/workbench?plan=plan2");
  rememberChapter("a", undefined, undefined, store);
  assert.equal(writingUrl("a", store), "/projects/a/workbench");
  assert.equal(map.size, 1);
});
test("工作台 · 会话存储不可用时能打开新章，只读取允许的定位参数", () => {
  const fail = () => {
    throw Error("storage unavailable");
  };
  assert.doesNotThrow(() => rememberChapter("a", "ch1", undefined, { setItem: fail, removeItem: fail }));
  assert.equal(writingUrl("a", { getItem: fail }), "/projects/a/workbench");
  assert.equal(
    writingUrl("a", { getItem: () => "candidateId=123&plan=one%26two&tab=other" }),
    "/projects/a/workbench?plan=one%26two",
  );
});
test("工作台 · 切章支持补零、带单位序号及标题片段，保持原有章序", () => {
  const rows = [
    { globalNumber: 10, title: "1 个问题" },
    { globalNumber: 1, title: "回声 Echo" },
    { globalNumber: 11, title: "雨声" },
  ];
  assert.deepEqual(matchingChapters(rows, "1"), [rows[1], rows[0]]);
  assert.deepEqual(matchingChapters(rows, "  第 01 章 "), [rows[1]]);
  assert.deepEqual(matchingChapters(rows, "ECHO"), [rows[1]]);
  assert.deepEqual(matchingChapters(rows, "声"), [rows[1], rows[2]]);
  assert.equal(matchingChapters(rows, " "), rows);
  assert.equal(rows[0].globalNumber, 10);
});

import test from "node:test";
import assert from "node:assert/strict";
import { fuse, ranking, diverse, normalize, dot, coverage } from "../src/domain/hybridRanking.ts";
import { allocate } from "../src/domain/factVisibility.ts";
const ok = new Set(["a", "b", "c"]);
test("S5-U01 多路证据融合", () =>
  assert.deepEqual(
    fuse(
      [
        ["a", "b"],
        ["b", "c"],
      ],
      ok,
    ),
    ["b", "a", "c"],
  ));
test("S5-U02 路内去重不占名次", () => assert.deepEqual(fuse([["a", "a", "a", "b"], ["b"]], ok), ["b", "a"]));
test("S5-U03 先过滤越界项再取候选", () => {
  assert.deepEqual(
    fuse(
      [
        Array(30)
          .fill(0)
          .map((_, i) => String(i))
          .concat("a"),
        ["x", "b"],
      ],
      ok,
      1,
    ),
    ["a"],
  );
  assert.deepEqual(fuse([["x"]], ok), []);
  const many = Array.from({ length: 40 }, (_, i) => "v" + i);
  assert.equal(ranking([many], new Set(many)).length, 20);
});
test("S5-U04 同分固定顺序、限量与空路", () => {
  assert.deepEqual(fuse([["b"], [], ["a"]], ok, 1), ["a"]);
  assert.deepEqual(fuse([], ok), []);
  const list = ["a", "b", "c", "d", "e"];
  const spans = new Map(list.map((id, i) => [id, { chapter: "c", start: i === 1 ? 1 : i * 2, end: i * 2 + 2 }]));
  assert.deepEqual(
    diverse(ranking([list], new Set(list)), spans).map((r) => r.id),
    ["a", "c", "d"],
  );
});
test("S5-U05 余弦相似度", () => {
  const q = normalize([1, 0], 2);
  assert.deepEqual(
    [
      [2, 0],
      [0, 1],
      [-1, 0],
    ].map((v) => dot(q, normalize(v, 2))),
    [1, 0, -1],
  );
});
test("S5-U06 空向量、零向量、非数值、溢出和维度错误", () => {
  for (const v of [[], [0, 0], [NaN, 1], [Infinity, 0], [1], [Number.MAX_VALUE, 1]])
    assert.throws(() => normalize(v, 2), /向量/);
});
test("S5-U11 同一证据组的重叠召回只计一次，无答案另报", () => {
  assert.equal(coverage([["a", "b", "c"], ["d"]], ["a", "b", "c"]), 0.5);
  assert.equal(coverage([], ["a"]), undefined);
});
test("S5-U12 必读独占超限会阻断，高分干扰项不能挤走必读", () => {
  const high = { required: false, tokens: 12 },
    must = { required: true, tokens: 10 };
  assert.deepEqual(allocate([high, must], 12).kept, [must]);
  assert.equal(allocate([high, must], 9).blocked, true);
});

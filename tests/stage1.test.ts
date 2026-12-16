import test from "node:test";
import assert from "node:assert/strict";
import {
  eligible, validMemory, finalIssue, editDecision, previewIssue, requiredIssue, revisionFields,
  planChanged, closingIssue, taskState,
} from "../src/domain/writingRules.ts";

const target = { projectId: "P", volumeId: "V", chapter: 3 };
const m = { ...target, chapter: 2, sourceId: "c2", sourceHash: "a",
  currentHash: "a", stale: false, archived: false, text: "玉佩" };
test("S1-U01 历史记忆", () => assert.equal(eligible(m, target), true));
test("S1-U02 同章与未来命中", () => {
  for (const chapter of [3, 5]) assert.equal(eligible({ ...m, chapter }, target), false);
});
test("S1-U03 来源和有效性", () => {
  const chapter = { id: "c2", memoryDocumentId: "doc", projectId: "P", volumeId: "V",
    volumeNumber: 2, contentHash: "a" };
  const source = { sourceType: "chapter" as const, revision: 1, sourceId: "c2", contentHash: "a" };
  const doc = { id: "doc", type: "chapter_memory" as const, projectId: "P", volumeId: "V", content: "玉佩",
    sourceRefs: [source], status: "draft" as const };
  assert.equal(validMemory(doc, chapter, 3), true);
  for (const patch of [{ id: "other" }, { sourceRefs: [] }, { sourceRefs: [source, source] },
    { sourceRefs: [{ ...source, sourceId: "other" }] }, { sourceRefs: [{ ...source, contentHash: "old" }] }])
    assert.equal(validMemory({ ...doc, ...patch }, chapter, 3), false);
  for (const change of [{ sourceId: "" }, { currentHash: "b" }, { archived: true },
    { stale: true }, { text: " " }]) assert.equal(eligible({ ...m, ...change }, target), false);
});
test("S1-U04 作品和卷隔离", () => {
  for (const change of [{ projectId: "Q" }, { volumeId: "W" }])
    assert.equal(eligible({ ...m, ...change }, target), false);
});
test("S1-U05 定稿校验正文、标题、计划、复核", () => {
  const saved = { revision: 1, content:"甲", title:"题", planRevision: 1, review: false };
  assert.equal(finalIssue(saved, saved), undefined);
  for (const patch of [{content:"乙"}, {title:"新题"}, {revision:2}, {planRevision:2}, {review:true}])
    assert.ok(finalIssue({ ...saved, ...patch }, saved));
});
test("S1-U06 同会话乱序和跨会话过时写入", () => {
  const previous = { sessionId: "a", sequence: 9, revision: 5 };
  assert.equal(editDecision(previous, "a", 8, 4), "ignore");
  assert.equal(editDecision(previous, "b", 10, 4), "conflict");
  assert.equal(editDecision(previous, "b", 1, 5), "write");
});
test("S1-U07 包缺失、来源过期、缺上章记忆都阻断", () => {
  assert.ok(previewIssue(false, false, false));
  assert.ok(previewIssue(true, true, false));
  assert.ok(previewIssue(true, false, true));
  assert.equal(previewIssue(true, false, false), undefined);
});
test("S1-U08 必读未入包原因", () => {
  assert.match(requiredIssue("玉佩", ["outside"]), /范围/);
  assert.match(requiredIssue("玉佩", ["removed"]), /移除/);
  assert.match(requiredIssue("玉佩", ["budget"]), /预算/);
  assert.match(requiredIssue("玉佩", ["stale"]), /过期/);
  assert.equal(requiredIssue("玉佩", ["outside","kept"]), "");
});
test("S1-U09 新修订元数据最后计算", () => {
  const old = {revision:1, contentHash:"old"};
  assert.deepEqual({...old, ...revisionFields(old,"new")}, {revision:2,contentHash:"new"});
});
test("S1-U10 卷内容变更与状态变更分离", () => {
  const volume = {title:"卷", goal:"启程", keyCharacters:[],keyLocations:[]};
  assert.equal(planChanged(volume, {...volume, summaryDocumentId:"s", status:"closing"}), false);
  assert.equal(planChanged(volume, {...volume, goal:"归来"}), true);
});
test("S1-U11 进入结卷前逐章检查", () => {
  assert.match(closingIssue(false,true,true,false)!, /定稿/);
  assert.match(closingIssue(true,false,true,false)!, /记忆/);
  assert.match(closingIssue(true,true,true,true)!, /复核/);
  assert.match(closingIssue(true,true,false,false)!, /计划/);
  assert.equal(closingIssue(true,true,true,false), undefined);
});
test("S1-U12 失联任务不能盲目重发", () => {
  assert.equal(taskState({status:"running"}, 100), "verify");
  assert.equal(taskState({status:"running",leaseUntil:100,dispatched:true},100),"verify");
  assert.equal(taskState({status:"running",leaseUntil:101},100),"running");
  assert.equal(taskState({status:"running",leaseUntil:99,dispatched:false},100),"pending");
});

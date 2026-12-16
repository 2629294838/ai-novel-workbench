import test from "node:test"
import assert from "node:assert/strict"
import { recovery, mayCommit } from "../src/domain/jobLease.ts"

const job = { running: true, attempt: "b", until: 100, currentSource: true,
  dispatch: "local" as const }
test("S3-U01 有效租约", () => assert.equal(recovery(job, 99), "wait"))
test("S3-U02 可重算", () => {
  for (const dispatch of ["local", "not_sent"] as const)
    assert.equal(recovery({ ...job, dispatch }, 100), "queue")
})
test("S3-U03 可能已发送", () => {
  for (const dispatch of ["sent", "unknown"] as const)
    assert.equal(recovery({ ...job, dispatch }, 101), "verify")
})
test("S3-U04 拒绝迟到结果", () => {
  assert.equal(mayCommit(job, "b", 99), true)
  assert.equal(mayCommit(job, "a", 99), false)
  assert.equal(mayCommit(job, "b", 100), false)
  assert.equal(mayCommit({ ...job, running: false }, "b", 99), false)
  assert.equal(mayCommit({ ...job, currentSource: false }, "b", 99), false)
  assert.equal(recovery({ ...job, currentSource: false }, 101), "stale")
})

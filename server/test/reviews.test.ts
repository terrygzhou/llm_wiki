import { test } from "node:test"
import assert from "node:assert/strict"
import { writeFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { makeProject } from "./helpers.js"
import { parseReviewQuery, loadReviewItems, patchReviewItem, resolveReviewItems } from "../src/reviews.js"

function writeReviews(root: string, items: unknown[]): void {
  mkdirSync(join(root, ".llm-wiki"), { recursive: true })
  writeFileSync(join(root, ".llm-wiki", "review.json"), JSON.stringify(items))
}

test("parseReviewQuery defaults", () => {
  const q = parseReviewQuery("")
  assert.equal(q.status, "unresolved")
  assert.equal(q.limit, 200)
  assert.equal(q.itemType, null)
})

test("parseReviewQuery filters", () => {
  const q = parseReviewQuery("status=all&type=missing-page&limit=5")
  assert.equal(q.status, "all")
  assert.equal(q.itemType, "missing-page")
  assert.equal(q.limit, 5)
})

test("loadReviewItems filters by status", () => {
  const { root, cleanup } = makeProject()
  try {
    writeReviews(root, [
      { id: "review-aaa", type: "missing-page", title: "Missing page: Foo", resolved: false },
      { id: "review-bbb", type: "missing-page", title: "Missing page: Bar", resolved: true },
    ])
    const unresolved = loadReviewItems(root, parseReviewQuery("status=unresolved"))
    assert.equal(unresolved.length, 1)
    assert.equal(unresolved[0].title, "Missing page: Foo")
  } finally {
    cleanup()
  }
})

test("patchReviewItem sets resolved and stable id", () => {
  const { root, cleanup } = makeProject()
  try {
    writeReviews(root, [
      { id: "review-aaa", type: "missing-page", title: "Missing page: Foo", resolved: false },
    ])
    const found = patchReviewItem(root, "review-aaa", true, "ignored")
    assert.equal(found, true)
    const after = loadReviewItems(root, parseReviewQuery("status=resolved"))
    assert.equal(after.length, 1)
    assert.equal(after[0].resolved, true)
    assert.equal(after[0].title, "Missing page: Foo")
  } finally {
    cleanup()
  }
})

test("resolveReviewItems bulk", () => {
  const { root, cleanup } = makeProject()
  try {
    writeReviews(root, [
      { id: "review-aaa", type: "missing-page", title: "Missing page: Foo", resolved: false },
      { id: "review-bbb", type: "missing-page", title: "Missing page: Bar", resolved: false },
    ])
    const { resolved, notFound } = resolveReviewItems(root, ["review-aaa", "review-zzz"], null)
    assert.deepEqual(resolved, ["review-aaa"])
    assert.deepEqual(notFound, ["review-zzz"])
  } finally {
    cleanup()
  }
})

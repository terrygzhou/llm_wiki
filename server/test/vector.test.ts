import { test } from "node:test"
import assert from "node:assert/strict"
import { makeProject } from "./helpers.js"
import { jsonVectorStore, fingerprintForPage } from "../src/vector.js"

test("upsert + search + revision", async () => {
  const { root, cleanup } = makeProject()
  try {
    const emb = [1, 0, 0]
    await jsonVectorStore.upsert(root, "page-a", [
      { chunkIndex: 0, chunkText: "chunk one", headingPath: "H", embedding: emb },
    ], fingerprintForPage("content"))
    const results = await jsonVectorStore.search(root, [1, 0, 0], 5)
    assert.equal(results.length, 1)
    assert.equal(results[0].pageId, "page-a")
    const rev = await jsonVectorStore.loadRevision(root, "page-a")
    assert.ok(rev)
    const match = await jsonVectorStore.revisionMatch(root, "page-a", rev!)
    assert.equal(match, 1)
  } finally {
    cleanup()
  }
})

test("upsert rejects dimension mismatch", async () => {
  const { root, cleanup } = makeProject()
  try {
    await assert.rejects(() => jsonVectorStore.upsert(root, "page-a", [
      { chunkIndex: 0, chunkText: "a", headingPath: "", embedding: [1, 0] },
      { chunkIndex: 1, chunkText: "b", headingPath: "", embedding: [1, 0, 0] },
    ]))
  } finally {
    cleanup()
  }
})

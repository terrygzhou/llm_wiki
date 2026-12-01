import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { makeProject } from "./helpers.js"
import { normalizeWikiWritePath, writeWikiPageVerified, MAX_WRITE_PAGE_BYTES } from "../src/pages.js"

test("normalizeWikiWritePath validates", () => {
  assert.equal(normalizeWikiWritePath("wiki/page.md"), "wiki/page.md")
  assert.throws(() => normalizeWikiWritePath("wiki/page.txt"))
  assert.throws(() => normalizeWikiWritePath("wiki/.hidden/page.md"))
  assert.throws(() => normalizeWikiWritePath("page.md"))
  assert.throws(() => normalizeWikiWritePath("wiki/bad<segment.md"))
})

test("writeWikiPageVerified creates and refuses overwrite", () => {
  const { root, cleanup } = makeProject()
  try {
    const result = writeWikiPageVerified(root, "wiki/new.md", "# New", false)
    assert.equal(result.verified, true)
    assert.equal(result.existedBefore, false)
    assert.ok(existsSync(join(root, "wiki", "new.md")))
    assert.throws(() => writeWikiPageVerified(root, "wiki/new.md", "# New", false), (e: any) => e?.message?.includes("allowOverwrite"))
    const overwrite = writeWikiPageVerified(root, "wiki/new.md", "# New v2", true)
    assert.equal(overwrite.existedBefore, true)
    assert.equal(readFileSync(join(root, "wiki", "new.md"), "utf8"), "# New v2")
  } finally {
    cleanup()
  }
})

test("writeWikiPageVerified rejects oversize content", () => {
  const { root, cleanup } = makeProject()
  try {
    const big = "x".repeat(MAX_WRITE_PAGE_BYTES + 1)
    assert.throws(() => writeWikiPageVerified(root, "wiki/big.md", big, false), (e: any) => e?.message?.includes("too large"))
  } finally {
    cleanup()
  }
})

import { test } from "node:test"
import assert from "node:assert/strict"
import { makeProject } from "./helpers.js"
import { listFiles, readFileContent, safeJoin, isPublicProjectRel, isTextContentRel } from "../src/files.js"

test("safeJoin rejects traversal", () => {
  const { root, cleanup } = makeProject()
  try {
    assert.throws(() => safeJoin(root, "../outside"))
    assert.throws(() => safeJoin(root, "wiki/../../outside"))
    // Leading slashes are stripped (matches Rust), so this is not absolute.
    assert.doesNotThrow(() => safeJoin(root, "/absolute/path"))
  } finally {
    cleanup()
  }
})

test("safeJoin allows normal paths", () => {
  const { root, cleanup } = makeProject({ "wiki/page.md": "# hi" })
  try {
    const joined = safeJoin(root, "wiki/page.md")
    assert.ok(joined.endsWith("wiki/page.md"))
  } finally {
    cleanup()
  }
})

test("isPublicProjectRel / isTextContentRel", () => {
  assert.equal(isPublicProjectRel("purpose.md"), true)
  assert.equal(isPublicProjectRel("schema.md"), true)
  assert.equal(isPublicProjectRel("wiki/page.md"), true)
  assert.equal(isPublicProjectRel("raw/sources/doc.md"), true)
  assert.equal(isPublicProjectRel(".llm-wiki/config.json"), false)
  assert.equal(isPublicProjectRel("wiki/.hidden/x.md"), false)
  assert.equal(isTextContentRel("wiki/page.md"), true)
  assert.equal(isTextContentRel("wiki/page.png"), false)
})

test("listFiles lists wiki tree", () => {
  const { root, cleanup } = makeProject({
    "wiki/a.md": "# a",
    "wiki/sub/b.md": "# b",
  })
  try {
    const files = listFiles(root, "wiki", true, 100)
    assert.equal(files.length, 2)
  } finally {
    cleanup()
  }
})

test("readFileContent returns content and rejects non-text", () => {
  const { root, cleanup } = makeProject({ "wiki/page.md": "# hello" })
  try {
    const result = readFileContent(root, "wiki/page.md")
    assert.equal(result.content, "# hello")
    assert.throws(() => readFileContent(root, "wiki/page.png"), (e: any) => e?.status === 415)
    assert.throws(() => readFileContent(root, ".llm-wiki/config.json"), (e: any) => e?.status === 403)
  } finally {
    cleanup()
  }
})

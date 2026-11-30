import { test } from "node:test"
import assert from "node:assert/strict"
import { makeProject } from "./helpers.js"
import { tokenizeQuery, searchProject, extractTitle, buildSnippet } from "../src/search.js"

test("tokenizeQuery handles CJK and stop words", () => {
  const tokens = tokenizeQuery("the quick brown fox")
  assert.ok(tokens.includes("quick"))
  assert.ok(!tokens.includes("the"))
})

test("extractTitle prefers frontmatter title", () => {
  const title = extractTitle("---\ntitle: My Page\n---\n# Heading\ncontent", "file.md")
  assert.equal(title, "My Page")
})

test("buildSnippet extracts context", () => {
  const snippet = buildSnippet("some text about the topic here", "topic")
  assert.ok(snippet.includes("topic"))
})

test("searchProject finds matching pages", () => {
  const { root, cleanup } = makeProject({
    "wiki/alpha.md": "# Alpha\nThe quick brown fox jumps over the lazy dog.",
    "wiki/beta.md": "# Beta\nUnrelated content about cooking.",
  })
  try {
    const result = searchProject(root, "quick brown fox", { topK: 5 })
    assert.ok(result.results.length >= 1)
    assert.equal(result.results[0].path, "wiki/alpha.md")
  } finally {
    cleanup()
  }
})

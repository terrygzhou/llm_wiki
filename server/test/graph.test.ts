import { test } from "node:test"
import assert from "node:assert/strict"
import { makeProject } from "./helpers.js"
import { buildGraph, selectGraphPage } from "../src/graph.js"

test("buildGraph extracts nodes and edges", () => {
  const { root, cleanup } = makeProject({
    "wiki/a.md": "---\ntype: concept\n---\n# Alpha\nLinks to [[beta]] and [[gamma]].",
    "wiki/beta.md": "---\ntype: concept\n---\n# Beta\nLinks to [[alpha]].",
    "wiki/gamma.md": "---\ntype: concept\n---\n# Gamma\nNo links.",
  })
  try {
    const graph = buildGraph(root)
    assert.equal(graph.nodes.length, 3)
    const edgeSet = new Set(graph.edges.map((e) => [e.source, e.target].sort().join("|")))
    assert.ok(edgeSet.has("a|beta"))
    assert.ok(edgeSet.has("a|gamma"))
  } finally {
    cleanup()
  }
})

test("selectGraphPage paginates", () => {
  const nodes = [
    { id: "a", label: "A", type: "concept", path: "wiki/a.md", linkCount: 1 },
    { id: "b", label: "B", type: "concept", path: "wiki/b.md", linkCount: 1 },
    { id: "c", label: "C", type: "concept", path: "wiki/c.md", linkCount: 1 },
  ]
  const page = selectGraphPage(nodes, [], { q: null, nodeType: null, edgeScope: "page", offset: 0, limit: 2 })
  assert.equal(page.nodes.length, 2)
  assert.equal(page.hasMore, true)
  assert.equal(page.totalCount, 3)
})

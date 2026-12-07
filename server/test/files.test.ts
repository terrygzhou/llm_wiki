import { test } from "node:test"
import assert from "node:assert/strict"
import { makeProject } from "./helpers.js"
import { listFiles, readFileContent, safeJoin, isPublicProjectRel, isTextContentRel } from "../src/files.js"

test("safeJoin rejects traversal", () => {
  const { root, cleanup } = makeProject()
  try {
    assert.throws(() => safeJoin(root, "../outside"))
    assert.throws(() => safeJoin(root, "wiki/../../outside"))
    // EYWA-103: absolute paths outside the project root are rejected (400),
    // not silently rebased inside the root.
    assert.throws(() => safeJoin(root, "/absolute/path"), (e: any) => e?.status === 400)
  } finally {
    cleanup()
  }
})

test("safeJoin accepts absolute paths inside the project root (EYWA-103)", () => {
  const { root, cleanup } = makeProject({ "wiki/page.md": "# hi" })
  try {
    // The web client composes absolute paths from the project root; they must
    // resolve to the real location, never to a nested mirror tree.
    const joined = safeJoin(root, `${root}/wiki/page.md`)
    assert.equal(joined, safeJoin(root, "wiki/page.md"))
    assert.ok(joined.endsWith("wiki/page.md"))
    // Absolute path equal to the root resolves to the root itself.
    assert.equal(safeJoin(root, `${root}/`), safeJoin(root, "."))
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

test("readFileContent accepts absolute paths inside the root (EYWA-103)", () => {
  const { root, cleanup } = makeProject({ "wiki/page.md": "# hello" })
  try {
    // Absolute path composes from the project root, like the knowledge tree does.
    const result = readFileContent(root, `${root}/wiki/page.md`)
    assert.equal(result.content, "# hello")
    // Response echoes the project-relative form, stable across both input styles.
    assert.equal(result.path, "wiki/page.md")
    // Absolute path outside the root is rejected.
    assert.throws(() => readFileContent(root, "/etc/passwd"), (e: any) => e?.status === 400)
  } finally {
    cleanup()
  }
})

test("readFileContent exposes the project identity file only (EYWA-103)", () => {
  const { root, cleanup } = makeProject({
    ".llm-wiki/project.json": JSON.stringify({ id: "proj-1", name: "P", createdAt: 1 }),
    ".llm-wiki/config.json": JSON.stringify({ apiKey: "secret" }),
  })
  try {
    // ensureProjectId reads this on every open; a 403 would make it mint a
    // fresh UUID and overwrite the server-registered identity each time.
    const identity = readFileContent(root, `${root}/.llm-wiki/project.json`)
    assert.equal(identity.path, ".llm-wiki/project.json")
    assert.equal((JSON.parse(identity.content) as { id: string }).id, "proj-1")
    // Other dot-paths stay non-public.
    assert.throws(() => readFileContent(root, ".llm-wiki/config.json"), (e: any) => e?.status === 403)
    assert.throws(() => readFileContent(root, `${root}/.llm-wiki/config.json`), (e: any) => e?.status === 403)
  } finally {
    cleanup()
  }
})

import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs"
import { createHash } from "node:crypto"
import { join } from "node:path"
import {
  listDirectoryTree,
  writeFile,
  writeFileBase64,
  writeFileAtomic,
  applyTextSelectionEdit,
  createMissingWikiPage,
  copyFile,
  copyDirectory,
  deleteFile,
  createDirectory,
  readFileAsBase64,
  fileExists,
  getFileModifiedTime,
  getFileSize,
  getFileMd5,
  findRelatedWikiPages,
  preprocessFile,
  resolveProjectPath,
} from "../src/fs.js"
import { makeProject } from "./helpers.js"

test("resolveProjectPath rejects traversal", () => {
  const p = makeProject()
  try {
    assert.throws(() => resolveProjectPath(p.root, "../outside.md"), (err: { status?: number; message?: string }) => err.status === 400 && /escapes/.test(err.message ?? ""))
  } finally { p.cleanup() }
})

test("resolveProjectPath accepts absolute path inside project", () => {
  const p = makeProject()
  try {
    const abs = join(p.root, "wiki", "a.md")
    writeFileSync(abs, "x")
    assert.equal(resolveProjectPath(p.root, abs), abs)
  } finally { p.cleanup() }
})

test("writeFile + readFile round trip", () => {
  const p = makeProject()
  try {
    writeFile(p.root, "wiki/a.md", "hello")
    assert.equal(readFileSync(join(p.root, "wiki", "a.md"), "utf8"), "hello")
  } finally { p.cleanup() }
})

test("writeFileAtomic leaves no tmp files", () => {
  const p = makeProject()
  try {
    writeFileAtomic(p.root, "wiki/b.md", "atomic")
    assert.equal(readFileSync(join(p.root, "wiki", "b.md"), "utf8"), "atomic")
    const dir = join(p.root, "wiki")
    const tmps = readdirSync(dir).filter((f: string) => f.endsWith(".tmp"))
    assert.deepEqual(tmps, [])
  } finally { p.cleanup() }
})

test("writeFileBase64 decodes bytes", () => {
  const p = makeProject()
  try {
    writeFileBase64(p.root, "raw/assets/img.bin", Buffer.from("binary-data").toString("base64"))
    assert.equal(readFileSync(join(p.root, "raw", "assets", "img.bin")).toString(), "binary-data")
  } finally { p.cleanup() }
})

test("listDirectoryTree sorts dirs first and respects depth", () => {
  const p = makeProject({
    "wiki/b.md": "b",
    "wiki/a.md": "a",
    "wiki/sub/c.md": "c",
  })
  try {
    const nodes = listDirectoryTree(p.root, "wiki", false, 1)
    const names = nodes.map((n) => n.name)
    assert.deepEqual(names, ["sub", "a.md", "b.md"])
    const sub = nodes.find((n) => n.name === "sub")
    assert.equal(sub?.isDir, true)
  } finally { p.cleanup() }
})

test("listDirectoryTree hides dotfiles by default", () => {
  const p = makeProject({ "wiki/.hidden.md": "h", "wiki/visible.md": "v" })
  try {
    const nodes = listDirectoryTree(p.root, "wiki", false, 30)
    assert.deepEqual(nodes.map((n) => n.name), ["visible.md"])
    const withHidden = listDirectoryTree(p.root, "wiki", true, 30)
    assert.deepEqual(withHidden.map((n) => n.name).sort(), [".hidden.md", "visible.md"])
  } finally { p.cleanup() }
})

test("applyTextSelectionEdit applies replacement", () => {
  const p = makeProject({ "wiki/a.md": "prefix-SELECTED-suffix" })
  try {
    const updated = applyTextSelectionEdit(p.root, "wiki/a.md", "prefix-", "SELECTED", "-suffix", "REPLACED")
    assert.equal(updated, "prefix-REPLACED-suffix")
    assert.equal(readFileSync(join(p.root, "wiki", "a.md"), "utf8"), "prefix-REPLACED-suffix")
  } finally { p.cleanup() }
})

test("applyTextSelectionEdit throws 409 on stale selection", () => {
  const p = makeProject({ "wiki/a.md": "different content" })
  try {
    assert.throws(
      () => applyTextSelectionEdit(p.root, "wiki/a.md", "prefix-", "SELECTED", "-suffix", "REPLACED"),
      (err: { status?: number }) => err.status === 409,
    )
  } finally { p.cleanup() }
})

test("createMissingWikiPage creates page with frontmatter", () => {
  const p = makeProject()
  try {
    const rel = createMissingWikiPage(p.root, "My New Concept")
    const abs = join(p.root, rel)
    assert.ok(existsSync(abs))
    const content = readFileSync(abs, "utf8")
    assert.match(content, /type: concept/)
    assert.match(content, /title: "My New Concept"/)
  } finally { p.cleanup() }
})

test("createMissingWikiPage allocates unique names", () => {
  const p = makeProject()
  try {
    const rel1 = createMissingWikiPage(p.root, "Dup")
    const rel2 = createMissingWikiPage(p.root, "Dup")
    assert.notEqual(rel1, rel2)
    assert.ok(existsSync(join(p.root, rel1)))
    assert.ok(existsSync(join(p.root, rel2)))
  } finally { p.cleanup() }
})

test("copyFile copies a file", () => {
  const p = makeProject({ "wiki/src.md": "content" })
  try {
    copyFile(p.root, "wiki/src.md", "wiki/dst.md")
    assert.equal(readFileSync(join(p.root, "wiki", "dst.md"), "utf8"), "content")
  } finally { p.cleanup() }
})

test("copyDirectory copies recursively and skips dotfiles", () => {
  const p = makeProject({
    "wiki/src/a.md": "a",
    "wiki/src/b.md": "b",
    "wiki/src/.hidden": "h",
  })
  try {
    const copied = copyDirectory(p.root, "wiki/src", "wiki/dst")
    assert.ok(copied.length >= 2)
    assert.equal(readFileSync(join(p.root, "wiki", "dst", "a.md"), "utf8"), "a")
    assert.ok(!existsSync(join(p.root, "wiki", "dst", ".hidden")))
  } finally { p.cleanup() }
})

test("deleteFile removes a file", () => {
  const p = makeProject({ "wiki/a.md": "a" })
  try {
    deleteFile(p.root, "wiki/a.md")
    assert.ok(!existsSync(join(p.root, "wiki", "a.md")))
  } finally { p.cleanup() }
})

test("createDirectory creates nested dirs", () => {
  const p = makeProject()
  try {
    createDirectory(p.root, "wiki/deep/nested")
    assert.ok(existsSync(join(p.root, "wiki", "deep", "nested")))
  } finally { p.cleanup() }
})

test("readFileAsBase64 returns base64 and mime type", () => {
  const p = makeProject({ "raw/assets/img.png": "x" })
  try {
    const result = readFileAsBase64(p.root, "raw/assets/img.png")
    assert.equal(result.mimeType, "image/png")
    assert.equal(Buffer.from(result.base64, "base64").toString(), "x")
  } finally { p.cleanup() }
})

test("fileExists / getFileModifiedTime / getFileSize / getFileMd5", () => {
  const p = makeProject({ "wiki/a.md": "hello" })
  try {
    assert.equal(fileExists(p.root, "wiki/a.md"), true)
    assert.equal(fileExists(p.root, "wiki/missing.md"), false)
    assert.equal(getFileSize(p.root, "wiki/a.md"), 5)
    assert.ok(getFileModifiedTime(p.root, "wiki/a.md") > 0)
    assert.equal(getFileMd5(p.root, "wiki/a.md"), createHash("md5").update("hello").digest("hex"))
  } finally { p.cleanup() }
})

test("findRelatedWikiPages finds pages referencing a source", () => {
  const p = makeProject({
    "wiki/sources/src.md": "---\nsources:\n  - \"paper.pdf\"\n---\n# paper\n",
    "wiki/concepts/related.md": "---\nsources:\n  - \"paper.pdf\"\n---\n# related\n",
    "wiki/concepts/unrelated.md": "# unrelated\n",
    "wiki/index.md": "# index\n",
  })
  try {
    const paths = findRelatedWikiPages(p.root, "paper.pdf")
    assert.ok(paths.some((p2) => p2.endsWith("related.md")))
    assert.ok(!paths.some((p2) => p2.endsWith("unrelated.md")))
    assert.ok(!paths.some((p2) => p2.endsWith("index.md")))
  } finally { p.cleanup() }
})

test("preprocessFile returns fallback for text", () => {
  const p = makeProject({ "wiki/a.md": "content" })
  try {
    assert.equal(preprocessFile(p.root, "wiki/a.md"), "no preprocessing needed")
  } finally { p.cleanup() }
})

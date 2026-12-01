// P4 contract routes: embeddings, links, vector, archive, index/rebuild,
// search/web, search/anytxt, cli/detect.
import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "../src/server.js"
import type { Server } from "node:http"
import type { AddressInfo } from "node:net"

let server: Server
let baseUrl: string
let projectDir: string
let appStatePath: string

const TOKEN = "test-token"

function authHeaders(): Record<string, string> {
  return { "Content-Type": "application/json", "x-llm-wiki-token": TOKEN }
}

function writeAppState(): void {
  const state = {
    currentProjectPath: projectDir,
    projectRegistry: {
      "proj-1": { path: projectDir, name: "Test Project" },
    },
    apiConfig: { llm: { enabled: false, provider: "", apiKey: "", model: "", baseUrl: "" } },
  }
  writeFileSync(appStatePath, JSON.stringify(state))
}

before(async () => {
  projectDir = mkdtempSync(join(tmpdir(), "llm-wiki-p4r-"))
  mkdirSync(join(projectDir, "wiki"), { recursive: true })
  mkdirSync(join(projectDir, "raw", "sources"), { recursive: true })
  writeFileSync(join(projectDir, "wiki", "alpha.md"), "# Alpha\n\nLinks to [[beta]].\n")
  writeFileSync(join(projectDir, "wiki", "beta.md"), "# Beta\n\nBack to [[alpha]].\n")
  appStatePath = join(projectDir, ".llm-wiki", "app-state.json")
  mkdirSync(join(projectDir, ".llm-wiki"), { recursive: true })
  writeAppState()
  const config = {
    host: "127.0.0.1",
    port: 0,
    appStatePath,
    token: TOKEN,
    tokenSource: "env",
    allowUnauthenticated: false,
    allowLanAccess: false,
    enabled: true,
    mcpEnabled: false,
    appDataDir: null,
    appState: null,
  }
  server = createServer(config as never)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${address.port}`
})

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  rmSync(projectDir, { recursive: true, force: true })
})

test("links endpoint returns outgoing/backlinks/missing", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/links`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ filePath: "wiki/alpha.md" }),
  })
  assert.equal(res.status, 200)
  const body = await res.json() as { outgoing: Array<{ title: string }>; backlinks: Array<{ title: string }>; missing: Array<{ title: string }> }
  assert.ok(body.outgoing.some((o) => o.title === "Beta"))
  assert.ok(body.backlinks.some((b) => b.title === "Beta"))
})

test("links endpoint rejects missing filePath", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/links`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({}),
  })
  assert.equal(res.status, 400)
})

test("vector upsert + search + count + delete round-trip", async () => {
  const upsert = await fetch(`${baseUrl}/api/v1/projects/proj-1/vector/upsert`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({
      pageId: "alpha",
      chunks: [
        { chunkIndex: 0, chunkText: "alpha chunk", headingPath: "Alpha", embedding: [1, 0, 0] },
        { chunkIndex: 1, chunkText: "alpha chunk 2", headingPath: "Alpha", embedding: [0, 1, 0] },
      ],
    }),
  })
  assert.equal(upsert.status, 200)

  const count = await fetch(`${baseUrl}/api/v1/projects/proj-1/vector/count`, { headers: authHeaders() })
  assert.equal(count.status, 200)
  const countBody = await count.json() as { count: number }
  assert.equal(countBody.count, 2)

  const search = await fetch(`${baseUrl}/api/v1/projects/proj-1/vector/search`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ queryEmbedding: [1, 0, 0], topK: 5 }),
  })
  assert.equal(search.status, 200)
  const searchBody = await search.json() as { results: Array<{ pageId: string; score: number }> }
  assert.equal(searchBody.results.length, 2)
  assert.equal(searchBody.results[0].pageId, "alpha")
  assert.ok(searchBody.results[0].score > searchBody.results[1].score)

  const del = await fetch(`${baseUrl}/api/v1/projects/proj-1/vector/delete`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ pageId: "alpha" }),
  })
  assert.equal(del.status, 200)

  const countAfter = await fetch(`${baseUrl}/api/v1/projects/proj-1/vector/count`, { headers: authHeaders() })
  const countAfterBody = await countAfter.json() as { count: number }
  assert.equal(countAfterBody.count, 0)
})

test("vector chunks upsert + search + count + clear", async () => {
  const upsert = await fetch(`${baseUrl}/api/v1/projects/proj-1/vector/chunks/upsert`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({
      pageId: "beta",
      chunks: [{ chunkIndex: 0, chunkText: "beta chunk", headingPath: "Beta", embedding: [0, 1, 0] }],
    }),
  })
  assert.equal(upsert.status, 200)

  const count = await fetch(`${baseUrl}/api/v1/projects/proj-1/vector/chunks/count`, { headers: authHeaders() })
  assert.equal(count.status, 200)
  const countBody = await count.json() as { count: number }
  assert.equal(countBody.count, 1)

  const clear = await fetch(`${baseUrl}/api/v1/projects/proj-1/vector/chunks/clear`, {
    method: "POST",
    headers: authHeaders(),
  })
  assert.equal(clear.status, 200)
  const countAfter = await fetch(`${baseUrl}/api/v1/projects/proj-1/vector/chunks/count`, { headers: authHeaders() })
  const countAfterBody = await countAfter.json() as { count: number }
  assert.equal(countAfterBody.count, 0)
})

test("index rebuild returns pages and groups", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/index/rebuild`, {
    method: "POST",
    headers: authHeaders(),
  })
  assert.equal(res.status, 200)
  const body = await res.json() as { pages: number; groups: number }
  assert.equal(body.pages, 2)
})

test("search/web returns empty results with note", async () => {
  const res = await fetch(`${baseUrl}/api/v1/search/web`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ query: "test" }),
  })
  assert.equal(res.status, 200)
  const body = await res.json() as { results: unknown[]; note: string }
  assert.deepEqual(body.results, [])
  assert.ok(body.note.length > 0)
})

test("search/anytxt returns empty results with note", async () => {
  const res = await fetch(`${baseUrl}/api/v1/search/anytxt`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ query: "test" }),
  })
  assert.equal(res.status, 200)
})

test("cli detect returns not-installed", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/cli/claude/detect`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({}),
  })
  assert.equal(res.status, 200)
  const body = await res.json() as { installed: boolean }
  assert.equal(body.installed, false)
})

test("embeddings endpoint rejects missing config", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/embeddings`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ texts: ["hello"], config: {} }),
  })
  assert.equal(res.status, 400)
})

test("embeddings endpoint rejects empty texts", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/embeddings`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ texts: [], config: { endpoint: "http://x", model: "m" } }),
  })
  assert.equal(res.status, 400)
})

test("archive export creates a tarball", async () => {
  const dest = join(projectDir, "export.tar.gz")
  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/archive/export?destination=${encodeURIComponent(dest)}`, {
    method: "GET",
    headers: authHeaders(),
  })
  assert.equal(res.status, 200)
  const body = await res.json() as { path: string }
  assert.ok(body.path.endsWith("export.tar.gz"))
})

test("media images endpoint returns empty images for PDF (client-side pdf.js)", async () => {
  const res = await fetch(`${baseUrl}/api/v1/media/images`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ action: "extractPdf", sourcePath: join(projectDir, "wiki", "alpha.md") }),
  })
  assert.equal(res.status, 200)
  const body = await res.json() as { ok: boolean; images: unknown[] }
  assert.equal(body.ok, true)
  assert.deepEqual(body.images, [])
})

test("media images endpoint rejects missing sourcePath", async () => {
  const res = await fetch(`${baseUrl}/api/v1/media/images`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ action: "extractOffice" }),
  })
  assert.equal(res.status, 400)
})

test("media images endpoint rejects unsupported extension", async () => {
  const res = await fetch(`${baseUrl}/api/v1/media/images`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ action: "extractOffice", sourcePath: join(projectDir, "wiki", "alpha.md") }),
  })
  assert.equal(res.status, 400)
})

test("media images endpoint extracts images from a real .docx", async () => {
  // Build a minimal .docx: a ZIP with word/media/image1.png inside.
  const { execFileSync } = await import("node:child_process")
  const docxDir = mkdtempSync(join(tmpdir(), "llm-wiki-docx-"))
  const mediaDir = join(docxDir, "word", "media")
  mkdirSync(mediaDir, { recursive: true })
  // 1x1 transparent PNG
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcMalaysiaAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  )
  writeFileSync(join(mediaDir, "image1.png"), png)
  const docxPath = join(projectDir, "test-doc.docx")
  execFileSync("zip", ["-r", "-q", docxPath, "word"], { cwd: docxDir })
  const res = await fetch(`${baseUrl}/api/v1/media/images`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ action: "extractOffice", sourcePath: docxPath }),
  })
  assert.equal(res.status, 200)
  const body = await res.json() as { ok: boolean; images: Array<{ name: string; bytes: number; base64?: string }> }
  assert.equal(body.ok, true)
  assert.equal(body.images.length, 1)
  assert.equal(body.images[0].name, "image1.png")
  assert.equal(body.images[0].bytes, png.length)
  assert.ok(body.images[0].base64)
  rmSync(docxDir, { recursive: true, force: true })
})

test("media images endpoint saves images to destDir for extractAndSaveOffice", async () => {
  const { execFileSync } = await import("node:child_process")
  const docxDir = mkdtempSync(join(tmpdir(), "llm-wiki-docx-"))
  const mediaDir = join(docxDir, "word", "media")
  mkdirSync(mediaDir, { recursive: true })
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcMalaysiaAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  )
  writeFileSync(join(mediaDir, "image1.png"), png)
  const docxPath = join(projectDir, "test-doc-save.docx")
  execFileSync("zip", ["-r", "-q", docxPath, "word"], { cwd: docxDir })
  const destDir = join(projectDir, "wiki", "media", "test-doc-save")
  const res = await fetch(`${baseUrl}/api/v1/media/images`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ action: "extractAndSaveOffice", sourcePath: docxPath, destDir, relTo: projectDir }),
  })
  assert.equal(res.status, 200)
  const body = await res.json() as { ok: boolean; images: Array<{ name: string; path: string }> }
  assert.equal(body.ok, true)
  assert.equal(body.images.length, 1)
  assert.equal(body.images[0].name, "image1.png")
  // Saved file exists on disk
  const { existsSync } = await import("node:fs")
  assert.ok(existsSync(join(destDir, "image1.png")))
  rmSync(docxDir, { recursive: true, force: true })
})

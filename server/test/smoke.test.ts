import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import { writeFileSync, mkdirSync, mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeProject } from "./helpers.js"
import { createServer } from "../src/server.js"
import type { ServiceConfig } from "../src/config.js"

// Smoke test for the web build (EYWA-64). Boots the real Node service on an
// ephemeral port against a temp project and exercises the four critical paths
// from EYWA-56: ingest (preprocess), knowledge graph, agent chat, RAG search.
// Plus health, projects, files, and page write. No LLM provider is configured,
// so chat exercises the offline retrieval path (references still returned).

let project: ReturnType<typeof makeProject>
let appDataDir: string
let appStatePath: string
let server: ReturnType<typeof createServer>
let baseUrl: string
let config: ServiceConfig

before(async () => {
  project = makeProject({
    "wiki/alpha.md": "# Alpha\nThe quick brown fox jumps over the lazy dog.\n\nSee [[beta]] for more.",
    "wiki/beta.md": "# Beta\nA page about the lazy dog and the quick brown fox.",
    "raw/sources/source-note.md": "# Source note\nRaw ingest source with unique marker zebra-ingest-marker.",
  })
  appDataDir = mkdtempSync(join(tmpdir(), "llm-wiki-smoke-appdata-"))
  appStatePath = join(appDataDir, "app-state.json")
  writeFileSync(appStatePath, JSON.stringify({
    currentProjectPath: project.root,
    projectRegistry: { "smoke-proj": { path: project.root, name: "Smoke" } },
    apiConfig: { enabled: true, token: "smoke-token", allowUnauthenticated: false },
  }))
  config = {
    host: "127.0.0.1",
    port: 0,
    token: "smoke-token",
    tokenSource: "store",
    allowUnauthenticated: false,
    allowLanAccess: false,
    enabled: true,
    mcpEnabled: false,
    appStatePath,
    appDataDir,
    appState: null,
  }
  server = createServer(config)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  baseUrl = `http://127.0.0.1:${port}`
})

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  project.cleanup()
  rmSync(appDataDir, { recursive: true, force: true })
})

function auth(extra: Record<string, string> = {}): Record<string, string> {
  return { "x-llm-wiki-token": "smoke-token", ...extra }
}

async function api(path: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { ...auth(), ...(init.headers ?? {}) },
  })
  const text = await res.text()
  let body: any = null
  try { body = JSON.parse(text) } catch { body = text }
  return { status: res.status, body }
}

test("health endpoint is reachable without auth", async () => {
  const res = await fetch(`${baseUrl}/health`)
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.ok, true)
  assert.equal(body.status, "running")
})

test("projects lists the smoke project", async () => {
  const { status, body } = await api("/api/v1/projects")
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.projects.length, 1)
  assert.equal(body.projects[0].id, "smoke-proj")
})

test("files lists wiki pages", async () => {
  const { status, body } = await api("/api/v1/projects/smoke-proj/files?root=wiki")
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.files.length, 2)
})

test("ingest: preprocess extracts text from a source file", async () => {
  const { status, body } = await api("/api/v1/projects/smoke-proj/preprocess", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: "raw/sources/source-note.md" }),
  })
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.result.path, "raw/sources/source-note.md")
  assert.match(body.result.text, /zebra-ingest-marker/)
  assert.equal(body.result.bytes, readFileSync(join(project.root, "raw/sources/source-note.md")).length)
})

test("RAG search finds pages by content", async () => {
  const { status, body } = await api("/api/v1/projects/smoke-proj/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: "quick brown fox", topK: 5 }),
  })
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  assert.ok(Array.isArray(body.results))
  assert.ok(body.results.length >= 1, "expected at least one search hit")
  const paths = body.results.map((r: any) => r.path)
  assert.ok(paths.some((p: string) => p.endsWith("alpha.md")), `expected alpha.md in results: ${paths.join(", ")}`)
})

test("knowledge graph builds nodes and edges", async () => {
  const { status, body } = await api("/api/v1/projects/smoke-proj/graph")
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  assert.ok(Array.isArray(body.nodes))
  assert.ok(body.nodes.length >= 2, `expected >=2 nodes, got ${body.nodes.length}`)
  assert.ok(Array.isArray(body.edges))
  assert.ok(body.edges.length >= 1, `expected >=1 edge, got ${body.edges.length}`)
})

test("agent chat returns references via offline path", async () => {
  const { status, body } = await api("/api/v1/projects/smoke-proj/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "What does the wiki say about the quick brown fox?", sessionId: "smoke-session" }),
  })
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.sessionId, "smoke-session")
  assert.ok(typeof body.message?.content === "string" && body.message.content.length > 0)
  assert.ok(Array.isArray(body.references))
  assert.ok(body.references.length >= 1, "expected at least one reference")
  // Session should have been persisted.
  const sessionPath = join(project.root, ".llm-wiki", "agent-sessions", "smoke-session.json")
  assert.ok(existsSync(sessionPath), "expected session file to be persisted")
  const session = JSON.parse(readFileSync(sessionPath, "utf8"))
  assert.equal(session.sessionId, "smoke-session")
  assert.ok(session.messages.length >= 2)
})

test("page write creates a new wiki page", async () => {
  const { status, body } = await api("/api/v1/projects/smoke-proj/pages/write", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: "wiki/smoke-created.md", content: "# Smoke created\nWritten by the smoke test." }),
  })
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  const written = join(project.root, "wiki", "smoke-created.md")
  assert.ok(existsSync(written))
  assert.match(readFileSync(written, "utf8"), /Smoke created/)
})

test("chat requires a token", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/smoke-proj/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "hi" }),
  })
  assert.equal(res.status, 401)
})

test("unknown project returns 404", async () => {
  const { status, body } = await api("/api/v1/projects/does-not-exist/files?root=wiki")
  assert.equal(status, 404)
  assert.equal(body.ok, false)
})

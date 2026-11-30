import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeProject } from "./helpers.js"
import { createServer } from "../src/server.js"
import type { ServiceConfig } from "../src/config.js"

let project: ReturnType<typeof makeProject>
let appDataDir: string
let appStatePath: string
let server: ReturnType<typeof createServer>
let baseUrl: string
let config: ServiceConfig

before(async () => {
  project = makeProject({
    "wiki/alpha.md": "# Alpha\nThe quick brown fox.",
    "purpose.md": "# Purpose",
  })
  appDataDir = mkdtempSync(join(tmpdir(), "llm-wiki-appdata-"))
  appStatePath = join(appDataDir, "app-state.json")
  writeFileSync(appStatePath, JSON.stringify({
    currentProjectPath: project.root,
    projectRegistry: { "proj-1": { path: project.root, name: "Alpha" } },
    apiConfig: { enabled: true, token: "test-token", allowUnauthenticated: false },
  }))
  config = {
    host: "127.0.0.1",
    port: 0,
    token: "test-token",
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

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { "x-llm-wiki-token": "test-token", ...extra }
}

test("health endpoint is reachable without auth", async () => {
  const res = await fetch(`${baseUrl}/health`)
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.ok, true)
  assert.equal(body.authRequired, true)
})

test("projects requires auth", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects`)
  assert.equal(res.status, 401)
})

test("projects returns registry", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects`, { headers: authHeaders() })
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.ok, true)
  assert.equal(body.projects.length, 1)
  assert.equal(body.projects[0].id, "proj-1")
})

test("files lists wiki", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/files?root=wiki`, { headers: authHeaders() })
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.ok, true)
  assert.equal(body.files.length, 1)
})

test("file content returns content", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/files/content?path=wiki/alpha.md`, { headers: authHeaders() })
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.content, "# Alpha\nThe quick brown fox.")
})

test("search finds pages", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/search`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ query: "quick brown fox", topK: 5 }),
  })
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.ok, true)
  assert.ok(body.results.length >= 1)
})

test("search requires query", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/search`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({}),
  })
  assert.equal(res.status, 400)
})

test("write page creates a page", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/pages/write`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ path: "wiki/new.md", content: "# New" }),
  })
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.ok, true)
  assert.equal(body.result.verified, true)
})

test("graph returns nodes", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/graph`, { headers: authHeaders() })
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.ok, true)
  assert.ok(Array.isArray(body.nodes))
})

test("chat returns offline reply with references", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/chat`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ message: "quick brown fox" }),
  })
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.ok, true)
  assert.ok(body.message.content.length > 0)
})

test("chat requires message", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/chat`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({}),
  })
  assert.equal(res.status, 400)
})

test("unknown project returns 404", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/nope/files`, { headers: authHeaders() })
  assert.equal(res.status, 404)
})

test("reviews endpoint returns empty list", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/reviews`, { headers: authHeaders() })
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.ok, true)
  assert.equal(body.count, 0)
})

import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import { writeFileSync, mkdirSync, mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeProject } from "./helpers.js"
import { createServer } from "../src/server.js"
import { startWatcher, stopWatcher, rescanProjectFiles, readQueue, readSnapshot } from "../src/watch.js"
import { readSettings, writeSettings, recordFileVersion, listFileHistory, getFileHistoryStats, clearFileHistory } from "../src/history.js"
import { listAvailableSkills } from "../src/skills.js"
import { listSessions, getSession } from "../src/chat.js"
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
    "raw/sources/notes.md": "# Notes\nSome source material.",
    "purpose.md": "# Purpose",
  })
  appDataDir = mkdtempSync(join(tmpdir(), "llm-wiki-appdata-p4-"))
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
  return { "x-llm-wiki-token": "test-token", "content-type": "application/json", ...extra }
}

// ── Watch (G7) ─────────────────────────────────────────────────────────────

test("rescan endpoint produces a queue and changedTasks", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/sources/rescan`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ projectId: "proj-1" }),
  })
  assert.equal(res.status, 200)
  const body = await res.json() as { ok: boolean; result: { queue: { tasks: unknown[] }; changedTasks: unknown[] } }
  assert.equal(body.ok, true)
  assert.ok(Array.isArray(body.result.queue.tasks))
  assert.ok(Array.isArray(body.result.changedTasks))
})

test("watch start/stop lifecycle works", async () => {
  const start = await fetch(`${baseUrl}/api/v1/projects/proj-1/watch`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ projectId: "proj-1" }),
  })
  assert.equal(start.status, 200)
  const stop = await fetch(`${baseUrl}/api/v1/projects/proj-1/watch`, {
    method: "DELETE",
    headers: authHeaders(),
  })
  assert.equal(stop.status, 200)
})

test("changes endpoint returns the queue", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/changes`, { headers: authHeaders() })
  assert.equal(res.status, 200)
  const body = await res.json() as { ok: boolean; queue: { tasks: unknown[] } }
  assert.equal(body.ok, true)
  assert.ok(Array.isArray(body.queue.tasks))
})

test("watcher detects a new file and enqueues it", async () => {
  const start = await fetch(`${baseUrl}/api/v1/projects/proj-1/watch`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ projectId: "proj-1" }),
  })
  assert.equal(start.status, 200)
  writeFileSync(join(project.root, "raw", "sources", "new-file.md"), "# New\nFresh content.")
  // Wait for debounce + processing (700ms debounce + fs.watch latency)
  await new Promise((r) => setTimeout(r, 1200))
  const stop = await fetch(`${baseUrl}/api/v1/projects/proj-1/watch`, { method: "DELETE", headers: authHeaders() })
  assert.equal(stop.status, 200)
  const queue = readQueue(project.root)
  assert.ok(queue.tasks.some((t) => t.path === "raw/sources/new-file.md"), `expected a task for new-file.md, got: ${JSON.stringify(queue.tasks)}`)
})

// ── History (G8) ─────────────────────────────────────────────────────────────

test("history settings round-trip", async () => {
  const set = await fetch(`${baseUrl}/api/v1/projects/proj-1/history`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ action: "settings", enabled: true, maxVersionsPerFile: 5 }),
  })
  assert.equal(set.status, 200)
  const setBody = await set.json() as { enabled: boolean; maxVersionsPerFile: number }
  assert.equal(setBody.enabled, true)
  assert.equal(setBody.maxVersionsPerFile, 5)

  const get = await fetch(`${baseUrl}/api/v1/projects/proj-1/history?op=settings`, { headers: authHeaders() })
  assert.equal(get.status, 200)
  const getBody = await get.json() as { enabled: boolean }
  assert.equal(getBody.enabled, true)
})

test("record + list + restore history", async () => {
  writeSettings(project.root, { enabled: true, maxVersionsPerFile: 10 })
  const entry = recordFileVersion(project.root, "wiki/alpha.md", "# Alpha v1\n", "test", "test")
  assert.ok(entry)
  const entries = listFileHistory(project.root, "wiki/alpha.md")
  assert.equal(entries.length, 1)
  assert.equal(entries[0].content, "# Alpha v1\n")

  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/history?filePath=wiki/alpha.md`, { headers: authHeaders() })
  assert.equal(res.status, 200)
  const body = await res.json() as { entries: Array<{ id: string; content: string }> }
  assert.equal(body.entries.length, 1)

  const restore = await fetch(`${baseUrl}/api/v1/projects/proj-1/history/wiki/alpha.md/${entry.id}`, {
    method: "POST",
    headers: authHeaders(),
  })
  assert.equal(restore.status, 200)
  const restoreBody = await restore.json() as { content: string }
  assert.equal(restoreBody.content, "# Alpha v1\n")
  // The restore rewrites the file — restore the original content.
  writeFileSync(join(project.root, "wiki", "alpha.md"), "# Alpha\nThe quick brown fox.")
})

test("history stats + clear", async () => {
  writeSettings(project.root, { enabled: true, maxVersionsPerFile: 10 })
  recordFileVersion(project.root, "wiki/alpha.md", "# Alpha v2\n", "test", "test")
  const stats = await fetch(`${baseUrl}/api/v1/projects/proj-1/history?op=stats`, { headers: authHeaders() })
  assert.equal(stats.status, 200)
  const statsBody = await stats.json() as { files: number; entries: number }
  assert.ok(statsBody.entries >= 1)

  const clear = await fetch(`${baseUrl}/api/v1/projects/proj-1/history`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ action: "clear" }),
  })
  assert.equal(clear.status, 200)
  const statsAfter = await fetch(`${baseUrl}/api/v1/projects/proj-1/history?op=stats`, { headers: authHeaders() })
  const statsAfterBody = await statsAfter.json() as { entries: number }
  assert.equal(statsAfterBody.entries, 0)
})

// ── Agent (G11) ──────────────────────────────────────────────────────────────

test("skills endpoint returns an array", async () => {
  mkdirSync(join(project.root, ".llm-wiki", "skills"), { recursive: true })
  writeFileSync(join(project.root, ".llm-wiki", "skills", "test-skill.md"), "---\nname: Test Skill\ndescription: A test skill\n---\n# Test skill\n")
  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/skills`, { headers: authHeaders() })
  assert.equal(res.status, 200)
  const body = await res.json() as { skills: Array<{ id: string; name: string; description: string }> }
  assert.ok(Array.isArray(body.skills))
  assert.ok(body.skills.some((s) => s.id === "test-skill"))
})

test("sessions endpoint returns an array", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/chat/sessions`, { headers: authHeaders() })
  assert.equal(res.status, 200)
  const body = await res.json() as { sessions: unknown[] }
  assert.ok(Array.isArray(body.sessions))
})

// ── Files ops ───────────────────────────────────────────────────────────────

test("files write + metadata + ops round-trip", async () => {
  const write = await fetch(`${baseUrl}/api/v1/projects/proj-1/files`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ action: "write_file", path: "wiki/new-page.md", contents: "# New\n" }),
  })
  assert.equal(write.status, 200)
  assert.ok(existsSync(join(project.root, "wiki", "new-page.md")))

  const size = await fetch(`${baseUrl}/api/v1/projects/proj-1/files/metadata?op=size&path=wiki/new-page.md`, { headers: authHeaders() })
  assert.equal(size.status, 200)
  const sizeBody = await size.json() as { size: number }
  assert.ok(sizeBody.size > 0)

  const exists = await fetch(`${baseUrl}/api/v1/projects/proj-1/files/metadata?op=exists&path=wiki/new-page.md`, { headers: authHeaders() })
  const existsBody = await exists.json() as { exists: boolean }
  assert.equal(existsBody.exists, true)

  const copy = await fetch(`${baseUrl}/api/v1/projects/proj-1/files/ops`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ action: "copy_file", source: "wiki/new-page.md", destination: "wiki/new-page-copy.md" }),
  })
  assert.equal(copy.status, 200)
  assert.ok(existsSync(join(project.root, "wiki", "new-page-copy.md")))

  const del = await fetch(`${baseUrl}/api/v1/projects/proj-1/files/ops`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ action: "delete_file", path: "wiki/new-page-copy.md" }),
  })
  assert.equal(del.status, 200)
  assert.ok(!existsSync(join(project.root, "wiki", "new-page-copy.md")))
})

test("status endpoint returns api status", async () => {
  const res = await fetch(`${baseUrl}/api/v1/status`, { headers: authHeaders() })
  assert.equal(res.status, 200)
  const body = await res.json() as { status: { api: { enabled: boolean } } }
  assert.equal(body.status.api.enabled, true)
})

test("rescan with watchRootsOnly works", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/sources/rescan`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ projectId: "proj-1", watchRootsOnly: true }),
  })
  assert.equal(res.status, 200)
})

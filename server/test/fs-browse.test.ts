// EYWA-100 — server-side filesystem access for the web build:
// GET /fs/browse (folder picker) + open-by-path activation of unregistered
// project folders (P4 activateProject extension).
import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "../src/server.js"
import type { Server } from "node:http"
import type { AddressInfo } from "node:net"

let server: Server
let baseUrl: string
let rootDir: string
let appStatePath: string

before(async () => {
  rootDir = mkdtempSync(join(tmpdir(), "llm-wiki-fsb-"))
  appStatePath = join(rootDir, "app-data", "app-state.json")
  mkdirSync(join(rootDir, "app-data"), { recursive: true })
  writeFileSync(
    appStatePath,
    JSON.stringify({
      currentProjectPath: null,
      projectRegistry: {},
      apiConfig: { llm: { enabled: false, provider: "", apiKey: "", model: "", baseUrl: "" } },
    }),
  )
  const config = {
    host: "127.0.0.1",
    port: 0,
    appStatePath,
    token: null,
    tokenSource: null,
    allowUnauthenticated: true,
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
  rmSync(rootDir, { recursive: true, force: true })
})

interface BrowseResponse {
  ok: boolean
  path: string
  parent: string | null
  entries: Array<{ name: string; path: string; isDir: boolean }>
  truncated: boolean
}

async function browse(path: string): Promise<Response> {
  return fetch(`${baseUrl}/api/v1/fs/browse?path=${encodeURIComponent(path)}`)
}

test("browse lists directories first, hides dotfiles, reports parent", async () => {
  const dir = join(rootDir, "browse-target")
  mkdirSync(join(dir, "zebra-notes"), { recursive: true })
  mkdirSync(join(dir, "alpha-docs"), { recursive: true })
  mkdirSync(join(dir, ".hidden-dir"), { recursive: true })
  writeFileSync(join(dir, "notes.md"), "# notes\n")

  const res = await browse(dir)
  assert.equal(res.status, 200)
  const body = (await res.json()) as BrowseResponse
  assert.equal(body.ok, true)
  assert.equal(body.path, dir)
  assert.equal(body.parent, rootDir)
  const names = body.entries.map((e) => e.name)
  assert.deepEqual(names, ["alpha-docs", "zebra-notes", "notes.md"])
  assert.ok(body.entries.every((e) => !e.name.startsWith(".")))
  assert.ok(body.entries.find((e) => e.name === "alpha-docs")?.isDir)
  assert.ok(!body.entries.find((e) => e.name === "notes.md")?.isDir)
})

test("browse rejects missing path, files, and nonexistent dirs", async () => {
  const missing = await fetch(`${baseUrl}/api/v1/fs/browse`)
  assert.equal(missing.status, 400)

  const filePath = join(rootDir, "browse-target", "notes.md")
  const fileRes = await browse(filePath)
  assert.equal(fileRes.status, 400)

  const gone = await browse(join(rootDir, "does-not-exist"))
  assert.equal(gone.status, 404)
})

test("browse expands ~ to the home directory", async () => {
  const res = await browse("~")
  assert.equal(res.status, 200)
  const body = (await res.json()) as BrowseResponse
  assert.equal(body.path, process.env.HOME)
})

test("activate open-by-path registers an unregistered folder", async () => {
  const dir = join(rootDir, "unregistered-project")
  mkdirSync(join(dir, ".llm-wiki"), { recursive: true })
  writeFileSync(
    join(dir, ".llm-wiki", "project.json"),
    JSON.stringify({ id: "stable-id-123", name: "Existing Project" }),
  )

  const res = await fetch(`${baseUrl}/api/v1/projects/${encodeURIComponent(dir)}/activate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  })
  assert.equal(res.status, 200)
  const body = await res.json() as { ok: boolean; project: { id: string; name: string; path: string } }
  assert.equal(body.project.id, "stable-id-123")
  assert.equal(body.project.name, "Existing Project")
  assert.equal(body.project.path, dir)

  // Registry + current project updated in app state.
  const state = JSON.parse(readFileSync(appStatePath, "utf8")) as {
    projectRegistry: Record<string, { path: string; name: string }>
    currentProjectPath: string | null
  }
  assert.equal(state.projectRegistry["stable-id-123"]?.path, dir)
  assert.equal(state.currentProjectPath, dir)

  // Identity file + wiki scaffolding written back.
  assert.ok(existsSync(join(dir, "wiki")))
  assert.ok(existsSync(join(dir, "raw", "sources")))
})

test("activate open-by-path mints an id for a bare folder", async () => {
  const dir = join(rootDir, "bare-folder")
  mkdirSync(dir, { recursive: true })

  const res = await fetch(`${baseUrl}/api/v1/projects/${encodeURIComponent(dir)}/activate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  })
  assert.equal(res.status, 200)
  const body = await res.json() as { project: { id: string; name: string; path: string } }
  assert.ok(body.project.id)
  assert.equal(body.project.name, "bare-folder")

  const identity = JSON.parse(
    readFileSync(join(dir, ".llm-wiki", "project.json"), "utf8"),
  ) as { id: string }
  assert.equal(identity.id, body.project.id)
})

test("activate still resolves registered ids and paths, 404s otherwise", async () => {
  // Register via create first.
  const created = await fetch(`${baseUrl}/api/v1/projects`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Created Project", path: join(rootDir, "created-project") }),
  })
  assert.equal(created.status, 201)
  const createdBody = await created.json() as { project: { id: string; path: string } }

  const byId = await fetch(
    `${baseUrl}/api/v1/projects/${encodeURIComponent(createdBody.project.id)}/activate`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
  )
  assert.equal(byId.status, 200)

  const byPath = await fetch(
    `${baseUrl}/api/v1/projects/${encodeURIComponent(createdBody.project.path)}/activate`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
  )
  assert.equal(byPath.status, 200)

  const unknown = await fetch(`${baseUrl}/api/v1/projects/no-such-thing/activate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  })
  assert.equal(unknown.status, 404)
})
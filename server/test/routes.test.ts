import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import { writeFileSync, mkdirSync, mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, basename } from "node:path"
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
    "wiki/concepts/beta.md": "# Beta\n",
    "raw/sources/src.md": "# Source\n",
    "purpose.md": "# Purpose",
    "schema.md": "# Schema",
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

function headers(extra: Record<string, string> = {}): Record<string, string> {
  return { "x-llm-wiki-token": "test-token", "Content-Type": "application/json", ...extra }
}

test("POST /projects creates a project", async () => {
  const dir = mkdtempSync(join(tmpdir(), "llm-wiki-create-"))
  try {
    const res = await fetch(`${baseUrl}/api/v1/projects`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ name: "NewProj", path: dir }),
    })
    assert.equal(res.status, 200)
    const body = await res.json() as any
    assert.equal(body.ok, true)
    assert.equal(body.project.name, "NewProj")
    assert.ok(existsSync(join(dir, "NewProj", "schema.md")))
    assert.ok(existsSync(join(dir, "NewProj", "wiki", "index.md")))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("POST /projects/{p}/activate opens a project", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/current/activate`, {
    method: "POST",
    headers: headers(),
    body: "{}",
  })
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.ok, true)
  assert.equal(body.project.name, basename(project.root))
})

test("GET /projects/{p}/files/metadata?op=list_directory", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/current/files/metadata?op=list_directory&path=wiki`, { headers: headers() })
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.ok, true)
  assert.ok(Array.isArray(body.nodes))
  assert.ok(body.nodes.some((n: any) => n.name === "alpha.md"))
})

test("GET /projects/{p}/files/metadata?op=exists", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/current/files/metadata?op=exists&path=wiki/alpha.md`, { headers: headers() })
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.exists, true)
})

test("GET /projects/{p}/files/metadata?op=size", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/current/files/metadata?op=size&path=wiki/alpha.md`, { headers: headers() })
  const body = await res.json() as any
  assert.equal(body.size, readFileSync(join(project.root, "wiki", "alpha.md")).length)
})

test("GET /projects/{p}/files/metadata?op=md5", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/current/files/metadata?op=md5&path=wiki/alpha.md`, { headers: headers() })
  const body = await res.json() as any
  assert.equal(typeof body.md5, "string")
  assert.equal(body.md5.length, 32)
})

test("GET /projects/{p}/files/metadata?op=base64", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/current/files/metadata?op=base64&path=wiki/alpha.md`, { headers: headers() })
  const body = await res.json() as any
  assert.equal(body.ok, true)
  assert.equal(Buffer.from(body.base64, "base64").toString(), readFileSync(join(project.root, "wiki", "alpha.md"), "utf8"))
})

test("POST /projects/{p}/files write_file", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/current/files`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ action: "write_file", path: "wiki/new.md", contents: "# New" }),
  })
  assert.equal(res.status, 200)
  assert.ok(existsSync(join(project.root, "wiki", "new.md")))
})

test("POST /projects/{p}/files write_file_atomic", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/current/files`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ action: "write_file_atomic", path: "wiki/atomic.md", contents: "atomic" }),
  })
  assert.equal(res.status, 200)
  assert.equal(readFileSync(join(project.root, "wiki", "atomic.md"), "utf8"), "atomic")
})

test("POST /projects/{p}/files apply_text_selection_edit", async () => {
  writeFileSync(join(project.root, "wiki", "edit.md"), "prefix-SELECTED-suffix")
  const res = await fetch(`${baseUrl}/api/v1/projects/current/files`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({
      action: "apply_text_selection_edit",
      filePath: "wiki/edit.md",
      prefix: "prefix-",
      selectedText: "SELECTED",
      suffix: "-suffix",
      replacement: "REPLACED",
    }),
  })
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.result, "prefix-REPLACED-suffix")
})

test("POST /projects/{p}/files create_missing_wiki_page", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/current/files`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ action: "create_missing_wiki_page", title: "Test Concept" }),
  })
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.ok(body.path)
  assert.ok(existsSync(join(project.root, body.path)))
})

test("POST /projects/{p}/files/ops copy_file", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/current/files/ops`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ action: "copy_file", source: "wiki/alpha.md", destination: "wiki/alpha-copy.md" }),
  })
  assert.equal(res.status, 200)
  assert.ok(existsSync(join(project.root, "wiki", "alpha-copy.md")))
})

test("POST /projects/{p}/files/ops delete_file", async () => {
  writeFileSync(join(project.root, "wiki", "to-delete.md"), "x")
  const res = await fetch(`${baseUrl}/api/v1/projects/current/files/ops`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ action: "delete_file", path: "wiki/to-delete.md" }),
  })
  assert.equal(res.status, 200)
  assert.ok(!existsSync(join(project.root, "wiki", "to-delete.md")))
})

test("POST /projects/{p}/files/ops find_related_wiki_pages", async () => {
  writeFileSync(join(project.root, "wiki", "concepts", "related.md"), '---\nsources:\n  - "src.md"\n---\n# related\n')
  const res = await fetch(`${baseUrl}/api/v1/projects/current/files/ops`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ action: "find_related_wiki_pages", sourceName: "src.md" }),
  })
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.ok(body.paths.some((p: string) => p.endsWith("related.md")))
})

test("GET /projects/{p}/files/media serves binary", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/current/files/media?path=wiki/alpha.md`, { headers: headers() })
  assert.equal(res.status, 200)
  const text = await res.text()
  assert.equal(text, readFileSync(join(project.root, "wiki", "alpha.md"), "utf8"))
})

test("POST /projects/{p}/preprocess", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/current/preprocess`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ path: "wiki/alpha.md" }),
  })
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.content, "no preprocessing needed")
})

test("POST /projects/{p}/watch starts watcher", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/current/watch`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ projectId: "proj-1" }),
  })
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.ok, true)
  assert.ok(body.queue)
})

test("DELETE /projects/{p}/watch stops watcher", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/current/watch`, {
    method: "DELETE",
    headers: headers(),
  })
  assert.equal(res.status, 200)
})

test("GET /projects/{p}/changes returns queue", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/current/changes`, { headers: headers() })
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.ok, true)
  assert.ok(Array.isArray(body.queue.tasks))
})

test("POST /projects/{p}/sources/rescan returns queue", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/current/sources/rescan`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ projectId: "proj-1" }),
  })
  assert.equal(res.status, 200)
  const body = await res.json() as any
  assert.equal(body.ok, true)
  assert.ok(body.queue)
})

test("POST /projects/{p}/files/invalidate", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/current/files/invalidate`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ paths: ["wiki/alpha.md"] }),
  })
  assert.equal(res.status, 200)
})

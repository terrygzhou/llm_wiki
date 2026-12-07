// EYWA-103 path-contract regression suite.
//
// The web client (WebPlatform) composes absolute paths from the project root
// everywhere (knowledge tree, ingest, project identity). Before this fix the
// server stripped leading slashes, so:
//   - reads of "<root>/wiki" 404'd (knowledge tree showed "No wiki pages yet")
//   - writes created nested mirror trees under the project root
//     ("<root>/home/user/proj/..."), corrupting the directory on every open.
//
// Contract under test: project-relative and absolute-in-root paths both work
// and address the same file; absolute-outside-root and traversal are rejected
// with 400 + "path must stay inside the project root" (ADR-003).
import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync, readdirSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "../src/server.js"
import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import { resolveProjectPath, PATH_ESCAPE_MESSAGE } from "../src/paths.js"
import { listDirectory, writeFile } from "../src/p4.js"
import { recordFileVersion, listFileHistory, restoreFileHistory, writeSettings } from "../src/history.js"

let server: Server
let baseUrl: string
let projectDir: string
let appStatePath: string

const TOKEN = "test-token"

function authHeaders(): Record<string, string> {
  return { "Content-Type": "application/json", "x-llm-wiki-token": TOKEN }
}

before(async () => {
  projectDir = mkdtempSync(join(tmpdir(), "llm-wiki-path-"))
  mkdirSync(join(projectDir, "wiki", "sub"), { recursive: true })
  mkdirSync(join(projectDir, "raw", "sources"), { recursive: true })
  mkdirSync(join(projectDir, ".llm-wiki"), { recursive: true })
  writeFileSync(join(projectDir, "wiki", "alpha.md"), "# Alpha\n")
  writeFileSync(join(projectDir, "wiki", "beta.md"), "# Beta\n")
  writeFileSync(join(projectDir, "wiki", "sub", "gamma.md"), "# Gamma\n")
  writeFileSync(join(projectDir, "wiki", ".hidden.md"), "# Hidden\n")
  writeFileSync(
    join(projectDir, ".llm-wiki", "project.json"),
    JSON.stringify({ id: "proj-1", name: "Path Project", createdAt: 1 }),
  )
  writeFileSync(join(projectDir, ".llm-wiki", "config.json"), JSON.stringify({ apiKey: "secret" }))
  appStatePath = join(projectDir, ".llm-wiki", "app-state.json")
  writeFileSync(
    appStatePath,
    JSON.stringify({
      currentProjectPath: projectDir,
      projectRegistry: { "proj-1": { path: projectDir, name: "Path Project" } },
      apiConfig: { llm: { enabled: false, provider: "", apiKey: "", model: "", baseUrl: "" } },
    }),
  )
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

// ── Resolver unit tests ──────────────────────────────────────────────────────

test("resolveProjectPath: relative paths pass through", () => {
  const root = "/srv/proj"
  assert.deepEqual(resolveProjectPath(root, "wiki/alpha.md"), {
    abs: "/srv/proj/wiki/alpha.md",
    rel: "wiki/alpha.md",
  })
  // "." and "" address the root itself.
  assert.deepEqual(resolveProjectPath(root, "."), { abs: "/srv/proj", rel: "" })
  assert.deepEqual(resolveProjectPath(root, ""), { abs: "/srv/proj", rel: "" })
})

test("resolveProjectPath: absolute-in-root rebases to project-relative", () => {
  const root = "/srv/proj"
  const resolved = resolveProjectPath(root, "/srv/proj/wiki/alpha.md")
  assert.equal(resolved.rel, "wiki/alpha.md")
  assert.equal(resolved.abs, "/srv/proj/wiki/alpha.md")
  // Absolute path equal to the root.
  assert.equal(resolveProjectPath(root, "/srv/proj").rel, "")
  // Backslashes normalize; trailing slashes strip.
  assert.equal(resolveProjectPath(root, "/srv/proj/wiki/").rel, "wiki")
  assert.equal(resolveProjectPath(root, "wiki\\alpha.md").rel, "wiki/alpha.md")
})

test("resolveProjectPath: absolute-outside-root and traversal are 400", () => {
  const root = "/srv/proj"
  for (const input of ["/etc/passwd", "/srv/proj-evil/wiki/x.md", "/srv/other"]) {
    assert.throws(() => resolveProjectPath(root, input), (e: any) => {
      return e?.status === 400 && e?.message === PATH_ESCAPE_MESSAGE
    }, `expected 400 for ${input}`)
  }
  for (const input of ["../outside", "wiki/../../outside", ".."]) {
    assert.throws(() => resolveProjectPath(root, input), (e: any) => e?.status === 400)
  }
  // Prefix lookalikes must not pass the containment check.
  assert.throws(() => resolveProjectPath("/srv/proj", "/srv/projx/y"), (e: any) => e?.status === 400)
})

test("resolveProjectPath: symlinked component escaping the root is 400", () => {
  const root = mkdtempSync(join(tmpdir(), "llm-wiki-sym-"))
  const outside = mkdtempSync(join(tmpdir(), "llm-wiki-outside-"))
  try {
    mkdirSync(join(root, "wiki"), { recursive: true })
    symlinkSync(outside, join(root, "wiki", "escape"))
    assert.throws(
      () => resolveProjectPath(root, "wiki/escape/secret.md"),
      (e: any) => e?.status === 400,
    )
    assert.throws(
      () => resolveProjectPath(root, join(root, "wiki", "escape", "secret.md")),
      (e: any) => e?.status === 400,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

// ── Read contract (knowledge tree path) ──────────────────────────────────────

test("GET /files/content: relative and absolute paths read the same file", async () => {
  const rel = await fetch(
    `${baseUrl}/api/v1/projects/proj-1/files/content?${new URLSearchParams({ path: "wiki/alpha.md" })}`,
    { headers: authHeaders() },
  )
  assert.equal(rel.status, 200)
  const relBody = (await rel.json()) as { path: string; content: string }
  assert.equal(relBody.content, "# Alpha\n")
  assert.equal(relBody.path, "wiki/alpha.md")

  const abs = await fetch(
    `${baseUrl}/api/v1/projects/proj-1/files/content?${new URLSearchParams({ path: join(projectDir, "wiki", "alpha.md") })}`,
    { headers: authHeaders() },
  )
  assert.equal(abs.status, 200)
  const absBody = (await abs.json()) as { path: string; content: string }
  assert.equal(absBody.content, "# Alpha\n")
  // Both forms echo the project-relative path.
  assert.equal(absBody.path, "wiki/alpha.md")
})

test("GET /files/content: absolute-outside-root is 400, identity file readable, config stays 403", async () => {
  const outside = await fetch(
    `${baseUrl}/api/v1/projects/proj-1/files/content?${new URLSearchParams({ path: "/etc/passwd" })}`,
    { headers: authHeaders() },
  )
  assert.equal(outside.status, 400)
  const outsideBody = (await outside.json()) as { error?: string; message?: string }
  const message = outsideBody.error ?? outsideBody.message ?? ""
  assert.match(message, /inside the project root/)

  const identity = await fetch(
    `${baseUrl}/api/v1/projects/proj-1/files/content?${new URLSearchParams({ path: join(projectDir, ".llm-wiki", "project.json") })}`,
    { headers: authHeaders() },
  )
  assert.equal(identity.status, 200)

  const config = await fetch(
    `${baseUrl}/api/v1/projects/proj-1/files/content?${new URLSearchParams({ path: join(projectDir, ".llm-wiki", "config.json") })}`,
    { headers: authHeaders() },
  )
  assert.equal(config.status, 403)
})

// ── Write contract (mirror-tree regression) ──────────────────────────────────

test("POST /files: absolute write lands in place and creates no mirror tree", async () => {
  const absPath = join(projectDir, "wiki", "new-page.md")
  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/files`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ action: "write_file", path: absPath, contents: "# New\n" }),
  })
  assert.equal(res.status, 200)
  const body = (await res.json()) as { result: { path: string } }
  // Response echoes the project-relative form.
  assert.equal(body.result.path, "wiki/new-page.md")
  // The file exists at the real location…
  assert.equal(readFileSync(absPath, "utf8"), "# New\n")
  // …and no nested mirror tree was created under the project root. The old
  // bug rebased "/tmp/llm-wiki-path-xxx/wiki/new-page.md" to
  // "<root>/tmp/llm-wiki-path-xxx/wiki/new-page.md".
  assert.equal(existsSync(join(projectDir, "tmp")), false)
  const topLevels = readdirSync(projectDir).sort()
  assert.deepEqual(topLevels, [".llm-wiki", "raw", "wiki"].sort())

  // Relative write still works (regression guard).
  const relRes = await fetch(`${baseUrl}/api/v1/projects/proj-1/files`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ action: "write_file", path: "wiki/rel-page.md", contents: "# Rel\n" }),
  })
  assert.equal(relRes.status, 200)
  assert.equal(readFileSync(join(projectDir, "wiki", "rel-page.md"), "utf8"), "# Rel\n")
})

test("POST /files: absolute write outside the root is 400", async () => {
  const res = await fetch(`${baseUrl}/api/v1/projects/proj-1/files`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ action: "write_file", path: "/tmp/llm-wiki-evil/out.md", contents: "x" }),
  })
  assert.equal(res.status, 400)
  assert.equal(existsSync("/tmp/llm-wiki-evil/out.md"), false)
})

// ── list_directory contract (nested FileNode envelope) ───────────────────────

test("GET /files/metadata list_directory: nested nodes, dirs first, hidden filtered", async () => {
  const res = await fetch(
    `${baseUrl}/api/v1/projects/proj-1/files/metadata?${new URLSearchParams({
      op: "list_directory",
      path: join(projectDir, "wiki"),
    })}`,
    { headers: authHeaders() },
  )
  assert.equal(res.status, 200)
  const body = (await res.json()) as { nodes: Array<{ name: string; path: string; is_dir: boolean; children?: unknown[] }> }
  assert.ok(Array.isArray(body.nodes), "list_directory must return a nested `nodes` envelope")
  // Directories first, then alphabetical within each group; .hidden.md is
  // filtered out by default. (Earlier tests in this file may have added more
  // wiki pages, so assert ordering properties, not the exact roster.)
  const names = body.nodes.map((n) => n.name)
  assert.ok(!names.includes(".hidden.md"), "dot entries must be hidden by default")
  const subIdx = names.indexOf("sub")
  const alphaIdx = names.indexOf("alpha.md")
  const betaIdx = names.indexOf("beta.md")
  assert.ok(subIdx >= 0 && alphaIdx >= 0 && betaIdx >= 0)
  assert.ok(subIdx < alphaIdx && subIdx < betaIdx, "directories sort first")
  assert.ok(alphaIdx < betaIdx, "files sort alphabetically")
  const sub = body.nodes[subIdx]
  assert.equal(sub.is_dir, true)
  assert.ok(Array.isArray(sub.children) && sub.children!.length >= 1)
  assert.ok((sub.children as Array<{ name: string }>).some((c) => c.name === "gamma.md"))
  // Node paths are absolute with forward slashes, usable by readFile.
  const alpha = body.nodes[alphaIdx]
  assert.equal(alpha.is_dir, false)
  assert.equal(alpha.path, join(projectDir, "wiki", "alpha.md").replace(/\\/g, "/"))

  // includeHidden surfaces dot entries.
  const hiddenRes = await fetch(
    `${baseUrl}/api/v1/projects/proj-1/files/metadata?${new URLSearchParams({
      op: "list_directory",
      path: "wiki",
      includeHidden: "true",
    })}`,
    { headers: authHeaders() },
  )
  assert.equal(hiddenRes.status, 200)
  const hiddenBody = (await hiddenRes.json()) as { nodes: Array<{ name: string }> }
  assert.ok(hiddenBody.nodes.some((n) => n.name === ".hidden.md"))

  // maxDepth=1 → direct children only (lazy-load parity).
  const shallowRes = await fetch(
    `${baseUrl}/api/v1/projects/proj-1/files/metadata?${new URLSearchParams({
      op: "list_directory",
      path: "wiki",
      maxDepth: "1",
    })}`,
    { headers: authHeaders() },
  )
  const shallowBody = (await shallowRes.json()) as { nodes: Array<{ name: string; children?: unknown[] }> }
  assert.ok(shallowBody.nodes.every((n) => n.children === undefined))

  // Absolute path outside the root is rejected.
  const outsideRes = await fetch(
    `${baseUrl}/api/v1/projects/proj-1/files/metadata?${new URLSearchParams({
      op: "list_directory",
      path: "/etc",
    })}`,
    { headers: authHeaders() },
  )
  assert.equal(outsideRes.status, 400)
})

test("listDirectory unit: missing dir is 404, file-as-dir is 400", () => {
  assert.throws(() => listDirectory(projectDir, join(projectDir, "wiki", "nope"), false, 30), (e: any) => e?.status === 404)
  assert.throws(() => listDirectory(projectDir, join(projectDir, "wiki", "alpha.md"), false, 30), (e: any) => e?.status === 400)
  // Default depth walks deep trees (Rust default is 30, not 1).
  const nodes = listDirectory(projectDir, "wiki", false, 0)
  const sub = nodes.find((n) => n.name === "sub")
  assert.ok(sub?.children?.some((c) => c.name === "gamma.md"))
})

// ── Metadata ops accept absolute paths ───────────────────────────────────────

test("metadata ops exists/size/md5 accept absolute paths", async () => {
  const absAlpha = join(projectDir, "wiki", "alpha.md")
  const exists = await fetch(
    `${baseUrl}/api/v1/projects/proj-1/files/metadata?${new URLSearchParams({ op: "exists", path: absAlpha })}`,
    { headers: authHeaders() },
  )
  assert.equal(exists.status, 200)
  assert.equal(((await exists.json()) as { exists: boolean }).exists, true)

  const size = await fetch(
    `${baseUrl}/api/v1/projects/proj-1/files/metadata?${new URLSearchParams({ op: "size", path: absAlpha })}`,
    { headers: authHeaders() },
  )
  const sizeBody = (await size.json()) as { size: number }
  assert.equal(sizeBody.size, readFileSync(absAlpha).length)

  const md5 = await fetch(
    `${baseUrl}/api/v1/projects/proj-1/files/metadata?${new URLSearchParams({ op: "md5", path: absAlpha })}`,
    { headers: authHeaders() },
  )
  assert.equal(md5.status, 200)
})

// ── History keys are stable across absolute/relative callers ─────────────────

test("history: recording via absolute path is listable/restorable via relative", () => {
  const root = mkdtempSync(join(tmpdir(), "llm-wiki-hist-"))
  try {
    mkdirSync(join(root, "wiki"), { recursive: true })
    writeFileSync(join(root, "wiki", "page.md"), "v0")
    writeSettings(root, { enabled: true, maxVersionsPerFile: 5 })
    const absPath = join(root, "wiki", "page.md")
    const entry = recordFileVersion(root, absPath, "v1", "test", "unit")
    assert.ok(entry)
    // List via the relative form finds the entry recorded via the absolute form.
    const entries = listFileHistory(root, "wiki/page.md")
    assert.equal(entries.length, 1)
    assert.equal(entries[0].path, "wiki/page.md")
    // Restore targets the real file (no mirror tree).
    restoreFileHistory(root, absPath, entries[0].id)
    assert.equal(readFileSync(join(root, "wiki", "page.md"), "utf8"), "v1")
    // No mirror tree from the absolute restore path.
    assert.equal(existsSync(join(root, "tmp")), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ── p4 write contract (unit level) ───────────────────────────────────────────

test("p4.writeFile: absolute path writes in place, response is project-relative", () => {
  const root = mkdtempSync(join(tmpdir(), "llm-wiki-p4w-"))
  try {
    const result = writeFile(root, join(root, "wiki", "x.md"), "# x\n")
    assert.equal(result.path, "wiki/x.md")
    assert.equal(readFileSync(join(root, "wiki", "x.md"), "utf8"), "# x\n")
    assert.equal(existsSync(join(root, "tmp")), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
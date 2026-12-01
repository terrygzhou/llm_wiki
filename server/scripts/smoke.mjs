#!/usr/bin/env node
// Standalone smoke check for a running llm-wiki-server (EYWA-64).
//
// Usage:
//   node server/scripts/smoke.mjs [baseUrl] [token] [projectId]
//
// Defaults: baseUrl=http://127.0.0.1:19828, token=$LLM_WIKI_API_TOKEN,
// projectId=current. Exits 0 on success, 1 on any failure. Prints a
// per-check PASS/FAIL line.
//
// This is intentionally dependency-free (Node 20+ fetch) so it can run
// against any deployed instance without installing anything.

const baseUrl = (process.argv[2] ?? process.env.LLM_WIKI_BASE_URL ?? "http://127.0.0.1:19828").replace(/\/+$/, "")
const token = process.argv[3] ?? process.env.LLM_WIKI_API_TOKEN ?? ""
const projectId = process.argv[4] ?? process.env.LLM_WIKI_PROJECT_ID ?? "current"

const checks = []
let failures = 0

function check(name, ok, detail = "") {
  checks.push({ name, ok, detail })
  const mark = ok ? "PASS" : "FAIL"
  console.log(`${mark}  ${name}${detail ? ` — ${detail}` : ""}`)
  if (!ok) failures++
}

async function api(path, init = {}) {
  const headers = { ...(init.headers ?? {}) }
  if (token && !headers["x-llm-wiki-token"]) headers["x-llm-wiki-token"] = token
  const res = await fetch(`${baseUrl}${path}`, { ...init, headers })
  const text = await res.text()
  let body = null
  try { body = JSON.parse(text) } catch { body = text }
  return { status: res.status, body }
}

async function main() {
  // 1. Health (no auth required)
  const health = await api("/health")
  check("health endpoint 200", health.status === 200 && health.body?.ok === true, `status=${health.status}`)

  // 2. Projects
  const projects = await api("/api/v1/projects")
  check("projects lists registry", projects.status === 200 && projects.body?.ok === true && Array.isArray(projects.body?.projects), `status=${projects.status}`)

  // 3. Files
  const files = await api(`/api/v1/projects/${encodeURIComponent(projectId)}/files?root=wiki`)
  check("files lists wiki", files.status === 200 && files.body?.ok === true && Array.isArray(files.body?.files), `status=${files.status}`)

  // 4. RAG search
  const search = await api(`/api/v1/projects/${encodeURIComponent(projectId)}/search`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: "test", topK: 3 }),
  })
  check("RAG search responds", search.status === 200 && search.body?.ok === true && Array.isArray(search.body?.results), `status=${search.status}`)

  // 5. Knowledge graph
  const graph = await api(`/api/v1/projects/${encodeURIComponent(projectId)}/graph`)
  check("knowledge graph builds", graph.status === 200 && graph.body?.ok === true && Array.isArray(graph.body?.nodes), `status=${graph.status}`)

  // 6. Agent chat (offline path — no LLM configured)
  const chat = await api(`/api/v1/projects/${encodeURIComponent(projectId)}/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "What does the wiki contain?", sessionId: `smoke-${Date.now()}` }),
  })
  check(
    "agent chat returns a reply",
    chat.status === 200 && chat.body?.ok === true && typeof chat.body?.message?.content === "string" && chat.body.message.content.length > 0,
    `status=${chat.status}`,
  )

  // 7. Ingest/preprocess — only if a wiki file exists to preprocess
  const wikiFiles = (files.body?.files ?? []).filter((f) => typeof f?.path === "string" && f.path.endsWith(".md"))
  if (wikiFiles.length > 0) {
    const target = wikiFiles[0].path
    const pre = await api(`/api/v1/projects/${encodeURIComponent(projectId)}/preprocess`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: target }),
    })
    check("preprocess extracts text", pre.status === 200 && pre.body?.ok === true && typeof pre.body?.result?.text === "string", `status=${pre.status}`)
  } else {
    check("preprocess extracts text", true, "skipped (no wiki files)")
  }

  console.log(`\n${checks.length - failures}/${checks.length} smoke checks passed`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error("Smoke check failed to run:", e?.message ?? e)
  process.exit(1)
})

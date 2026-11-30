// Project registry (ADR-001 §Decision 3): per-project wiki root on disk.
import { readFileSync, existsSync, mkdirSync, writeFileSync, statSync } from "node:fs"
import { join, basename, resolve } from "node:path"
import { loadAppState } from "./config.js"

export interface ProjectEntry {
  id: string
  name: string
  path: string
  current: boolean
}

export interface WikiProject { id?: string; name: string; path: string }

function toForwardSlashes(p: string): string { return p.replace(/\\/g, "/") }

export function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "")
}

export function projectNameFromPath(path: string): string {
  return basename(normalizePath(path)) || "Project"
}

export function readProjectId(path: string): string | null {
  try {
    const raw = readFileSync(join(path, ".llm-wiki", "project.json"), "utf8")
    const parsed = JSON.parse(raw)
    return typeof parsed?.id === "string" && parsed.id ? parsed.id : null
  } catch {
    return null
  }
}

export function ensureProjectId(path: string): string {
  const existing = readProjectId(path)
  if (existing) return existing
  const id = crypto.randomUUID()
  const identity = { id, createdAt: Date.now() }
  try {
    mkdirSync(join(path, ".llm-wiki"), { recursive: true })
    writeFileSync(join(path, ".llm-wiki", "project.json"), JSON.stringify(identity, null, 2), "utf8")
  } catch {
    // best-effort — the caller still gets the id
  }
  return id
}

export function setCurrentProjectPath(appStatePath: string | null, path: string): void {
  if (!appStatePath) return
  try {
    const state = loadAppState(appStatePath) ?? {}
    state.currentProjectPath = normalizePath(path)
    const dir = join(appStatePath, "..")
    mkdirSync(dir, { recursive: true })
    writeFileSync(appStatePath, JSON.stringify(state, null, 2), "utf8")
  } catch {
    // best-effort
  }
}

export function currentProjectPath(appStatePath: string | null): string {
  const env = process.env.LLM_WIKI_CURRENT_PROJECT?.trim()
  if (env) return normalizePath(env)
  const state = loadAppState(appStatePath)
  const fromState = state?.currentProjectPath
  if (typeof fromState === "string" && fromState.trim()) return normalizePath(fromState.trim())
  return ""
}

export function loadProjects(appStatePath: string | null): ProjectEntry[] {
  const current = currentProjectPath(appStatePath)
  const byPath = new Map<string, ProjectEntry>()
  const state = loadAppState(appStatePath)

  const registry = state?.projectRegistry
  if (registry && typeof registry === "object" && !Array.isArray(registry)) {
    for (const [id, value] of Object.entries(registry as Record<string, unknown>)) {
      const v = value as Record<string, unknown>
      const path = typeof v?.path === "string" ? v.path : ""
      if (!path) continue
      const normalized = normalizePath(path)
      const name = typeof v?.name === "string" && v.name ? v.name : projectNameFromPath(normalized)
      byPath.set(normalized, {
        id,
        name,
        path: normalized,
        current: normalized === current,
      })
    }
  }

  const recents = state?.recentProjects
  if (Array.isArray(recents)) {
    for (const value of recents) {
      const v = value as Record<string, unknown>
      const path = typeof v?.path === "string" ? v.path : ""
      if (!path) continue
      const normalized = normalizePath(path)
      if (byPath.has(normalized)) continue
      const name = typeof v?.name === "string" && v.name ? v.name : projectNameFromPath(normalized)
      byPath.set(normalized, {
        id: readProjectId(normalized) ?? normalized,
        name,
        path: normalized,
        current: normalized === current,
      })
    }
  }

  if (current && !byPath.has(current)) {
    byPath.set(current, {
      id: readProjectId(current) ?? current,
      name: projectNameFromPath(current),
      path: current,
      current: true,
    })
  }

  return [...byPath.values()]
}

export function resolveProject(appStatePath: string | null, projectId: string): ProjectEntry | null {
  const decoded = decodeURIComponent(projectId)
  const wantsCurrent = decoded.toLowerCase() === "current"
  const projects = loadProjects(appStatePath)
  return (
    projects.find(
      (p) =>
        p.id === decoded ||
        normalizePath(p.path) === normalizePath(decoded) ||
        (wantsCurrent && p.current),
    ) ?? null
  )
}

export function projectExists(path: string): boolean {
  return existsSync(path)
}

export function registerProject(appStatePath: string | null, project: WikiProject): void {
  if (!appStatePath || !project.id) return
  try {
    const state = loadAppState(appStatePath) ?? {}
    const registry = (state.projectRegistry && typeof state.projectRegistry === "object" && !Array.isArray(state.projectRegistry))
      ? { ...(state.projectRegistry as Record<string, unknown>) } as Record<string, unknown>
      : {}
    registry[project.id] = {
      id: project.id,
      path: normalizePath(project.path),
      name: project.name,
      lastOpened: Date.now(),
    }
    state.projectRegistry = registry
    const dir = join(appStatePath, "..")
    mkdirSync(dir, { recursive: true })
    writeFileSync(appStatePath, JSON.stringify(state, null, 2), "utf8")
  } catch {
    // best-effort — registry is a convenience, not a hard dependency
  }
}

export function validateWikiProjectRoot(root: string): void {
  if (!existsSync(root)) throw { status: 404, message: `Path does not exist: '${root}'` }
  if (!statSync(root).isDirectory()) throw { status: 400, message: `Path is not a directory: '${root}'` }
  if (!existsSync(join(root, "schema.md"))) throw { status: 400, message: `Not a valid wiki project (missing schema.md): '${root}'` }
  if (!existsSync(join(root, "wiki")) || !statSync(join(root, "wiki")).isDirectory()) {
    throw { status: 400, message: `Not a valid wiki project (missing wiki/ directory): '${root}'` }
  }
}

export function createProject(name: string, path: string): WikiProject {
  const root = join(path, name)
  if (existsSync(root)) throw { status: 409, message: `Directory already exists: '${root}'` }

  const dirs = [
    "raw/sources", "raw/assets",
    "wiki/entities", "wiki/concepts", "wiki/sources", "wiki/queries", "wiki/comparisons", "wiki/synthesis",
  ]
  for (const dir of dirs) mkdirSync(join(root, dir), { recursive: true })

  const today = new Date().toISOString().slice(0, 10)

  const schemaContent = `# Wiki Schema

## Page Types

| Type | Directory | Purpose |
|------|-----------|---------|
| entity | wiki/entities/ | Named things (models, companies, people, datasets) |
| concept | wiki/concepts/ | Ideas, techniques, phenomena |
| source | wiki/sources/ | Papers, articles, talks, blog posts |
| query | wiki/queries/ | Open questions under investigation |
| comparison | wiki/comparisons/ | Side-by-side analysis of related entities |
| synthesis | wiki/synthesis/ | Cross-cutting summaries and conclusions |

## Naming Conventions

- Files: \`kebab-case.md\`
- Entities: match official name where possible (e.g., \`gpt-4.md\`, \`openai.md\`)
- Concepts: descriptive noun phrases (e.g., \`chain-of-thought.md\`)
- Sources: \`author-year-slug.md\` (e.g., \`wei-2022-chain-of-thought.md\`)
- Queries: question as slug (e.g., \`does-scale-improve-reasoning.md\`)

## Frontmatter

All pages must include YAML frontmatter:

\`\`\`yaml
---
type: entity | concept | source | query | comparison | synthesis | overview
title: Human-readable title
tags: []
related: []
created: YYYY-MM-DD
updated: YYYY-MM-DD
---
\`\`\`

## Linking Rules

- Use \`[[page-slug]]\` syntax to link between wiki pages
- Every entity and concept should appear in \`wiki/index.md\`
- Queries link to the sources and concepts they draw on
- Synthesis pages cite all contributing sources via \`related:\`

## Contradiction Handling

When sources contradict each other:
1. Note the contradiction in the relevant concept or entity page
2. Create or update a query page to track the open question
3. Link both sources from the query page
4. Resolve in a synthesis page once sufficient evidence exists
`
  writeFileSync(join(root, "schema.md"), schemaContent, "utf8")

  const purposeContent = `# Project Purpose

## Goal

<!-- What are you trying to understand or build? -->

## Key Questions

<!-- List the primary questions driving this research -->

1.
2.
3.

## Scope

<!-- What is in scope? What is explicitly out of scope? -->

**In scope:**
-

**Out of scope:**
-

## Thesis

<!-- Your current working hypothesis or conclusion (update as research progresses) -->

> TBD
`
  writeFileSync(join(root, "purpose.md"), purposeContent, "utf8")

  const indexContent = `# Wiki Index

## Entities

## Concepts

## Sources

## Queries

## Comparisons

## Synthesis
`
  writeFileSync(join(root, "wiki", "index.md"), indexContent, "utf8")

  const logContent = `# Research Log

## ${today}

- Project created
`
  writeFileSync(join(root, "wiki", "log.md"), logContent, "utf8")

  const overviewContent = `---
type: overview
title: Project Overview
tags: []
related: []
---

# Overview

<!-- Provide a high-level summary of what this wiki covers and its current state. Update regularly as understanding deepens. -->
`
  writeFileSync(join(root, "wiki", "overview.md"), overviewContent, "utf8")

  mkdirSync(join(root, ".obsidian"), { recursive: true })
  writeFileSync(join(root, ".obsidian", "app.json"), `{
  "attachmentFolderPath": "raw/assets",
  "userIgnoreFilters": [
    ".cache",
    ".llm-wiki",
    ".superpowers"
  ],
  "useMarkdownLinks": false,
  "newLinkFormat": "shortest",
  "showUnsupportedFiles": false
}`, "utf8")
  writeFileSync(join(root, ".obsidian", "appearance.json"), `{
  "baseFontSize": 16,
  "theme": "obsidian"
}`, "utf8")
  writeFileSync(join(root, ".obsidian", "core-plugins.json"), `{
  "file-explorer": true,
  "global-search": true,
  "graph": true,
  "backlink": true,
  "tag-pane": true,
  "page-preview": true,
  "outgoing-link": true,
  "starred": true
}`, "utf8")

  const id = ensureProjectId(root)
  return { id, name, path: toForwardSlashes(root) }
}

export function openProject(path: string): WikiProject {
  const root = resolve(path)
  validateWikiProjectRoot(root)
  const name = basename(root)
  const id = ensureProjectId(root)
  return { id, name, path: toForwardSlashes(root) }
}

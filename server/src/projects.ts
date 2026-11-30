// Project registry (ADR-001 §Decision 3): per-project wiki root on disk.
import { readFileSync, existsSync } from "node:fs"
import { join, basename } from "node:path"
import { loadAppState } from "./config.js"

export interface ProjectEntry {
  id: string
  name: string
  path: string
  current: boolean
}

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

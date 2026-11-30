// Agent skills listing (G11, ADR-002 §1 / ADR-003 §2.7).
//
// Scans the project-local skills directory and the user-level skills
// directory for SKILL.md files and returns the available-skill list.
// Mirrors the Rust agent/skills.rs discovery rules (project-local wins):
//   - any .md file in the skills root or nested directories is a candidate
//   - a SKILL.md file's id is its parent directory name
//   - a plain .md file's id is its file stem
//   - hidden dirs / node_modules / non-portable names are skipped
//   - symlinks are skipped
import { readFileSync, readdirSync, existsSync, statSync, lstatSync } from "node:fs"
import { join, basename, relative } from "node:path"
import { homedir } from "node:os"

export interface AgentSkill {
  id: string
  name: string
  description: string
  source: string
  location: string
}

const MAX_SKILL_FILE_BYTES = 64_000
const MAX_SKILL_SCAN_DEPTH = 8

function isPortableSkillName(value: string): boolean {
  if (!value || value.length > 128) return false
  if (value.includes("/") || value.includes("\\") || value.includes("..")) return false
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)
}

function normalizeSkillName(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) return null
  if (!isPortableSkillName(trimmed)) return null
  return trimmed
}

function skillRoots(projectPath: string): Array<{ path: string; source: string }> {
  const roots: Array<{ path: string; source: string }> = []
  const projectSkills = join(projectPath, ".llm-wiki", "skills")
  if (existsSync(projectSkills)) roots.push({ path: projectSkills, source: "project" })
  const userSkills = join(homedir(), ".llm-wiki", "skills")
  if (existsSync(userSkills)) roots.push({ path: userSkills, source: "user" })
  return roots
}

function parseFrontmatter(raw: string): { name?: string; description?: string } {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  if (!normalized.startsWith("---\n")) return {}
  const end = normalized.indexOf("\n---", 4)
  if (end === -1) return {}
  const frontmatterRaw = normalized.slice(4, end).trim()
  const out: { name?: string; description?: string } = {}
  for (const line of frontmatterRaw.split("\n")) {
    const idx = line.indexOf(":")
    if (idx === -1) continue
    const key = line.slice(0, idx).trim().toLowerCase()
    const value = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "")
    if (key === "name") out.name = value
    if (key === "description") out.description = value
  }
  return out
}

function splitFrontmatter(raw: string): { frontmatter: { name?: string; description?: string }; body: string } {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  if (!normalized.startsWith("---\n")) return { frontmatter: {}, body: normalized }
  const end = normalized.indexOf("\n---", 4)
  if (end === -1) return { frontmatter: {}, body: normalized }
  const frontmatterRaw = normalized.slice(4, end).trim()
  const body = normalized.slice(end + 4).trim()
  const frontmatter: { name?: string; description?: string } = {}
  for (const line of frontmatterRaw.split("\n")) {
    const idx = line.indexOf(":")
    if (idx === -1) continue
    const key = line.slice(0, idx).trim().toLowerCase()
    const value = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "")
    if (key === "name") frontmatter.name = value
    if (key === "description") frontmatter.description = value
  }
  return { frontmatter, body }
}

function isHiddenOrUnsafeDir(path: string): boolean {
  const name = basename(path)
  return name.startsWith(".") || name === "node_modules" || normalizeSkillName(name) === null
}

function discoverCandidates(root: string): Array<{ id: string; path: string }> {
  const out: Array<{ id: string; path: string }> = []
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_SKILL_SCAN_DEPTH) return
    let meta
    try {
      meta = lstatSync(dir)
    } catch {
      return
    }
    if (meta.isSymbolicLink() || !meta.isDirectory()) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const path = join(dir, entry.name)
      let entryMeta
      try {
        entryMeta = lstatSync(path)
      } catch {
        continue
      }
      if (entryMeta.isSymbolicLink()) continue
      if (entryMeta.isFile()) {
        const fileName = entry.name
        if (fileName.toLowerCase() === "skill.md") {
          const parentName = basename(dir)
          const id = normalizeSkillName(parentName)
          if (id) out.push({ id, path })
          continue
        }
        if (fileName.toLowerCase().endsWith(".md")) {
          const stem = fileName.replace(/\.md$/i, "")
          const id = normalizeSkillName(stem)
          if (id) out.push({ id, path })
        }
        continue
      }
      if (entryMeta.isDirectory()) {
        if (isHiddenOrUnsafeDir(path)) continue
        walk(path, depth + 1)
      }
    }
  }
  walk(root, 0)
  return out
}

function loadSkill(path: string, fallbackName: string): AgentSkill | null {
  let meta
  try {
    meta = lstatSync(path)
  } catch {
    return null
  }
  if (meta.isSymbolicLink() || !meta.isFile() || meta.size > MAX_SKILL_FILE_BYTES) return null
  let raw: string
  try {
    raw = readFileSync(path, "utf8")
  } catch {
    return null
  }
  const { frontmatter, body } = splitFrontmatter(raw)
  const name = frontmatter.name ?? fallbackName
  const description = frontmatter.description ?? ""
  if (!description.trim()) return null
  if (!body.trim()) return null
  return {
    id: normalizeSkillName(fallbackName) ?? fallbackName,
    name,
    description,
    source: "project",
    location: path.replace(/\\/g, "/"),
  }
}

export function listAvailableSkills(projectPath: string): AgentSkill[] {
  const skills = new Map<string, AgentSkill>()
  for (const root of skillRoots(projectPath)) {
    for (const candidate of discoverCandidates(root.path)) {
      if (skills.has(candidate.id)) continue
      const skill = loadSkill(candidate.path, candidate.id)
      if (!skill) continue
      skill.source = root.source
      skills.set(candidate.id, skill)
    }
  }
  return [...skills.values()].sort((a, b) => a.id.localeCompare(b.id))
}

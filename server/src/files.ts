// File listing / content / metadata (ADR-003 §2.2).
import { readdirSync, statSync, readFileSync, symlinkSync, lstatSync } from "node:fs"
import { join, relative, basename, extname } from "node:path"
import { resolveProjectPath } from "./paths.js"

export const MAX_FILE_CONTENT_BYTES = 2 * 1024 * 1024
export const DEFAULT_MAX_FILES = 2000
export const HARD_MAX_FILES = 10000

export interface FileNode {
  name: string
  path: string
  isDir: boolean
  size?: number
  children?: FileNode[]
}

export function normalizeRel(rel: string): string {
  return rel.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "")
}

/**
 * Resolve a client-supplied path against the project root (EYWA-103 path
 * contract): project-relative paths pass through; absolute paths are accepted
 * only when they resolve inside the root and are rebased; everything else
 * throws a 400 error. See server/src/paths.ts.
 */
export function safeJoin(projectPath: string, rel: string): string {
  return resolveProjectPath(projectPath, rel).abs
}

export function isPublicProjectRel(rel: string): boolean {
  const normalized = normalizeRel(rel)
  if (normalized.split("/").some((part) => !part || part.startsWith("."))) return false
  const lower = normalized.toLowerCase()
  return lower === "purpose.md" || lower === "schema.md" || lower.startsWith("wiki/") || lower.startsWith("raw/sources/")
}

export function isTextContentRel(rel: string): boolean {
  const ext = extname(normalizeRel(rel)).toLowerCase().replace(/^\./, "")
  return ["md", "mdx", "txt", "csv", "json", "yaml", "yml", "xml", "html", "htm", "log"].includes(ext)
}

function relativeToProject(projectPath: string, path: string): string {
  return relative(projectPath, path).replace(/\\/g, "/")
}

function pushFileNode(
  projectPath: string,
  path: string,
  recursive: boolean,
  maxFiles: number,
  count: { value: number },
  out: FileNode[],
): void {
  const name = basename(path)
  if (name.startsWith(".")) return
  let meta
  try {
    meta = lstatSync(path)
  } catch {
    return
  }
  if (meta.isSymbolicLink()) return
  count.value++
  if (count.value > maxFiles) throw new Error(`File listing exceeds maxFiles limit (${maxFiles})`)
  const isDir = meta.isDirectory()
  const children = recursive && isDir ? listTree(projectPath, path, true, maxFiles, count) : undefined
  out.push({
    name,
    path: relativeToProject(projectPath, path),
    isDir,
    size: isDir ? undefined : meta.size,
    children,
  })
}

function listTree(projectPath: string, path: string, recursive: boolean, maxFiles: number, count: { value: number }): FileNode[] {
  const out: FileNode[] = []
  const entries = readdirSync(path, { withFileTypes: true })
  for (const entry of entries) {
    pushFileNode(projectPath, join(path, entry.name), recursive, maxFiles, count, out)
  }
  out.sort((a, b) => (b.isDir === a.isDir ? a.name.localeCompare(b.name) : b.isDir ? 1 : -1))
  return out
}

export function listFiles(projectPath: string, root: string, recursive: boolean, maxFiles: number): FileNode[] {
  const rel = root === "wiki" ? "wiki" : root === "sources" || root === "raw" || root === "raw/sources" ? "raw/sources" : root === "all" || root === "" ? "" : null
  if (rel === null) throw new Error("root must be wiki, sources, or all")
  if (rel === "") {
    const count = { value: 0 }
    const roots: FileNode[] = []
    for (const r of ["purpose.md", "schema.md", "wiki", "raw/sources"]) {
      const path = join(projectPath, r)
      try {
        if (!statSync(path)) continue
      } catch {
        continue
      }
      pushFileNode(projectPath, path, recursive, maxFiles, count, roots)
    }
    return roots
  }
  const dir = safeJoin(projectPath, rel)
  const count = { value: 0 }
  return listTree(projectPath, dir, recursive, maxFiles, count)
}

/**
 * `.llm-wiki/project.json` is the project identity file (stable UUID + name).
 * The web client reads it on every project open (ensureProjectId) to keep the
 * project id stable; without read access the client would mint a fresh UUID
 * and overwrite the server-registered identity on every open. The file holds
 * no secrets (id/name/createdAt only) and the projects API already exposes
 * the same fields, so it is the one dot-path exception to the public filter.
 * Everything else under `.llm-wiki/` (config.json with API keys, app-state,
 * history stores) stays non-public.
 */
const PROJECT_IDENTITY_REL = ".llm-wiki/project.json"

export function readFileContent(projectPath: string, input: string): { path: string; content: string } {
  // Resolve first (EYWA-103): absolute paths inside the root are rebased to
  // their project-relative form, then the public/text gates apply to the
  // relative path so both "/proj/wiki/page.md" and "wiki/page.md" behave
  // identically.
  const { abs, rel } = resolveProjectPath(projectPath, input)
  const isIdentityFile = rel === PROJECT_IDENTITY_REL
  if (!isIdentityFile && !isPublicProjectRel(rel)) throw { status: 403, message: "Path is not exposed by the local API" }
  if (!isTextContentRel(rel)) throw { status: 415, message: "Only text-like project files can be read via this endpoint" }
  let meta
  try {
    meta = statSync(abs)
  } catch {
    throw { status: 404, message: "File not found" }
  }
  if (meta.size > MAX_FILE_CONTENT_BYTES) throw { status: 413, message: "File is too large to return via API" }
  let content: string
  try {
    content = readFileSync(abs, "utf8")
  } catch {
    throw { status: 415, message: "File is not valid UTF-8 text" }
  }
  return { path: rel, content }
}

// File listing / content / metadata (ADR-003 §2.2).
import { readdirSync, statSync, readFileSync, symlinkSync, realpathSync, lstatSync, openSync, readSync, closeSync } from "node:fs"
import { createHash } from "node:crypto"
import { join, relative, resolve, basename, extname } from "node:path"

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
  return rel.replace(/\\/g, "/").replace(/^\/+/, "")
}

export function safeJoin(projectPath: string, rel: string): string {
  const root = resolve(projectPath)
  const relPath = normalizeRel(rel)
  if (/^[a-zA-Z]:[\\/]/.test(relPath)) {
    throw new Error("Absolute paths are not allowed")
  }
  if (!relPath) return root
  const parts = relPath.split("/")
  for (const part of parts) {
    if (part === ".." || part === ".") throw new Error("Path traversal is not allowed")
  }
  const joined = resolve(root, relPath)
  const rootReal = realpathSync(root)
  try {
    const joinedReal = realpathSync(joined)
    if (!joinedReal.startsWith(rootReal)) {
      throw new Error("Resolved path escapes the project directory")
    }
    return joinedReal
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      // File doesn't exist yet — check parent containment.
      const parent = resolve(joined, "..")
      try {
        const parentReal = realpathSync(parent)
        if (!parentReal.startsWith(rootReal)) {
          throw new Error("Resolved parent escapes the project directory")
        }
      } catch (e2: unknown) {
        if ((e2 as NodeJS.ErrnoException).code === "ENOENT") return joined
        throw e2
      }
      return joined
    }
    throw e
  }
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

export function readFileContent(projectPath: string, rel: string): { path: string; content: string } {
  if (!isPublicProjectRel(rel)) throw { status: 403, message: "Path is not exposed by the local API" }
  if (!isTextContentRel(rel)) throw { status: 415, message: "Only text-like project files can be read via this endpoint" }
  const path = safeJoin(projectPath, rel)
  let meta
  try {
    meta = statSync(path)
  } catch {
    throw { status: 404, message: "File not found" }
  }
  if (meta.size > MAX_FILE_CONTENT_BYTES) throw { status: 413, message: "File is too large to return via API" }
  let content: string
  try {
    content = readFileSync(path, "utf8")
  } catch {
    throw { status: 415, message: "File is not valid UTF-8 text" }
  }
  return { path: normalizeRel(rel), content }
}

// ── Metadata (ADR-003 §2.2 `/files/metadata`, op=…) ─────────────────────────

/** Cap for the base64 op — matches the client's inline PDF limit (128 MiB). */
export const MAX_FILE_BASE64_BYTES = 128 * 1024 * 1024

function isAbsolutePath(path: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith("/") || path.startsWith("\\")
}

/**
 * Resolve a client-supplied path (absolute or project-relative) to an
 * absolute filesystem path, enforcing containment inside the project root.
 * Throws `{ status: 400 | 404, message }` on escape / missing file.
 */
export function resolveFilePath(projectPath: string, path: string): string {
  if (!path || !path.trim()) throw { status: 400, message: "Missing path" }
  const root = resolve(projectPath)
  const rootReal = realpathSync(root)
  const abs = isAbsolutePath(path) ? resolve(path) : resolve(root, normalizeRel(path))
  let resolved: string
  try {
    resolved = realpathSync(abs)
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      // File doesn't exist yet — check parent containment instead.
      const parent = resolve(abs, "..")
      let parentReal: string
      try {
        parentReal = realpathSync(parent)
      } catch (e2: unknown) {
        if ((e2 as NodeJS.ErrnoException).code === "ENOENT") return abs
        throw e2
      }
      if (!parentReal.startsWith(rootReal)) {
        throw { status: 400, message: "path must stay inside the project root" }
      }
      return abs
    }
    throw e
  }
  if (!resolved.startsWith(rootReal)) {
    throw { status: 400, message: "path must stay inside the project root" }
  }
  return resolved
}

function mimeTypeFor(path: string): string {
  const ext = extname(path).toLowerCase().replace(/^\./, "")
  switch (ext) {
    case "png": return "image/png"
    case "jpg": case "jpeg": return "image/jpeg"
    case "gif": return "image/gif"
    case "webp": return "image/webp"
    case "bmp": return "image/bmp"
    case "tiff": case "tif": return "image/tiff"
    case "svg": return "image/svg+xml"
    case "pdf": return "application/pdf"
    default: return "application/octet-stream"
  }
}

function md5OfFile(path: string): string {
  // Matches the Rust `get_file_md5` implementation (md5 hex of file bytes).
  const hash = createHash("md5")
  const fd = openSync(path, "r")
  try {
    const buffer = Buffer.alloc(64 * 1024)
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null)
      if (read === 0) break
      hash.update(buffer.subarray(0, read))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest("hex")
}

export interface FileMetadataResult {
  [key: string]: unknown
}

/**
 * Batch metadata op (ADR-003 §2.2): exists / size / mtime / md5 / base64.
 * `exists` never throws for a missing file — it reports `{ exists: false }`.
 */
export function fileMetadata(projectPath: string, path: string, op: string): FileMetadataResult {
  const abs = resolveFilePath(projectPath, path)
  let meta
  try {
    meta = statSync(abs)
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      if (op === "exists") return { exists: false }
      throw { status: 404, message: "File not found" }
    }
    throw e
  }
  switch (op) {
    case "exists":
      return { exists: true }
    case "size":
      return { size: meta.size }
    case "mtime":
      return { mtime: Math.floor(meta.mtimeMs) }
    case "md5":
      return { md5: md5OfFile(abs) }
    case "base64": {
      if (meta.size > MAX_FILE_BASE64_BYTES) {
        throw { status: 413, message: "File is too large to return via API" }
      }
      const bytes = readFileSync(abs)
      return { base64: bytes.toString("base64"), mimeType: mimeTypeFor(abs) }
    }
    default:
      throw { status: 400, message: `Unknown metadata op: ${op}` }
  }
}

// FS operations (ADR-003 §2.2) — project-scoped, absolute-path-safe.
//
// Mirrors the Tauri `commands::fs` semantics: paths may be absolute (inside
// the project) or project-relative; returned paths are absolute with forward
// slashes. All writes are atomic where the Rust side is atomic.
import {
  readFileSync, writeFileSync, mkdirSync, existsSync, statSync, readdirSync,
  renameSync, unlinkSync, copyFileSync, cpSync, rmSync, realpathSync, chmodSync,
} from "node:fs"
import { join, dirname, basename, extname, resolve, relative, isAbsolute } from "node:path"
import { createHash } from "node:crypto"

export const MAX_WRITE_BYTES = 2 * 1024 * 1024
export const MAX_BASE64_BYTES = 8 * 1024 * 1024

export interface FileNode {
  name: string
  path: string
  isDir: boolean
  children?: FileNode[]
}

function isAbsolutePath(p: string): boolean {
  return isAbsolute(p) || /^[a-zA-Z]:[\\/]/.test(p)
}

/**
 * Resolve a client-supplied path (absolute or project-relative) to an
 * absolute path inside the project. Throws { status, message } on escape.
 */
export function resolveProjectPath(projectPath: string, path: string): string {
  if (!path || typeof path !== "string") throw { status: 400, message: "path is required" }
  const root = resolve(projectPath)
  const abs = isAbsolutePath(path) ? resolve(path) : resolve(root, path)
  let rootReal = root
  try { rootReal = realpathSync(root) } catch { /* root may not exist yet */ }
  let resolved = abs
  try { resolved = realpathSync(abs) } catch { /* not yet existing — fall through to containment check */ }
  const rootForCheck = rootReal
  if (!resolved.startsWith(rootForCheck)) {
    // For not-yet-existing paths, check the parent instead.
    const parent = dirname(abs)
    let parentReal = parent
    try { parentReal = realpathSync(parent) } catch { /* parent may not exist */ }
    if (!parentReal.startsWith(rootForCheck)) {
      throw { status: 400, message: "Path escapes the project directory" }
    }
  }
  return abs
}

function toForwardSlashes(p: string): string {
  return p.replace(/\\/g, "/")
}

function entryVisible(name: string, includeHidden: boolean): boolean {
  if (includeHidden) return true
  return !name.startsWith(".")
}

function buildTree(dir: string, depth: number, maxDepth: number, includeHidden: boolean): FileNode[] {
  if (depth >= maxDepth) return []
  const entries = readdirSync(dir, { withFileTypes: true })
  const visible = entries.filter((e) => entryVisible(e.name, includeHidden))
  visible.sort((a, b) => {
    const aDir = a.isDirectory()
    const bDir = b.isDirectory()
    if (aDir && !bDir) return -1
    if (!aDir && bDir) return 1
    return a.name.localeCompare(b.name)
  })
  const nodes: FileNode[] = []
  for (const entry of visible) {
    const entryPath = join(dir, entry.name)
    const isDir = entry.isDirectory()
    const children = isDir ? buildTree(entryPath, depth + 1, maxDepth, includeHidden) : undefined
    nodes.push({
      name: entry.name,
      path: toForwardSlashes(entryPath),
      isDir,
      children: children && children.length > 0 ? children : undefined,
    })
  }
  return nodes
}

export function listDirectoryTree(projectPath: string, path: string, includeHidden: boolean, maxDepth: number): FileNode[] {
  const abs = resolveProjectPath(projectPath, path)
  let meta
  try { meta = statSync(abs) } catch { throw { status: 404, message: `Path does not exist: ${path}` } }
  if (!meta.isDirectory()) throw { status: 400, message: `Path is not a directory: ${path}` }
  const depth = Math.min(Math.max(maxDepth || 30, 1), 30)
  return buildTree(abs, 0, depth, includeHidden)
}

export function writeFile(projectPath: string, path: string, contents: string): void {
  const abs = resolveProjectPath(projectPath, path)
  if (Buffer.byteLength(contents, "utf8") > MAX_WRITE_BYTES) throw { status: 400, message: "Content is too large" }
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, contents, "utf8")
}

export function writeFileBase64(projectPath: string, path: string, base64: string): void {
  const abs = resolveProjectPath(projectPath, path)
  let bytes: Buffer
  try { bytes = Buffer.from(base64, "base64") } catch { throw { status: 400, message: "Invalid base64" } }
  if (bytes.length > MAX_BASE64_BYTES) throw { status: 400, message: "Content is too large" }
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, bytes)
}

export function writeFileAtomic(projectPath: string, path: string, contents: string): void {
  const abs = resolveProjectPath(projectPath, path)
  if (Buffer.byteLength(contents, "utf8") > MAX_WRITE_BYTES) throw { status: 400, message: "Content is too large" }
  mkdirSync(dirname(abs), { recursive: true })
  const fileName = basename(abs)
  const tmp = join(dirname(abs), `.${fileName}.${process.pid}.${Date.now()}.tmp`)
  writeFileSync(tmp, contents, "utf8")
  try {
    renameSync(tmp, abs)
  } catch (e) {
    try { unlinkSync(tmp) } catch { /* best effort */ }
    throw e
  }
}

export function applyTextSelectionEdit(projectPath: string, filePath: string, prefix: string, selectedText: string, suffix: string, replacement: string): string {
  const abs = resolveProjectPath(projectPath, filePath)
  if (!existsSync(abs)) throw { status: 404, message: "Selection edit target does not exist" }
  const current = readFileSync(abs, "utf8")
  const expected = `${prefix}${selectedText}${suffix}`
  if (current !== expected) {
    throw { status: 409, message: "The file changed after the selection was captured. Re-select the text before applying the Agent suggestion." }
  }
  const updated = `${prefix}${replacement}${suffix}`
  writeFileSync(abs, updated, "utf8")
  return updated
}

function safeMissingPageStem(title: string): string {
  let stem = title.replace(/[<>:"/\\|?*]/g, "-").replace(/\s+/g, " ").trim()
  while (stem.includes("--")) stem = stem.replace("--", "-")
  stem = stem.trim().replace(/^[.\-\s]+|[.\-\s]+$/g, "")
  if (!stem) stem = "untitled"
  const device = stem.split(".")[0]?.toUpperCase() ?? ""
  if (["CON", "PRN", "AUX", "NUL"].includes(device) || (device.length === 4 && (device.startsWith("COM") || device.startsWith("LPT")) && device[3] !== "0" && /[1-9]/.test(device[3]))) {
    stem = `page-${stem}`
  }
  return stem.slice(0, 120)
}

export function createMissingWikiPage(projectPath: string, title: string, content?: string): string {
  const trimmed = (title ?? "").trim()
  if (!trimmed || trimmed.length > 200) throw { status: 400, message: "Missing-link page title must contain 1 to 200 characters" }
  if (content && Buffer.byteLength(content, "utf8") > MAX_WRITE_BYTES) throw { status: 400, message: "Missing-link page content exceeds the 2 MB limit" }
  const wikiRoot = join(projectPath, "wiki")
  if (!existsSync(wikiRoot)) throw { status: 404, message: "Wiki directory not found" }
  const directory = join(wikiRoot, "concepts")
  mkdirSync(directory, { recursive: true })
  const base = safeMissingPageStem(trimmed)
  let target = join(directory, `${base}.md`)
  for (let suffix = 2; suffix <= 9999; suffix++) {
    if (!existsSync(target)) break
    target = join(directory, `${base}-${suffix}.md`)
  }
  if (existsSync(target)) throw { status: 409, message: "Could not allocate a unique wiki page filename" }
  const today = new Date().toISOString().slice(0, 10)
  const escapedTitle = trimmed.replace(/"/g, '\\"')
  const defaultContent = `---\ntype: concept\ntitle: "${escapedTitle}"\ncreated: ${today}\nupdated: ${today}\ntags: []\nrelated: []\n---\n\n# ${trimmed}\n`
  const body = content && content.trim() ? content : defaultContent
  writeFileSync(target, body, "utf8")
  return toForwardSlashes(relative(projectPath, target))
}

export function copyFile(projectPath: string, source: string, destination: string): void {
  const src = resolveProjectPath(projectPath, source)
  const dest = resolveProjectPath(projectPath, destination)
  mkdirSync(dirname(dest), { recursive: true })
  copyFileSync(src, dest)
}

export function copyDirectory(projectPath: string, source: string, destination: string): string[] {
  const src = resolveProjectPath(projectPath, source)
  const dest = resolveProjectPath(projectPath, destination)
  let meta
  try { meta = statSync(src) } catch { throw { status: 404, message: `Source not found: ${source}` } }
  if (!meta.isDirectory()) throw { status: 400, message: `Source is not a directory: ${source}` }
  const copied: string[] = []
  const copyRecursive = (s: string, d: string): void => {
    mkdirSync(d, { recursive: true })
    const entries = readdirSync(s, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue
      const sPath = join(s, entry.name)
      const dPath = join(d, entry.name)
      if (entry.isDirectory()) {
        copyRecursive(sPath, dPath)
      } else {
        copyFileSync(sPath, dPath)
        copied.push(toForwardSlashes(dPath))
      }
    }
  }
  copyRecursive(src, dest)
  return copied
}

export function deleteFile(projectPath: string, path: string): void {
  const abs = resolveProjectPath(projectPath, path)
  if (!existsSync(abs)) throw { status: 404, message: `Path does not exist: ${path}` }
  const meta = statSync(abs)
  if (meta.isDirectory()) rmSync(abs, { recursive: true, force: true })
  else unlinkSync(abs)
}

export function createDirectory(projectPath: string, path: string): void {
  const abs = resolveProjectPath(projectPath, path)
  mkdirSync(abs, { recursive: true })
}

export const MIME_BY_EXT: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", bmp: "image/bmp", tiff: "image/tiff", tif: "image/tiff",
  svg: "image/svg+xml", pdf: "application/pdf",
}

export function readFileAsBase64(projectPath: string, path: string): { base64: string; mimeType: string } {
  const abs = resolveProjectPath(projectPath, path)
  const bytes = readFileSync(abs)
  const ext = extname(abs).toLowerCase().replace(/^\./, "")
  const mimeType = MIME_BY_EXT[ext] ?? "application/octet-stream"
  return { base64: bytes.toString("base64"), mimeType }
}

export function fileExists(projectPath: string, path: string): boolean {
  const abs = resolveProjectPath(projectPath, path)
  return existsSync(abs)
}

export function getFileModifiedTime(projectPath: string, path: string): number {
  const abs = resolveProjectPath(projectPath, path)
  const meta = statSync(abs)
  return Math.floor(meta.mtimeMs)
}

export function getFileSize(projectPath: string, path: string): number {
  const abs = resolveProjectPath(projectPath, path)
  return statSync(abs).size
}

export function getFileMd5(projectPath: string, path: string): string {
  const abs = resolveProjectPath(projectPath, path)
  return createHash("md5").update(readFileSync(abs)).digest("hex")
}

function collectRelatedPages(dir: string, sourceName: string, results: string[]): void {
  const entries = readdirSync(dir, { withFileTypes: true })
  const sourcePath = basename(sourceName)
  const fileNameLower = sourcePath.toLowerCase()
  const stem = sourcePath.includes(".") ? sourcePath.slice(0, sourcePath.lastIndexOf(".")) : sourcePath
  const stemLower = stem.toLowerCase()
  for (const entry of entries) {
    const entryPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      collectRelatedPages(entryPath, sourceName, results)
      continue
    }
    if (extname(entry.name).toLowerCase() !== ".md") continue
    const fname = entry.name
    if (fname === "index.md" || fname === "log.md" || fname === "overview.md") continue
    let content: string
    try { content = readFileSync(entryPath, "utf8") } catch { continue }
    const contentLower = content.toLowerCase()
    const sourcesMatch = contentLower.includes(`"${fileNameLower}"`) || contentLower.includes(`'${fileNameLower}'`)
    const isInSourcesDir = entryPath.replace(/\\/g, "/").includes("/sources/")
    const isSourceSummary = isInSourcesDir && fname.toLowerCase().startsWith(stemLower)
    let frontmatterMatch = false
    if (content.startsWith("---\n")) {
      const fmEnd = content.indexOf("\n---", 4)
      if (fmEnd > 0) {
        const frontmatter = content.slice(4, fmEnd).toLowerCase()
        let inSourcesBlock = false
        for (const line of frontmatter.split("\n")) {
          if (line.startsWith("sources:")) {
            if (line.includes(fileNameLower)) { frontmatterMatch = true; break }
            inSourcesBlock = true
            continue
          }
          if (inSourcesBlock) {
            if (line === "" || line.startsWith(" ") || line.startsWith("\t")) {
              if (line.includes(fileNameLower)) { frontmatterMatch = true; break }
            } else {
              inSourcesBlock = false
            }
          }
        }
      }
    }
    if (sourcesMatch || isSourceSummary || frontmatterMatch) {
      results.push(toForwardSlashes(entryPath))
    }
  }
}

export function findRelatedWikiPages(projectPath: string, sourceName: string): string[] {
  const wikiDir = join(projectPath, "wiki")
  if (!existsSync(wikiDir) || !statSync(wikiDir).isDirectory()) return []
  const results: string[] = []
  collectRelatedPages(wikiDir, sourceName, results)
  return results
}

export function preprocessFile(projectPath: string, path: string): string {
  // The Rust side extracts text from PDFs/office/ebooks; the web service has
  // no such extractors, so it returns the same fallback the Rust side uses
  // for non-extractable formats. Text-like files are read directly by the
  // agent via readFile instead.
  const abs = resolveProjectPath(projectPath, path)
  if (!existsSync(abs)) throw { status: 404, message: `File not found: ${path}` }
  return "no preprocessing needed"
}

// P4 routes — server-side storage, file watching (G7), file history (G8),
// agent session transcript + skills (G11), status (G13), media (G10).
// ADR-002 §1 / ADR-003 §2.6-2.7.
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync, unlinkSync, copyFileSync, cpSync, renameSync, type Dirent } from "node:fs"
import { execFileSync } from "node:child_process"
import { join, relative, resolve, basename, extname } from "node:path"
import { tmpdir } from "node:os"
import { createHash, randomUUID } from "node:crypto"
import { listSessions, getSession } from "./chat.js"
import { listAvailableSkills } from "./skills.js"
import { readSettings, writeSettings, listFileHistory, restoreFileHistory, getFileHistoryStats, clearFileHistory, recordFileVersion, type FileHistorySettings } from "./history.js"
import { startWatcher, stopWatcher, rescanProjectFiles, invalidateSnapshotPaths, getChangeQueue, retryTask, ignoreTask, stopAllWatchers, type SourceWatchConfig } from "./watch.js"
import { resolveProjectPath } from "./paths.js"

export interface ProjectContext {
  id: string
  name: string
  path: string
}

const MAX_WRITE_BYTES = 2 * 1024 * 1024
const MAX_BASE64_BYTES = 4 * 1024 * 1024

/**
 * Resolve a client-supplied path against the project root (EYWA-103 path
 * contract). Accepts project-relative paths and absolute paths inside the
 * root; rejects everything else with 400. See server/src/paths.ts.
 */
function safeJoin(root: string, rel: string): string {
  return resolveProjectPath(root, rel).abs
}

function projectRel(root: string, input: string): string {
  return resolveProjectPath(root, input).rel
}

// ── Projects ─────────────────────────────────────────────────────────────────

export function createProject(appStatePath: string | null, name: string, path?: string): { id: string; name: string; path: string } {
  const target = path ? resolve(path) : resolve(process.env.LLM_WIKI_PROJECTS_DIR ?? join(process.env.HOME ?? ".", ".llm-wiki", "projects", name.replace(/[^a-zA-Z0-9._-]/g, "-")))
  const id = randomUUID()
  mkdirSync(join(target, ".llm-wiki"), { recursive: true })
  writeFileSync(join(target, ".llm-wiki", "project.json"), JSON.stringify({ id, name, createdAt: Date.now() }, null, 2))
  mkdirSync(join(target, "wiki"), { recursive: true })
  mkdirSync(join(target, "raw", "sources"), { recursive: true })
  const appState = readAppState(appStatePath)
  const registry = (appState.projectRegistry ?? {}) as Record<string, unknown>
  registry[id] = { name, path: target, createdAt: Date.now() }
  appState.projectRegistry = registry
  appState.currentProjectPath = target
  writeAppState(appStatePath, appState)
  return { id, name, path: target }
}

export function activateProject(appStatePath: string | null, projectId: string): { id: string; name: string; path: string } | null {
  let decoded = projectId
  try {
    decoded = decodeURIComponent(projectId)
  } catch {
    // Leave the raw value; registry lookup will simply miss.
  }
  const projects = loadProjectsFromState(appStatePath)
  let project = projects.find(
    (p) =>
      p.id === decoded ||
      p.id === projectId ||
      resolve(p.path) === resolve(decoded) ||
      p.path === decoded,
  )
  if (!project) {
    // Open-by-path (EYWA-100): the web client sends an absolute folder path
    // for projects that are not in the registry yet. Register an existing
    // directory on the fly so "open project" works against the server's
    // local filesystem (Pop!_OS and friends).
    const candidate = resolve(decoded)
    if (existsSync(candidate) && statSync(candidate).isDirectory()) {
      project = registerProjectPath(appStatePath, candidate)
    }
  }
  if (!project) return null
  const appState = readAppState(appStatePath)
  appState.currentProjectPath = project.path
  writeAppState(appStatePath, appState)
  return project
}

/**
 * Register an existing directory as a project (open-by-path).
 *
 * Reuses `.llm-wiki/project.json` when present (stable id across clients),
 * otherwise mints a new id. Writes the identity file back so desktop and web
 * agree on the project id (ADR-001 server-side storage).
 */
export function registerProjectPath(appStatePath: string | null, dir: string): { id: string; name: string; path: string } {
  const identityPath = join(dir, ".llm-wiki", "project.json")
  let id: string = randomUUID()
  let name = basename(dir) || "Project"
  try {
    const raw = JSON.parse(readFileSync(identityPath, "utf8")) as Record<string, unknown>
    if (typeof raw.id === "string" && raw.id) id = raw.id
    if (typeof raw.name === "string" && raw.name) name = raw.name
  } catch {
    // No identity file yet — fall through and create one below.
  }
  mkdirSync(join(dir, ".llm-wiki"), { recursive: true })
  writeFileSync(identityPath, JSON.stringify({ id, name, createdAt: Date.now() }, null, 2))
  mkdirSync(join(dir, "wiki"), { recursive: true })
  mkdirSync(join(dir, "raw", "sources"), { recursive: true })
  const appState = readAppState(appStatePath)
  const registry = (appState.projectRegistry ?? {}) as Record<string, unknown>
  registry[id] = { name, path: dir, createdAt: Date.now() }
  appState.projectRegistry = registry
  writeAppState(appStatePath, appState)
  return { id, name, path: dir }
}

// ── Server-side filesystem browsing (EYWA-100) ────────────────────────────────

export interface FsBrowseEntry {
  name: string
  path: string
  isDir: boolean
}

export interface FsBrowseResult {
  path: string
  parent: string | null
  entries: FsBrowseEntry[]
  truncated: boolean
}

const BROWSE_MAX_ENTRIES = 1000

/**
 * List a directory on the server's filesystem for the web folder picker.
 *
 * Dotfiles are hidden, directories sort first, entries are capped so huge
 * trees cannot flood the response. Returns null parent at the filesystem
 * root so the picker can disable "up".
 */
export function browseDirectory(input: string): FsBrowseResult {
  const expanded = input.startsWith("~")
    ? resolve(input.replace(/^~(?=$|[\/\\])/, process.env.HOME ?? "."))
    : resolve(input)
  let stat: ReturnType<typeof statSync>
  try {
    stat = statSync(expanded)
  } catch {
    throw Object.assign(new Error(`Path does not exist: ${expanded}`), { status: 404 })
  }
  if (!stat.isDirectory()) {
    throw Object.assign(new Error(`Path is not a directory: ${expanded}`), { status: 400 })
  }
  const entries: FsBrowseEntry[] = []
  let truncated = false
  for (const name of readdirSync(expanded)) {
    if (name.startsWith(".")) continue
    let isDir = false
    try {
      isDir = statSync(join(expanded, name)).isDirectory()
    } catch {
      continue // Broken symlink or vanished entry.
    }
    entries.push({ name, path: join(expanded, name), isDir })
    if (entries.length >= BROWSE_MAX_ENTRIES) {
      truncated = true
      break
    }
  }
  entries.sort((a, b) =>
    a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1,
  )
  const parent = resolve(expanded, "..")
  return {
    path: expanded,
    parent: parent === expanded ? null : parent,
    entries,
    truncated,
  }
}

function readAppState(appStatePath: string | null): Record<string, unknown> {
  if (!appStatePath) return {}
  try {
    const raw = JSON.parse(readFileSync(appStatePath, "utf8"))
    return raw && typeof raw === "object" ? raw : {}
  } catch {
    return {}
  }
}

function writeAppState(appStatePath: string | null, state: Record<string, unknown>): void {
  if (!appStatePath) return
  mkdirSync(join(appStatePath, ".."), { recursive: true })
  writeFileSync(appStatePath, JSON.stringify(state, null, 2))
}

function loadProjectsFromState(appStatePath: string | null): Array<{ id: string; name: string; path: string }> {
  const state = readAppState(appStatePath)
  const registry = state.projectRegistry
  if (!registry || typeof registry !== "object" || Array.isArray(registry)) return []
  const out: Array<{ id: string; name: string; path: string }> = []
  for (const [id, value] of Object.entries(registry as Record<string, unknown>)) {
    const v = value as Record<string, unknown>
    const path = typeof v?.path === "string" ? v.path : ""
    if (!path) continue
    out.push({ id, name: typeof v?.name === "string" && v.name ? v.name : basename(path), path })
  }
  return out
}

// ── Files ────────────────────────────────────────────────────────────────────

export function writeFile(root: string, input: string, contents: string): { path: string; bytes: number } {
  const { abs: target, rel } = resolveProjectPath(root, input)
  mkdirSync(join(target, ".."), { recursive: true })
  writeFileSync(target, contents)
  return { path: rel, bytes: Buffer.byteLength(contents) }
}

export function writeFileBase64(root: string, input: string, base64: string): { path: string; bytes: number } {
  const { abs: target, rel } = resolveProjectPath(root, input)
  const buffer = Buffer.from(base64, "base64")
  if (buffer.length > MAX_BASE64_BYTES) throw Object.assign(new Error("File too large"), { status: 413 })
  mkdirSync(join(target, ".."), { recursive: true })
  writeFileSync(target, buffer)
  return { path: rel, bytes: buffer.length }
}

export function writeFileAtomic(root: string, input: string, contents: string): { path: string; bytes: number } {
  const { abs: target, rel } = resolveProjectPath(root, input)
  const tmp = `${target}.tmp.${process.pid}.${Date.now()}`
  mkdirSync(join(target, ".."), { recursive: true })
  writeFileSync(tmp, contents)
  renameSync(tmp, target)
  return { path: rel, bytes: Buffer.byteLength(contents) }
}

export function fileExists(root: string, rel: string): boolean {
  try {
    return existsSync(safeJoin(root, rel))
  } catch {
    return false
  }
}

export function fileSize(root: string, rel: string): number {
  const target = safeJoin(root, rel)
  if (!existsSync(target)) throw Object.assign(new Error("File not found"), { status: 404 })
  return statSync(target).size
}

export function fileMtimeMs(root: string, rel: string): number {
  const target = safeJoin(root, rel)
  if (!existsSync(target)) throw Object.assign(new Error("File not found"), { status: 404 })
  return Math.floor(statSync(target).mtimeMs)
}

export function fileMd5(root: string, rel: string): string {
  const target = safeJoin(root, rel)
  if (!existsSync(target)) throw Object.assign(new Error("File not found"), { status: 404 })
  return createHash("md5").update(readFileSync(target)).digest("hex")
}

export function fileBase64(root: string, rel: string): { base64: string; bytes: number } {
  const target = safeJoin(root, rel)
  if (!existsSync(target)) throw Object.assign(new Error("File not found"), { status: 404 })
  const buffer = readFileSync(target)
  if (buffer.length > MAX_BASE64_BYTES) throw Object.assign(new Error("File too large to return as base64"), { status: 413 })
  return { base64: buffer.toString("base64"), bytes: buffer.length }
}

/**
 * Directory listing for the `list_directory` metadata op (EYWA-103).
 *
 * Mirrors the Rust `list_directory` command contract (ADR-002/ADR-003):
 * nested `FileNode` trees with `is_dir` + `children`, directories sorted
 * first, dot-prefixed entries hidden unless `includeHidden` is set, and
 * `maxDepth` clamped to 1..30 (default 30). Node `path` values are absolute
 * with forward slashes, built from the resolved target, so clients can feed
 * them straight back into readFile/listDirectory.
 */
export interface FsNode {
  name: string
  path: string
  is_dir: boolean
  children?: FsNode[]
}

const LIST_DIRECTORY_DEFAULT_DEPTH = 30
const LIST_DIRECTORY_MAX_DEPTH = 30

export function listDirectory(root: string, input: string, includeHidden: boolean, maxDepth: number): FsNode[] {
  const { abs: target } = resolveProjectPath(root, input)
  let meta: ReturnType<typeof statSync>
  try {
    meta = statSync(target)
  } catch {
    throw Object.assign(new Error(`Path does not exist: '${input}'`), { status: 404 })
  }
  if (!meta.isDirectory()) throw Object.assign(new Error(`Path is not a directory: '${input}'`), { status: 400 })
  const depth = Math.min(Math.max(Math.trunc(maxDepth) || LIST_DIRECTORY_DEFAULT_DEPTH, 1), LIST_DIRECTORY_MAX_DEPTH)
  return buildTree(target, 0, depth, includeHidden)
}

function entryIsDirectory(entryPath: string): boolean {
  try {
    // statSync follows symlinks, matching Rust's Path::is_dir().
    return statSync(entryPath).isDirectory()
  } catch {
    return false // Broken symlink or vanished entry.
  }
}

function buildTree(dir: string, depth: number, maxDepth: number, includeHidden: boolean): FsNode[] {
  if (depth >= maxDepth) return []
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (e) {
    throw Object.assign(new Error(`Failed to read directory '${dir}': ${(e as Error).message}`), { status: 400 })
  }
  const visible = entries.filter((entry) => includeHidden || !entry.name.startsWith("."))
  // Sort: directories first, then byte-alphabetical within each group
  // (parity with the Rust build_tree ordering).
  visible.sort((a, b) => {
    const aDir = entryIsDirectory(join(dir, a.name)) ? 0 : 1
    const bDir = entryIsDirectory(join(dir, b.name)) ? 0 : 1
    if (aDir !== bDir) return aDir - bDir
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  })
  const nodes: FsNode[] = []
  for (const entry of visible) {
    const entryPath = join(dir, entry.name)
    const isDir = entryIsDirectory(entryPath)
    const node: FsNode = {
      name: entry.name,
      path: entryPath.replace(/\\/g, "/"),
      is_dir: isDir,
    }
    if (isDir) {
      const children = buildTree(entryPath, depth + 1, maxDepth, includeHidden)
      if (children.length > 0) node.children = children
    }
    nodes.push(node)
  }
  return nodes
}

export function copyFile(root: string, source: string, destination: string): { source: string; destination: string } {
  const src = safeJoin(root, source)
  const dst = safeJoin(root, destination)
  if (!existsSync(src)) throw Object.assign(new Error("Source not found"), { status: 404 })
  mkdirSync(join(dst, ".."), { recursive: true })
  copyFileSync(src, dst)
  return { source: projectRel(root, source), destination: projectRel(root, destination) }
}

export function copyDirectory(root: string, source: string, destination: string): { source: string; destination: string } {
  const src = safeJoin(root, source)
  const dst = safeJoin(root, destination)
  if (!existsSync(src)) throw Object.assign(new Error("Source not found"), { status: 404 })
  if (!statSync(src).isDirectory()) throw Object.assign(new Error("Source is not a directory"), { status: 400 })
  mkdirSync(join(dst, ".."), { recursive: true })
  cpSync(src, dst, { recursive: true })
  return { source: projectRel(root, source), destination: projectRel(root, destination) }
}

export function deleteFile(root: string, rel: string): { path: string } {
  const { abs: target, rel: projectRelPath } = resolveProjectPath(root, rel)
  if (!existsSync(target)) throw Object.assign(new Error("File not found"), { status: 404 })
  unlinkSync(target)
  return { path: projectRelPath }
}

export function createDirectory(root: string, rel: string): { path: string } {
  const { abs: target, rel: projectRelPath } = resolveProjectPath(root, rel)
  mkdirSync(target, { recursive: true })
  return { path: projectRelPath }
}

export function applyTextSelectionEdit(root: string, filePath: string, prefix: string, selectedText: string, suffix: string, replacement: string): { path: string; content: string } {
  const { abs: target, rel } = resolveProjectPath(root, filePath)
  const content = readFileSync(target, "utf8")
  const idx = content.indexOf(selectedText)
  if (idx === -1) throw Object.assign(new Error("Selected text not found in file"), { status: 409 })
  const before = content.slice(0, idx)
  const after = content.slice(idx + selectedText.length)
  const expectedPrefix = before.slice(-prefix.length)
  const expectedSuffix = after.slice(0, suffix.length)
  if (expectedPrefix !== prefix || expectedSuffix !== suffix) {
    throw Object.assign(new Error("Selection context mismatch"), { status: 409 })
  }
  const next = before + replacement + after
  writeFileSync(target, next)
  return { path: rel, content: next }
}

export function createMissingWikiPage(root: string, title: string, content: string): { path: string; created: boolean } {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "page"
  const rel = `wiki/${slug}.md`
  const target = safeJoin(root, rel)
  if (existsSync(target)) return { path: rel, created: false }
  mkdirSync(join(target, ".."), { recursive: true })
  const body = content.trim() ? content : `# ${title}\n`
  writeFileSync(target, body)
  return { path: rel, created: true }
}

// ── Preprocess (G9) ──────────────────────────────────────────────────────────

export function preprocessFile(root: string, input: string): { path: string; text: string; bytes: number } {
  const { abs: target, rel } = resolveProjectPath(root, input)
  if (!existsSync(target)) throw Object.assign(new Error("File not found"), { status: 404 })
  const stat = statSync(target)
  if (stat.size > 50 * 1024 * 1024) throw Object.assign(new Error("File too large to preprocess"), { status: 413 })
  const ext = extname(rel).toLowerCase()
  if (ext === ".md" || ext === ".mdx" || ext === ".txt" || ext === ".org" || ext === ".csv" || ext === ".html" || ext === ".htm") {
    const text = readFileSync(target, "utf8")
    return { path: rel, text, bytes: stat.size }
  }
  // Binary/Office/PDF: the web service does not run pdfium (ADR-001 §Decision 6).
  // Return the file metadata so the client can fall back to pdf.js / docx.js.
  return { path: rel, text: "", bytes: stat.size }
}

/**
 * Export the project directory as a tarball (G4 maintenance).
 *
 * The archive is staged in the system temp dir and then moved into place:
 * tar-ing straight into `dest` when dest lives inside the project tree makes
 * tar read its own growing output ("file changed as we read it", exit 1),
 * which made the archive export test flaky.
 */
export function exportProjectArchive(root: string, dest: string): string {
  mkdirSync(join(dest, ".."), { recursive: true })
  const staged = join(tmpdir(), `llm-wiki-archive-${process.pid}-${Date.now()}.tar.gz`)
  try {
    execFileSync("tar", ["-czf", staged, "-C", root, "."], { stdio: "ignore" })
    try {
      renameSync(staged, dest)
    } catch {
      // dest on a different filesystem — copy instead of rename.
      copyFileSync(staged, dest)
      unlinkSync(staged)
    }
  } catch (e) {
    try {
      if (existsSync(staged)) unlinkSync(staged)
    } catch {
      /* best-effort cleanup */
    }
    throw e
  }
  return dest
}

// ── Watch (G7) ───────────────────────────────────────────────────────────────

export function watchProject(root: string, projectId: string, config?: Partial<SourceWatchConfig> | null) {
  return startWatcher(root, projectId, config)
}

export function stopProjectWatch(root: string) {
  stopWatcher(root)
}

export function rescanProject(root: string, projectId: string, config?: Partial<SourceWatchConfig> | null, watchRootsOnly = false) {
  return rescanProjectFiles(root, projectId, config, watchRootsOnly)
}

export function invalidateWatchSnapshot(root: string, paths: string[]) {
  invalidateSnapshotPaths(root, paths)
}

export function getWatchQueue(root: string) {
  return getChangeQueue(root)
}

export function retryWatchTask(root: string, projectId: string, taskId: string) {
  return retryTask(root, projectId, taskId)
}

export function ignoreWatchTask(root: string, projectId: string, taskId: string) {
  return ignoreTask(root, projectId, taskId)
}

export function stopAllProjectWatchers() {
  stopAllWatchers()
}

// ── History (G8) ─────────────────────────────────────────────────────────────

export function getHistorySettings(root: string): FileHistorySettings {
  return readSettings(root)
}

export function setHistorySettings(root: string, settings: Partial<FileHistorySettings>): FileHistorySettings {
  return writeSettings(root, settings)
}

export function listHistory(root: string, filePath: string) {
  return listFileHistory(root, filePath)
}

export function restoreHistory(root: string, filePath: string, entryId: string) {
  return restoreFileHistory(root, filePath, entryId)
}

export function getHistoryStats(root: string) {
  return getFileHistoryStats(root)
}

export function clearHistory(root: string) {
  clearFileHistory(root)
}

export function recordHistory(root: string, filePath: string, content: string, author: string, tool: string) {
  return recordFileVersion(root, filePath, content, author, tool)
}

// ── Agent (G11) ──────────────────────────────────────────────────────────────

export function listAgentSessions(root: string) {
  return listSessions(root)
}

export function getAgentSession(root: string, sessionId: string) {
  return getSession(root, sessionId)
}

export function listSkills(root: string) {
  return listAvailableSkills(root)
}

// ── Status (G13) ─────────────────────────────────────────────────────────────

export function getStatus(config: { enabled: boolean; allowUnauthenticated: boolean; allowLanAccess: boolean; version: string }, root: string | null) {
  return {
    version: config.version,
    api: {
      enabled: config.enabled,
      allowUnauthenticated: config.allowUnauthenticated,
      allowLanAccess: config.allowLanAccess,
    },
    sessions: root ? listSessions(root).length : 0,
    watchers: root ? 1 : 0,
  }
}

// ── Media (G10) ──────────────────────────────────────────────────────────────

export function extractOfficeImages(sourcePath: string, destDir: string, relTo: string, opts: { save?: boolean } = {}): Array<{ name: string; path: string; bytes: number; base64?: string }> {
  // Office files are ZIP archives; extract embedded media under word/media,
  // ppt/media, xl/media. This is the server-side port of extract_and_save_office_images_cmd.
  const save = opts.save !== false
  const target = resolve(sourcePath)
  if (!existsSync(target)) throw Object.assign(new Error("Source not found"), { status: 404 })
  const ext = extname(target).toLowerCase()
  if (![".docx", ".pptx", ".xlsx"].includes(ext)) {
    throw Object.assign(new Error("Unsupported Office format (expected .docx/.pptx/.xlsx)"), { status: 400 })
  }
  const mediaDir = ext === ".docx" ? "word/media" : ext === ".pptx" ? "ppt/media" : "xl/media"
  const tmpDir = join(tmpdir(), `llm-wiki-media-${randomUUID()}`)
  mkdirSync(tmpDir, { recursive: true })
  try {
    execFileSync("unzip", ["-o", "-q", target, `${mediaDir}/*`, "-d", tmpDir], { stdio: "ignore" })
  } catch {
    // unzip may not be available — fall back to a clear error.
    throw Object.assign(new Error("unzip is required to extract Office images"), { status: 501 })
  }
  const mediaRoot = join(tmpDir, mediaDir)
  const images: Array<{ name: string; path: string; bytes: number; base64?: string }> = []
  if (existsSync(mediaRoot)) {
    for (const file of readdirSync(mediaRoot)) {
      const full = join(mediaRoot, file)
      const stat = statSync(full)
      if (!stat.isFile()) continue
      const content = readFileSync(full)
      if (save) {
        const outDir = resolve(destDir)
        mkdirSync(outDir, { recursive: true })
        const outPath = join(outDir, file)
        writeFileSync(outPath, content)
        images.push({ name: file, path: relative(resolve(relTo), outPath).replace(/\\/g, "/"), bytes: stat.size })
      } else {
        images.push({ name: file, path: file, bytes: stat.size, base64: content.toString("base64") })
      }
    }
  }
  try { execFileSync("rm", ["-rf", tmpDir], { stdio: "ignore" }) } catch { /* ignore */ }
  return images
}

export type { SourceWatchConfig } from "./watch.js"

// ── Related wiki pages (G1) ─────────────────────────────────────────────────

export function findRelatedWikiPages(root: string, sourceName: string): string[] {
  // Search wiki pages for links to the source file. Mirrors the Rust
  // find_related_wiki_pages command: scan wiki/*.md for references to the
  // source name.
  const wikiDir = join(root, "wiki")
  if (!existsSync(wikiDir)) return []
  const needle = sourceName.toLowerCase()
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue
      try {
        const content = readFileSync(full, "utf8")
        if (content.toLowerCase().includes(needle)) {
          out.push(relative(root, full).replace(/\\/g, "/"))
        }
      } catch { /* skip unreadable */ }
    }
  }
  walk(wikiDir)
  return out.sort()
}

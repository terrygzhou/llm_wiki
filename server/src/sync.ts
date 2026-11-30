// File sync (ADR-003 §2.5–2.7) — snapshot + change queue, project-scoped.
//
// The Rust desktop side runs a persistent `notify` watcher; the web service
// has no persistent watcher (EYWA-58 owns that). EYWA-57 implements the
// snapshot/queue semantics the watcher would drive: startup rescan, full
// rescan, invalidate, queue read, retry/ignore. Every operation is a
// synchronous snapshot diff — no background threads.
import { readFileSync, writeFileSync, existsSync, statSync, readdirSync, mkdirSync, renameSync, unlinkSync } from "node:fs"
import { join, relative, resolve, extname, basename } from "node:path"
import { createHash } from "node:crypto"

export const MAX_HASH_BYTES = 32 * 1024 * 1024
export const MAX_RETRY_COUNT = 3

export interface FileMeta { hash: string | null; size: number; mtimeMs: number }
export interface FileSnapshot { version: number; updatedAt: number; files: Record<string, FileMeta> }
export type FileChangeKind = "created" | "modified" | "deleted"
export type FileChangeStatus = "pending" | "processing" | "done" | "failed" | "superseded"
export interface FileChangeTask {
  id: string
  projectId: string
  path: string
  kind: FileChangeKind
  status: FileChangeStatus
  hashBefore: string | null
  hashAfter: string | null
  size: number | null
  mtimeMs: number | null
  createdAt: number
  updatedAt: number
  retryCount: number
  error: string | null
  needsRerun: boolean
}
export interface FileChangeQueue { version: number; tasks: FileChangeTask[] }
export interface FileChangeRescanResult { queue: FileChangeQueue; changedTasks: FileChangeTask[] }

export interface SourceWatchConfig {
  enabled: boolean
  autoIngest: boolean
  includeExtensions: string[]
  excludeExtensions: string[]
  excludeDirs: string[]
  excludeGlobs: string[]
  maxFileSizeMb: number
}

export const DEFAULT_SOURCE_WATCH_CONFIG: SourceWatchConfig = {
  enabled: true,
  autoIngest: true,
  includeExtensions: [
    "md", "mdx", "txt", "org", "pdf", "doc", "docx", "docm", "ppt", "pps", "pot", "pptx", "pptm", "ppsx", "ppsm",
    "xls", "xlsx", "xlsm", "xlsb", "odt", "odp", "ods", "rtf", "html", "htm", "csv", "png", "jpg", "jpeg",
  ],
  excludeExtensions: ["tmp", "temp", "bak", "swp", "part", "partial", "crdownload", "exe", "dll", "so", "dylib", "bin", "iso", "dmg"],
  excludeDirs: [".git", ".svn", ".hg", ".obsidian", ".idea", ".vscode", "node_modules", ".cache", "__pycache__"],
  excludeGlobs: ["~$*", ".~lock.*#", "*.draft.*", "draft-*", "*.private.*"],
  maxFileSizeMb: 100,
}

function nowMs(): number { return Date.now() }

function stablePathHash(path: string): string {
  return createHash("md5").update(path).digest("hex").slice(0, 12)
}

function normalizeRel(rel: string): string {
  return rel.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "")
}

function ensureSyncDir(root: string): void {
  mkdirSync(join(root, ".llm-wiki"), { recursive: true })
}

function snapshotPath(root: string): string { return join(root, ".llm-wiki", "file-snapshot.json") }
function queuePath(root: string): string { return join(root, ".llm-wiki", "file-change-queue.json") }

function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"))
    return parsed && typeof parsed === "object" ? parsed : fallback
  } catch {
    return fallback
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true })
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8")
  renameSync(tmp, path)
}

export function readSnapshot(root: string): FileSnapshot {
  const s = readJson<FileSnapshot>(snapshotPath(root), { version: 1, updatedAt: 0, files: {} })
  if (!s.version) s.version = 1
  if (!s.files || typeof s.files !== "object") s.files = {}
  return s
}

export function writeSnapshot(root: string, snapshot: FileSnapshot): void {
  snapshot.version = 1
  snapshot.updatedAt = nowMs()
  writeJson(snapshotPath(root), snapshot)
}

export function readQueue(root: string): FileChangeQueue {
  const q = readJson<FileChangeQueue>(queuePath(root), { version: 1, tasks: [] })
  if (!q.version) q.version = 1
  if (!Array.isArray(q.tasks)) q.tasks = []
  return q
}

export function writeQueue(root: string, queue: FileChangeQueue): void {
  queue.version = 1
  writeJson(queuePath(root), queue)
}

function md5File(path: string): string {
  return createHash("md5").update(readFileSync(path)).digest("hex")
}

function readMeta(root: string, rel: string): FileMeta | null {
  const path = join(root, rel)
  if (!existsSync(path)) return null
  let meta
  try { meta = statSync(path) } catch { return null }
  if (!meta.isFile()) return null
  const size = meta.size
  const mtimeMs = Math.floor(meta.mtimeMs)
  const hash = size <= MAX_HASH_BYTES ? md5File(path) : null
  return { hash, size, mtimeMs }
}

function readMetaFast(root: string, rel: string): FileMeta | null {
  const path = join(root, rel)
  if (!existsSync(path)) return null
  let meta
  try { meta = statSync(path) } catch { return null }
  if (!meta.isFile()) return null
  return { hash: null, size: meta.size, mtimeMs: Math.floor(meta.mtimeMs) }
}

function extensionOf(name: string): string {
  const idx = name.lastIndexOf(".")
  return idx === -1 ? "" : name.slice(idx + 1).toLowerCase()
}

function wildcardMatch(pattern: string, value: string): boolean {
  const p = pattern.toLowerCase()
  const v = value.toLowerCase()
  const regex = new RegExp("^" + p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$")
  return regex.test(v)
}

interface WatchRules {
  includeExtensions: Set<string>
  excludeExtensions: Set<string>
  excludeDirs: Set<string>
  excludeGlobs: string[]
  maxFileSizeBytes: number
}

function normalizeExtList(values: string[]): string[] {
  return [...new Set(values.map((v) => v.trim().replace(/^\./, "").toLowerCase()).filter(Boolean))]
}

function normalizeStringList(values: string[]): string[] {
  return [...new Set(values.map((v) => v.trim()).filter(Boolean))]
}

export function normalizeSourceWatchConfig(config?: Partial<SourceWatchConfig> | null): SourceWatchConfig {
  const merged: SourceWatchConfig = {
    ...DEFAULT_SOURCE_WATCH_CONFIG,
    ...(config ?? {}),
  }
  merged.includeExtensions = normalizeExtList(merged.includeExtensions ?? [])
  merged.excludeExtensions = normalizeExtList(merged.excludeExtensions ?? [])
  merged.excludeDirs = normalizeStringList(merged.excludeDirs ?? [])
  merged.excludeGlobs = normalizeStringList(merged.excludeGlobs ?? [])
  const n = Number(merged.maxFileSizeMb)
  merged.maxFileSizeMb = Math.min(Math.max(Number.isFinite(n) ? n : 100, 1), 4096)
  return merged
}

function buildRules(config: SourceWatchConfig): WatchRules {
  return {
    includeExtensions: new Set(config.includeExtensions),
    excludeExtensions: new Set(config.excludeExtensions),
    excludeDirs: new Set(config.excludeDirs.map((d) => d.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase()).filter(Boolean)),
    excludeGlobs: config.excludeGlobs,
    maxFileSizeBytes: config.maxFileSizeMb * 1024 * 1024,
  }
}

function matchesExcludedDir(rules: WatchRules, relLower: string): boolean {
  for (const dir of rules.excludeDirs) {
    if (dir.includes("/")) {
      if (relLower === dir || relLower.startsWith(`${dir}/`) || relLower.includes(`/${dir}/`)) return true
    } else {
      if (relLower.split("/").some((part) => part === dir)) return true
    }
  }
  return false
}

function shouldWatchRel(rel: string, rules: WatchRules): boolean {
  if (!rel) return false
  const lower = rel.toLowerCase()
  if (lower.includes("/.llm-wiki/") || lower.startsWith(".llm-wiki/")) return false
  if (lower.startsWith("wiki/media/")) return false
  if (lower.endsWith(".ds_store")) return false
  const name = lower.split("/").pop() ?? lower
  if (name === "thumbs.db" || name === "desktop.ini") return false
  if (matchesExcludedDir(rules, lower)) return false
  if (rules.excludeGlobs.some((pattern) => wildcardMatch(pattern, rel) || wildcardMatch(pattern, name))) return false
  if (rel.startsWith("raw/sources/")) {
    const ext = extensionOf(name)
    if (ext && rules.excludeExtensions.has(ext)) return false
    if (rules.includeExtensions.size > 0 && (ext === "" || !rules.includeExtensions.has(ext))) return false
    return true
  }
  return rel === "purpose.md" || rel === "schema.md" || (rel.startsWith("wiki/") && rel.endsWith(".md"))
}

function relativeWatchPath(root: string, path: string, rules: WatchRules, size: number | undefined): string | null {
  const rel = relative(root, path).replace(/\\/g, "/")
  if (!rel || rel === ".") return null
  if (!shouldWatchRel(rel, rules)) return null
  if (rel.startsWith("raw/sources/")) {
    const fileSize = size ?? (existsSync(path) ? statSync(path).size : undefined)
    if (fileSize !== undefined && fileSize > rules.maxFileSizeBytes) return null
  }
  return rel
}

function walkFiles(root: string, dir: string): string[] {
  const out: string[] = []
  const walk = (d: string): void => {
    let entries
    try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const p = join(d, entry.name)
      if (entry.isDirectory()) walk(p)
      else if (entry.isFile()) out.push(p)
    }
  }
  walk(dir)
  return out
}

function enqueuePaths(root: string, projectId: string, rels: Set<string>): void {
  const snapshot = readSnapshot(root)
  const now = nowMs()
  const changes: Array<{ rel: string; kind: FileChangeKind; old: FileMeta | null; new: FileMeta | null }> = []
  for (const rel of rels) {
    const old = snapshot.files[rel] ?? null
    const newMeta = readMeta(root, rel)
    if (old && newMeta && old.hash === newMeta.hash && old.size === newMeta.size) continue
    const kind: FileChangeKind = !old && newMeta ? "created" : old && !newMeta ? "deleted" : "modified"
    changes.push({ rel, kind, old, new: newMeta })
  }
  if (changes.length === 0) return
  const queue = readQueue(root)
  for (const { rel, kind, old, new: newMeta } of changes) {
    upsertTask(queue, projectId, rel, kind, old, newMeta, now)
  }
  writeQueue(root, queue)
}

function mergeKind(existing: FileChangeKind, incoming: FileChangeKind): FileChangeKind {
  if (existing === "deleted" && incoming === "created") return "modified"
  if (existing === "created" && incoming === "deleted") return "modified"
  if (incoming === "modified") return "modified"
  return incoming
}

function upsertTask(queue: FileChangeQueue, projectId: string, rel: string, kind: FileChangeKind, old: FileMeta | null, newMeta: FileMeta | null, now: number): void {
  const existing = queue.tasks.find((t) => t.projectId === projectId && normalizeRel(t.path) === normalizeRel(rel) && ["pending", "processing", "failed"].includes(t.status))
  if (existing) {
    existing.kind = mergeKind(existing.kind, kind)
    existing.hashAfter = newMeta?.hash ?? null
    existing.size = newMeta?.size ?? old?.size ?? null
    existing.mtimeMs = newMeta?.mtimeMs ?? null
    existing.updatedAt = now
    if (existing.status === "failed") {
      if (existing.retryCount < MAX_RETRY_COUNT) {
        existing.status = "pending"
        existing.error = null
      } else {
        existing.error = `Retry limit reached (${MAX_RETRY_COUNT})`
      }
    } else if (existing.status === "processing") {
      existing.needsRerun = true
      existing.error = null
    } else {
      existing.error = null
    }
    return
  }
  queue.tasks.push({
    id: `change_${now}_${stablePathHash(rel)}`,
    projectId,
    path: rel,
    kind,
    status: "pending",
    hashBefore: old?.hash ?? null,
    hashAfter: newMeta?.hash ?? null,
    size: newMeta?.size ?? old?.size ?? null,
    mtimeMs: newMeta?.mtimeMs ?? null,
    createdAt: now,
    updatedAt: now,
    retryCount: 0,
    error: null,
    needsRerun: false,
  })
}

function enqueueRescanChanges(root: string, projectId: string, config: SourceWatchConfig): void {
  const rules = buildRules(config)
  const rels = new Set<string>()
  for (const file of walkFiles(root, root)) {
    const rel = relativeWatchPath(root, file, rules, undefined)
    if (rel) rels.add(rel)
  }
  const snapshot = readSnapshot(root)
  for (const rel of Object.keys(snapshot.files)) {
    if (!existsSync(join(root, rel))) rels.add(rel)
  }
  enqueuePaths(root, projectId, rels)
}

function enqueueStartupRescanChanges(root: string, projectId: string, config: SourceWatchConfig): void {
  const rules = buildRules(config)
  const rels = new Set<string>()
  const appWritten = new Set<string>()
  const snapshot = readSnapshot(root)
  for (const prefix of ["raw/sources", "wiki", "purpose.md", "schema.md"]) {
    const path = join(root, prefix)
    if (existsSync(path) && statSync(path).isFile()) {
      const rel = relativeWatchPath(root, path, rules, undefined)
      if (rel) {
        const old = snapshot.files[rel]
        const fast = readMetaFast(root, rel)
        if (!old || !fast || old.size !== fast.size || old.mtimeMs !== fast.mtimeMs) rels.add(rel)
      }
    } else if (existsSync(path)) {
      for (const file of walkFiles(root, path)) {
        const rel = relativeWatchPath(root, file, rules, undefined)
        if (!rel) continue
        const old = snapshot.files[rel]
        const fast = readMetaFast(root, rel)
        if (!old || !fast || old.size !== fast.size || old.mtimeMs !== fast.mtimeMs) rels.add(rel)
      }
    }
  }
  for (const rel of Object.keys(snapshot.files)) {
    if (["raw/sources", "wiki", "purpose.md", "schema.md"].some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`))) {
      if (!existsSync(join(root, rel))) rels.add(rel)
    }
  }
  enqueuePaths(root, projectId, rels)
}

function writeTaskMetaToSnapshot(root: string, task: FileChangeTask, meta: FileMeta | null): void {
  const snapshot = readSnapshot(root)
  if (meta) snapshot.files[task.path] = meta
  else delete snapshot.files[task.path]
  writeSnapshot(root, snapshot)
}

function processQueue(root: string, projectId: string): FileChangeTask[] {
  const changedTasks: FileChangeTask[] = []
  for (;;) {
    const queue = readQueue(root)
    const idx = queue.tasks.findIndex((t) => t.projectId === projectId && t.status === "pending")
    if (idx === -1) return changedTasks
    queue.tasks[idx].status = "processing"
    queue.tasks[idx].updatedAt = nowMs()
    const task = { ...queue.tasks[idx] }
    writeQueue(root, queue)

    const meta = readMeta(root, task.path)
    const queue2 = readQueue(root)
    const current = queue2.tasks.find((t) => t.id === task.id)
    if (current && current.status === "processing" && current.updatedAt === task.updatedAt) {
      if (meta) {
        writeTaskMetaToSnapshot(root, task, meta)
        if (current.needsRerun) {
          current.status = "pending"
          current.needsRerun = false
        } else {
          current.status = "done"
        }
        current.error = null
      } else {
        current.status = "failed"
        current.error = "File not found"
        current.retryCount += 1
      }
      current.updatedAt = nowMs()
      changedTasks.push({ ...current })
    }
    const queue3 = readQueue(root)
    const filtered = queue3.tasks.filter((t) => t.status !== "done")
    writeQueue(root, { version: 1, tasks: filtered })
  }
}

function resetProcessingTasks(root: string, projectId: string): void {
  const queue = readQueue(root)
  let changed = false
  queue.tasks = queue.tasks.filter((t) => t.projectId === projectId)
  for (const task of queue.tasks) {
    if (task.status === "processing") {
      task.status = "pending"
      task.needsRerun = false
      task.error = null
      task.updatedAt = nowMs()
      changed = true
    }
  }
  if (changed) writeQueue(root, queue)
}

export function invalidateSnapshotPaths(root: string, paths: string[]): void {
  const rels = paths.map((p) => normalizeRel(p)).filter(Boolean)
  const snapshot = readSnapshot(root)
  for (const rel of rels) delete snapshot.files[rel]
  writeSnapshot(root, snapshot)
}

export function getFileChangeQueue(root: string): FileChangeQueue {
  return readQueue(root)
}

export function retryFileChangeTask(root: string, projectId: string, taskId: string): FileChangeQueue {
  const queue = readQueue(root)
  const now = nowMs()
  for (const task of queue.tasks) {
    if (task.id === taskId && task.projectId === projectId) {
      task.status = "pending"
      task.error = null
      task.retryCount = 0
      task.needsRerun = false
      task.updatedAt = now
    }
  }
  writeQueue(root, queue)
  processQueue(root, projectId)
  return readQueue(root)
}

export function ignoreFileChangeTask(root: string, projectId: string, taskId: string): FileChangeQueue {
  const queue = readQueue(root)
  queue.tasks = queue.tasks.filter((t) => !(t.id === taskId && t.projectId === projectId))
  writeQueue(root, queue)
  return readQueue(root)
}

export function startWatcher(root: string, projectId: string, config?: Partial<SourceWatchConfig> | null): FileChangeRescanResult {
  const normalized = normalizeSourceWatchConfig(config)
  ensureSyncDir(root)
  resetProcessingTasks(root, projectId)
  enqueueStartupRescanChanges(root, projectId, normalized)
  const changedTasks = processQueue(root, projectId)
  const queue = readQueue(root)
  return { queue, changedTasks }
}

export function stopWatcher(): void {
  // No persistent watcher in the web service (EYWA-58 owns that).
}

export function rescanFiles(root: string, projectId: string, config?: Partial<SourceWatchConfig> | null, watchRootsOnly = false): FileChangeRescanResult {
  const normalized = normalizeSourceWatchConfig(config)
  ensureSyncDir(root)
  if (watchRootsOnly) enqueueStartupRescanChanges(root, projectId, normalized)
  else enqueueRescanChanges(root, projectId, normalized)
  const changedTasks = processQueue(root, projectId)
  const queue = readQueue(root)
  return { queue, changedTasks }
}

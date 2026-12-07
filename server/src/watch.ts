// File watching + change queue (G7, ADR-002 §1 / ADR-003 §2.6).
//
// Backend fs-events port of the Rust file_sync.rs semantics: snapshot-based
// change detection (.llm-wiki/file-snapshot.json), a persisted change queue
// (.llm-wiki/file-change-queue.json), debounced fs.watch events, a periodic
// reconciliation rescan, and retry/ignore/invalidate actions. The actual
// ingest work stays client-side (the Rust app emits events; the web client
// polls /changes) — this module owns the queue and the watcher lifecycle.
import { watch, type FSWatcher } from "node:fs"
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync, readdirSync, realpathSync } from "node:fs"
import { join, relative, resolve, extname } from "node:path"
import { resolveProjectPath } from "./paths.js"

export const SNAPSHOT_FILE = ".llm-wiki/file-snapshot.json"
export const QUEUE_FILE = ".llm-wiki/file-change-queue.json"
export const MAX_HASH_BYTES = 32 * 1024 * 1024
export const MAX_RETRY_COUNT = 3
const DEBOUNCE_MS = 700
const LINUX_RESCAN_INTERVAL_MS = 10_000
const OTHER_RESCAN_INTERVAL_MS = 60_000
const WATCH_ROOTS = ["raw/sources", "wiki", "purpose.md", "schema.md"]

export interface FileMeta {
  hash: string | null
  size: number
  mtimeMs: number
}

export interface FileSnapshot {
  version: number
  updatedAt: number
  files: Record<string, FileMeta>
}

export type FileChangeKind = "created" | "modified" | "deleted"
export type FileChangeStatus = "pending" | "processing" | "done" | "failed" | "superseded"

export interface FileChangeTask {
  id: string
  projectId: string
  path: string
  kind: FileChangeKind
  status: FileChangeStatus
  hashBefore?: string | null
  hashAfter?: string | null
  size?: number | null
  mtimeMs?: number | null
  createdAt: number
  updatedAt: number
  retryCount: number
  error?: string | null
  needsRerun: boolean
}

export interface FileChangeQueue {
  version: number
  tasks: FileChangeTask[]
}

export interface FileChangeRescanResult {
  queue: FileChangeQueue
  changedTasks: FileChangeTask[]
}

export interface SourceWatchConfig {
  enabled?: boolean
  autoIngest?: boolean
  includeExtensions?: string[]
  excludeExtensions?: string[]
  excludeDirs?: string[]
  excludeGlobs?: string[]
  maxFileSizeMb?: number
}

const DEFAULT_SOURCE_WATCH_CONFIG: Required<Omit<SourceWatchConfig, "enabled" | "autoIngest">> & { enabled: boolean; autoIngest: boolean } = {
  enabled: true,
  autoIngest: true,
  includeExtensions: [
    "md", "mdx", "txt", "org", "pdf", "doc", "docx", "docm", "ppt", "pps", "pot", "pptx", "pptm",
    "ppsx", "ppsm", "xls", "xlsx", "xlsm", "xlsb", "odt", "odp", "ods", "rtf", "html", "htm", "csv",
    "png", "jpg", "jpeg",
  ],
  excludeExtensions: ["tmp", "temp", "bak", "swp", "part", "partial", "crdownload", "exe", "dll", "so", "dylib", "bin", "iso", "dmg"],
  excludeDirs: [".git", ".svn", ".hg", ".obsidian", ".idea", ".vscode", "node_modules", ".cache", "__pycache__"],
  excludeGlobs: ["~$*", ".~lock.*#", "*.draft.*", "draft-*", "*.private.*"],
  maxFileSizeMb: 100,
}

function normalizeExtList(values: string[] | undefined): string[] {
  return [...new Set((values ?? [])
    .flatMap((v) => v.split(/[,，\n]/))
    .map((v) => v.trim().replace(/^\./, "").toLowerCase())
    .filter(Boolean))]
}

function normalizeList(values: string[] | undefined): string[] {
  return [...new Set((values ?? [])
    .flatMap((v) => v.split(/[,，\n]/))
    .map((v) => v.trim())
    .filter(Boolean))]
}

export function normalizeSourceWatchConfig(config?: Partial<SourceWatchConfig> | null): Required<SourceWatchConfig> {
  const raw = config ?? {}
  return {
    enabled: raw.enabled ?? DEFAULT_SOURCE_WATCH_CONFIG.enabled,
    autoIngest: raw.autoIngest ?? DEFAULT_SOURCE_WATCH_CONFIG.autoIngest,
    includeExtensions: normalizeExtList(raw.includeExtensions ?? DEFAULT_SOURCE_WATCH_CONFIG.includeExtensions),
    excludeExtensions: normalizeExtList(raw.excludeExtensions ?? DEFAULT_SOURCE_WATCH_CONFIG.excludeExtensions),
    excludeDirs: normalizeList(raw.excludeDirs ?? DEFAULT_SOURCE_WATCH_CONFIG.excludeDirs),
    excludeGlobs: normalizeList(raw.excludeGlobs ?? DEFAULT_SOURCE_WATCH_CONFIG.excludeGlobs),
    maxFileSizeMb: Math.max(1, Math.min(4096, raw.maxFileSizeMb ?? DEFAULT_SOURCE_WATCH_CONFIG.maxFileSizeMb)),
  }
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "")
}

function nowMs(): number {
  return Date.now()
}

function stablePathHash(rel: string): string {
  return createHash("md5").update(rel).digest("hex").slice(0, 12)
}

function md5File(path: string): string {
  const hash = createHash("md5")
  hash.update(readFileSync(path))
  return hash.digest("hex")
}

function readMeta(root: string, rel: string): FileMeta | null {
  const path = join(root, rel)
  if (!existsSync(path)) return null
  const stat = statSync(path)
  if (!stat.isFile()) return null
  const size = stat.size
  const mtimeMs = Math.floor(stat.mtimeMs)
  const hash = size <= MAX_HASH_BYTES ? md5File(path) : null
  return { hash, size, mtimeMs }
}

function readMetaFast(root: string, rel: string): FileMeta | null {
  const path = join(root, rel)
  if (!existsSync(path)) return null
  const stat = statSync(path)
  if (!stat.isFile()) return null
  return { hash: null, size: stat.size, mtimeMs: Math.floor(stat.mtimeMs) }
}

function snapshotPath(root: string): string {
  return join(root, SNAPSHOT_FILE)
}

function queuePath(root: string): string {
  return join(root, QUEUE_FILE)
}

export function readSnapshot(root: string): FileSnapshot {
  try {
    const raw = JSON.parse(readFileSync(snapshotPath(root), "utf8"))
    if (raw && typeof raw === "object" && raw.files && typeof raw.files === "object") {
      return { version: 1, updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0, files: raw.files }
    }
  } catch { /* missing or corrupt — start fresh */ }
  return { version: 1, updatedAt: 0, files: {} }
}

function writeSnapshot(root: string, snapshot: FileSnapshot): void {
  mkdirSync(join(root, ".llm-wiki"), { recursive: true })
  writeFileSync(snapshotPath(root), JSON.stringify(snapshot, null, 2))
}

export function readQueue(root: string): FileChangeQueue {
  try {
    const raw = JSON.parse(readFileSync(queuePath(root), "utf8"))
    if (raw && typeof raw === "object" && Array.isArray(raw.tasks)) {
      return { version: typeof raw.version === "number" ? raw.version : 1, tasks: raw.tasks }
    }
  } catch { /* missing or corrupt — start fresh */ }
  return { version: 1, tasks: [] }
}

function writeQueue(root: string, queue: FileChangeQueue): void {
  mkdirSync(join(root, ".llm-wiki"), { recursive: true })
  writeFileSync(queuePath(root), JSON.stringify(queue, null, 2))
}

function ensureSyncDir(root: string): void {
  mkdirSync(join(root, ".llm-wiki"), { recursive: true })
}

function wildcardToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")
  return new RegExp(`^${escaped}$`, "i")
}

function matchesGlob(path: string, pattern: string): boolean {
  const normalized = normalizePath(path)
  const name = normalized.split("/").pop() ?? normalized
  const re = wildcardToRegExp(pattern)
  return re.test(name) || re.test(normalized)
}

function pathMatchesExcludedDir(path: string, excludedDir: string): boolean {
  const normalized = normalizePath(path).toLowerCase()
  const dir = normalizePath(excludedDir).toLowerCase()
  if (!dir) return false
  if (dir.includes("/")) {
    return normalized === dir || normalized.includes(`/${dir}/`) || normalized.startsWith(`${dir}/`)
  }
  return normalized.split("/").some((part) => part === dir)
}

export function isPathAllowedBySourceWatch(rel: string, config: Required<SourceWatchConfig>): boolean {
  const normalized = normalizePath(rel)
  const parts = normalized.split("/").filter(Boolean)
  if (config.excludeDirs.some((dir) => pathMatchesExcludedDir(normalized, dir))) return false
  if (config.excludeGlobs.some((pattern) => matchesGlob(normalized, pattern))) return false
  const name = parts[parts.length - 1] ?? ""
  if (!name || name.startsWith(".")) return false
  const ext = extname(name).replace(/^\./, "").toLowerCase()
  if (ext && config.excludeExtensions.includes(ext)) return false
  if (config.includeExtensions.length > 0 && (!ext || !config.includeExtensions.includes(ext))) return false
  return true
}

function listFilesRecursive(root: string, dir: string): string[] {
  const out: string[] = []
  const walk = (current: string): void => {
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile()) {
        out.push(relative(root, full).replace(/\\/g, "/"))
      }
    }
  }
  walk(dir)
  return out
}

export function collectWatchablePaths(root: string, prefixes: string[], config: Required<SourceWatchConfig>): Set<string> {
  const rels = new Set<string>()
  for (const prefix of prefixes) {
    const path = join(root, prefix)
    if (!existsSync(path)) continue
    const stat = statSync(path)
    if (stat.isFile()) {
      const rel = normalizePath(prefix)
      if (isPathAllowedBySourceWatch(rel, config)) rels.add(rel)
      continue
    }
    for (const rel of listFilesRecursive(root, path)) {
      if (isPathAllowedBySourceWatch(rel, config)) rels.add(rel)
    }
  }
  return rels
}

function mergeKind(existing: FileChangeKind, incoming: FileChangeKind): FileChangeKind {
  if (existing === "deleted" || incoming === "deleted") return "deleted"
  if (existing === "created" || incoming === "created") return "created"
  return "modified"
}

function upsertTask(queue: FileChangeQueue, projectId: string, rel: string, kind: FileChangeKind, old: FileMeta | null, newMeta: FileMeta | null, now: number): void {
  const existing = queue.tasks.find((t) =>
    t.projectId === projectId
    && normalizePath(t.path) === normalizePath(rel)
    && (t.status === "pending" || t.status === "processing" || t.status === "failed"),
  )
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

export function enqueuePaths(root: string, projectId: string, rels: Set<string>): void {
  const snapshot = readSnapshot(root)
  const now = nowMs()
  const changes: Array<{ rel: string; kind: FileChangeKind; old: FileMeta | null; newMeta: FileMeta | null }> = []
  for (const rel of rels) {
    const old = snapshot.files[rel] ?? null
    const newMeta = readMeta(root, rel)
    if (old?.hash === newMeta?.hash && old?.size === newMeta?.size) continue
    const kind: FileChangeKind = old === null && newMeta !== null ? "created"
      : old !== null && newMeta === null ? "deleted"
        : "modified"
    if (old === null && newMeta === null) continue
    changes.push({ rel, kind, old, newMeta })
  }
  if (changes.length === 0) return
  const queue = readQueue(root)
  for (const change of changes) {
    upsertTask(queue, projectId, change.rel, change.kind, change.old, change.newMeta, now)
  }
  writeQueue(root, queue)
}

function writeTaskMetaToSnapshot(root: string, task: FileChangeTask, meta: FileMeta | null): void {
  const snapshot = readSnapshot(root)
  if (meta) snapshot.files[task.path] = meta
  else delete snapshot.files[task.path]
  snapshot.updatedAt = nowMs()
  writeSnapshot(root, snapshot)
}

function processQueue(root: string, projectId: string): FileChangeTask[] {
  const changedTasks: FileChangeTask[] = []
  for (;;) {
    const picked = (() => {
      const queue = readQueue(root)
      const idx = queue.tasks.findIndex((t) => t.projectId === projectId && t.status === "pending")
      if (idx === -1) return null
      queue.tasks[idx].status = "processing"
      queue.tasks[idx].updatedAt = nowMs()
      writeQueue(root, queue)
      return queue.tasks[idx]
    })()
    if (!picked) break

    const meta = (() => {
      try {
        return readMeta(root, picked.path)
      } catch (e) {
        return e as Error
      }
    })()

    const queue = readQueue(root)
    const current = queue.tasks.find((t) => t.id === picked.id)
    if (current && current.status === "processing" && current.updatedAt === picked.updatedAt) {
      if (meta instanceof Error) {
        current.status = "failed"
        current.error = meta.message
        current.retryCount += 1
      } else {
        writeTaskMetaToSnapshot(root, picked, meta)
        if (current.needsRerun) {
          current.status = "pending"
          current.needsRerun = false
        } else {
          current.status = "done"
        }
        current.error = null
      }
      current.updatedAt = nowMs()
      changedTasks.push(picked)
    }
    const remaining = readQueue(root)
    remaining.tasks = remaining.tasks.filter((t) => t.status !== "done")
    writeQueue(root, remaining)
  }
  return changedTasks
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

function enqueueRescanChanges(root: string, projectId: string, config: Required<SourceWatchConfig>, prefixes: string[]): void {
  ensureSyncDir(root)
  const rels = collectWatchablePaths(root, prefixes, config)
  const snapshot = readSnapshot(root)
  for (const rel of Object.keys(snapshot.files)) {
    if (prefixes.some((p) => rel === p || rel.startsWith(`${p}/`)) && !existsSync(join(root, rel))) {
      rels.add(rel)
    }
  }
  enqueuePaths(root, projectId, rels)
}

export function rescanProjectFiles(
  root: string,
  projectId: string,
  sourceWatchConfig?: Partial<SourceWatchConfig> | null,
  watchRootsOnly = false,
): FileChangeRescanResult {
  const config = normalizeSourceWatchConfig(sourceWatchConfig)
  ensureSyncDir(root)
  const prefixes = watchRootsOnly ? ["raw/sources", "wiki", "purpose.md", "schema.md"] : ["."]
  enqueueRescanChanges(root, projectId, config, prefixes)
  const changedTasks = processQueue(root, projectId)
  const queue = readQueue(root)
  return { queue, changedTasks }
}

export function startWatcher(
  root: string,
  projectId: string,
  sourceWatchConfig?: Partial<SourceWatchConfig> | null,
): FileChangeRescanResult {
  const config = normalizeSourceWatchConfig(sourceWatchConfig)
  ensureSyncDir(root)
  resetProcessingTasks(root, projectId)
  enqueueRescanChanges(root, projectId, config, ["raw/sources", "wiki", "purpose.md", "schema.md"])
  const changedTasks = processQueue(root, projectId)

  const state = getWatcherState(root)
  if (state.watcher) {
    try { state.watcher.close() } catch { /* already closed */ }
  }
  const generation = (state.generation ?? 0) + 1
  state.generation = generation
  state.projectId = projectId
  state.projectPath = root
  state.config = config

  let pending = new Set<string>()
  let debounceTimer: ReturnType<typeof setTimeout> | undefined
  let lastRescan = nowMs()

  const flush = (): void => {
    const paths = [...pending]
    pending = new Set()
    if (paths.length === 0) return
    try {
      const rels = new Set<string>()
      for (const p of paths) {
        const rel = relative(root, p).replace(/\\/g, "/")
        if (!rel || rel.startsWith("..")) continue
        if (!isPathAllowedBySourceWatch(rel, config)) continue
        rels.add(rel)
      }
      if (rels.size === 0) return
      enqueuePaths(root, projectId, rels)
      processQueue(root, projectId)
    } catch (e) {
      console.error("[file-sync] change handling failed:", e)
    }
  }

  const scheduleFlush = (): void => {
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(flush, DEBOUNCE_MS)
  }

  const rescanInterval = process.platform === "linux" ? LINUX_RESCAN_INTERVAL_MS : OTHER_RESCAN_INTERVAL_MS
  const periodicTimer = setInterval(() => {
    if (getWatcherState(root).generation !== generation) return
    lastRescan = nowMs()
    try {
      enqueueRescanChanges(root, projectId, config, process.platform === "linux"
        ? ["raw/sources", "wiki", "purpose.md", "schema.md"]
        : ["raw/sources"])
      processQueue(root, projectId)
    } catch (e) {
      console.error("[file-sync] periodic rescan failed:", e)
    }
  }, rescanInterval)
  periodicTimer.unref?.()

  try {
    const watcher = watch(root, { recursive: true }, (_eventType, filename) => {
      if (getWatcherState(root).generation !== generation) return
      if (!filename) {
        // Root-level event — rescan the watched roots.
        try {
          enqueueRescanChanges(root, projectId, config, ["raw/sources", "wiki", "purpose.md", "schema.md"])
          processQueue(root, projectId)
        } catch (e) {
          console.error("[file-sync] root event rescan failed:", e)
        }
        return
      }
      const full = join(root, filename)
      pending.add(full)
      scheduleFlush()
    })
    state.watcher = watcher
    state.periodicTimer = periodicTimer
    state.debounceTimer = debounceTimer
  } catch (e) {
    // fs.watch with recursive:true is not supported on all platforms —
    // fall back to a periodic-rescan-only watcher.
    console.error("[file-sync] recursive fs.watch unavailable, falling back to periodic rescan:", e)
    state.watcher = null
    state.periodicTimer = periodicTimer
  }

  const queue = readQueue(root)
  return { queue, changedTasks }
}

export function stopWatcher(root: string): void {
  const state = getWatcherState(root)
  state.generation = (state.generation ?? 0) + 1
  if (state.watcher) {
    try { state.watcher.close() } catch { /* already closed */ }
    state.watcher = null
  }
  if (state.periodicTimer) {
    clearInterval(state.periodicTimer)
    state.periodicTimer = undefined
  }
  if (state.debounceTimer) {
    clearTimeout(state.debounceTimer)
    state.debounceTimer = undefined
  }
  state.projectId = undefined
  state.projectPath = undefined
  state.config = undefined
}

export function invalidateSnapshotPaths(root: string, paths: string[]): void {
  // Snapshot keys are project-relative. EYWA-103: the client may send
  // absolute paths (it composes them from the project root), so rebase each
  // path through the project-path contract. Paths outside the root cannot
  // match any snapshot key and are skipped — invalidation is best-effort.
  const rels: string[] = []
  for (const p of paths) {
    try {
      const { rel } = resolveProjectPath(root, p)
      if (rel) rels.push(rel)
    } catch {
      // Outside the project root — nothing to invalidate.
    }
  }
  const snapshot = readSnapshot(root)
  for (const rel of rels) delete snapshot.files[rel]
  snapshot.updatedAt = nowMs()
  writeSnapshot(root, snapshot)
}

export function getChangeQueue(root: string): FileChangeQueue {
  return readQueue(root)
}

export function retryTask(root: string, projectId: string, taskId: string): FileChangeQueue {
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

export function ignoreTask(root: string, projectId: string, taskId: string): FileChangeQueue {
  const queue = readQueue(root)
  queue.tasks = queue.tasks.filter((t) => !(t.id === taskId && t.projectId === projectId))
  writeQueue(root, queue)
  return readQueue(root)
}

// ── watcher registry (one watcher per project root) ─────────────────────────

interface WatcherState {
  watcher: FSWatcher | null
  periodicTimer?: ReturnType<typeof setInterval>
  debounceTimer?: ReturnType<typeof setTimeout>
  generation: number
  projectId?: string
  projectPath?: string
  config?: Required<SourceWatchConfig>
}

const watcherStates = new Map<string, WatcherState>()

function getWatcherState(root: string): WatcherState {
  const key = resolve(root)
  let state = watcherStates.get(key)
  if (!state) {
    state = { watcher: null, generation: 0 }
    watcherStates.set(key, state)
  }
  return state
}

export function stopAllWatchers(): void {
  for (const [, state] of watcherStates) {
    if (state.watcher) {
      try { state.watcher.close() } catch { /* ignore */ }
      state.watcher = null
    }
    if (state.periodicTimer) {
      clearInterval(state.periodicTimer)
      state.periodicTimer = undefined
    }
    if (state.debounceTimer) {
      clearTimeout(state.debounceTimer)
      state.debounceTimer = undefined
    }
  }
  watcherStates.clear()
}

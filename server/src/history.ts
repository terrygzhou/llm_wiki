// File history (G8, ADR-002 §1 / ADR-003 §2.6).
//
// Server-side port of the Rust file_history.rs semantics: per-file version
// snapshots stored under .llm-wiki/history/<fnv-hash>.json, settings under
// .llm-wiki/history-settings.json, stats/clear/restore over the same store.
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync, readdirSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { resolveProjectPath } from "./paths.js"

export const MAX_HISTORY_CONTENT_BYTES = 512 * 1024
export const DEFAULT_ENTRIES_PER_FILE = 10
export const MAX_ENTRIES_PER_FILE = 30
export const MAX_HISTORY_STORE_BYTES = 128 * 1024 * 1024
export const MAX_HISTORY_STORE_FILES = 2048

export interface FileHistoryEntry {
  id: string
  path: string
  timestamp: number
  author: string
  tool: string
  content: string
}

export interface FileHistoryStats {
  bytes: number
  files: number
  entries: number
}

export interface FileHistorySettings {
  enabled: boolean
  maxVersionsPerFile: number
}

export function defaultSettings(): FileHistorySettings {
  return { enabled: false, maxVersionsPerFile: DEFAULT_ENTRIES_PER_FILE }
}

export function normalizeSettings(settings: Partial<FileHistorySettings> | null | undefined): FileHistorySettings {
  const raw = settings ?? {}
  const maxVersionsPerFile = Number.isFinite(raw.maxVersionsPerFile)
    ? Math.max(1, Math.min(MAX_ENTRIES_PER_FILE, Math.floor(raw.maxVersionsPerFile as number)))
    : DEFAULT_ENTRIES_PER_FILE
  return { enabled: raw.enabled === true, maxVersionsPerFile }
}

function historySettingsPath(root: string): string {
  return join(root, ".llm-wiki", "history-settings.json")
}

function historyDir(root: string): string {
  return join(root, ".llm-wiki", "history")
}

function historyKey(rel: string): string {
  // FNV-1a 64-bit, stable across toolchains (matches the Rust side).
  let hash = 0xcbf29ce484222325n
  for (const byte of Buffer.from(rel, "utf8")) {
    hash ^= BigInt(byte)
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return hash.toString(16).padStart(16, "0")
}

function historyFilePath(root: string, rel: string): string {
  return join(historyDir(root), `${historyKey(rel)}.json`)
}

export function readSettings(root: string): FileHistorySettings {
  try {
    const raw = JSON.parse(readFileSync(historySettingsPath(root), "utf8"))
    return normalizeSettings(raw)
  } catch {
    return defaultSettings()
  }
}

export function writeSettings(root: string, settings: Partial<FileHistorySettings>): FileHistorySettings {
  const normalized = normalizeSettings(settings)
  mkdirSync(join(root, ".llm-wiki"), { recursive: true })
  writeFileSync(historySettingsPath(root), JSON.stringify(normalized, null, 2))
  return normalized
}

function readEntries(root: string, rel: string): FileHistoryEntry[] {
  try {
    const raw = JSON.parse(readFileSync(historyFilePath(root, rel), "utf8"))
    if (!Array.isArray(raw)) return []
    return raw.filter((e) => e && typeof e === "object" && typeof e.id === "string" && typeof e.content === "string")
  } catch {
    return []
  }
}

export function listFileHistory(root: string, filePath: string): FileHistoryEntry[] {
  // EYWA-103: resolve once at the boundary so the FNV key is the project
  // relative path regardless of whether the caller passed an absolute or
  // relative path — otherwise records and listings key differently.
  return readEntries(root, resolveProjectPath(root, filePath).rel)
}

export function restoreFileHistory(root: string, filePath: string, entryId: string): string {
  const { abs: target, rel } = resolveProjectPath(root, filePath)
  const entries = readEntries(root, rel)
  const entry = entries.find((e) => e.id === entryId)
  if (!entry) throw Object.assign(new Error(`History entry not found: ${entryId}`), { status: 404 })
  mkdirSync(join(target, ".."), { recursive: true })
  writeFileSync(target, entry.content)
  return entry.content
}

export function getFileHistoryStats(root: string): FileHistoryStats {
  const dir = historyDir(root)
  let bytes = 0
  let files = 0
  let entries = 0
  if (!existsSync(dir)) return { bytes: 0, files: 0, entries: 0 }
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue
    const path = join(dir, file)
    try {
      const stat = statSync(path)
      bytes += stat.size
      const raw = JSON.parse(readFileSync(path, "utf8"))
      if (Array.isArray(raw)) {
        files += 1
        entries += raw.length
      }
    } catch { /* skip corrupt entry */ }
  }
  return { bytes, files, entries }
}

export function clearFileHistory(root: string): void {
  const dir = historyDir(root)
  if (!existsSync(dir)) return
  for (const file of readdirSync(dir)) {
    try { unlinkSync(join(dir, file)) } catch { /* ignore */ }
  }
}

/** Record a new version of a file. Returns the created entry, or null when
 * history is disabled or the content is unchanged. */
export function recordFileVersion(root: string, filePath: string, content: string, author: string, tool: string): FileHistoryEntry | null {
  const settings = readSettings(root)
  if (!settings.enabled) return null
  const rel = resolveProjectPath(root, filePath).rel
  const entries = readEntries(root, rel)
  const last = entries[entries.length - 1]
  if (last && last.content === content) return null
  const entry: FileHistoryEntry = {
    id: `hist_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
    path: rel,
    timestamp: Date.now(),
    author,
    tool,
    content: content.length > MAX_HISTORY_CONTENT_BYTES ? content.slice(0, MAX_HISTORY_CONTENT_BYTES) : content,
  }
  entries.push(entry)
  const max = settings.maxVersionsPerFile
  const trimmed = entries.slice(Math.max(0, entries.length - max))
  mkdirSync(historyDir(root), { recursive: true })
  writeFileSync(historyFilePath(root, rel), JSON.stringify(trimmed, null, 2))
  return entry
}

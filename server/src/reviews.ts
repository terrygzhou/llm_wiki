// Review items (.llm-wiki/review.json) — ADR-003 §2.10.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { join, dirname } from "node:path"
import { createHash } from "node:crypto"

export interface ReviewQuery {
  status: "unresolved" | "resolved" | "all"
  itemType: string | null
  limit: number
}

export const DEFAULT_MAX_REVIEWS = 200
export const HARD_MAX_REVIEWS = 1000

export function parseReviewQuery(query: string): ReviewQuery {
  const params = new URLSearchParams(query)
  const statusRaw = params.get("status") ?? "unresolved"
  let status: ReviewQuery["status"]
  if (statusRaw === "unresolved" || statusRaw === "pending") status = "unresolved"
  else if (statusRaw === "resolved") status = "resolved"
  else if (statusRaw === "all") status = "all"
  else throw { status: 400, message: `Invalid review status '${statusRaw}'. Expected unresolved, resolved, or all` }
  const itemType = params.get("type")?.trim() || null
  const limit = Math.min(Math.max(parseInt(params.get("limit") ?? String(DEFAULT_MAX_REVIEWS), 10) || DEFAULT_MAX_REVIEWS, 1), HARD_MAX_REVIEWS)
  return { status, itemType, limit }
}

function normalizeReviewTitle(title: string): string {
  const trimmed = title.trimStart()
  const lower = trimmed.toLowerCase()
  let rest = trimmed
  for (const prefix of [
    "missing page", "missing-page", "missingpage",
    "duplicate page", "duplicate-page", "duplicatepage",
    "possible duplicate", "possible-duplicate", "possibleduplicate",
    "缺失页面", "缺少页面", "重复页面", "疑似重复",
  ]) {
    if (!lower.startsWith(prefix)) continue
    const suffix = trimmed.slice(prefix.length)
    const delimiter = suffix.charAt(0)
    if (delimiter === ":" || delimiter === "：") {
      rest = suffix.slice(delimiter.length).trimStart()
      break
    }
  }
  return rest.split(/\s+/).filter(Boolean).join(" ").toLowerCase()
}

function reviewIdForParts(itemType: string, title: string): string {
  const key = `${itemType}::${normalizeReviewTitle(title)}`
  // FNV-1a 32-bit, matching the Rust implementation's stable id.
  let h = 0x811c9dc5
  for (let i = 0; i < key.length; i++) {
    const unit = key.charCodeAt(i)
    h ^= unit
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return `review-${h.toString(16).padStart(8, "0")}`
}

function stableReviewId(item: Record<string, unknown>): string | null {
  const type = typeof item.type === "string" ? item.type : null
  const title = typeof item.title === "string" ? item.title : null
  if (!type || !title) return null
  return reviewIdForParts(type, title)
}

function reviewIdMatches(item: Record<string, unknown>, requestedId: string): boolean {
  return item.id === requestedId || stableReviewId(item) === requestedId
}

function copyStringField(item: Record<string, unknown>, out: Record<string, unknown>, key: string): void {
  if (typeof item[key] === "string") out[key] = item[key]
}

function copyStringArrayField(item: Record<string, unknown>, out: Record<string, unknown>, key: string): void {
  const values = item[key]
  if (!Array.isArray(values)) return
  out[key] = values.filter((v): v is string => typeof v === "string")
}

function copyReviewOptions(item: Record<string, unknown>, out: Record<string, unknown>): void {
  const values = item.options
  if (!Array.isArray(values)) return
  const options = values
    .filter((o): o is Record<string, unknown> => !!o && typeof o === "object" && !Array.isArray(o))
    .map((o) => {
      const sanitized: Record<string, unknown> = {}
      if (typeof o.label === "string") sanitized.label = o.label
      if (typeof o.action === "string") sanitized.action = o.action
      return sanitized
    })
    .filter((o) => Object.keys(o).length > 0)
  out.options = options
}

function sanitizeReviewItem(item: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const stableId = stableReviewId(item)
  if (stableId) out.id = stableId
  else copyStringField(item, out, "id")
  copyStringField(item, out, "type")
  copyStringField(item, out, "title")
  copyStringField(item, out, "description")
  copyStringField(item, out, "sourcePath")
  copyStringArrayField(item, out, "affectedPages")
  copyStringArrayField(item, out, "searchQueries")
  copyReviewOptions(item, out)
  if (typeof item.resolved === "boolean") out.resolved = item.resolved
  copyStringField(item, out, "resolvedAction")
  if (typeof item.createdAt === "number" && Number.isFinite(item.createdAt)) out.createdAt = item.createdAt
  return out
}

function mergeSanitizedReview(existing: Record<string, unknown>, incoming: Record<string, unknown>): void {
  const resolved = (existing.resolved === true) || (incoming.resolved === true)
  existing.resolved = resolved
  if (resolved && existing.resolvedAction === undefined && typeof incoming.resolvedAction === "string") {
    existing.resolvedAction = incoming.resolvedAction
  }
  for (const key of ["description", "sourcePath"]) {
    const existingEmpty = typeof existing[key] !== "string" || (existing[key] as string).length === 0
    if (existingEmpty && typeof incoming[key] === "string") existing[key] = incoming[key]
  }
  for (const key of ["affectedPages", "searchQueries"]) {
    const values = Array.isArray(existing[key]) ? [...(existing[key] as string[])] : []
    for (const v of (Array.isArray(incoming[key]) ? incoming[key] : [])) {
      if (typeof v === "string" && !values.includes(v)) values.push(v)
    }
    if (values.length > 0) existing[key] = values
  }
  const options = Array.isArray(existing.options) ? [...(existing.options as Record<string, unknown>[])] : []
  for (const option of (Array.isArray(incoming.options) ? incoming.options : [])) {
    const action = (option as Record<string, unknown>)?.action
    const already = options.some((o) => o.action === action)
    if (!already) options.push(option as Record<string, unknown>)
  }
  if (options.length > 0) existing.options = options
  if (typeof incoming.createdAt === "number") {
    const existingCreated = typeof existing.createdAt === "number" ? existing.createdAt : incoming.createdAt
    existing.createdAt = Math.min(existingCreated, incoming.createdAt)
  }
}

function reviewFilePath(projectPath: string): string {
  return join(projectPath, ".llm-wiki", "review.json")
}

function readRawReviewArray(path: string): Record<string, unknown>[] | null {
  let raw: string
  try {
    raw = readFileSync(path, "utf8")
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null
    throw { status: 500, message: `Failed to read review state: ${(e as Error).message}` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (e) {
    throw { status: 500, message: `Invalid review state JSON: ${(e as Error).message}` }
  }
  if (!Array.isArray(parsed)) throw { status: 500, message: "Invalid review state JSON: expected an array" }
  return parsed as Record<string, unknown>[]
}

function writeRawReviewArray(path: string, parsed: unknown[]): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(parsed, null, 2))
}

export function loadReviewItems(projectPath: string, query: ReviewQuery): Record<string, unknown>[] {
  const items = readRawReviewArray(reviewFilePath(projectPath))
  if (!items) return []
  const normalized: Record<string, unknown>[] = []
  const indexById = new Map<string, number>()
  for (const item of items) {
    const sanitized = sanitizeReviewItem(item)
    const id = typeof sanitized.id === "string" ? sanitized.id : null
    if (id !== null) {
      const existingIdx = indexById.get(id)
      if (existingIdx !== undefined) {
        mergeSanitizedReview(normalized[existingIdx], sanitized)
        continue
      }
      indexById.set(id, normalized.length)
    }
    normalized.push(sanitized)
  }
  const out: Record<string, unknown>[] = []
  for (const item of normalized) {
    const resolved = item.resolved === true
    if (query.status === "unresolved" && resolved) continue
    if (query.status === "resolved" && !resolved) continue
    if (query.itemType && item.type !== query.itemType) continue
    if (out.length >= query.limit) break
    out.push(item)
  }
  return out
}

function applyResolution(item: Record<string, unknown>, resolved: boolean, action: string | null): void {
  item.resolved = resolved
  if (!resolved) delete item.resolvedAction
  else if (action) item.resolvedAction = action
}

export function patchReviewItem(projectPath: string, reviewId: string, resolved: boolean, action: string | null): boolean {
  const path = reviewFilePath(projectPath)
  const items = readRawReviewArray(path)
  if (!items) return false
  let found = false
  for (const item of items) {
    if (!reviewIdMatches(item, reviewId)) continue
    applyResolution(item, resolved, action)
    const stableId = stableReviewId(item)
    if (stableId) item.id = stableId
    found = true
  }
  if (!found) return false
  writeRawReviewArray(path, items)
  return true
}

export function resolveReviewItems(projectPath: string, ids: string[], action: string | null): { resolved: string[]; notFound: string[] } {
  const path = reviewFilePath(projectPath)
  const items = readRawReviewArray(path)
  if (!items) return { resolved: [], notFound: [...ids] }
  const found = new Set<string>()
  for (const item of items) {
    const rawId = typeof item.id === "string" ? item.id : null
    const stableId = stableReviewId(item)
    const matched = ids.find((id) => rawId === id || stableId === id)
    if (!matched) continue
    applyResolution(item, true, action)
    if (stableId) item.id = stableId
    found.add(matched)
  }
  if (found.size > 0) writeRawReviewArray(path, items)
  return {
    resolved: ids.filter((id) => found.has(id)),
    notFound: ids.filter((id) => !found.has(id)),
  }
}

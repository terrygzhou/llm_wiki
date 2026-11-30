// Wiki page write (ADR-003 §2.3) — verified atomic write.
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync, renameSync, unlinkSync } from "node:fs"
import { join, dirname, basename } from "node:path"
import { safeJoin, normalizeRel } from "./files.js"

export const MAX_WRITE_PAGE_BYTES = 2 * 1024 * 1024

function validatePathSegment(segment: string): void {
  if (!segment || segment === "." || segment === "..") throw { status: 400, message: "wiki.write_page path must stay inside the project" }
  if (/[<>:"|?*]/.test(segment)) throw { status: 400, message: `wiki.write_page path segment contains invalid characters: ${segment}` }
}

export function normalizeWikiWritePath(relPath: string): string {
  const trimmed = relPath.trim()
  if (trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    throw { status: 400, message: "wiki.write_page path must stay inside the project" }
  }
  const rel = normalizeRel(trimmed)
  const lower = rel.toLowerCase()
  if (!lower.startsWith("wiki/") || !lower.endsWith(".md")) {
    throw { status: 400, message: "wiki.write_page path must be a Markdown file under wiki/" }
  }
  if (lower.split("/").some((segment) => segment.startsWith("."))) {
    throw { status: 400, message: "wiki.write_page cannot write hidden paths" }
  }
  if (rel.split("/").some((segment) => segment === ".." || segment === ".")) {
    throw { status: 400, message: "wiki.write_page path must stay inside the project" }
  }
  for (const segment of rel.split("/")) validatePathSegment(segment)
  return rel
}

function atomicReplaceFile(path: string, content: Buffer): void {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, content)
  renameSync(tmp, path)
}

export interface VerifiedWikiWriteOutput {
  path: string
  bytes: number
  allowOverwrite: boolean
  verified: boolean
  existedBefore: boolean
}

export function writeWikiPageVerified(projectPath: string, relPath: string, content: string, allowOverwrite: boolean): VerifiedWikiWriteOutput {
  if (Buffer.byteLength(content, "utf8") > MAX_WRITE_PAGE_BYTES) {
    throw { status: 400, message: "wiki.write_page content is too large" }
  }
  const rel = normalizeWikiWritePath(relPath)
  const path = safeJoin(projectPath, rel)
  mkdirSync(dirname(path), { recursive: true })
  if (existsSync(path) && !allowOverwrite) {
    throw { status: 409, message: "wiki.write_page refuses to overwrite an existing page without allowOverwrite=true" }
  }
  if (existsSync(path) && statSync(path).isSymbolicLink()) {
    throw { status: 400, message: "wiki.write_page refuses to overwrite a symlink" }
  }
  const existedBefore = existsSync(path)
  const previous = existedBefore ? readFileSync(path) : null
  atomicReplaceFile(path, Buffer.from(content, "utf8"))
  const persisted = readFileSync(path)
  if (!persisted.equals(Buffer.from(content, "utf8"))) {
    try {
      if (previous) atomicReplaceFile(path, previous)
      else unlinkSync(path)
    } catch { /* best effort */ }
    throw { status: 500, message: "Persisted wiki page did not match the requested content; the previous state was restored" }
  }
  return {
    path: rel,
    bytes: Buffer.byteLength(content, "utf8"),
    allowOverwrite,
    verified: true,
    existedBefore,
  }
}

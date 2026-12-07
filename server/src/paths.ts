// Canonical project-path resolution (EYWA-103 path contract).
//
// Every project-scoped file endpoint accepts either a project-relative path
// ("wiki/page.md") or an absolute path that resolves inside the project root
// ("/home/user/proj/wiki/page.md"). This exists because the web client
// (WebPlatform) passes absolute paths everywhere — the knowledge tree, the
// ingest pipeline, and project identity all compose paths from the project
// root — while the desktop (Tauri) commands have always done the same.
//
// The old server-side normalizers stripped leading slashes, which silently
// rebased absolute paths *inside* the root: reads 404'd (the knowledge tree
// showed "No wiki pages yet") and writes created nested mirror trees under
// the project root (data corruption on every project open). The contract is
// now: absolute-in-root paths are rebased to their project-relative form,
// absolute-outside-root and traversal paths are rejected with
// 400 + "path must stay inside the project root" (ADR-003).
//
// Containment is checked lexically and via realpath (deepest existing
// ancestor) so symlinked roots (/tmp → /private/tmp) and symlink escapes
// are both handled.
import { realpathSync } from "node:fs"
import { resolve, relative, sep, dirname, basename } from "node:path"

export const PATH_ESCAPE_MESSAGE = "path must stay inside the project root"

export interface ResolvedProjectPath {
  /** Absolute filesystem path (POSIX separators). */
  abs: string
  /** Project-relative path with forward slashes; "" for the root itself. */
  rel: string
}

function httpError(status: number, message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status })
}

function normalizeSeparators(path: string): string {
  return path.replace(/\\/g, "/")
}

function isAbsoluteForm(input: string): boolean {
  return input.startsWith("/") || /^[a-zA-Z]:\//.test(input)
}

function isInside(base: string, target: string): boolean {
  return target === base || target.startsWith(base.endsWith(sep) ? base : base + sep)
}

/**
 * realpath of the deepest existing ancestor of `target`, plus the not-yet
 * existing segments below it. Returns null when nothing resolves.
 */
function realpathWithTail(target: string): { real: string; tail: string[] } | null {
  const tail: string[] = []
  let cursor = target
  for (;;) {
    try {
      return { real: realpathSync(cursor), tail }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return null
      const parent = dirname(cursor)
      if (parent === cursor) return null
      tail.unshift(basename(cursor))
      cursor = parent
    }
  }
}

/**
 * Resolve a client-supplied path against a project root.
 *
 * - Relative input ("wiki/page.md", "." , "") is resolved under the root;
 *   ".." segments are rejected.
 * - Absolute input is accepted only when it resolves inside the root; it is
 *   rebased to its project-relative form. Outside-root input throws a 400.
 *
 * Throws errors carrying `.status` (400 for escapes/traversal) so HTTP
 * handlers map them without extra plumbing.
 */
export function resolveProjectPath(root: string, input: string): ResolvedProjectPath {
  const rootResolved = resolve(root)
  let rootReal = rootResolved
  let rootExists = true
  try {
    rootReal = realpathSync(rootResolved)
  } catch {
    // Project root does not exist (yet); fall back to lexical containment.
    rootExists = false
  }

  const trimmed = normalizeSeparators(input).trim().replace(/\/+$/, "")

  // Empty / "." → the project root itself.
  if (trimmed === "" || trimmed === ".") {
    return { abs: rootResolved, rel: "" }
  }

  let abs: string
  let rel: string

  if (isAbsoluteForm(trimmed)) {
    abs = resolve(trimmed)
    if (isInside(rootResolved, abs)) {
      rel = relative(rootResolved, abs)
    } else if (isInside(rootReal, abs)) {
      // Root reached through a symlink: rebase against the realpath form.
      rel = relative(rootReal, abs)
    } else {
      // Neither lexical form matches. The path may still be inside the root
      // when the root itself is symlinked (e.g. /var vs /private/var):
      // rebase through the deepest existing ancestor's realpath.
      const ancestor = realpathWithTail(abs)
      const relFromAncestor =
        ancestor !== null && isInside(rootReal, ancestor.real)
          ? [...relative(rootReal, ancestor.real).split("/").filter(Boolean), ...ancestor.tail].join("/")
          : null
      if (relFromAncestor === null) {
        throw httpError(400, PATH_ESCAPE_MESSAGE)
      }
      rel = relFromAncestor
    }
  } else {
    const parts = trimmed.split("/").filter((part) => part !== "" && part !== ".")
    if (parts.some((part) => part === "..")) {
      throw httpError(400, PATH_ESCAPE_MESSAGE)
    }
    rel = parts.join("/")
    abs = resolve(rootResolved, rel)
  }

  // Security backstop: the realpath form of the target must stay inside the
  // root (catches symlinked components pointing outside the project). Only
  // meaningful when the root exists; otherwise lexical containment above is
  // the only available check (an ancestor walk would stop above the root).
  if (rootExists) {
    const targetReal = realpathWithTail(abs)
    if (targetReal !== null && !isInside(rootReal, targetReal.real)) {
      throw httpError(400, PATH_ESCAPE_MESSAGE)
    }
  }

  if (rel === ".." || rel.startsWith("../")) {
    throw httpError(400, PATH_ESCAPE_MESSAGE)
  }

  return { abs: normalizeSeparators(abs), rel: normalizeSeparators(rel) }
}
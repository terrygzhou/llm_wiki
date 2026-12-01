import { getFileName, isAbsolutePath, normalizePath } from "@/lib/utils/path-utils"
import { getFileCategory, getFileExtension } from "@/lib/utils/file-types"

/**
 * Shared path helpers for the chat panel + message blocks.
 *
 * Previously duplicated across `chat-panel.tsx` and `chat-message.tsx`
 * (each module kept a private copy). The M3 split made that duplication
 * the source of drift, so both now import from here.
 */

export function projectAbsolutePath(projectPath: string, path: string): string {
  const pp = normalizePath(projectPath)
  const normalized = normalizePath(path)
  if (normalized.startsWith(`${pp}/`)) return normalized
  if (isAbsolutePath(normalized)) return normalized
  return `${pp}/${normalized.replace(/^\/+/, "")}`
}

export function isAgentWorkspacePath(filePath: string): boolean {
  return normalizePath(filePath).split("/").includes("agent-workspace")
}

export function isGeneratedOutputImage(filePath: string): boolean {
  const category = getFileCategory(filePath)
  return category === "image" || (getFileExtension(filePath) === "svg" && isAgentWorkspacePath(filePath))
}

export function isAbortLikeError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === "AbortError") return true
  if (!(err instanceof Error)) return false
  return err.name === "AbortError" || /abort|cancel/i.test(err.message)
}

export function getBaseName(filePath: string): string {
  return getFileName(filePath.replace(/^wiki\//, "").replace(/\.md$/i, ""))
}

export function commonDirectory(paths: string[]): string | null {
  const normalized = paths.map(normalizePath)
  const directories = normalized
    .map((path) => path.replace(/\/+$/g, ""))
    .map((path) => {
      const idx = path.lastIndexOf("/")
      return idx <= 0 ? path : path.slice(0, idx)
    })
    .filter((dir) => dir.trim().length > 0)
  if (directories.length === 0) return null
  const firstParts = directories[0].split("/")
  let commonLength = firstParts.length
  for (const dir of directories.slice(1)) {
    const parts = dir.split("/")
    commonLength = Math.min(commonLength, parts.length)
    for (let i = 0; i < commonLength; i += 1) {
      if (firstParts[i] !== parts[i]) {
        commonLength = i
        break
      }
    }
  }
  return firstParts.slice(0, commonLength).join("/") || null
}

import { platform, desktopOnly } from "@/lib/platform"
import type { FileNode, WikiProject } from "@/types/wiki"
import { ensureProjectId, upsertProjectInfo } from "@/lib/utils/project-identity"
import { isAbsolutePath } from "@/lib/utils/path-utils"

export async function readFile(
  path: string,
  options?: { extractImages?: boolean },
): Promise<string> {
  return platform.fs.readFile(path, options)
}

export async function writeFile(path: string, contents: string): Promise<void> {
  assertAbsoluteFsPath("writeFile", path)
  return platform.fs.writeFile(path, contents)
}

export async function writeFileBase64(path: string, base64: string): Promise<void> {
  assertAbsoluteFsPath("writeFileBase64", path)
  return platform.fs.writeFileBase64(path, base64)
}

export async function writeFileAtomic(path: string, contents: string): Promise<void> {
  assertAbsoluteFsPath("writeFileAtomic", path)
  return platform.fs.writeFileAtomic(path, contents)
}

/**
 * List a directory tree. Dot-prefixed entries (`.claude`, `.env`,
 * `.llm-wiki`, …) are hidden by default; pass `includeHidden: true`
 * only for the `raw/sources` content area, where dotfolders are
 * legitimate user-added sources. See `entry_is_visible` in fs.rs.
 */
export interface ListDirectoryOptions {
  includeHidden?: boolean
  maxDepth?: number
}

// In-flight dedupe only: entries are removed when the request settles. Each
// caller receives its own tree copy when a request is actually shared, so
// accidental in-place mutations do not leak across concurrent waiters.
interface PendingListDirectory {
  request: Promise<FileNode[]>
  shared: boolean
}

const pendingListDirectory = new Map<string, PendingListDirectory>()

function cloneFileNodes(nodes: FileNode[]): FileNode[] {
  return nodes.map((node) => ({
    ...node,
    children: node.children ? cloneFileNodes(node.children) : node.children,
  }))
}

export async function listDirectory(
  path: string,
  includeHiddenOrOptions: boolean | ListDirectoryOptions = false,
): Promise<FileNode[]> {
  const options =
    typeof includeHiddenOrOptions === "boolean"
      ? { includeHidden: includeHiddenOrOptions }
      : includeHiddenOrOptions
  const includeHidden = options.includeHidden ?? false
  const maxDepth = options.maxDepth
  const requestKey = JSON.stringify([path, includeHidden, maxDepth ?? null])
  const pending = pendingListDirectory.get(requestKey)
  if (pending) {
    pending.shared = true
    return pending.request.then(cloneFileNodes)
  }

  const request = platform.fs.listDirectory(path, {
    includeHidden,
    maxDepth,
  }).finally(() => {
    pendingListDirectory.delete(requestKey)
  })
  const entry: PendingListDirectory = { request, shared: false }
  pendingListDirectory.set(requestKey, entry)
  return request.then((nodes) => (entry.shared ? cloneFileNodes(nodes) : nodes))
}

export async function copyFile(
  source: string,
  destination: string
): Promise<void> {
  return platform.fs.copyFile(source, destination)
}

export async function copyDirectory(
  source: string,
  destination: string
): Promise<string[]> {
  return platform.fs.copyDirectory(source, destination)
}

export async function preprocessFile(path: string): Promise<string> {
  return platform.fs.preprocessFile(path)
}

export async function deleteFile(path: string): Promise<void> {
  return platform.fs.deleteFile(path)
}

export async function findRelatedWikiPages(
  projectPath: string,
  sourceName: string
): Promise<string[]> {
  return platform.fs.findRelatedWikiPages(projectPath, sourceName)
}

export async function createDirectory(path: string): Promise<void> {
  assertAbsoluteFsPath("createDirectory", path)
  return platform.fs.createDirectory(path)
}

export async function fileExists(path: string): Promise<boolean> {
  return platform.fs.fileExists(path)
}

export async function getFileModifiedTime(path: string): Promise<number> {
  return platform.fs.getFileModifiedTime(path)
}

export async function getFileSize(path: string): Promise<number> {
  return platform.fs.getFileSize(path)
}

export async function getFileMd5(path: string): Promise<string> {
  return platform.fs.getFileMd5(path)
}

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

export async function getFileHistorySettings(projectPath: string): Promise<FileHistorySettings> {
  return platform.fileHistory.getFileHistorySettings(projectPath)
}

export async function setFileHistorySettings(
  projectPath: string,
  settings: FileHistorySettings,
): Promise<FileHistorySettings> {
  return platform.fileHistory.setFileHistorySettings(projectPath, settings)
}

export async function getFileHistoryStats(projectPath: string): Promise<FileHistoryStats> {
  return platform.fileHistory.getFileHistoryStats(projectPath)
}

export async function clearFileHistory(projectPath: string): Promise<void> {
  return platform.fileHistory.clearFileHistory(projectPath)
}

export async function listFileHistory(projectPath: string, filePath: string): Promise<FileHistoryEntry[]> {
  return platform.fileHistory.listFileHistory(projectPath, filePath)
}

export async function restoreFileHistory(projectPath: string, filePath: string, entryId: string): Promise<string> {
  return platform.fileHistory.restoreFileHistory(projectPath, filePath, entryId)
}

export async function applyTextSelectionEdit(input: {
  projectPath: string
  filePath: string
  prefix: string
  selectedText: string
  suffix: string
  replacement: string
}): Promise<string> {
  return platform.fs.applyTextSelectionEdit(input)
}

export interface PageLinkEntry {
  title: string
  path?: string
  snippet?: string
}

export interface PageLinksResponse {
  outgoing: PageLinkEntry[]
  backlinks: PageLinkEntry[]
  missing: PageLinkEntry[]
}

export async function getPageLinks(projectPath: string, filePath: string): Promise<PageLinksResponse> {
  return platform.search.getPageLinks(projectPath, filePath)
}

export async function createMissingWikiPage(
  projectPath: string,
  title: string,
  content?: string,
): Promise<string> {
  return platform.fs.createMissingWikiPage(projectPath, title, content)
}

function assertAbsoluteFsPath(operation: string, path: string): void {
  if (!isAbsolutePath(path)) {
    throw new Error(`${operation} requires an absolute path: ${path}`)
  }
}

/** Mirror of `commands::fs::FileBase64` (Rust side). */
export interface FileBase64 {
  base64: string
  mimeType: string
}

/**
 * Read any file off disk as base64 + a guessed mime type. The
 * vision-caption pipeline uses this to pick up extracted images
 * without having to read them as UTF-8 strings (PNG bytes aren't
 * valid UTF-8 — `readFile` would corrupt them).
 */
export async function readFileAsBase64(path: string): Promise<FileBase64> {
  return platform.fs.readFileAsBase64(path)
}

export async function createProject(
  name: string,
  path: string,
): Promise<WikiProject> {
  const raw = await platform.projects.createProject(name, path)
  const id = await ensureProjectId(raw.path)
  await upsertProjectInfo(id, raw.path, raw.name)
  return { id, name: raw.name, path: raw.path }
}

export async function openProject(path: string): Promise<WikiProject> {
  const raw = await platform.projects.openProject(path)
  const id = await ensureProjectId(raw.path)
  await upsertProjectInfo(id, raw.path, raw.name)
  return { id, name: raw.name, path: raw.path }
}

export async function openProjectFolder(path: string): Promise<void> {
  return desktopOnly(platform, "openProjectFolder").openProjectFolder(path)
}

export async function openPathInProject(projectPath: string, targetPath: string): Promise<void> {
  return desktopOnly(platform, "openPathInProject").openPathInProject(projectPath, targetPath)
}

export async function clipServerStatus(): Promise<string> {
  return platform.status.clipServerStatus()
}

export async function apiServerStatus(): Promise<string> {
  return platform.status.apiServerStatus()
}

export async function apiServerReloadConfig(): Promise<string> {
  return platform.status.apiServerReloadConfig()
}

export async function mcpServerEntryPath(): Promise<string> {
  return desktopOnly(platform, "mcpServerEntryPath").mcpServerEntryPath()
}

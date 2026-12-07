// File-sync command facade (G7, ADR-002 §1).
//
// EYWA-104: every function here routes through the platform layer
// (`platform.fileSync`) instead of calling Tauri `invoke` directly, so the
// web build reaches the same capability through the service API
// (ADR-003 §2.6) while desktop keeps byte-identical invoke payloads via
// `TauriPlatform`. Signatures and return types are unchanged for existing
// call sites (`lib/tauri/project-file-sync`, `components/layout/activity-panel`).

import { platform } from "@/lib/platform"
import type { SourceWatchConfig } from "@/stores/wiki-config-store"
import { normalizeSourceWatchConfig } from "@/lib/tauri/source-watch-config"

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

export interface FileSyncPayload {
  projectId: string
  tasks: FileChangeTask[]
}

export function startProjectFileWatcher(
  projectId: string,
  projectPath: string,
  sourceWatchConfig?: SourceWatchConfig,
): Promise<FileChangeRescanResult> {
  return platform.fileSync.startWatcher(projectId, projectPath, normalizeSourceWatchConfig(sourceWatchConfig))
}

export function stopProjectFileWatcher(): Promise<void> {
  return platform.fileSync.stopWatcher()
}

export function rescanProjectFiles(
  projectId: string,
  projectPath: string,
  sourceWatchConfig?: SourceWatchConfig,
  watchRootsOnly = false,
): Promise<FileChangeRescanResult> {
  return platform.fileSync.rescanFiles(projectId, projectPath, normalizeSourceWatchConfig(sourceWatchConfig), watchRootsOnly)
}

export function invalidateProjectFileSnapshotPaths(
  projectPath: string,
  paths: string[],
): Promise<void> {
  return platform.fileSync.invalidateSnapshotPaths(projectPath, paths)
}

export function getFileChangeQueue(projectPath: string): Promise<FileChangeQueue> {
  return platform.fileSync.getFileChangeQueue(projectPath)
}

export function retryFileChangeTask(
  projectId: string,
  projectPath: string,
  taskId: string,
): Promise<FileChangeQueue> {
  return platform.fileSync.retryFileChangeTask(projectId, projectPath, taskId)
}

export function ignoreFileChangeTask(
  projectId: string,
  projectPath: string,
  taskId: string,
): Promise<FileChangeQueue> {
  return platform.fileSync.ignoreFileChangeTask(projectId, projectPath, taskId)
}
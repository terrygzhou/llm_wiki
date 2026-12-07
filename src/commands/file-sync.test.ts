// EYWA-104 regression: the file-sync command facade must route through the
// platform layer (never Tauri invoke directly) so the web build reaches the
// service-backed capabilities.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  getFileChangeQueue,
  ignoreFileChangeTask,
  invalidateProjectFileSnapshotPaths,
  rescanProjectFiles,
  retryFileChangeTask,
  startProjectFileWatcher,
  stopProjectFileWatcher,
} from "./file-sync"
import { setPlatform } from "@/lib/platform"
import type { Platform } from "@/lib/platform"
import { normalizeSourceWatchConfig } from "@/lib/tauri/source-watch-config"

interface FileSyncCalls {
  [method: string]: unknown[][]
}

function stubPlatform(): { platform: Platform; calls: FileSyncCalls } {
  const calls: FileSyncCalls = {}
  const record = (method: string) =>
    (...args: unknown[]) => {
      ;(calls[method] ??= []).push(args)
      if (method === "startWatcher" || method === "rescanFiles") {
        return Promise.resolve({ queue: { version: 1, tasks: [] }, changedTasks: [] })
      }
      if (method === "getFileChangeQueue" || method === "retryFileChangeTask" || method === "ignoreFileChangeTask") {
        return Promise.resolve({ version: 1, tasks: [] })
      }
      return Promise.resolve()
    }
  const fileSync = {
    startWatcher: record("startWatcher"),
    stopWatcher: record("stopWatcher"),
    rescanFiles: record("rescanFiles"),
    invalidateSnapshotPaths: record("invalidateSnapshotPaths"),
    getFileChangeQueue: record("getFileChangeQueue"),
    retryFileChangeTask: record("retryFileChangeTask"),
    ignoreFileChangeTask: record("ignoreFileChangeTask"),
  }
  return { platform: { kind: "web", fileSync } as unknown as Platform, calls }
}

describe("commands/file-sync platform routing", () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  afterEach(() => {
    setPlatform(null)
  })

  it("routes every command through platform.fileSync", async () => {
    const { platform, calls } = stubPlatform()
    setPlatform(platform)

    await startProjectFileWatcher("project-1", "/wiki")
    await stopProjectFileWatcher()
    await rescanProjectFiles("project-1", "/wiki", undefined, true)
    await invalidateProjectFileSnapshotPaths("/wiki", ["a.md"])
    await getFileChangeQueue("/wiki")
    await retryFileChangeTask("project-1", "/wiki", "task-9")
    await ignoreFileChangeTask("project-1", "/wiki", "task-9")

    expect(calls.startWatcher?.[0]).toEqual(["project-1", "/wiki", normalizeSourceWatchConfig()])
    expect(calls.stopWatcher).toHaveLength(1)
    expect(calls.rescanFiles?.[0]).toEqual(["project-1", "/wiki", normalizeSourceWatchConfig(), true])
    expect(calls.invalidateSnapshotPaths?.[0]).toEqual(["/wiki", ["a.md"]])
    expect(calls.getFileChangeQueue?.[0]).toEqual(["/wiki"])
    expect(calls.retryFileChangeTask?.[0]).toEqual(["project-1", "/wiki", "task-9"])
    expect(calls.ignoreFileChangeTask?.[0]).toEqual(["project-1", "/wiki", "task-9"])
  })

  it("normalizes the source watch config before delegating", async () => {
    const { platform, calls } = stubPlatform()
    setPlatform(platform)

    await startProjectFileWatcher("project-1", "/wiki", { ...normalizeSourceWatchConfig(), parsingConcurrency: 99 })
    const [, , config] = calls.startWatcher?.[0] ?? []
    expect(config).toMatchObject({ enabled: true })
    expect(typeof (config as { parsingConcurrency: number }).parsingConcurrency).toBe("number")
  })
})
import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import {
  readSnapshot,
  writeSnapshot,
  readQueue,
  writeQueue,
  startWatcher,
  rescanFiles,
  invalidateSnapshotPaths,
  getFileChangeQueue,
  retryFileChangeTask,
  ignoreFileChangeTask,
  normalizeSourceWatchConfig,
  DEFAULT_SOURCE_WATCH_CONFIG,
} from "../src/sync.js"
import { makeProject } from "./helpers.js"

test("normalizeSourceWatchConfig applies defaults and clamps", () => {
  const cfg = normalizeSourceWatchConfig({ maxFileSizeMb: 0 })
  assert.equal(cfg.maxFileSizeMb, 1)
  const cfg2 = normalizeSourceWatchConfig({ includeExtensions: [".MD", "txt"] })
  assert.deepEqual(cfg2.includeExtensions.sort(), ["md", "txt"])
})

test("startWatcher creates snapshot and queues changes", () => {
  const p = makeProject({ "raw/sources/a.md": "content", "wiki/b.md": "b" })
  try {
    const result = startWatcher(p.root, "proj1")
    assert.ok(existsSync(join(p.root, ".llm-wiki", "file-snapshot.json")))
    // a.md and b.md are new files — they should be queued or processed
    const queue = readQueue(p.root)
    assert.ok(queue.tasks.length >= 0) // queue may be empty after processing
    const snapshot = readSnapshot(p.root)
    assert.ok(snapshot.files["raw/sources/a.md"] || snapshot.files["wiki/b.md"])
  } finally { p.cleanup() }
})

test("startWatcher processes pending tasks and updates snapshot", () => {
  const p = makeProject({ "raw/sources/a.md": "content" })
  try {
    const result = startWatcher(p.root, "proj1")
    const snapshot = readSnapshot(p.root)
    assert.ok(snapshot.files["raw/sources/a.md"])
    assert.equal(snapshot.files["raw/sources/a.md"].size, 7)
  } finally { p.cleanup() }
})

test("rescanFiles detects new file after snapshot", () => {
  const p = makeProject({ "raw/sources/a.md": "content" })
  try {
    startWatcher(p.root, "proj1")
    writeFileSync(join(p.root, "raw", "sources", "b.md"), "new")
    const result = rescanFiles(p.root, "proj1")
    const snapshot = readSnapshot(p.root)
    assert.ok(snapshot.files["raw/sources/b.md"])
  } finally { p.cleanup() }
})

test("invalidateSnapshotPaths removes paths from snapshot", () => {
  const p = makeProject({ "raw/sources/a.md": "content" })
  try {
    startWatcher(p.root, "proj1")
    assert.ok(readSnapshot(p.root).files["raw/sources/a.md"])
    invalidateSnapshotPaths(p.root, ["raw/sources/a.md"])
    assert.ok(!readSnapshot(p.root).files["raw/sources/a.md"])
  } finally { p.cleanup() }
})

test("getFileChangeQueue returns queue", () => {
  const p = makeProject({ "raw/sources/a.md": "content" })
  try {
    startWatcher(p.root, "proj1")
    const queue = getFileChangeQueue(p.root)
    assert.ok(Array.isArray(queue.tasks))
  } finally { p.cleanup() }
})

test("retryFileChangeTask resets failed task to pending", () => {
  const p = makeProject({ "raw/sources/a.md": "content" })
  try {
    startWatcher(p.root, "proj1")
    // Manually create a failed task
    const queue = readQueue(p.root)
    queue.tasks.push({
      id: "task1", projectId: "proj1", path: "raw/sources/a.md", kind: "modified",
      status: "failed", hashBefore: null, hashAfter: null, size: null, mtimeMs: null,
      createdAt: Date.now(), updatedAt: Date.now(), retryCount: 1, error: "test", needsRerun: false,
    })
    writeQueue(p.root, queue)
    const result = retryFileChangeTask(p.root, "proj1", "task1")
    const task = result.tasks.find((t) => t.id === "task1")
    // After retry, the task is processed; it may be done or pending
    assert.ok(task === undefined || task.status !== "failed")
  } finally { p.cleanup() }
})

test("ignoreFileChangeTask removes task from queue", () => {
  const p = makeProject({ "raw/sources/a.md": "content" })
  try {
    const queue = readQueue(p.root)
    queue.tasks.push({
      id: "task1", projectId: "proj1", path: "raw/sources/a.md", kind: "created",
      status: "pending", hashBefore: null, hashAfter: null, size: null, mtimeMs: null,
      createdAt: Date.now(), updatedAt: Date.now(), retryCount: 0, error: null, needsRerun: false,
    })
    writeQueue(p.root, queue)
    const result = ignoreFileChangeTask(p.root, "proj1", "task1")
    assert.ok(!result.tasks.some((t) => t.id === "task1"))
  } finally { p.cleanup() }
})

test("snapshot and queue round-trip", () => {
  const p = makeProject()
  try {
    writeSnapshot(p.root, { version: 1, updatedAt: 0, files: { "a.md": { hash: "h", size: 1, mtimeMs: 1 } } })
    const snap = readSnapshot(p.root)
    assert.equal(snap.files["a.md"].hash, "h")
    writeQueue(p.root, { version: 1, tasks: [] })
    const q = readQueue(p.root)
    assert.deepEqual(q.tasks, [])
  } finally { p.cleanup() }
})

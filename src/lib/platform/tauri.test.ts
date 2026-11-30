import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  convertFileSrc: vi.fn(),
  listen: vi.fn(),
  getCurrentWindow: vi.fn(),
  open: vi.fn(),
  save: vi.fn(),
  message: vi.fn(),
  openUrl: vi.fn(),
  openPath: vi.fn(),
  autoStartEnable: vi.fn(),
  autoStartDisable: vi.fn(),
  autoStartIsEnabled: vi.fn(),
  storeLoad: vi.fn(),
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
  convertFileSrc: mocks.convertFileSrc,
}))

vi.mock("@tauri-apps/api/event", () => ({
  listen: mocks.listen,
}))

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: mocks.getCurrentWindow,
}))

vi.mock("@tauri-apps/plugin-store", () => ({
  load: mocks.storeLoad,
}))

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: mocks.open,
  save: mocks.save,
  message: mocks.message,
}))

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: mocks.openUrl,
  openPath: mocks.openPath,
}))

vi.mock("@tauri-apps/plugin-autostart", () => ({
  enable: mocks.autoStartEnable,
  disable: mocks.autoStartDisable,
  isEnabled: mocks.autoStartIsEnabled,
}))

import { TauriPlatform, isTauriPlatform } from "./index"

describe("TauriPlatform", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("is detected as a Tauri platform", () => {
    const platform = new TauriPlatform()
    expect(platform.kind).toBe("tauri")
    expect(isTauriPlatform(platform)).toBe(true)
  })

  describe("capability surface", () => {
    it("exposes every G1–G13 group plus cross-cutting primitives", () => {
      const platform = new TauriPlatform()
      expect(platform.fs).toBeDefined()
      expect(platform.projects).toBeDefined()
      expect(platform.maintenance).toBeDefined()
      expect(platform.search).toBeDefined()
      expect(platform.vector).toBeDefined()
      expect(platform.fileSync).toBeDefined()
      expect(platform.fileHistory).toBeDefined()
      expect(platform.externalSearch).toBeDefined()
      expect(platform.media).toBeDefined()
      expect(platform.agent).toBeDefined()
      expect(platform.cliAgents).toBeDefined()
      expect(platform.status).toBeDefined()
      expect(platform.http).toBeDefined()
      expect(platform.events).toBeDefined()
      expect(platform.assets).toBeDefined()
      expect(platform.appState).toBeDefined()
      expect(platform.ui).toBeDefined()
    })
  })

  describe("G1 fs", () => {
    it("routes readFile through the byte-compatible legacy command", async () => {
      mocks.invoke.mockResolvedValue("content")
      const platform = new TauriPlatform()
      await expect(platform.fs.readFile("/tmp/project/wiki/sources/page.md")).resolves.toBe("content")
      expect(mocks.invoke).toHaveBeenCalledWith("read_file", { path: "/tmp/project/wiki/sources/page.md" })
    })

    it("routes writeFileAtomic with the exact legacy payload", async () => {
      mocks.invoke.mockResolvedValue(undefined)
      const platform = new TauriPlatform()
      await platform.fs.writeFileAtomic("/tmp/project/wiki/sources/page.md", "contents")
      expect(mocks.invoke).toHaveBeenCalledWith("write_file_atomic", {
        path: "/tmp/project/wiki/sources/page.md",
        contents: "contents",
      })
    })

    it("keeps boolean-form listDirectory parity", async () => {
      mocks.invoke.mockResolvedValue([{ name: "page.md", path: "/tmp/project/wiki/page.md", is_dir: false }])
      const platform = new TauriPlatform()
      await platform.fs.listDirectory("/tmp/project/wiki", true)
      expect(mocks.invoke).toHaveBeenCalledWith("list_directory", {
        path: "/tmp/project/wiki",
        includeHidden: true,
        maxDepth: undefined,
      })
    })
  })

  describe("G6 vector store", () => {
    it("maps camelCase rows to the snake_case legacy payload with f32 embeddings", async () => {
      mocks.invoke.mockResolvedValue(undefined)
      const platform = new TauriPlatform()
      await platform.vector.upsertChunks("/tmp/project", "page-1", [
        {
          chunkIndex: 0,
          chunkText: "chunk text",
          headingPath: "Section",
          embedding: [0.1, 0.2],
        },
      ])
      expect(mocks.invoke).toHaveBeenCalledWith("vector_upsert_chunks", {
        projectPath: "/tmp/project",
        pageId: "page-1",
        chunks: [
          {
            chunk_index: 0,
            chunk_text: "chunk text",
            heading_path: "Section",
            embedding: [Math.fround(0.1), Math.fround(0.2)],
          },
        ],
      })
    })
  })

  describe("G7 file sync", () => {
    it("routes rescanFiles through the legacy command with watchRootsOnly", async () => {
      const result = { queue: { version: 2, tasks: [] }, changedTasks: [] }
      mocks.invoke.mockResolvedValue(result)
      const platform = new TauriPlatform()
      await expect(
        platform.fileSync.rescanFiles("project-1", "/tmp/project", undefined, true),
      ).resolves.toEqual(result)
      expect(mocks.invoke).toHaveBeenCalledWith("rescan_project_files", {
        projectId: "project-1",
        projectPath: "/tmp/project",
        sourceWatchConfig: undefined,
        watchRootsOnly: true,
      })
    })
  })

  describe("assets", () => {
    it("uses convertFileSrc when it works", () => {
      mocks.convertFileSrc.mockReturnValue("asset://localhost/tmp/project/wiki/sources/page.md")
      const platform = new TauriPlatform()
      expect(platform.assets.fileUrl("/tmp/project/wiki/sources/page.md")).toBe(
        "asset://localhost/tmp/project/wiki/sources/page.md",
      )
    })

    it("falls back to the pure asset-protocol transform when convertFileSrc throws", () => {
      mocks.convertFileSrc.mockImplementation(() => {
        throw new Error("window is not defined")
      })
      const platform = new TauriPlatform()
      expect(platform.assets.fileUrl("/tmp/project/wiki/page.md")).toMatch(/^asset:\/\/localhost\//)
    })
  })

  describe("app-state persistence", () => {
    it("uses tauri-plugin-store under the requested store name", async () => {
      const fakeStore = {
        get: vi.fn(async (key: string) => key),
        set: vi.fn(async () => true),
        delete: vi.fn(async () => true),
        save: vi.fn(async () => undefined),
      }
      mocks.storeLoad.mockResolvedValue(fakeStore)
      const platform = new TauriPlatform()
      const store = await platform.appState.open("app-state.json", { autoSave: true })
      await expect(store.get("theme")).resolves.toBe("theme")
      await store.set("theme", "dark")
      await store.delete("theme")
      await store.save()
      expect(mocks.storeLoad).toHaveBeenCalledWith("app-state.json", {
        autoSave: true,
        defaults: {},
      })
      expect(fakeStore.set).toHaveBeenCalledWith("theme", "dark")
      expect(fakeStore.delete).toHaveBeenCalledWith("theme")
      expect(fakeStore.save).toHaveBeenCalled()
    })
  })

  describe("events", () => {
    it("subscribes via Tauri listen and returns an unsubscriber", async () => {
      const unlisten = vi.fn()
      mocks.listen.mockResolvedValue(unlisten)
      const platform = new TauriPlatform()
      const handler = vi.fn()
      const unsubscribe = await platform.events.listen("agent-event", handler as never)
      expect(mocks.listen).toHaveBeenCalledWith("agent-event", expect.any(Function))
      unsubscribe()
      expect(unlisten).toHaveBeenCalled()
    })
  })

  describe("native UI", () => {
    it("pickFolder routes through the dialog plugin", async () => {
      mocks.open.mockResolvedValue("/tmp/project")
      const platform = new TauriPlatform()
      await expect(platform.ui.pickFolder({ title: "Pick a folder" })).resolves.toBe("/tmp/project")
      expect(mocks.open).toHaveBeenCalledWith({
        directory: true,
        multiple: false,
        title: "Pick a folder",
      })
    })

    it("openUrl routes through the opener plugin", async () => {
      mocks.openUrl.mockResolvedValue(undefined)
      const platform = new TauriPlatform()
      await platform.ui.openUrl("https://example.com")
      expect(mocks.openUrl).toHaveBeenCalledWith("https://example.com")
    })
  })

  describe("desktop-only rows", () => {
    it("setCloseBehavior routes through a desktop-only invoke", async () => {
      mocks.invoke.mockResolvedValue("changed")
      const platform = new TauriPlatform()
      await expect(platform.setCloseBehavior("window")).resolves.toBe("changed")
      expect(mocks.invoke).toHaveBeenCalledWith("set_close_behavior", { value: "window" })
    })
  })
})

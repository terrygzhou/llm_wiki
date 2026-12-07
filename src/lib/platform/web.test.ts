import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { WebPlatform, WebCapabilityPendingError, isTauriPlatform, desktopOnly, DEFAULT_BASE_URL, resolveDefaultBaseUrl } from "./index"

/** In-memory Storage-like implementation. */
function fakeStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: vi.fn((k: string) => (map.has(k) ? (map.get(k) as string) : null)),
    setItem: vi.fn((k: string, v: string) => void map.set(k, v)),
    removeItem: vi.fn((k: string) => void map.delete(k)),
    _map: map,
  }
}

function jsonResponse(env: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(env), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function sseResponse(frames: { event: string; data: Record<string, unknown> }[]): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(
          encoder.encode(`event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`),
        )
      }
      controller.close()
    },
  })
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })
}

/** A fetch stub recording every call and returning queued responses. */
function fetchStub(responses: Response[] | ((call: number) => Response)) {
  const calls: { url: string; init: RequestInit | undefined }[] = []
  let index = 0
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    if (typeof responses === "function") return responses(index++)
    const next = responses[index++] ?? jsonResponse({ ok: true })
    return next
  })
  return { fn, calls }
}

describe("WebPlatform", () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it("is detected as a web platform and has no KEEP-TAURI rows", () => {
    const platform = new WebPlatform({ fetch: fetchStub([]).fn })
    expect(platform.kind).toBe("web")
    expect(isTauriPlatform(platform)).toBe(false)
    expect((platform as { setCloseBehavior?: unknown }).setCloseBehavior).toBeUndefined()
    expect(() => desktopOnly(platform, "window")).toThrow(WebCapabilityPendingError)
  })

  it("sends Authorization: Bearer when a token is configured", async () => {
    const { fn, calls } = fetchStub([jsonResponse({ ok: true, clip: "up" })])
    const platform = new WebPlatform({ token: "secret", fetch: fn })
    await platform.status.clipServerStatus()
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe("Bearer secret")
  })

  describe("request mapping", () => {
    it("maps G1 readFile to the files/content route", async () => {
      const { fn, calls } = fetchStub([jsonResponse({ ok: true, content: "hello" })])
      const platform = new WebPlatform({ baseUrl: "http://127.0.0.1:19828", fetch: fn })
      await expect(platform.fs.readFile("/wiki/sources/page.md")).resolves.toBe("hello")
      const [call] = calls
      expect(call.url).toContain("/api/v1/projects/current/files/content?")
      expect(decodeURIComponent(new URL(call.url).searchParams.get("path") ?? "")).toBe(
        "/wiki/sources/page.md",
      )
    })

    it("maps G1 listDirectory to files/metadata and passes absolute paths through (EYWA-103)", async () => {
      // The knowledge tree composes `${project.path}/wiki` (absolute). The web
      // client must NOT rewrite it — the server rebases absolute-in-root paths
      // itself (EYWA-103 path contract).
      const nodes = [
        { name: "alpha.md", path: "/srv/proj/wiki/alpha.md", is_dir: false },
        {
          name: "sub",
          path: "/srv/proj/wiki/sub",
          is_dir: true,
          children: [{ name: "gamma.md", path: "/srv/proj/wiki/sub/gamma.md", is_dir: false }],
        },
      ]
      const { fn, calls } = fetchStub([jsonResponse({ ok: true, nodes })])
      const platform = new WebPlatform({ baseUrl: "http://127.0.0.1:19828", fetch: fn })
      const result = await platform.fs.listDirectory("/srv/proj/wiki")
      expect(result).toEqual(nodes)
      const [call] = calls
      expect(call.url).toContain("/api/v1/projects/current/files/metadata?")
      const params = new URL(call.url).searchParams
      expect(params.get("op")).toBe("list_directory")
      expect(decodeURIComponent(params.get("path") ?? "")).toBe("/srv/proj/wiki")
    })

    it("passes absolute write paths through to the files route unchanged (EYWA-103)", async () => {
      // ensureProjectId writes `${project.path}/.llm-wiki/project.json`.
      // Absolute paths are sent as-is; the server rebases them in-root and
      // rejects out-of-root writes with 400 instead of building a mirror tree.
      const { fn, calls } = fetchStub([jsonResponse({ ok: true })])
      const platform = new WebPlatform({ baseUrl: "http://127.0.0.1:19828", fetch: fn })
      await platform.fs.writeFile("/srv/proj/.llm-wiki/project.json", "{}")
      const [call] = calls
      expect(call.url).toContain("/api/v1/projects/current/files")
      expect(JSON.parse(String(call.init?.body))).toMatchObject({
        action: "write_file",
        path: "/srv/proj/.llm-wiki/project.json",
      })
    })

    it("maps G2 openProject to the activate route", async () => {
      const { fn, calls } = fetchStub([
        jsonResponse({ ok: true, name: "My Wiki", path: "/wiki" }),
      ])
      const platform = new WebPlatform({ fetch: fn })
      await platform.projects.openProject("/wiki")
      const [call] = calls
      expect(call.url).toContain("/api/v1/projects/%2Fwiki/activate")
      expect(call.init?.method).toBe("POST")
    })

    it("maps G6 upsertChunks to the chunks/upsert route", async () => {
      const { fn, calls } = fetchStub([jsonResponse({ ok: true })])
      const platform = new WebPlatform({ fetch: fn })
      await platform.vector.upsertChunks("/wiki", "page-1", [
        { chunkIndex: 0, chunkText: "t", headingPath: "H", embedding: [0.5] },
      ])
      const [call] = calls
      expect(call.url).toContain("/api/v1/projects/%2Fwiki/vector/chunks/upsert")
      expect(JSON.parse(String(call.init?.body))).toMatchObject({ pageId: "page-1" })
    })

    it("maps G7 retryFileChangeTask to the task route", async () => {
      const { fn, calls } = fetchStub([jsonResponse({ ok: true, queue: { version: 1, tasks: [] } })])
      const platform = new WebPlatform({ fetch: fn })
      await platform.fileSync.retryFileChangeTask("project-1", "/wiki", "task-9")
      const [call] = calls
      expect(call.url).toContain("/api/v1/projects/%2Fwiki/changes/task-9")
      expect(JSON.parse(String(call.init?.body))).toEqual({ action: "retry", projectId: "project-1" })
    })

    it("maps G7 startWatcher to the watch route, unwraps result, and scopes the poller (EYWA-104)", async () => {
      const task = { id: "task-1", projectId: "project-1", path: "a.md", kind: "modified", status: "pending", createdAt: 1, updatedAt: 2, retryCount: 0, needsRerun: false }
      const { fn, calls } = fetchStub(() =>
        jsonResponse({ ok: true, queue: { version: 1, tasks: [] }, result: { queue: { version: 2, tasks: [task] }, changedTasks: [task] } }),
      )
      const platform = new WebPlatform({ fetch: fn, changePollIntervalMs: 5 })
      const result = await platform.fileSync.startWatcher("project-1", "/wiki")
      expect(calls[0].url).toContain("/api/v1/projects/%2Fwiki/watch")
      expect(result.queue.tasks).toEqual([task])
      expect(result.changedTasks).toEqual([task])
      // The watched project becomes the ambient scope for the /changes poller.
      const unsubscribe = await platform.events.listen("file-sync://queue-updated", vi.fn())
      await new Promise((resolve) => setTimeout(resolve, 40))
      unsubscribe()
      expect(calls.some((call) => call.url.includes("/api/v1/projects/%2Fwiki/changes"))).toBe(true)
    })

    it("maps G7 rescanFiles to the sources/rescan route and unwraps the result envelope (EYWA-104)", async () => {
      const { fn, calls } = fetchStub([
        jsonResponse({
          ok: true,
          result: {
            queue: { version: 3, tasks: [] },
            changedTasks: [{ id: "task-2", projectId: "project-1", path: "b.md", kind: "created", status: "pending", createdAt: 1, updatedAt: 1, retryCount: 0, needsRerun: false }],
          },
        }),
      ])
      const platform = new WebPlatform({ fetch: fn })
      const result = await platform.fileSync.rescanFiles("project-1", "/wiki", undefined, true)
      expect(calls[0].url).toContain("/api/v1/projects/%2Fwiki/sources/rescan")
      expect(result.queue.version).toBe(3)
      expect(result.changedTasks).toHaveLength(1)
    })

    it("maps G9 webSearch to the web search route", async () => {
      const { fn, calls } = fetchStub([jsonResponse({ ok: true, results: [] })])
      const platform = new WebPlatform({ fetch: fn })
      await platform.externalSearch.webSearch({
        query: "test",
        config: { provider: "example", apiKey: "k" } as never,
        maxResults: 3,
      })
      const [call] = calls
      expect(call.url).toContain("/api/v1/search/web")
      expect(JSON.parse(String(call.init?.body))).toMatchObject({ query: "test", maxResults: 3 })
    })

    it("maps G13 apiServerStatus to the status route", async () => {
      const { fn, calls } = fetchStub([jsonResponse({ ok: true, status: { api: { enabled: true } } })])
      const platform = new WebPlatform({ fetch: fn })
      await expect(platform.status.apiServerStatus()).resolves.toBe("running")
      expect(calls[0].url).toContain("/api/v1/status")
    })
  })

  describe("envelope handling", () => {
    it("throws the server's error message for ok:false envelopes", async () => {
      const { fn } = fetchStub([jsonResponse({ ok: false, error: "disk full" })])
      const platform = new WebPlatform({ fetch: fn })
      await expect(platform.status.clipServerStatus()).rejects.toThrow("disk full")
    })

    it("throws the server's error message for 4xx responses", async () => {
      const { fn } = fetchStub([jsonResponse({ error: "not found" }, 404)])
      const platform = new WebPlatform({ fetch: fn })
      await expect(platform.status.clipServerStatus()).rejects.toThrow("not found")
    })
  })

  describe("default base URL resolution", () => {
    const originalWindow = (globalThis as { window?: unknown }).window

    afterEach(() => {
      if (originalWindow === undefined) {
        delete (globalThis as { window?: unknown }).window
      } else {
        (globalThis as { window?: unknown }).window = originalWindow
      }
    })

    it("falls back to the loopback service default without a window (node/tests)", () => {
      delete (globalThis as { window?: unknown }).window
      expect(resolveDefaultBaseUrl()).toBe(DEFAULT_BASE_URL)
      expect(resolveDefaultBaseUrl()).toBe("http://127.0.0.1:19828")
    })

    it("uses same-origin when served over http(s)", () => {
      ;(globalThis as { window?: unknown }).window = {
        location: { protocol: "http:", origin: "http://100.92.91.108:4173" },
      }
      expect(resolveDefaultBaseUrl()).toBe("http://100.92.91.108:4173")
    })

    it("keeps the loopback default for non-http protocols (e.g. Tauri)", () => {
      ;(globalThis as { window?: unknown }).window = {
        location: { protocol: "tauri:", origin: "tauri://localhost" },
      }
      expect(resolveDefaultBaseUrl()).toBe(DEFAULT_BASE_URL)
    })
  })

  describe("assets", () => {
    it("returns an absolute, encoded media URL", () => {
      const platform = new WebPlatform({ baseUrl: "http://127.0.0.1:19828" })
      const url = platform.assets.fileUrl("/wiki/sources/my page.md")
      expect(url.startsWith("http://127.0.0.1:19828/api/v1/projects/current/files/media?path=")).toBe(true)
      expect(url).toContain("my%20page.md")
    })
  })

  describe("appState", () => {
    it("persists values through the injected storage", async () => {
      const storage = fakeStorage()
      const platform = new WebPlatform({ storage, fetch: vi.fn() as never })
      const store = await platform.appState.open("app-state.json")
      await store.set("theme", "dark")
      await expect(store.get("theme")).resolves.toBe("dark")
      expect(storage._map.get("llm-wiki.app-state.app-state.json")).toContain('"theme":"dark"')
      await store.delete("theme")
      await expect(store.get("theme")).resolves.toBeUndefined()
    })

    it("resolves defaults for missing keys", async () => {
      const storage = fakeStorage()
      const platform = new WebPlatform({ storage, fetch: vi.fn() as never })
      const store = await platform.appState.open("app-state.json", {
        defaults: { theme: "system" },
      })
      await expect(store.get("theme")).resolves.toBe("system")
    })

    it("keeps values in memory when autoSave is disabled", async () => {
      const storage = fakeStorage()
      const platform = new WebPlatform({ storage, fetch: vi.fn() as never })
      const store = await platform.appState.open("app-state.json", { autoSave: false })
      await store.set("theme", "dark")
      expect(storage.setItem).not.toHaveBeenCalled()
      await expect(store.get("theme")).resolves.toBe("dark")
    })
  })

  describe("events", () => {
    it("rejects agent events with a typed pending error", async () => {
      const platform = new WebPlatform({ fetch: vi.fn() as never })
      await expect(
        platform.events.listen("agent-event", () => {}),
      ).rejects.toBeInstanceOf(WebCapabilityPendingError)
    })

    it("polls the change queue and delivers only on change", async () => {
      // Mutable payload — the queue task flips from pending to done.
      let taskStatus = "pending"
      const { fn } = fetchStub(() =>
        jsonResponse({
          ok: true,
          queue: {
            version: 1,
            tasks: [
              {
                id: "task-1",
                projectId: "/wiki",
                path: "/wiki/sources/page.md",
                kind: "modified",
                status: taskStatus,
                hashBefore: "a",
                hashAfter: "b",
                size: 42,
                mtimeMs: 1000,
                createdAt: 999,
                updatedAt: 1000,
                retryCount: 0,
                needsRerun: false,
              },
            ],
          },
        }),
      )
      const platform = new WebPlatform({
        fetch: fn,
        changePollIntervalMs: 5,
      })
      platform.setActiveProject("/wiki")
      const handler = vi.fn()
      const unsubscribe = await platform.events.listen("file-sync://queue-updated", handler)
      // First poll delivers nothing (the initial state is pre-existing).
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(handler).not.toHaveBeenCalled()
      taskStatus = "done"
      await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1), { timeout: 2000 })
      expect(handler.mock.calls[0][0]).toMatchObject({
        projectId: "/wiki",
        tasks: [{ id: "task-1", status: "done" }],
      })
      unsubscribe()
    })
  })

  describe("agent startTurn (EYWA-104)", () => {
    it("posts the flat chat body and maps the service message envelope", async () => {
      const { fn, calls } = fetchStub([
        jsonResponse({
          ok: true,
          projectId: "project-1",
          sessionId: "session-1",
          mode: "standard",
          message: { role: "assistant", content: "hello from the service" },
          references: [{ title: "Alpha", path: "wiki/alpha.md", kind: "wiki" }],
          toolEvents: [],
        }),
      ])
      const platform = new WebPlatform({ fetch: fn })
      const turn = await platform.agent.startTurn({
        projectId: "project-1",
        llmConfig: {} as never,
        request: { message: "hi", sessionId: "session-1", stream: true } as never,
      })
      expect(turn.content).toBe("hello from the service")
      expect(turn.sessionId).toBe("session-1")
      expect(turn.mode).toBe("standard")
      expect(turn.references).toHaveLength(1)
      const [call] = calls
      expect(call.url).toContain("/api/v1/projects/project-1/chat")
      const body = JSON.parse(String(call.init?.body))
      expect(body.message).toBe("hi")
      // The service route takes the flat AgentChatRequest body — no Tauri
      // envelope — and the JSON (non-SSE) reply is requested explicitly.
      expect(body.stream).toBe(false)
      expect(body.projectId).toBeUndefined()
      expect(body.llmConfig).toBeUndefined()
    })

    it("accepts a plain string message (Tauri-runtime shape)", async () => {
      const { fn } = fetchStub([jsonResponse({ ok: true, sessionId: "s-1", message: "plain reply" })])
      const platform = new WebPlatform({ fetch: fn })
      const turn = await platform.agent.startTurn({
        projectId: "project-1",
        llmConfig: {} as never,
        request: { message: "hi" } as never,
      })
      expect(turn.content).toBe("plain reply")
    })
  })

  describe("agent stream", () => {
    it("resolves the run id from the first start frame", async () => {
      const { fn, calls } = fetchStub([
        sseResponse([
          { event: "start", data: { event: "start", runId: "run-123", projectId: "project-1" } },
          { event: "delta", data: { event: "delta", text: "hi" } },
        ]),
      ])
      const platform = new WebPlatform({ fetch: fn })
      platform.setActiveProject("/wiki")
      await expect(
        platform.agent.startTurnStream({
          projectId: "project-1",
          llmConfig: {} as never,
          request: { message: "hello" } as never,
        }),
      ).resolves.toBe("run-123")
      expect(calls[0].url).toContain("/api/v1/projects/project-1/chat")
      expect(calls[0].init?.headers).toBeDefined()
    })
  })

  describe("project registry + fs browse (EYWA-100)", () => {
    it("createProject parses the P4 project envelope", async () => {
      const { fn, calls } = fetchStub([
        jsonResponse({ ok: true, project: { id: "p1", name: "Server Name", path: "/srv/wiki" } }),
      ])
      const platform = new WebPlatform({ fetch: fn })
      const result = await platform.projects.createProject("Local", "/srv/wiki")
      expect(result).toEqual({ name: "Server Name", path: "/srv/wiki" })
      expect(calls[0].url).toContain("/api/v1/projects")
      expect(calls[0].init?.method).toBe("POST")
    })

    it("openProject parses the P4 project envelope", async () => {
      const { fn, calls } = fetchStub([
        jsonResponse({ ok: true, project: { id: "p1", name: "Existing", path: "/srv/existing" } }),
      ])
      const platform = new WebPlatform({ fetch: fn })
      const result = await platform.projects.openProject("/srv/existing")
      expect(result).toEqual({ name: "Existing", path: "/srv/existing" })
      expect(calls[0].url).toContain("/api/v1/projects/%2Fsrv%2Fexisting/activate")
    })

    it("browseDirectory maps to /fs/browse and normalizes the envelope", async () => {
      const { fn, calls } = fetchStub([
        jsonResponse({
          ok: true,
          path: "/home/terry",
          parent: "/home",
          entries: [{ name: "projects", path: "/home/terry/projects", isDir: true }],
          truncated: false,
        }),
      ])
      const platform = new WebPlatform({ fetch: fn })
      const result = await platform.browseDirectory("~")
      expect(calls[0].url).toContain("/api/v1/fs/browse?")
      expect(decodeURIComponent(calls[0].url)).toContain("path=~")
      expect(result.path).toBe("/home/terry")
      expect(result.parent).toBe("/home")
      expect(result.entries).toHaveLength(1)
      expect(result.truncated).toBe(false)
    })

    it("browseDirectory surfaces server errors", async () => {
      const { fn } = fetchStub([jsonResponse({ ok: false, error: "Path does not exist" }, 404)])
      const platform = new WebPlatform({ fetch: fn })
      await expect(platform.browseDirectory("/nope")).rejects.toThrow(/Path does not exist/)
    })
  })
})

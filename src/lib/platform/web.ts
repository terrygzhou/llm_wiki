/**
 * Web platform — the P0 web implementation of `Platform` (EYWA-51).
 *
 * This is a **thin fetch wrapper** around the service API contract in
 * `docs/adr/ADR-003-web-backend-api-contract.md` (§2 route table, §1
 * envelope + auth + SSE protocol). The P1 service (EYWA-52) owns the
 * server side; this class stays in lockstep with the contract table
 * (ADR-003 consequence: "the Platform web impl (P0) is a thin fetch
 * wrapper over this table; its method list is §2 (one-to-one)").
 *
 * What is NOT done here (by design, at P0): neither the UI nor any
 * existing runtime caller is rewired to this class; it is constructed
 * and exercised by the test suite so desktop behavior is unchanged.
 *
 * P0 picks where the ADR leaves the shape open (documented per group):
 *  - FS routes carry the project scope in `{p}` (filesystem path, ADR-003
 *    §3 resolution order; `"current"` is the fallback when no ambient
 *    project is pinned). P0 sends the `filesystem path` form; P1 may
 *    upgrade to registry UUIDs.
 *  - FS write family: single `POST /…/files` with a sub-field `action`
 *    (ADR-003 §2.2 permits "sub-field action or sub-routes — P1 picks,
 *    envelope fixed"). Envelope stays the fixed `{ok: true, …}` /
 *    `{ok: false, error}` core per ADR-003 §1.
 *  - `list_directory` + metadata ops share one `GET /files/metadata`
 *    route with `op=` (ADR-003 §2.2 `file_exists`/`mtime`/`size`/`md5`/
 *    `list_directory` batch metadata). `op=base64` is the P0 pick for
 *    `read_file_as_base64`.
 *  - File history uses sub-routes (`/history/{settings,stats,clear,...}`)
 *    inside the `/history` family — ADR-003 §2.6 groups settings/list/
 *    stats/clear under one family but leaves sub-routes to P1.
 *  - `startTurnStream` resolves the run id from the SSE stream as soon
 *    as the first `event: "start"` frame carrying `runId` arrives;
 *    progress events are NOT delivered to the generic `events` stream
 *    in P0 (the P1 service must re-home them on the shared event route;
 *    see the file header comment in `index.ts`).
 *  - `assets.fileUrl` points at a `media` route that does not yet exist
 *    in ADR-003 §2 (media preview is P3-adjacent); the URL shape is the
 *    one P3 will implement.
 *  - The web impl honors the same `{ok: false, "error": …}` contract:
 *    a 4xx/5xx or an `ok:false` envelope throws with the server's
 *    message.
 */

import {
  WebCapabilityPendingError,
  type AgentChatResponse,
  type AgentSkill,
  type AgentTurnRequest,
  type AppStateStore,
  type BackendSearchResponse,
  type CliDetectResult,
  type EventCapability,
  type FsCapability,
  type ProjectsCapability,
  type MaintenanceCapability,
  type SearchCapability,
  type VectorCapability,
  type FileSyncCapability,
  type FileHistoryCapability,
  type ExternalSearchCapability,
  type MediaCapability,
  type AgentCapability,
  type AssetCapability,
  type AppStateCapability,
  type HttpCapability,
  type UiCapability,
  type CliAgentsCapability,
  type StatusCapability,
  type FileChangeQueue,
  type FileChangeRescanResult,
  type FileHistoryEntry,
  type FileSyncPayload,
  type PageLinksResponse,
  type PlatformFetch,
  type SavedImage,
  type VectorChunkSearchRow,
  type WebPlatformInterface,
  type WebSearchResult,
} from "./types"
import type { FileNode } from "@/types/wiki"

export const DEFAULT_BASE_URL = "http://127.0.0.1:19828"

/**
 * Default API base for the runtime. When the web build is served over
 * http(s) (a deployed web shell), calls go same-origin so the serving
 * tier's `/api` proxy reaches the backend — this keeps remote browsers
 * working without CORS or per-client configuration. Local dev/tests
 * (no `window`, or non-http protocols such as Tauri's) fall back to the
 * loopback service default.
 */
export function resolveDefaultBaseUrl(): string {
  if (typeof window !== "undefined" && window.location) {
    const { protocol, origin } = window.location
    if ((protocol === "http:" || protocol === "https:") && origin) return origin
  }
  return DEFAULT_BASE_URL
}

export interface WebPlatformOptions {
  baseUrl?: string
  /** Token for the `/api/v1` surface (ADR-003 §1: `Authorization: Bearer`). */
  token?: string
  /** Injected fetch (default: `globalThis.fetch`). */
  fetch?: PlatformFetch
  /** Injected storage for `appState` (default: `globalThis.localStorage`). */
  storage?: WebStorageLike
  /** Polling interval for sync events (default: 5000 ms). */
  changePollIntervalMs?: number
}

export interface WebStorageLike {
  getItem(name: string): string | null
  setItem(name: string, value: string): void
  removeItem(name: string): void
}

function defaultFetch(): PlatformFetch {
  const candidate = (globalThis as { fetch?: typeof fetch }).fetch
  if (typeof candidate === "function") return (input, init) => candidate(input, init)
  return () =>
    Promise.reject(new Error("WebPlatform: no fetch implementation available (no globalThis.fetch)"))
}

function defaultStorage(): WebStorageLike | undefined {
  const candidate = (globalThis as { localStorage?: WebStorageLike }).localStorage
  return typeof candidate === "object" && candidate !== null ? candidate : undefined
}

function normalizePath(path: string): string {
  // Match the Tauri-side normalization closely enough for {p}: POSIX root
  // is already correct; Windows backslashes become forward slashes.
  return path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "") || "/"
}

/** Project-scope resolution order: explicit arg → ambient → "current" (ADR-003 §3). */
function projectScope(explicit: string | undefined, ambient: string | null): string {
  return explicit ?? ambient ?? "current"
}

function readJson(text: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/**
 * The web platform. Every method is a pass-through to the service API
 * contract; see the header for the P0 picks and the P1 open questions.
 */
export class WebPlatform implements WebPlatformInterface {
  readonly kind = "web" as const

  private readonly baseUrl: string
  private readonly token: string | undefined
  private readonly fetchImpl: PlatformFetch
  private readonly storage: WebStorageLike | undefined
  private readonly changePollIntervalMs: number

  /** Ambient project scope (filesystem path) for routes without an
   * explicit project arg — the app pins this once P1 wires the shell. */
  activeProjectPath: string | null = null

  constructor(options: WebPlatformOptions = {}) {
    this.baseUrl = (options.baseUrl ?? resolveDefaultBaseUrl()).replace(/\/+$/, "")
    this.token = options.token
    this.fetchImpl = options.fetch ?? defaultFetch()
    this.storage = options.storage ?? defaultStorage()
    this.changePollIntervalMs = options.changePollIntervalMs ?? 5000
  }

  setActiveProject(path: string | null): void {
    this.activeProjectPath = path ? normalizePath(path) : null
  }

  getActiveProject(): string | null {
    return this.activeProjectPath
  }

  // ── internal request helper ─────────────────────────────────────────────

  private buildUrl(path: string, query?: Record<string, string | number | boolean | undefined>): string {
    let url = `${this.baseUrl}/api/v1${path}`
    if (query) {
      const parts = Object.entries(query)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      if (parts.length > 0) url += `?${parts.join("&")}`
    }
    return url
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
    query?: Record<string, string | number | boolean | undefined>,
    options?: { headers?: Record<string, string> },
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = { ...(options?.headers ?? {}) }
    if (this.token) headers["Authorization"] = `Bearer ${this.token}`
    if (body !== undefined) headers["Content-Type"] = "application/json"

    const res = await this.fetchImpl(this.buildUrl(path, query), {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })

    const text = await res.text()
    if (!res.ok) {
      const errText = parseError(text) ?? `HTTP ${res.status}`
      throw new Error(`llm-wiki service rejected ${method} ${path}: ${errText}`)
    }
    if (!text) return {}

    const env = readJson(text)
    if (env && env.ok === false) {
      throw new Error(`llm-wiki service rejected ${method} ${path}: ${String(env.error ?? "unknown error")}`)
    }
    return env
  }

  private projectUrl(explicit: string | undefined, suffix: string): string {
    return `/projects/${encodeURIComponent(projectScope(explicit, this.activeProjectPath))}${suffix}`
  }

  // ── G1 fs ────────────────────────────────────────────────────────────────

  readonly fs: FsCapability = {
    readFile: async (path, options) => {
      const env = await this.request("GET", this.projectUrl(undefined, "/files/content"), undefined, {
        path,
        extractImages: options?.extractImages,
      })
      return (env.content as string) ?? ""
    },
    preprocessFile: async (path) => {
      const env = await this.request("POST", this.projectUrl(undefined, "/preprocess"), { path })
      return (env.content as string) ?? ""
    },
    writeFile: async (path, contents) => {
      await this.request("POST", this.projectUrl(undefined, "/files"), { action: "write_file", path, contents })
    },
    writeFileBase64: async (path, base64) => {
      await this.request("POST", this.projectUrl(undefined, "/files"), {
        action: "write_file_base64",
        path,
        base64,
      })
    },
    writeFileAtomic: async (path, contents) => {
      await this.request("POST", this.projectUrl(undefined, "/files"), {
        action: "write_file_atomic",
        path,
        contents,
      })
    },
    applyTextSelectionEdit: async (input) => {
      const env = await this.request("POST", this.projectUrl(undefined, "/files"), {
        action: "apply_text_selection_edit",
        projectPath: input.projectPath,
        filePath: input.filePath,
        prefix: input.prefix,
        selectedText: input.selectedText,
        suffix: input.suffix,
        replacement: input.replacement,
      })
      return (env.result as string) ?? ""
    },
    createMissingWikiPage: async (projectPath, title, content) => {
      const env = await this.request("POST", this.projectUrl(projectPath, "/files"), {
        action: "create_missing_wiki_page",
        title,
        content,
      })
      return (env.path as string) ?? ""
    },
    listDirectory: async (path, includeHiddenOrOptions) => {
      const options =
        typeof includeHiddenOrOptions === "boolean"
          ? { includeHidden: includeHiddenOrOptions }
          : includeHiddenOrOptions
      const env = await this.request(
        "GET",
        this.projectUrl(undefined, "/files/metadata"),
        undefined,
        {
          op: "list_directory",
          path,
          includeHidden: options?.includeHidden,
          maxDepth: options?.maxDepth,
        },
      )
      return (env.nodes as FileNode[]) ?? []
    },
    copyFile: async (source, destination) => {
      await this.request("POST", this.projectUrl(undefined, "/files/ops"), {
        action: "copy_file",
        source,
        destination,
      })
    },
    copyDirectory: async (source, destination) => {
      const env = await this.request("POST", this.projectUrl(undefined, "/files/ops"), {
        action: "copy_directory",
        source,
        destination,
      })
      return (env.paths as string[]) ?? []
    },
    deleteFile: async (path) => {
      await this.request("POST", this.projectUrl(undefined, "/files/ops"), {
        action: "delete_file",
        path,
      })
    },
    findRelatedWikiPages: async (projectPath, sourceName) => {
      const env = await this.request("POST", this.projectUrl(projectPath, "/files/ops"), {
        action: "find_related_wiki_pages",
        sourceName,
      })
      return (env.paths as string[]) ?? []
    },
    createDirectory: async (path) => {
      await this.request("POST", this.projectUrl(undefined, "/files/ops"), {
        action: "create_directory",
        path,
      })
    },
    readFileAsBase64: async (path) => {
      const env = await this.request(
        "GET",
        this.projectUrl(undefined, "/files/metadata"),
        undefined,
        { op: "base64", path },
      )
      return { base64: (env.base64 as string) ?? "", mimeType: (env.mimeType as string) ?? "" }
    },
    fileExists: async (path) => {
      const env = await this.request(
        "GET",
        this.projectUrl(undefined, "/files/metadata"),
        undefined,
        { op: "exists", path },
      )
      return Boolean(env.exists)
    },
    getFileModifiedTime: async (path) => {
      const env = await this.request(
        "GET",
        this.projectUrl(undefined, "/files/metadata"),
        undefined,
        { op: "mtime", path },
      )
      return (env.mtime as number) ?? 0
    },
    getFileSize: async (path) => {
      const env = await this.request(
        "GET",
        this.projectUrl(undefined, "/files/metadata"),
        undefined,
        { op: "size", path },
      )
      return (env.size as number) ?? 0
    },
    getFileMd5: async (path) => {
      const env = await this.request(
        "GET",
        this.projectUrl(undefined, "/files/metadata"),
        undefined,
        { op: "md5", path },
      )
      return (env.md5 as string) ?? ""
    },
  }

  // ── G2 projects ──────────────────────────────────────────────────────────

  readonly projects: ProjectsCapability = {
    createProject: async (name, path) => {
      const env = await this.request("POST", "/projects", { name, path })
      // Server answers `{ ok, project: { id, name, path } }` (P4 routes).
      const project = (env.project as { name?: string; path?: string } | undefined) ?? {}
      return { name: project.name ?? name, path: project.path ?? path }
    },
    openProject: async (path) => {
      const env = await this.request("POST", this.projectUrl(path, "/activate"), {})
      const project = (env.project as { name?: string; path?: string } | undefined) ?? {}
      return { name: project.name ?? "", path: project.path ?? path }
    },
  }

  /**
   * Server-side directory listing for the web folder picker (EYWA-100).
   *
   * Not part of `FsCapability`: browsing arbitrary server paths is a web-only
   * affordance (desktop uses the native folder dialog instead).
   */
  async browseDirectory(
    path: string,
  ): Promise<{
    path: string
    parent: string | null
    entries: Array<{ name: string; path: string; isDir: boolean }>
    truncated: boolean
  }> {
    const env = await this.request("GET", "/fs/browse", undefined, { path })
    return {
      path: (env.path as string) ?? path,
      parent: (env.parent as string | null) ?? null,
      entries: (env.entries as Array<{ name: string; path: string; isDir: boolean }>) ?? [],
      truncated: Boolean(env.truncated),
    }
  }

  // ── G4 maintenance ───────────────────────────────────────────────────────

  readonly maintenance: MaintenanceCapability = {
    exportProjectArchive: async (projectPath, destination) => {
      const res = await this.fetchImpl(
        this.buildUrl(this.projectUrl(projectPath, "/archive/export"), { destination }),
      )
      if (!res.ok) throw new Error(`llm-wiki service rejected export: HTTP ${res.status}`)
      // P0: the service writes the archive server-side; the client consumes
      // the stream and returns void. P3 wires the download.
      await res.text()
    },
    importProjectArchive: async (archivePath, destination) => {
      const env = await this.request("POST", this.projectUrl(undefined, "/archive/import"), {
        archive: archivePath,
        destination,
      })
      return (env.path as string) ?? ""
    },
    rebuildWikiIndex: async (projectPath) => {
      const env = await this.request("POST", this.projectUrl(projectPath, "/index/rebuild"), {})
      return { pages: (env.pages as number) ?? 0, groups: (env.groups as number) ?? 0 }
    },
  }

  // ── G5 search / embedding ────────────────────────────────────────────────

  readonly search: SearchCapability = {
    searchProject: async (request) => {
      const env = await this.request(
        "POST",
        this.projectUrl(request.projectPath, "/search"),
        request,
      )
      return {
        mode: (env.mode as BackendSearchResponse["mode"]) ?? "keyword",
        results: (env.results as BackendSearchResponse["results"]) ?? [],
        tokenHits: (env.tokenHits as number) ?? 0,
        vectorHits: (env.vectorHits as number) ?? 0,
        graphHits: env.graphHits as number | undefined,
      }
    },
    embeddingFetch: async (text, cfg, maxRetries) => {
      const env = await this.request("POST", this.projectUrl(undefined, "/embeddings"), {
        texts: [text],
        config: cfg,
        maxRetries,
      })
      const embeddings = (env.embeddings as number[][]) ?? []
      return embeddings[0] ?? []
    },
    embeddingFetchBatch: async (texts, cfg) => {
      const env = await this.request("POST", this.projectUrl(undefined, "/embeddings"), {
        texts,
        config: cfg,
      })
      return (env.embeddings as number[][]) ?? []
    },
    getPageLinks: async (projectPath, filePath) => {
      const env = await this.request("POST", this.projectUrl(projectPath, "/links"), { filePath })
      return {
        outgoing: (env.outgoing as PageLinksResponse["outgoing"]) ?? [],
        backlinks: (env.backlinks as PageLinksResponse["backlinks"]) ?? [],
        missing: (env.missing as PageLinksResponse["missing"]) ?? [],
      }
    },
  }

  // ── G6 vector store ──────────────────────────────────────────────────────

  readonly vector: VectorCapability = {
    legacyUpsert: async (input) => {
      await this.request("POST", this.projectUrl(undefined, "/vector/upsert"), input)
    },
    legacySearch: async (input) => {
      const env = await this.request("POST", this.projectUrl(undefined, "/vector/search"), input)
      return (env.results as unknown[]) ?? []
    },
    legacyDelete: async (input) => {
      await this.request("POST", this.projectUrl(undefined, "/vector/delete"), input)
    },
    legacyCount: async (input) => {
      const query: Record<string, string | number | boolean> = {}
      for (const [k, v] of Object.entries(input)) {
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") query[k] = v
      }
      const env = await this.request(
        "GET",
        this.projectUrl(undefined, "/vector/count"),
        undefined,
        query,
      )
      return (env.count as number) ?? 0
    },
    upsertChunks: async (projectPath, pageId, chunks) => {
      await this.request("POST", this.projectUrl(projectPath, "/vector/chunks/upsert"), { pageId, chunks })
    },
    searchChunks: async (projectPath, queryEmbedding, topK) => {
      const env = await this.request("POST", this.projectUrl(projectPath, "/vector/chunks/search"), {
        queryEmbedding,
        topK,
      })
      return (env.results as VectorChunkSearchRow[]) ?? []
    },
    deletePage: async (projectPath, pageId) => {
      await this.request("POST", this.projectUrl(projectPath, "/vector/chunks/delete"), { pageId })
    },
    countChunks: async (projectPath) => {
      const env = await this.request("GET", this.projectUrl(projectPath, "/vector/chunks/count"), undefined, {})
      return (env.count as number) ?? 0
    },
    clearChunks: async (projectPath) => {
      await this.request("POST", this.projectUrl(projectPath, "/vector/chunks/clear"), {})
    },
    optimizeChunks: async (projectPath) => {
      await this.request("POST", this.projectUrl(projectPath, "/vector/chunks/optimize"), {})
    },
    legacyRowCount: async (projectPath) => {
      const env = await this.request(
        "GET",
        this.projectUrl(projectPath, "/vector/chunks/legacy/rows"),
        undefined,
        {},
      )
      return (env.count as number) ?? 0
    },
    dropLegacy: async (projectPath) => {
      await this.request("POST", this.projectUrl(projectPath, "/vector/chunks/legacy/drop"), {})
    },
  }

  // ── G7 file sync ─────────────────────────────────────────────────────────

  readonly fileSync: FileSyncCapability = {
    startWatcher: async (projectId, projectPath, sourceWatchConfig) => {
      const env = await this.request("POST", this.projectUrl(projectPath, "/watch"), {
        projectId,
        sourceWatchConfig,
      })
      // Scope the /changes poller to the project whose watcher just started
      // (EYWA-104: the web file-sync event side needs an ambient project).
      this.setActiveProject(projectPath)
      return unwrapRescanResult(env)
    },
    stopWatcher: async () => {
      await this.request("DELETE", this.projectUrl(undefined, "/watch"))
    },
    rescanFiles: async (projectId, projectPath, sourceWatchConfig, watchRootsOnly = false) => {
      const env = await this.request("POST", this.projectUrl(projectPath, "/sources/rescan"), {
        projectId,
        sourceWatchConfig,
        watchRootsOnly,
      })
      this.setActiveProject(projectPath)
      return unwrapRescanResult(env)
    },
    invalidateSnapshotPaths: async (projectPath, paths) => {
      await this.request("POST", this.projectUrl(projectPath, "/files/invalidate"), { paths })
    },
    getFileChangeQueue: async (projectPath) => {
      const env = await this.request("GET", this.projectUrl(projectPath, "/changes"))
      return (env.queue as FileChangeQueue) ?? { version: 0, tasks: [] }
    },
    retryFileChangeTask: async (projectId, projectPath, taskId) => {
      const env = await this.request(
        "POST",
        this.projectUrl(projectPath, `/changes/${encodeURIComponent(taskId)}`),
        { action: "retry", projectId },
      )
      return (env.queue as FileChangeQueue) ?? { version: 0, tasks: [] }
    },
    ignoreFileChangeTask: async (projectId, projectPath, taskId) => {
      const env = await this.request(
        "POST",
        this.projectUrl(projectPath, `/changes/${encodeURIComponent(taskId)}`),
        { action: "ignore", projectId },
      )
      return (env.queue as FileChangeQueue) ?? { version: 0, tasks: [] }
    },
  }

  // ── G8 file history ──────────────────────────────────────────────────────

  readonly fileHistory: FileHistoryCapability = {
    listFileHistory: async (projectPath, filePath) => {
      const env = await this.request(
        "GET",
        this.projectUrl(projectPath, "/history"),
        undefined,
        { filePath },
      )
      return (env.entries as FileHistoryEntry[]) ?? []
    },
    restoreFileHistory: async (projectPath, filePath, entryId) => {
      const env = await this.request(
        "POST",
        this.projectUrl(
          projectPath,
          `/history/${encodeURIComponent(filePath)}/${encodeURIComponent(entryId)}`,
        ),
        {},
      )
      return (env.content as string) ?? ""
    },
    getFileHistoryStats: async (projectPath) => {
      const env = await this.request("GET", this.projectUrl(projectPath, "/history/stats"), undefined, {})
      return {
        bytes: (env.bytes as number) ?? 0,
        files: (env.files as number) ?? 0,
        entries: (env.entries as number) ?? 0,
      }
    },
    clearFileHistory: async (projectPath) => {
      await this.request("POST", this.projectUrl(projectPath, "/history/clear"), {})
    },
    getFileHistorySettings: async (projectPath) => {
      const env = await this.request("GET", this.projectUrl(projectPath, "/history/settings"), undefined, {})
      return {
        enabled: Boolean(env.enabled),
        maxVersionsPerFile: (env.maxVersionsPerFile as number) ?? 0,
      }
    },
    setFileHistorySettings: async (projectPath, settings) => {
      const env = await this.request("POST", this.projectUrl(projectPath, "/history/settings"), settings)
      return {
        enabled: (env.enabled as boolean | undefined) ?? settings.enabled,
        maxVersionsPerFile: (env.maxVersionsPerFile as number | undefined) ?? settings.maxVersionsPerFile,
      }
    },
  }

  // ── G9 external search ───────────────────────────────────────────────────

  readonly externalSearch: ExternalSearchCapability = {
    webSearch: async (request) => {
      const env = await this.request("POST", "/search/web", request)
      return (env.results as WebSearchResult[]) ?? []
    },
    anytxtSearch: async (request) => {
      const env = await this.request("POST", "/search/anytxt", request)
      return (env.results as WebSearchResult[]) ?? []
    },
  }

  // ── G10 media ────────────────────────────────────────────────────────────

  readonly media: MediaCapability = {
    extractPdfImages: async (sourcePath) => {
      const env = await this.request("POST", "/media/images", { action: "extractPdf", sourcePath })
      return env.data ?? env.images ?? {}
    },
    extractOfficeImages: async (sourcePath) => {
      const env = await this.request("POST", "/media/images", { action: "extractOffice", sourcePath })
      return env.data ?? env.images ?? {}
    },
    extractAndSavePdfImages: async (sourcePath, destDir, relTo) => {
      const env = await this.request("POST", "/media/images", {
        action: "extractAndSavePdf",
        sourcePath,
        destDir,
        relTo,
      })
      return (env.images as SavedImage[]) ?? []
    },
    extractAndSaveOfficeImages: async (sourcePath, destDir, relTo) => {
      const env = await this.request("POST", "/media/images", {
        action: "extractAndSaveOffice",
        sourcePath,
        destDir,
        relTo,
      })
      return (env.images as SavedImage[]) ?? []
    },
  }

  // ── G11 agent backend ────────────────────────────────────────────────────

  readonly agent: AgentCapability = {
    startTurn: async (request) => {
      // The service /chat route takes the flat AgentChatRequest body
      // (ADR-003 §2.5 — `message` at the top level), not the Tauri
      // invoke envelope. Request the JSON (non-SSE) reply explicitly.
      const env = await this.request("POST", this.projectUrl(request.projectId, "/chat"), {
        ...request.request,
        stream: false,
      })
      const message = env.message
      // The service wraps the reply as `{role, content}`; the Tauri runtime
      // returns a plain string. Accept both shapes (EYWA-104).
      const content =
        typeof message === "string"
          ? message
          : message && typeof message === "object"
            ? ((message as { content?: unknown }).content as string | undefined) ?? undefined
            : (env.content as string | undefined)
      return {
        sessionId: env.sessionId as string | undefined,
        runId: env.runId as string | undefined,
        mode: env.mode as string | undefined,
        content,
        references: env.references as AgentChatResponse["references"],
        toolEvents: env.toolEvents as AgentChatResponse["toolEvents"],
        userInputRequest: env.userInputRequest as AgentChatResponse["userInputRequest"],
      }
    },
    startTurnStream: async (request) => {
      return this.startAgentStream(request)
    },
    cancelTurn: async (input) => {
      const sessionId = input.sessionId ?? "default"
      await this.request(
        "POST",
        this.projectUrl(input.projectId, `/chat/${encodeURIComponent(sessionId)}/cancel`),
        { runId: input.runId },
      )
    },
    getSession: async (projectId) => {
      const env = await this.request("GET", this.projectUrl(projectId, "/chat/sessions"))
      const sessions = (env.sessions as unknown[]) ?? []
      return sessions[0] ?? null
    },
    listSessions: async (projectId) => {
      const env = await this.request("GET", this.projectUrl(projectId, "/chat/sessions"))
      return (env.sessions as unknown[]) ?? []
    },
    listSkills: async (projectPath) => {
      const env = await this.request("GET", this.projectUrl(projectPath, "/skills"))
      return (env.skills as AgentSkill[]) ?? []
    },
  }

  // ── G12 CLI agent backends ───────────────────────────────────────────────

  readonly cliAgents: CliAgentsCapability = {
    claudeCliDetect: async () => {
      const env = await this.request("POST", this.projectUrl(undefined, "/cli/claude/detect"), {})
      return normaliseDetect(env)
    },
    claudeCliSpawn: async (payload) => {
      await this.request("POST", this.projectUrl(undefined, "/cli/claude/spawn"), payload)
    },
    claudeCliKill: async (streamId) => {
      await this.request("POST", this.projectUrl(undefined, "/cli/claude/kill"), { streamId })
    },
    codexCliDetect: async () => {
      const env = await this.request("POST", this.projectUrl(undefined, "/cli/codex/detect"), {})
      return normaliseDetect(env)
    },
    codexCliSpawn: async (payload) => {
      await this.request("POST", this.projectUrl(undefined, "/cli/codex/spawn"), payload)
    },
    codexCliKill: async (streamId) => {
      await this.request("POST", this.projectUrl(undefined, "/cli/codex/kill"), { streamId })
    },
  }

  // ── G13 status ───────────────────────────────────────────────────────────

  readonly status: StatusCapability = {
    clipServerStatus: async () => {
      const env = await this.request("GET", "/status")
      const status = (env.status as Record<string, unknown> | undefined) ?? {}
      return (status.clip as string) ?? ""
    },
    apiServerStatus: async () => {
      const env = await this.request("GET", "/status")
      const status = (env.status as Record<string, unknown> | undefined) ?? {}
      const api = (status.api as Record<string, unknown> | undefined) ?? {}
      return api.enabled === false ? "disabled" : "running"
    },
    apiServerReloadConfig: async () => {
      const env = await this.request("POST", "/config/reload", {})
      const result = (env.result as Record<string, unknown> | undefined) ?? {}
      return result.reloaded === true ? "reloaded" : ""
    },
  }

  // ── HTTP ─────────────────────────────────────────────────────────────────

  readonly http: HttpCapability = {
    fetch: async () => this.fetchImpl,
  }

  // ── Events ───────────────────────────────────────────────────────────────

  readonly events: EventCapability = {
    listen: async <T,>(event: string, handler: (payload: T) => void, options?: { signal?: AbortSignal }) => {
      if (event === "file-sync://queue-updated" || event === "file-sync://changed") {
        return startChangesPoller(
          this.changePollIntervalMs,
          () => this.currentChangesPayload(),
          options?.signal,
          handler as (payload: FileSyncPayload) => void,
        )
      }
      throw new WebCapabilityPendingError(
        `web event "${event}" has no P0 transport; the shared event route (P1) owns agent-event and CLI streams`,
      )
    },
  }

  // ── Assets ───────────────────────────────────────────────────────────────

  readonly assets: AssetCapability = {
    fileUrl: (absolutePath) => {
      return `${this.baseUrl}/api/v1/projects/current/files/media?path=${encodeURIComponent(absolutePath)}`
    },
  }

  // ── App state ───────────────────────────────────────────────────────────

  readonly appState: AppStateCapability = {
    open: async (
      name,
      options?: { autoSave?: boolean; defaults?: Record<string, unknown> },
    ): Promise<AppStateStore> => {
      const storage = this.storage
      if (!storage) {
        throw new WebCapabilityPendingError(
          "no web storage available (expected localStorage or an injected Storage)",
        )
      }
      const key = `llm-wiki.app-state.${name}`
      const defaults: Record<string, unknown> = options?.defaults ?? {}
      const autoSave = options?.autoSave !== false

      let memory: Record<string, unknown> = {}
      try {
        const raw = storage.getItem(key)
        if (raw) memory = readJson(raw)
      } catch {
        memory = {}
      }

      const write = (): void => {
        if (!autoSave) return
        try {
          storage.setItem(key, JSON.stringify(memory))
        } catch {
          // Quota errors are silently swallowed here — a read failure keeps
          // the in-memory copy authoritative. P3 may surface this.
        }
      }

      return {
        get: async <T,>(k: string): Promise<T | undefined> => {
          const value = k in memory ? memory[k] : defaults[k]
          return value as T | undefined
        },
        set: async (k: string, value: unknown): Promise<void> => {
          memory[k] = value
          write()
        },
        delete: async (k: string): Promise<void> => {
          delete memory[k]
          write()
        },
        save: async (): Promise<void> => write(),
      }
    },
  }

  // ── Native UI (P3 owns the design) ────────────────────────────────────────

  readonly ui: UiCapability = {
    pickFolder: async () => {
      throw new WebCapabilityPendingError("folder pickers are a P3 web feature (File System Access API)")
    },
    pickFiles: async () => {
      throw new WebCapabilityPendingError("file picker is a P3 web feature (File System Access API)")
    },
    saveFile: async () => {
      throw new WebCapabilityPendingError("save dialog is a P3 web feature (File System Access API)")
    },
    openUrl: async (url) => {
      const w = (globalThis as { window?: Window }).window
      if (!w) throw new WebCapabilityPendingError("openUrl is unavailable without a browser window")
      w.open(url, "_blank", "noopener,noreferrer")
    },
    openPath: async () => {
      throw new WebCapabilityPendingError("openPath is desktop-only (ADR-002 §3 KEEP-TAURI)")
    },
    message: async () => {
      throw new WebCapabilityPendingError("dialog message is a P3 web feature")
    },
  }

  // ── stream helper ───────────────────────────────────────────────────────

  /** Read SSE frames and resolve the runId; the service keeps the turn
   * alive server-side per ADR-003 §3, so P0 stops reading once known. */
  private async startAgentStream(request: AgentTurnRequest): Promise<string> {
    const url = this.buildUrl(this.projectUrl(request.projectId, "/chat"))
    const headers: Record<string, string> = {}
    if (this.token) headers["Authorization"] = `Bearer ${this.token}`
    headers["Content-Type"] = "application/json"
    headers["Accept"] = "text/event-stream"

    const res = await this.fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(request),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => "")
      throw new Error(`llm-wiki service rejected chat: ${parseError(text) ?? `HTTP ${res.status}`}`)
    }

    if (!res.body) throw new Error("llm-wiki service returned no stream body (expected text/event-stream)")

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    let runId: string | undefined

    const parseFrame = (frame: string): boolean => {
      for (const line of frame.split(/\r?\n/)) {
        if (!line.startsWith("data:")) continue
        const raw = line.slice(5).trim()
        if (!raw) continue
        try {
          const evt = JSON.parse(raw) as Record<string, unknown>
          if (evt && typeof evt === "object") {
            if (evt.event === "error" || evt.ok === false) {
              throw new Error(
                `llm-wiki chat stream error: ${String(evt.message ?? evt.error ?? "unknown error")}`,
              )
            }
            if (typeof evt.runId === "string" && evt.runId) {
              runId ??= evt.runId
              if (evt.event === "start") return true
            }
          }
        } catch (err) {
          if (err instanceof SyntaxError) continue // heartbeat / comment data
          throw err
        }
      }
      return false
    }

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let sep: number
        while ((sep = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, sep)
          buffer = buffer.slice(sep + 2)
          if (parseFrame(frame)) return runId ?? ""
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined)
    }

    const tail = buffer.trim()
    if (tail && parseFrame(tail)) return runId ?? ""
    return runId ?? ""
  }

  /** Read the current change queue for the ambient/current project. */
  private async currentChangesPayload(): Promise<FileSyncPayload | undefined> {
    const projectPath = this.activeProjectPath
    if (!projectPath) return undefined
    const env = await this.request("GET", this.projectUrl(projectPath, "/changes"))
    const queue = (env.queue as FileChangeQueue | undefined) ?? { version: 0, tasks: [] }
    const projectId = (env.projectId as string | undefined) ?? projectPath
    return { projectId, tasks: queue.tasks ?? [] }
  }
}

// ── Utilities ────────────────────────────────────────────────────────────────

/**
 * `/watch` and `/sources/rescan` answer with `{ok, projectId, result}`
 * where `result` is the `FileChangeRescanResult`; tolerate a flat envelope
 * too so older service builds keep working (EYWA-104).
 */
function unwrapRescanResult(env: Record<string, unknown>): FileChangeRescanResult {
  const source =
    env.result && typeof env.result === "object"
      ? (env.result as Record<string, unknown>)
      : env
  return {
    queue: (source.queue as FileChangeQueue) ?? { version: 0, tasks: [] },
    changedTasks: (source.changedTasks as FileChangeRescanResult["changedTasks"]) ?? [],
  }
}

function parseError(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    if (parsed && typeof parsed === "object" && typeof parsed.error === "string") return parsed.error
  } catch {
    // non-JSON body — fall through
  }
  const trimmed = text.trim()
  if (!trimmed) return undefined
  return trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed
}

function normaliseDetect(env: Record<string, unknown>): CliDetectResult {
  // P0 reads both eras: ADR-002 raw result (installed/path/…) and
  // ADR-003 §2.7's `{available, version?}` note. The P1 contract pins this.
  const installed =
    typeof env.installed === "boolean"
      ? env.installed
      : typeof env.available === "boolean"
        ? env.available
        : false
  return {
    installed,
    version: (env.version as string | null | undefined) ?? null,
    path: (env.path as string | null | undefined) ?? null,
    error: (env.error as string | null | undefined) ?? null,
  }
}

function startChangesPoller(
  intervalMs: number,
  fetchPayload: () => Promise<FileSyncPayload | undefined>,
  signal: AbortSignal | undefined,
  handler: (payload: FileSyncPayload) => void,
): () => void {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let lastKey: string | undefined
  const poll = async (): Promise<void> => {
    if (stopped || signal?.aborted) return
    try {
      const payload = await fetchPayload()
      if (payload) {
        const key = JSON.stringify(payload)
        // Skip the first poll so the caller is not spammed with the
        // pre-existing queue state on subscribe (matches Tauri event
        // semantics — only deliver on change).
        if (lastKey !== undefined && key !== lastKey) handler(payload)
        lastKey = key
      }
    } catch {
      // transient poll failure — retry on the next tick
    }
    if (!stopped && !signal?.aborted) timer = setTimeout(poll, intervalMs)
  }
  void poll()
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
}

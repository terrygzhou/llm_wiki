/**
 * Tauri desktop platform — the P0 desktop implementation of `Platform`
 * (EYWA-51, ADR-001 acceptance #2, ADR-002 §1–§3).
 *
 * Every member is a pass-through to the existing Tauri commands/plugins,
 * keeping the legacy invoke payloads byte-identical (e.g. fs.test.ts
 * asserts exact argument objects).
 *
 * Module loading: `@tauri-apps/api/core` is imported statically (safe in
 * Node — its functions only reach for `window` at call time), which keeps
 * test module mocks applying and makes `convertFileSrc` available
 * synchronously for the asset capability. All other tauri modules load
 * lazily on first capability use, which matches the app's current
 * on-demand plugin loading.
 */

import { convertFileSrc as tauriConvertFileSrc } from "@tauri-apps/api/core"
import { normalizePath } from "@/lib/utils/path-utils"
import type {
  AgentCancelTurnInput,
  AgentChatResponse,
  AgentSkill,
  AgentTurnRequest,
  AppStateStore,
  CliDetectResult,
  CliSpawnPayload,
  DesktopPlatform,
  FileBase64,
  FileChangeQueue,
  FileChangeRescanResult,
  FileHistoryEntry,
  FileHistorySettings,
  FileHistoryStats,
  ListDirectoryOptions,
  NativeWindowTheme,
  UiMessageOptions,
  UiPickFileOptions,
  UiPickFolderOptions,
  UiSaveOptions,
  PageLinksResponse,
  PlatformFetch,
  ProxyConfig,
  RawProjectInfo,
  SavedImage,
  SearchProjectRequest,
  TextSelectionEditInput,
  VectorChunkSearchRow,
  VectorChunkUpsertRow,
  WebSearchResult,
} from "@/lib/platform/types"

type CachedModule<T> = Promise<T> | null

function lazy<T>(loader: () => Promise<T>): () => Promise<T> {
  let cache: CachedModule<T> = null
  return () => {
    cache ??= loader()
    return cache as Promise<T>
  }
}

const loadEvent = lazy(() => import("@tauri-apps/api/event"))
const loadWindow = lazy(() => import("@tauri-apps/api/window"))
const loadStore = lazy(() => import("@tauri-apps/plugin-store"))
const loadDialog = lazy(() => import("@tauri-apps/plugin-dialog"))
const loadOpener = lazy(() => import("@tauri-apps/plugin-opener"))
const loadAutostart = lazy(() => import("@tauri-apps/plugin-autostart"))
const loadCore = lazy(() => import("@tauri-apps/api/core"))

/** @internal Tauri's invoke typing requires Record<string, unknown> payloads. */
function asInvokeArgs(value: object): Record<string, unknown> {
  return value as unknown as Record<string, unknown>
}

/**
 * Pure fallback asset-URL transform for non-webview hosts (Node tooling,
 * tests without a mock). Mirrors the tauri asset protocol shape.
 */
function localAssetUrl(path: string): string {
  const normalized = path.startsWith("/") ? path : `/${path}`
  return `asset://localhost${encodeURIComponent(normalized).replace(/%2F/gi, "/")}`
}

/**
 * The Tauri desktop platform.
 */
export class TauriPlatform implements DesktopPlatform {
  readonly kind = "tauri" as const

  // ── G1 fs ────────────────────────────────────────────────────────────────
  readonly fs = {
    async readFile(path: string, options?: { extractImages?: boolean }): Promise<string> {
      const { invoke } = await loadCore()
      return invoke<string>("read_file", { path, extractImages: options?.extractImages })
    },
    async preprocessFile(path: string): Promise<string> {
      const { invoke } = await loadCore()
      return invoke<string>("preprocess_file", { path })
    },
    async writeFile(path: string, contents: string): Promise<void> {
      const { invoke } = await loadCore()
      await invoke<void>("write_file", { path, contents })
    },
    async writeFileBase64(path: string, base64: string): Promise<void> {
      const { invoke } = await loadCore()
      await invoke<void>("write_file_base64", { path, base64 })
    },
    async writeFileAtomic(path: string, contents: string): Promise<void> {
      const { invoke } = await loadCore()
      await invoke<void>("write_file_atomic", { path, contents })
    },
    async applyTextSelectionEdit(input: TextSelectionEditInput): Promise<string> {
      const { invoke } = await loadCore()
      return invoke<string>("apply_text_selection_edit", asInvokeArgs(input))
    },
    async createMissingWikiPage(projectPath: string, title: string, content?: string): Promise<string> {
      const { invoke } = await loadCore()
      return invoke<string>("create_missing_wiki_page", { projectPath, title, content })
    },
    async listDirectory(
      path: string,
      includeHiddenOrOptions?: boolean | ListDirectoryOptions,
    ): Promise<import("@/types/wiki").FileNode[]> {
      const { invoke } = await loadCore()
      const options =
        typeof includeHiddenOrOptions === "boolean"
          ? { includeHidden: includeHiddenOrOptions }
          : includeHiddenOrOptions
      return invoke<import("@/types/wiki").FileNode[]>("list_directory", {
        path,
        includeHidden: options?.includeHidden,
        maxDepth: options?.maxDepth,
      })
    },
    async copyFile(source: string, destination: string): Promise<void> {
      const { invoke } = await loadCore()
      await invoke("copy_file", { source, destination })
    },
    async copyDirectory(source: string, destination: string): Promise<string[]> {
      const { invoke } = await loadCore()
      return invoke<string[]>("copy_directory", { source, destination })
    },
    async deleteFile(path: string): Promise<void> {
      const { invoke } = await loadCore()
      await invoke("delete_file", { path })
    },
    async findRelatedWikiPages(projectPath: string, sourceName: string): Promise<string[]> {
      const { invoke } = await loadCore()
      return invoke<string[]>("find_related_wiki_pages", { projectPath, sourceName })
    },
    async createDirectory(path: string): Promise<void> {
      const { invoke } = await loadCore()
      await invoke<void>("create_directory", { path })
    },
    async readFileAsBase64(path: string): Promise<FileBase64> {
      const { invoke } = await loadCore()
      return invoke<FileBase64>("read_file_as_base64", { path })
    },
    async fileExists(path: string): Promise<boolean> {
      const { invoke } = await loadCore()
      return invoke<boolean>("file_exists", { path })
    },
    async getFileModifiedTime(path: string): Promise<number> {
      const { invoke } = await loadCore()
      return invoke<number>("get_file_modified_time", { path })
    },
    async getFileSize(path: string): Promise<number> {
      const { invoke } = await loadCore()
      return invoke<number>("get_file_size", { path })
    },
    async getFileMd5(path: string): Promise<string> {
      const { invoke } = await loadCore()
      return invoke<string>("get_file_md5", { path })
    },
  }

  // ── G2 projects ──────────────────────────────────────────────────────────
  readonly projects = {
    async createProject(name: string, path: string): Promise<RawProjectInfo> {
      const { invoke } = await loadCore()
      return invoke<RawProjectInfo>("create_project", { name, path })
    },
    async openProject(path: string): Promise<RawProjectInfo> {
      const { invoke } = await loadCore()
      return invoke<RawProjectInfo>("open_project", { path })
    },
  }

  // ── G4 maintenance ───────────────────────────────────────────────────────
  readonly maintenance = {
    async exportProjectArchive(projectPath: string, destination: string): Promise<void> {
      const { invoke } = await loadCore()
      await invoke("export_project_archive", { projectPath, destination })
    },
    async importProjectArchive(archivePath: string, destination: string): Promise<string> {
      const { invoke } = await loadCore()
      return invoke<string>("import_project_archive", { archivePath, destination })
    },
    async rebuildWikiIndex(projectPath: string): Promise<{ pages: number; groups: number }> {
      const { invoke } = await loadCore()
      return invoke<{ pages: number; groups: number }>("rebuild_wiki_index", { projectPath })
    },
  }

  // ── G5 search / embedding ────────────────────────────────────────────────
  readonly search = {
    async searchProject(request: SearchProjectRequest): Promise<import("@/lib/platform/types").BackendSearchResponse> {
      const { invoke } = await loadCore()
      return invoke<import("@/lib/platform/types").BackendSearchResponse>("search_project", asInvokeArgs(request))
    },
    async embeddingFetch(
      text: string,
      cfg: import("@/stores/wiki-store").EmbeddingConfig,
      maxRetries: number,
    ): Promise<number[]> {
      const { invoke } = await loadCore()
      return invoke<number[]>("embedding_fetch", { text, cfg, maxRetries })
    },
    async embeddingFetchBatch(
      texts: string[],
      cfg: import("@/stores/wiki-store").EmbeddingConfig,
    ): Promise<number[][]> {
      const { invoke } = await loadCore()
      return invoke<number[][]>("embedding_fetch_batch", { texts, cfg })
    },
    async getPageLinks(projectPath: string, filePath: string): Promise<PageLinksResponse> {
      const { invoke } = await loadCore()
      return invoke<PageLinksResponse>("get_page_links", { projectPath, filePath })
    },
  }

  // ── G6 vector store ──────────────────────────────────────────────────────
  readonly vector = {
    async legacyUpsert(input: Record<string, unknown>): Promise<void> {
      const { invoke } = await loadCore()
      await invoke("vector_upsert", input)
    },
    async legacySearch(input: Record<string, unknown>): Promise<unknown[]> {
      const { invoke } = await loadCore()
      return invoke<unknown[]>("vector_search", input)
    },
    async legacyDelete(input: Record<string, unknown>): Promise<void> {
      const { invoke } = await loadCore()
      await invoke("vector_delete", input)
    },
    async legacyCount(input: Record<string, unknown>): Promise<number> {
      const { invoke } = await loadCore()
      return invoke<number>("vector_count", input)
    },
    async upsertChunks(projectPath: string, pageId: string, chunks: VectorChunkUpsertRow[]): Promise<void> {
      const { invoke } = await loadCore()
      await invoke("vector_upsert_chunks", {
        projectPath: normalizePath(projectPath),
        pageId,
        chunks: chunks.map((c) => ({
          chunk_index: c.chunkIndex,
          chunk_text: c.chunkText,
          heading_path: c.headingPath,
          embedding: c.embedding.map((v) => Math.fround(v)),
        })),
      })
    },
    async searchChunks(
      projectPath: string,
      queryEmbedding: number[],
      topK: number,
    ): Promise<VectorChunkSearchRow[]> {
      const { invoke } = await loadCore()
      return invoke<VectorChunkSearchRow[]>("vector_search_chunks", {
        projectPath: normalizePath(projectPath),
        queryEmbedding: queryEmbedding.map((v) => Math.fround(v)),
        topK,
      })
    },
    async deletePage(projectPath: string, pageId: string): Promise<void> {
      const { invoke } = await loadCore()
      await invoke("vector_delete_page", {
        projectPath: normalizePath(projectPath),
        pageId,
      })
    },
    async countChunks(projectPath: string): Promise<number> {
      const { invoke } = await loadCore()
      return invoke<number>("vector_count_chunks", { projectPath: normalizePath(projectPath) })
    },
    async clearChunks(projectPath: string): Promise<void> {
      const { invoke } = await loadCore()
      await invoke("vector_clear_chunks", { projectPath: normalizePath(projectPath) })
    },
    async optimizeChunks(projectPath: string): Promise<void> {
      const { invoke } = await loadCore()
      await invoke("vector_optimize_chunks", { projectPath: normalizePath(projectPath) })
    },
    async legacyRowCount(projectPath: string): Promise<number> {
      const { invoke } = await loadCore()
      return invoke<number>("vector_legacy_row_count", { projectPath: normalizePath(projectPath) })
    },
    async dropLegacy(projectPath: string): Promise<void> {
      const { invoke } = await loadCore()
      await invoke("vector_drop_legacy", { projectPath: normalizePath(projectPath) })
    },
  }

  // ── G7 file sync ─────────────────────────────────────────────────────────
  readonly fileSync = {
    async startWatcher(
      projectId: string,
      projectPath: string,
      sourceWatchConfig?: import("@/stores/wiki-store").SourceWatchConfig,
    ): Promise<FileChangeRescanResult> {
      const { invoke } = await loadCore()
      return invoke<FileChangeRescanResult>("start_project_file_watcher", {
        projectId,
        projectPath,
        sourceWatchConfig,
      })
    },
    async stopWatcher(): Promise<void> {
      const { invoke } = await loadCore()
      await invoke<void>("stop_project_file_watcher")
    },
    async rescanFiles(
      projectId: string,
      projectPath: string,
      sourceWatchConfig?: import("@/stores/wiki-store").SourceWatchConfig,
      watchRootsOnly = false,
    ): Promise<FileChangeRescanResult> {
      const { invoke } = await loadCore()
      return invoke<FileChangeRescanResult>("rescan_project_files", {
        projectId,
        projectPath,
        sourceWatchConfig,
        watchRootsOnly,
      })
    },
    async invalidateSnapshotPaths(projectPath: string, paths: string[]): Promise<void> {
      const { invoke } = await loadCore()
      await invoke<void>("invalidate_project_file_snapshot_paths", { projectPath, paths })
    },
    async getFileChangeQueue(projectPath: string): Promise<FileChangeQueue> {
      const { invoke } = await loadCore()
      return invoke<FileChangeQueue>("get_file_change_queue", { projectPath })
    },
    async retryFileChangeTask(
      projectId: string,
      projectPath: string,
      taskId: string,
    ): Promise<FileChangeQueue> {
      const { invoke } = await loadCore()
      return invoke<FileChangeQueue>("retry_file_change_task", { projectId, projectPath, taskId })
    },
    async ignoreFileChangeTask(
      projectId: string,
      projectPath: string,
      taskId: string,
    ): Promise<FileChangeQueue> {
      const { invoke } = await loadCore()
      return invoke<FileChangeQueue>("ignore_file_change_task", { projectId, projectPath, taskId })
    },
  }

  // ── G8 file history ──────────────────────────────────────────────────────
  readonly fileHistory = {
    async listFileHistory(projectPath: string, filePath: string): Promise<FileHistoryEntry[]> {
      const { invoke } = await loadCore()
      return invoke<FileHistoryEntry[]>("list_file_history", { projectPath, filePath })
    },
    async restoreFileHistory(projectPath: string, filePath: string, entryId: string): Promise<string> {
      const { invoke } = await loadCore()
      return invoke<string>("restore_file_history", { projectPath, filePath, entryId })
    },
    async getFileHistoryStats(projectPath: string): Promise<FileHistoryStats> {
      const { invoke } = await loadCore()
      return invoke<FileHistoryStats>("get_file_history_stats", { projectPath })
    },
    async clearFileHistory(projectPath: string): Promise<void> {
      const { invoke } = await loadCore()
      await invoke<void>("clear_file_history", { projectPath })
    },
    async getFileHistorySettings(projectPath: string): Promise<FileHistorySettings> {
      const { invoke } = await loadCore()
      return invoke<FileHistorySettings>("get_file_history_settings", { projectPath })
    },
    async setFileHistorySettings(
      projectPath: string,
      settings: FileHistorySettings,
    ): Promise<FileHistorySettings> {
      const { invoke } = await loadCore()
      return invoke<FileHistorySettings>("set_file_history_settings", { projectPath, settings })
    },
  }

  // ── G9 external search ───────────────────────────────────────────────────
  readonly externalSearch = {
    async webSearch(request: {
      query: string
      config: import("@/stores/wiki-store").SearchApiConfig
      maxResults: number
    }): Promise<WebSearchResult[]> {
      const { invoke } = await loadCore()
      return invoke<WebSearchResult[]>("web_search", asInvokeArgs(request))
    },
    async anytxtSearch(request: {
      query: string
      config: import("@/stores/wiki-store").AnyTxtConfig
      maxResults: number
    }): Promise<WebSearchResult[]> {
      const { invoke } = await loadCore()
      return invoke<WebSearchResult[]>("anytxt_search", asInvokeArgs(request))
    },
  }

  // ── G10 media ────────────────────────────────────────────────────────────
  readonly media = {
    async extractPdfImages(sourcePath: string): Promise<unknown> {
      const { invoke } = await loadCore()
      return invoke("extract_pdf_images_cmd", { sourcePath })
    },
    async extractOfficeImages(sourcePath: string): Promise<unknown> {
      const { invoke } = await loadCore()
      return invoke("extract_office_images_cmd", { sourcePath })
    },
    async extractAndSavePdfImages(
      sourcePath: string,
      destDir: string,
      relTo: string,
    ): Promise<SavedImage[]> {
      const { invoke } = await loadCore()
      return invoke<SavedImage[]>("extract_and_save_pdf_images_cmd", { sourcePath, destDir, relTo })
    },
    async extractAndSaveOfficeImages(
      sourcePath: string,
      destDir: string,
      relTo: string,
    ): Promise<SavedImage[]> {
      const { invoke } = await loadCore()
      return invoke<SavedImage[]>("extract_and_save_office_images_cmd", { sourcePath, destDir, relTo })
    },
  }

  // ── G11 agent backend ────────────────────────────────────────────────────
  readonly agent = {
    async startTurn(request: AgentTurnRequest): Promise<AgentChatResponse> {
      const { invoke } = await loadCore()
      return invoke<AgentChatResponse>("agent_start_turn", asInvokeArgs(request))
    },
    async startTurnStream(request: AgentTurnRequest): Promise<string> {
      const { invoke } = await loadCore()
      return invoke<string>("agent_start_turn_stream", asInvokeArgs(request))
    },
    async cancelTurn(input: AgentCancelTurnInput): Promise<void> {
      const { invoke } = await loadCore()
      await invoke("agent_cancel_turn", asInvokeArgs(input))
    },
    async getSession(projectId: string): Promise<unknown> {
      const { invoke } = await loadCore()
      return invoke("agent_get_session", { projectId })
    },
    async listSessions(projectId: string): Promise<unknown[]> {
      const { invoke } = await loadCore()
      return invoke<unknown[]>("agent_list_sessions", { projectId })
    },
    async listSkills(projectPath: string): Promise<AgentSkill[]> {
      const { invoke } = await loadCore()
      return invoke<AgentSkill[]>("agent_list_skills", { projectPath })
    },
  }

  // ── G12 CLI agent backends ───────────────────────────────────────────────
  readonly cliAgents = {
    async claudeCliDetect(): Promise<CliDetectResult> {
      const { invoke } = await loadCore()
      return invoke<CliDetectResult>("claude_cli_detect")
    },
    async claudeCliSpawn(payload: CliSpawnPayload): Promise<void> {
      const { invoke } = await loadCore()
      await invoke("claude_cli_spawn", asInvokeArgs(payload))
    },
    async claudeCliKill(streamId: string): Promise<void> {
      const { invoke } = await loadCore()
      await invoke("claude_cli_kill", { streamId })
    },
    async codexCliDetect(): Promise<CliDetectResult> {
      const { invoke } = await loadCore()
      return invoke<CliDetectResult>("codex_cli_detect")
    },
    async codexCliSpawn(payload: CliSpawnPayload): Promise<void> {
      const { invoke } = await loadCore()
      await invoke("codex_cli_spawn", asInvokeArgs(payload))
    },
    async codexCliKill(streamId: string): Promise<void> {
      const { invoke } = await loadCore()
      await invoke("codex_cli_kill", { streamId })
    },
  }

  // ── G13 status ───────────────────────────────────────────────────────────
  readonly status = {
    async clipServerStatus(): Promise<string> {
      const { invoke } = await loadCore()
      return invoke<string>("clip_server_status")
    },
    async apiServerStatus(): Promise<string> {
      const { invoke } = await loadCore()
      return invoke<string>("api_server_status")
    },
    async apiServerReloadConfig(): Promise<string> {
      const { invoke } = await loadCore()
      return invoke<string>("api_server_reload_config")
    },
  }

  // ── Cross-cutting: HTTP (ADR-002 §1 note / §3 R2) ──────────────────────
  readonly http = {
    /**
     * The Rust-backed fetch proxy with the app's proxy/TLS settings — the
     * existing tauri-fetch behaviour, exposed through the platform.
     */
    async fetch(): Promise<PlatformFetch> {
      const mod = await import("@/lib/tauri/tauri-fetch")
      return mod.getHttpFetch()
    },
  }

  // ── Cross-cutting: events ──────────────────────────────────────────────
  readonly events = {
    async listen<T>(
      event: string,
      handler: (payload: T) => void,
      options?: { signal?: AbortSignal },
    ): Promise<() => void> {
      const { listen } = await loadEvent()
      const unlisten = await listen<T>(event, (evt) => {
        handler(evt.payload)
      })
      let called = false
      const unsubscribe = () => {
        if (called) return
        called = true
        unlisten()
      }
      if (options?.signal) {
        if (options.signal.aborted) {
          unsubscribe()
          return unsubscribe
        }
        options.signal.addEventListener("abort", unsubscribe, { once: true })
      }
      return unsubscribe
    },
  }

  // ── Cross-cutting: assets ──────────────────────────────────────────────
  readonly assets = {
    fileUrl(absolutePath: string): string {
      try {
        // Real webview (or a mocked module in tests) — byte-compatible.
        return tauriConvertFileSrc(absolutePath)
      } catch {
        // Node tooling without __TAURI_INTERNALS__: fall back to the pure
        // asset-protocol transform so the layer stays constructable.
        return localAssetUrl(absolutePath)
      }
    },
  }

  // ── Cross-cutting: app-state persistence ───────────────────────────────
  readonly appState = {
    async open(
      name: string,
      options?: { autoSave?: boolean; defaults?: Record<string, unknown> },
    ): Promise<AppStateStore> {
      const { load } = await loadStore()
      const store = await load(name, {
        autoSave: options?.autoSave ?? true,
        defaults: options?.defaults ?? {},
      })
      return {
        get: <T>(key: string) => store.get<T>(key),
        set: async (key: string, value: unknown) => {
          await store.set(key, value)
        },
        delete: async (key: string) => {
          await store.delete(key)
        },
        save: () => store.save(),
      }
    },
  }

  // ── Cross-cutting: native UI (G3 openers + dialog primitives) ──────────
  readonly ui = {
    async pickFolder(options?: UiPickFolderOptions): Promise<string | null> {
      const { open } = await loadDialog()
      return open({ directory: true, multiple: false, ...options })
    },
    async pickFiles(options?: UiPickFileOptions): Promise<string | string[] | null> {
      const { open } = await loadDialog()
      return open({ multiple: false, ...options })
    },
    async saveFile(options?: UiSaveOptions): Promise<string | null> {
      const { save } = await loadDialog()
      return save({ ...options })
    },
    async openUrl(url: string): Promise<void> {
      const { openUrl } = await loadOpener()
      await openUrl(url)
    },
    async openPath(path: string): Promise<void> {
      const { openPath } = await loadOpener()
      await openPath(path)
    },
    async message(message: string, options?: UiMessageOptions): Promise<void> {
      const { message: showMessage } = await loadDialog()
      await showMessage(message, options)
    },
  }

  // ── Desktop-only rows (ADR-002 §3 KEEP-TAURI) ─────────────────────────
  async openProjectFolder(path: string): Promise<void> {
    const { invoke } = await loadCore()
    await invoke<void>("open_project_folder", { path })
  }

  async openPathInProject(projectPath: string, targetPath: string): Promise<void> {
    const { invoke } = await loadCore()
    await invoke<void>("open_path_in_project", { projectPath, targetPath })
  }

  async mcpServerEntryPath(): Promise<string> {
    const { invoke } = await loadCore()
    return invoke<string>("mcp_server_entry_path")
  }

  async setProxyEnv(config: ProxyConfig): Promise<string> {
    const { invoke } = await loadCore()
    return invoke<string>("set_proxy_env", { config })
  }

  async setCloseBehavior(value: string): Promise<string> {
    const { invoke } = await loadCore()
    return invoke<string>("set_close_behavior", { value })
  }

  readonly autostart = {
    async enable(): Promise<void> {
      const { enable } = await loadAutostart()
      await enable()
    },
    async disable(): Promise<void> {
      const { disable } = await loadAutostart()
      await disable()
    },
    async isEnabled(): Promise<boolean> {
      const { isEnabled } = await loadAutostart()
      return isEnabled()
    },
  }

  readonly window = {
    async setTheme(theme: NativeWindowTheme): Promise<void> {
      const { getCurrentWindow } = await loadWindow()
      await getCurrentWindow().setTheme(theme)
    },
    async setBackgroundColor(color: string): Promise<void> {
      const { getCurrentWindow } = await loadWindow()
      await getCurrentWindow().setBackgroundColor(color)
    },
  }
}

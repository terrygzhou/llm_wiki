/**
 * P0 portable platform interface — EYWA-51.
 *
 * Spec:
 *  - docs/adr/ADR-001-service-storage-boundary.md — Decision 4 (consequence:
 *    a platform abstraction layer with desktop + web capabilities, acceptance
 *    criterion #2: the P0 interface ships complete, both implementations
 *    present, and the test suite passes against both).
 *  - docs/adr/ADR-002-tauri-command-migration-map.md — §1 capability groups
 *    G1–G13 (one interface member per group; page-level legacy vector
 *    commands and the un-called agent session commands stay in the surface
 *    for API/MCP parity), §3 KEEP-TAURI desktop-only rows, §5 notes.
 *  - docs/adr/ADR-003-web-backend-api-contract.md — route table the web
 *    implementation proxies (P1 service, EYWA-52).
 *
 * `Platform` is the single capability surface the app code may touch for
 * anything runtime-specific (filesystem, native openers, shell, events,
 * persistence, external search, agent backends). It must never see
 * Tauri-specific types; both `TauriPlatform` and `WebPlatform` satisfy the
 * same interface so the suite runs against either.
 */

import type { LlmConfig, SearchApiConfig, AnyTxtConfig, EmbeddingConfig } from "@/stores/wiki-store"
import type { ProxyConfig } from "@/lib/chat/proxy-config"
import type { WebSearchResult } from "@/lib/utils/web-search"
import type { SearchResult } from "@/lib/utils/search"
import type { FileNode } from "@/types/wiki"
import type { SourceWatchConfig } from "@/stores/wiki-store"

// ─────────────────────────────────────────────────────────────────────────────
// Shared wire/domain types
//
// These were previously owned by Tauri-facing modules (commands/fs,
// commands/file-sync, components). They live here so both platform
// implementations share one definition; the original modules re-export them
// for existing import sites.
// ─────────────────────────────────────────────────────────────────────────────

/** Mirrors Rust `commands::fs::FileBase64`. */
export interface FileBase64 {
  base64: string
  mimeType: string
}

/** Mirrors the `list_directory` options (fs.ts). */
export interface ListDirectoryOptions {
  includeHidden?: boolean
  maxDepth?: number
}

/** Mirrors Rust `commands::fs::FileHistoryEntry`. */
export interface FileHistoryEntry {
  id: string
  path: string
  timestamp: number
  author: string
  tool: string
  content: string
}

/** Mirrors Rust `commands::fs::FileHistoryStats`. */
export interface FileHistoryStats {
  bytes: number
  files: number
  entries: number
}

/** Mirrors Rust `commands::fs::FileHistorySettings`. */
export interface FileHistorySettings {
  enabled: boolean
  maxVersionsPerFile: number
}

/** Mirrors Rust `commands::fs::PageLinkEntry` / `PageLinksResponse`. */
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

/** Flat argument shape of `apply_text_selection_edit`. */
export interface TextSelectionEditInput {
  projectPath: string
  filePath: string
  prefix: string
  selectedText: string
  suffix: string
  replacement: string
}

// ── File-sync (G7) wire types — owned by commands/file-sync.ts ─────────────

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

/** Raw project record returned by create_project / open_project. */
export interface RawProjectInfo {
  name: string
  path: string
}

// ── Vector store (G6) wire types ────────────────────────────────────────────

/**
 * Client-side chunk row for `vector_upsert_chunks` (camelCase, as the rest
 * of the TS layer). The Tauri implementation maps these to the legacy
 * snake_case invoke payload; the web implementation sends them as-is
 * (ADR-003 camelCase wire).
 */
export interface VectorChunkUpsertRow {
  chunkIndex: number
  chunkText: string
  headingPath: string
  embedding: number[]
}

/**
 * Result row of `vector_search_chunks`. The Rust wire shape is snake_case
 * and the P1 service must emit the same envelope byte-compatibly
 * (ADR-001 decision 2), so the interface keeps the snake fields verbatim.
 */
export interface VectorChunkSearchRow {
  chunk_id: string
  page_id: string
  chunk_index: number
  chunk_text: string
  heading_path: string
  score: number
}

// ── Media (G10) ─────────────────────────────────────────────────────────────

/** Mirrors `commands::extract_images::SavedImage` on the Rust side. */
export interface SavedImage {
  index: number
  mimeType: string
  /** PDF page or PPTX slide number (1-based). DOCX always null. */
  page: number | null
  width: number
  height: number
  /** Path relative to the wiki/ root, e.g. `media/rope-paper/img-1.png`. */
  relPath: string
  /** Absolute filesystem path — used by `convertFileSrc` for preview. */
  absPath: string
  sha256: string
}

// ── Agent backend (G11) wire types ──────────────────────────────────────────

export interface AgentSkill {
  id: string
  name: string
  description?: string
  source: string
}

/** A user/assistant message as accepted by the Rust agent request builder. */
export interface AgentHistoryMessage {
  role: "user" | "assistant" | "system"
  content: string
}

/** Body of `agent_start_turn` / `agent_start_turn_stream` `request`. */
export interface AgentTurnBody {
  message: string
  sessionId?: string
  runId?: string
  persistSession?: boolean
  allowEmptyRetrieval?: boolean
  mode?: string
  retrievalMode?: string
  stream?: boolean
  tools?: { wiki: boolean; web: boolean; anytxt: boolean }
  topK?: number
  includeContent?: boolean
  history?: AgentHistoryMessage[]
  historyExplicit?: boolean
  skills?: string[]
  contextFiles?: string[]
  skillMode?: string
  approvedShellCommands?: string[]
  shellCommand?: string
  images?: Array<{ mediaType: string; dataBase64: string }>
}

/** Full invoke/POST body for the agent turn commands. */
export interface AgentTurnRequest {
  projectId: string
  llmConfig: LlmConfig
  request: AgentTurnBody
}

export interface BackendAgentReference {
  kind: string
  title: string
  path?: string
  url?: string
  score?: number
}

export interface BackendAgentToolEvent {
  id: string
  tool: string
  status: string
  title?: string
  detail?: string
  timestamp: number
  reference?: BackendAgentReference
}

/** `chat_agent_event` / "agent-event" stream payload (camelCase, as emitted by Rust). */
export interface AgentStreamEventPayload {
  agentType?: string
  event: string
  message?: string
  streamId?: string
  runId?: string
  sessionId?: string
  content?: string
  reference?: BackendAgentReference
  toolEvent?: BackendAgentToolEvent
  userInputRequest?: {
    requestId: string
    title: string
    description?: string
    fields: unknown[]
  }
}

/** Response of `agent_start_turn` (non-stream).
 *
 * The Rust runtime serialises the reply as `message: string`; the web
 * service envelope carries `message: {role, content}` (mapped to
 * `content` by `WebPlatform`). Both fields are optional so callers can
 * read either without casting (EYWA-104). */
export interface AgentChatResponse {
  sessionId?: string
  runId?: string
  mode?: string
  content?: string
  message?: string | { role?: string; content?: string }
  references?: BackendAgentReference[]
  toolEvents?: BackendAgentToolEvent[]
  userInputRequest?: AgentStreamEventPayload["userInputRequest"]
}

/** `agent_cancel_turn` arguments. */
export interface AgentCancelTurnInput {
  projectId: string
  sessionId?: string
  runId?: string
}

// ── CLI agent backends (G12) wire types ────────────────────────────────────

/** Result of claude_cli_detect / codex_cli_detect. */
export interface CliDetectResult {
  installed: boolean
  version: string | null
  path: string | null
  error: string | null
}

/** Payload of claude_cli_spawn / codex_cli_spawn. */
export interface CliSpawnPayload {
  streamId: string
  model: string
  messages: unknown[]
  isolateLocalConfig: boolean
  workingDirectory: string
}

/** claude-cli / codex-cli done-event payload. */
export interface CliStreamDonePayload {
  code: number | null
  stderr: string
}

// ── Search (G5) wire types ──────────────────────────────────────────────────

/** Raw response of `search_project` (Rust `commands::search::BackendSearchResponse`). */
export interface BackendSearchResponse {
  mode: "keyword" | "vector" | "hybrid"
  results: SearchResult[]
  tokenHits: number
  vectorHits: number
  graphHits?: number
}

export interface SearchProjectRequest {
  projectPath: string
  query: string
  topK: number
  includeContent: boolean
  queryEmbedding: number[] | null
  embeddingConfig: EmbeddingConfig
}

// ─────────────────────────────────────────────────────────────────────────────
// Capability interfaces (ADR-002 §1 groups G1–G13)
// ─────────────────────────────────────────────────────────────────────────────

/** G1 — filesystem & project files (18 commands, ADR-002 §1 G1). */
export interface FsCapability {
  readFile(path: string, options?: { extractImages?: boolean }): Promise<string>
  preprocessFile(path: string): Promise<string>
  writeFile(path: string, contents: string): Promise<void>
  writeFileBase64(path: string, base64: string): Promise<void>
  writeFileAtomic(path: string, contents: string): Promise<void>
  applyTextSelectionEdit(input: TextSelectionEditInput): Promise<string>
  createMissingWikiPage(projectPath: string, title: string, content?: string): Promise<string>
  listDirectory(path: string, includeHiddenOrOptions?: boolean | ListDirectoryOptions): Promise<FileNode[]>
  copyFile(source: string, destination: string): Promise<void>
  copyDirectory(source: string, destination: string): Promise<string[]>
  deleteFile(path: string): Promise<void>
  findRelatedWikiPages(projectPath: string, sourceName: string): Promise<string[]>
  createDirectory(path: string): Promise<void>
  readFileAsBase64(path: string): Promise<FileBase64>
  fileExists(path: string): Promise<boolean>
  getFileModifiedTime(path: string): Promise<number>
  getFileSize(path: string): Promise<number>
  getFileMd5(path: string): Promise<string>
}

/** G2 — project operations (2 commands). */
export interface ProjectsCapability {
  /** Raw `create_project` result; client-side registry/identity work stays in commands/fs.ts. */
  createProject(name: string, path: string): Promise<RawProjectInfo>
  /** Raw `open_project` result. */
  openProject(path: string): Promise<RawProjectInfo>
}

/** G4 — maintenance (3 commands). */
export interface MaintenanceCapability {
  exportProjectArchive(projectPath: string, destination: string): Promise<void>
  importProjectArchive(archivePath: string, destination: string): Promise<string>
  rebuildWikiIndex(projectPath: string): Promise<{ pages: number; groups: number }>
}

/** G5 — retrieval & embedding (4 commands). */
export interface SearchCapability {
  searchProject(request: SearchProjectRequest): Promise<BackendSearchResponse>
  embeddingFetch(text: string, cfg: EmbeddingConfig, maxRetries: number): Promise<number[]>
  embeddingFetchBatch(texts: string[], cfg: EmbeddingConfig): Promise<number[][]>
  getPageLinks(projectPath: string, filePath: string): Promise<PageLinksResponse>
}

/** G6 — vector store (12 commands). */
export interface VectorCapability {
  /** Legacy v1 per-page rows (vector_upsert). Not called by the UI; kept for API/MCP parity. */
  legacyUpsert(input: Record<string, unknown>): Promise<void>
  legacySearch(input: Record<string, unknown>): Promise<unknown[]>
  legacyDelete(input: Record<string, unknown>): Promise<void>
  legacyCount(input: Record<string, unknown>): Promise<number>
  upsertChunks(projectPath: string, pageId: string, chunks: VectorChunkUpsertRow[]): Promise<void>
  searchChunks(projectPath: string, queryEmbedding: number[], topK: number): Promise<VectorChunkSearchRow[]>
  deletePage(projectPath: string, pageId: string): Promise<void>
  countChunks(projectPath: string): Promise<number>
  clearChunks(projectPath: string): Promise<void>
  optimizeChunks(projectPath: string): Promise<void>
  legacyRowCount(projectPath: string): Promise<number>
  dropLegacy(projectPath: string): Promise<void>
}

/** G7 — file sync (7 commands; mirrors commands/file-sync.ts signatures). */
export interface FileSyncCapability {
  startWatcher(projectId: string, projectPath: string, sourceWatchConfig?: SourceWatchConfig): Promise<FileChangeRescanResult>
  stopWatcher(): Promise<void>
  rescanFiles(projectId: string, projectPath: string, sourceWatchConfig?: SourceWatchConfig, watchRootsOnly?: boolean): Promise<FileChangeRescanResult>
  invalidateSnapshotPaths(projectPath: string, paths: string[]): Promise<void>
  getFileChangeQueue(projectPath: string): Promise<FileChangeQueue>
  retryFileChangeTask(projectId: string, projectPath: string, taskId: string): Promise<FileChangeQueue>
  ignoreFileChangeTask(projectId: string, projectPath: string, taskId: string): Promise<FileChangeQueue>
}

/** G8 — file history (6 commands; mirrors commands/fs.ts signatures). */
export interface FileHistoryCapability {
  listFileHistory(projectPath: string, filePath: string): Promise<FileHistoryEntry[]>
  restoreFileHistory(projectPath: string, filePath: string, entryId: string): Promise<string>
  getFileHistoryStats(projectPath: string): Promise<FileHistoryStats>
  clearFileHistory(projectPath: string): Promise<void>
  getFileHistorySettings(projectPath: string): Promise<FileHistorySettings>
  setFileHistorySettings(projectPath: string, settings: FileHistorySettings): Promise<FileHistorySettings>
}

/** G9 — external search (2 commands). */
export interface ExternalSearchCapability {
  webSearch(request: {
    query: string
    config: SearchApiConfig
    maxResults: number
  }): Promise<WebSearchResult[]>
  anytxtSearch(request: {
    query: string
    config: AnyTxtConfig
    maxResults: number
  }): Promise<WebSearchResult[]>
}

/** G10 — media extraction (4 commands). */
export interface MediaCapability {
  /** Raw (in-memory) extraction; unused by the current UI, kept for parity. */
  extractPdfImages(sourcePath: string): Promise<unknown>
  extractOfficeImages(sourcePath: string): Promise<unknown>
  extractAndSavePdfImages(sourcePath: string, destDir: string, relTo: string): Promise<SavedImage[]>
  extractAndSaveOfficeImages(sourcePath: string, destDir: string, relTo: string): Promise<SavedImage[]>
}

/**
 * G11 — agent backend (7 commands; the "agent-event" stream belongs to the
 * event capability).
 */
export interface AgentCapability {
  startTurn(request: AgentTurnRequest): Promise<AgentChatResponse>
  /** Returns the run id; progress arrives on the "agent-event" stream. */
  startTurnStream(request: AgentTurnRequest): Promise<string>
  cancelTurn(input: AgentCancelTurnInput): Promise<void>
  getSession(projectId: string): Promise<unknown>
  listSessions(projectId: string): Promise<unknown[]>
  listSkills(projectPath: string): Promise<AgentSkill[]>
}

/** G12 — CLI agent backends (6 commands). */
export interface CliAgentsCapability {
  claudeCliDetect(): Promise<CliDetectResult>
  claudeCliSpawn(payload: CliSpawnPayload): Promise<void>
  claudeCliKill(streamId: string): Promise<void>
  codexCliDetect(): Promise<CliDetectResult>
  codexCliSpawn(payload: CliSpawnPayload): Promise<void>
  codexCliKill(streamId: string): Promise<void>
}

/** G13 — service status & config reload (3 commands). */
export interface StatusCapability {
  clipServerStatus(): Promise<string>
  apiServerStatus(): Promise<string>
  apiServerReloadConfig(): Promise<string>
}

// ─────────────────────────────────────────────────────────────────────────────
// Cross-cutting platform primitives (ADR-001 decision 4 consequence — the
// interface covers the full platform surface, not just the command groups):
// HTTP, events, assets, app-state persistence, native UI.
// ─────────────────────────────────────────────────────────────────────────────

/** A fetch-like function (the lib.dom `fetch` signature). */
export type PlatformFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/**
 * HTTP transport for user-configured external endpoints (BYO-model LLM
 * providers, Mineru, update checks — ADR-002 §1 note, §3 R2). Tauri: the
 * Rust-backed fetch proxy (CORS bypass, no webview fetch). Web: native
 * browser fetch (CORS-aware; a service proxy for BYO-model endpoints lands
 * with P1 per ADR-001 decision 4).
 */
export interface HttpCapability {
  fetch(): Promise<PlatformFetch>
}

/**
 * Event subscription. Tauri: Tauri events; web: SSE / change-queue polling
 * against the service (ADR-003 §2.5–2.7). The handler receives the event
 * payload directly; returns an unsubscriber.
 */
export interface EventCapability {
  listen<T>(
    event: string,
    handler: (payload: T) => void,
    options?: { signal?: AbortSignal },
  ): Promise<() => void>
}

/**
 * Absolute-path → displayable URL. Tauri: `convertFileSrc` (asset://);
 * web: a service file-content URL (P1, ADR-003 §2.2 "media preview").
 */
export interface AssetCapability {
  fileUrl(absolutePath: string): string
}

/** A single persisted app-state store (tauri-plugin-store / web storage). */
export interface AppStateStore {
  get<T>(key: string): Promise<T | undefined>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
  /** Flush to the backing store; no-op for immediate-write web storage. */
  save(): Promise<void>
}

/**
 * Persisted application state (ADR-002 §3 R5 "persist: app state"). Tauri:
 * tauri-plugin-store file in app data; web: web storage (localStorage in P0).
 */
export interface AppStateCapability {
  open(name: string, options?: { autoSave?: boolean; defaults?: Record<string, unknown> }): Promise<AppStateStore>
}

// ── Native UI (G3 openers + dialog/message primitives) ────────────────────

export interface UiFilter {
  name: string
  extensions: string[]
}

export interface UiPickFolderOptions {
  title?: string
  defaultPath?: string
  canCreateDirectories?: boolean
}

export interface UiPickFileOptions {
  title?: string
  multiple?: boolean
  filters?: UiFilter[]
}

export interface UiSaveOptions {
  defaultPath?: string
  filters?: UiFilter[]
  title?: string
}

export interface UiMessageOptions {
  title?: string
  kind?: "info" | "warning" | "error"
}

/**
 * Native UI primitives (ADR-002 §1 G3 + the plugin-dialog message primitive).
 * The web implementation provides browser-native equivalents where no
 * service is required (openUrl → window.open) and a typed pending error for
 * capabilities whose web design lands with P3 (file/folder pickers,
 * OS-path opening, dialogs).
 */
export interface UiCapability {
  /** Directory picker. Resolves the chosen path, or null when cancelled. */
  pickFolder(options?: UiPickFolderOptions): Promise<string | null>
  /** File picker. Resolves a single path, a list (multiple), or null. */
  pickFiles(options?: UiPickFileOptions): Promise<string | string[] | null>
  /** Save dialog. Resolves the chosen path, or null when cancelled. */
  saveFile(options?: UiSaveOptions): Promise<string | null>
  openUrl(url: string): Promise<void>
  openPath(path: string): Promise<void>
  message(message: string, options?: UiMessageOptions): Promise<void>
}

// ─────────────────────────────────────────────────────────────────────────────
// Platform
// ─────────────────────────────────────────────────────────────────────────────

export type { ProxyConfig } from "@/lib/chat/proxy-config"
export type { WebSearchResult } from "@/lib/utils/web-search"

export interface Platform {
  readonly kind: "tauri" | "web"

  // Capability groups (ADR-002 §1, G1–G13)
  fs: FsCapability
  projects: ProjectsCapability
  maintenance: MaintenanceCapability
  search: SearchCapability
  vector: VectorCapability
  fileSync: FileSyncCapability
  fileHistory: FileHistoryCapability
  externalSearch: ExternalSearchCapability
  media: MediaCapability
  agent: AgentCapability
  cliAgents: CliAgentsCapability
  status: StatusCapability

  // Cross-cutting platform surface
  http: HttpCapability
  events: EventCapability
  assets: AssetCapability
  appState: AppStateCapability
  ui: UiCapability
}

/** Desktop-only rows (ADR-002 §3 KEEP-TAURI: G3 openers + G14 rows). */
export type NativeWindowTheme = "light" | "dark"

export interface TauriOnlyCapability {
  /** G3 open_project_folder / open_path_in_project — open in the OS. */
  openProjectFolder(path: string): Promise<void>
  openPathInProject(projectPath: string, targetPath: string): Promise<void>
  /** G14 mcp_server_entry_path. */
  mcpServerEntryPath(): Promise<string>
  /** G14 set_proxy_env. */
  setProxyEnv(config: ProxyConfig): Promise<string>
  /** G14 set_close_behavior. */
  setCloseBehavior(value: string): Promise<string>
  /** G14 autostart. */
  autostart: {
    enable(): Promise<void>
    disable(): Promise<void>
    isEnabled(): Promise<boolean>
  }
  /** G14 window theme / background. */
  window: {
    setTheme(theme: NativeWindowTheme): Promise<void>
    setBackgroundColor(color: string): Promise<void>
  }
}

/** The Tauri desktop platform — full surface including KEEP-TAURI rows. */
export interface DesktopPlatform extends Platform, TauriOnlyCapability {
  readonly kind: "tauri"
}

/** The web platform — service-backed; KEEP-TAURI rows are absent by design. */
export interface WebPlatformInterface extends Platform {
  readonly kind: "web"
}

/** Typed error for web capabilities that await their P1/P3 landing. */
export class WebCapabilityPendingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "WebCapabilityPendingError"
  }
}

export function isTauriPlatform(p: Platform): p is DesktopPlatform {
  return p.kind === "tauri"
}

/**
 * Coerce the ambient platform to its desktop-only surface. Throws a pending
 * error when running on the web platform so web code paths fail loudly
 * instead of treating a desktop-only capability as available.
 */
export function desktopOnly<T extends DesktopPlatform>(p: Platform, feature: string): T {
  if (!isTauriPlatform(p)) {
    throw new WebCapabilityPendingError(
      `${feature} is a desktop-only capability (ADR-002 §3 KEEP-TAURI) and is not available on the web platform`,
    )
  }
  return p as unknown as T
}

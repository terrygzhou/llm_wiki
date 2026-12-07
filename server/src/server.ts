// llm-wiki-server — Node web backend (ADR-001 / ADR-003).
//
// Single Node service owning filesystem/project storage, vector store, file
// watching, agent runtime, LLM provider calls. Route surface matches the Rust
// api_server.rs contract exactly (same paths, envelope, SSE semantics).
import { createServer as httpCreateServer, type IncomingMessage, type ServerResponse, type Server } from "node:http"
import { readFileSync, existsSync, mkdirSync, writeFileSync, readdirSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { execFileSync } from "node:child_process"
import { randomUUID, createHash } from "node:crypto"
import { loadConfig, type ServiceConfig } from "./config.js"
import { isTokenAuthorized } from "./auth.js"
import { RateLimiter, InFlight } from "./ratelimit.js"
import { loadProjects, resolveProject, type ProjectEntry } from "./projects.js"
import { listFiles, readFileContent, DEFAULT_MAX_FILES, HARD_MAX_FILES } from "./files.js"
import { parseReviewQuery, loadReviewItems, patchReviewItem, resolveReviewItems } from "./reviews.js"
import { searchProjectHybrid } from "./search.js"
import { buildGraph, selectGraphPage } from "./graph.js"
import { writeWikiPageVerified, normalizeWikiWritePath } from "./pages.js"
import { runChat, type AgentChatRequest, type LlmConfig } from "./chat.js"
import { jsonVectorStore } from "./vector.js"
import {
  createProject, activateProject, browseDirectory, writeFile, writeFileBase64, writeFileAtomic,
  fileExists, fileSize, fileMtimeMs, fileMd5, fileBase64, listDirectory,
  copyFile, copyDirectory, deleteFile, createDirectory, applyTextSelectionEdit, createMissingWikiPage,
  preprocessFile, watchProject, stopProjectWatch, rescanProject, invalidateWatchSnapshot,
  getWatchQueue, retryWatchTask, ignoreWatchTask, stopAllProjectWatchers,
  getHistorySettings, setHistorySettings, listHistory, restoreHistory, getHistoryStats, clearHistory, recordHistory,
  listAgentSessions, getAgentSession, listSkills, getStatus, extractOfficeImages, findRelatedWikiPages,
  exportProjectArchive,
  type SourceWatchConfig,
} from "./p4.js"

export const API_PREFIX = "/api/v1"
export const VERSION = "0.1.0"

const MAX_BODY_BYTES = 1_000_000
const MAX_CHAT_BODY_BYTES = 2_000_000
const MAX_PAGE_WRITE_BODY_BYTES = 3_000_000
const MAX_SEARCH_RESULTS = 50
const RATE_LIMIT_WINDOW_MS = 1000
const RATE_LIMIT_MAX_REQUESTS = 120
const MAX_IN_FLIGHT_REQUESTS = 64
const MAX_IN_FLIGHT_CHAT_STREAMS = 8
const MAX_IN_FLIGHT_PAGE_EMBEDS = 4
const SSE_HEARTBEAT_INTERVAL_MS = 10_000

const rateLimiter = new RateLimiter(RATE_LIMIT_MAX_REQUESTS, RATE_LIMIT_WINDOW_MS)
const inFlightRequests = new InFlight(MAX_IN_FLIGHT_REQUESTS)
const inFlightChatStreams = new InFlight(MAX_IN_FLIGHT_CHAT_STREAMS)
const inFlightPageEmbeds = new InFlight(MAX_IN_FLIGHT_PAGE_EMBEDS)

// session-scoped cancellation tokens, keyed by projectId::sessionId::runId
const cancellations = new Map<string, { cancelled: boolean }>()

function corsHeaders(origin: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-LLM-Wiki-Token",
    "Content-Type": "application/json",
  }
  if (origin && isAllowedBrowserOrigin(origin)) {
    headers["Access-Control-Allow-Origin"] = origin
    headers["Vary"] = "Origin"
    headers["Access-Control-Allow-Private-Network"] = "true"
  }
  return headers
}

function isAllowedBrowserOrigin(origin: string): boolean {
  return (
    origin.startsWith("chrome-extension://") ||
    origin.startsWith("moz-extension://") ||
    origin === "http://localhost" ||
    origin.startsWith("http://localhost:") ||
    origin === "http://127.0.0.1" ||
    origin.startsWith("http://127.0.0.1:") ||
    origin === "http://[::1]" ||
    origin.startsWith("http://[::1]:") ||
    origin === "tauri://localhost" ||
    origin === "http://tauri.localhost" ||
    origin === "https://tauri.localhost"
  )
}

function splitUrl(url: string): { path: string; query: string } {
  const idx = url.indexOf("?")
  if (idx === -1) return { path: url, query: "" }
  return { path: url.slice(0, idx), query: url.slice(idx + 1) }
}

function parseQuery(query: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const pair of query.split("&").filter(Boolean)) {
    const idx = pair.indexOf("=")
    const k = idx === -1 ? pair : pair.slice(0, idx)
    const v = idx === -1 ? "" : pair.slice(idx + 1)
    out.set(percentDecode(k), percentDecode(v))
  }
  return out
}

function percentDecode(input: string): string {
  try {
    return decodeURIComponent(input.replace(/\+/g, " "))
  } catch {
    return input
  }
}

function apiPathParts(path: string): string[] | null {
  if (!path.startsWith(API_PREFIX)) return null
  const remainder = path.slice(API_PREFIX.length)
  if (remainder && !remainder.startsWith("/")) return null
  return remainder.trim().split("/").filter(Boolean)
}

function isTokenRequiredRequest(method: string, path: string): boolean {
  const parts = apiPathParts(path)
  if (!parts) return false
  if (method === "POST" && parts.length === 3 && parts[0] === "projects" && parts[2] === "chat") return true
  if (method === "POST" && parts.length === 4 && parts[0] === "projects" && parts[2] === "pages" && (parts[3] === "embed" || parts[3] === "write")) return true
  return false
}

function chatProjectId(method: string, path: string): string | null {
  if (method !== "POST") return null
  const parts = apiPathParts(path)
  if (!parts) return null
  if (parts.length === 3 && parts[0] === "projects" && parts[2] === "chat") return parts[1]
  return null
}

function shouldRateLimit(method: string, path: string): boolean {
  if (method === "OPTIONS") return false
  return !(path === "/health" || path === `${API_PREFIX}/health`)
}

function isAgentChatPath(method: string, path: string): boolean {
  const parts = apiPathParts(path)
  if (!parts) return false
  if (method === "POST" && parts.length === 3 && parts[0] === "projects" && parts[2] === "chat") return true
  if (method === "POST" && parts.length === 5 && parts[0] === "projects" && parts[2] === "chat" && parts[4] === "cancel") return true
  return false
}

function bodyLimitForRequest(method: string, path: string): number {
  if (method !== "POST") return MAX_BODY_BYTES
  const parts = apiPathParts(path)
  if (parts && parts.length === 3 && parts[0] === "projects" && parts[2] === "chat") return MAX_CHAT_BODY_BYTES
  if (parts && parts.length === 4 && parts[0] === "projects" && parts[2] === "pages" && parts[3] === "write") return MAX_PAGE_WRITE_BODY_BYTES
  return MAX_BODY_BYTES
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = chunk as Buffer
    total += buf.length
    if (total > maxBytes) throw { status: 413, message: "Request body too large" }
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString("utf8")
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>, origin: string | undefined): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { ...corsHeaders(origin), "Content-Length": Buffer.byteLength(payload) })
  res.end(payload)
}

function sendError(res: ServerResponse, status: number, message: string, origin: string | undefined): void {
  sendJson(res, status, { ok: false, error: message }, origin)
}

function loadLlmConfig(config: ServiceConfig): LlmConfig | null {
  const state = config.appState
  const llm = state?.llmConfig
  if (!llm || typeof llm !== "object") return null
  const obj = llm as Record<string, unknown>
  return {
    provider: typeof obj.provider === "string" ? obj.provider : "openai",
    apiKey: typeof obj.apiKey === "string" ? obj.apiKey : typeof obj.api_key === "string" ? obj.api_key : "",
    model: typeof obj.model === "string" ? obj.model : "",
    ollamaUrl: typeof obj.ollamaUrl === "string" ? obj.ollamaUrl : typeof obj.ollama_url === "string" ? obj.ollama_url : "",
    customEndpoint: typeof obj.customEndpoint === "string" ? obj.customEndpoint : typeof obj.custom_endpoint === "string" ? obj.custom_endpoint : "",
    azureApiVersion: typeof obj.azureApiVersion === "string" ? obj.azureApiVersion : typeof obj.azure_api_version === "string" ? obj.azure_api_version : undefined,
    azureModelFamily: typeof obj.azureModelFamily === "string" ? obj.azureModelFamily : typeof obj.azure_model_family === "string" ? obj.azure_model_family : undefined,
    apiMode: typeof obj.apiMode === "string" ? obj.apiMode : typeof obj.api_mode === "string" ? obj.api_mode : undefined,
    maxTokens: typeof obj.maxTokens === "number" ? obj.maxTokens : typeof obj.max_tokens === "number" ? obj.max_tokens : undefined,
    maxContextSize: typeof obj.maxContextSize === "number" ? obj.maxContextSize : typeof obj.max_context_size === "number" ? obj.max_context_size : undefined,
    customHeaders: (obj.customHeaders ?? obj.custom_headers) as Record<string, string> | undefined,
    streaming: typeof obj.streaming === "boolean" ? obj.streaming : undefined,
  }
}

function loadEmbeddingConfig(config: ServiceConfig): { enabled: boolean; provider: string; apiKey: string; model: string; baseUrl: string } | null {
  const state = config.appState
  const embedding = state?.embeddingConfig
  if (!embedding || typeof embedding !== "object") return null
  const obj = embedding as Record<string, unknown>
  return {
    enabled: obj.enabled !== false,
    provider: typeof obj.provider === "string" ? obj.provider : "openai",
    apiKey: typeof obj.apiKey === "string" ? obj.apiKey : typeof obj.api_key === "string" ? obj.api_key : "",
    model: typeof obj.model === "string" ? obj.model : "",
    baseUrl: typeof obj.baseUrl === "string" ? obj.baseUrl : typeof obj.base_url === "string" ? obj.base_url : typeof obj.endpoint === "string" ? obj.endpoint : "",
  }
}

function isTokenAuthorizedRequest(config: ServiceConfig, query: string, headers: Record<string, string | undefined>): boolean {
  if (config.allowUnauthenticated) return true
  if (!config.token) return false
  return isTokenAuthorized(config.token, { headers, query })
}

function wantsStreamingChat(method: string, path: string, body: string, headers: Record<string, string | undefined>): boolean {
  if (chatProjectId(method, path) === null) return false
  const accept = headers["accept"] ?? ""
  const acceptsSse = accept.split(",").map((part) => part.trim().split(";")[0].trim().toLowerCase()).includes("text/event-stream")
  try {
    const parsed = JSON.parse(body)
    if (typeof parsed?.stream === "boolean") return parsed.stream
  } catch { /* fall through */ }
  return acceptsSse
}

function redactEvent(event: Record<string, unknown>): Record<string, unknown> {
  if (event.type === "fileChanged" && "previousContent" in event) {
    const { previousContent: _removed, ...rest } = event
    return rest
  }
  return event
}

function getApiStatus(config: ServiceConfig): string {
  if (!config.enabled) return "disabled"
  return "running"
}

function makeHandler(config: ServiceConfig) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const origin = req.headers.origin
    const { path, query } = splitUrl(req.url ?? "/")
    const method = req.method ?? "GET"

    if (path === "/health" || path === `${API_PREFIX}/health`) {
      sendJson(res, 200, {
        ok: true,
        status: getApiStatus(config),
        version: VERSION,
        authRequired: !config.allowUnauthenticated,
        authConfigured: !!config.token,
        tokenSource: config.tokenSource,
        enabled: config.enabled,
        mcpEnabled: config.mcpEnabled,
        allowUnauthenticated: config.allowUnauthenticated,
        allowLanAccess: config.allowLanAccess,
        agent: { chat: true, streaming: true, streamProtocol: "sse" },
      }, origin)
      return
    }

    if (!path.startsWith(API_PREFIX)) {
      sendError(res, 404, "Not found", origin)
      return
    }

    if (!config.enabled) {
      sendError(res, 503, "API server is disabled in Settings → API Server", origin)
      return
    }

    if (method === "OPTIONS") {
      res.writeHead(204, { ...corsHeaders(origin), "Access-Control-Max-Age": "600" })
      res.end()
      return
    }

    const headers: Record<string, string | undefined> = {}
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === "string") headers[key.toLowerCase()] = value
    }

    if (isTokenRequiredRequest(method, path) && !isTokenAuthorizedRequest(config, query, headers)) {
      sendError(res, 401, "Unauthorized", origin)
      return
    }
    if (!isTokenAuthorizedRequest(config, query, headers)) {
      sendError(res, 401, "Unauthorized", origin)
      return
    }

    if (method !== "GET" && method !== "POST" && method !== "PATCH" && method !== "DELETE") {
      sendError(res, 405, "Method not allowed", origin)
      return
    }

    if (shouldRateLimit(method, path) && !rateLimiter.allow()) {
      sendError(res, 429, "Rate limit exceeded", origin)
      return
    }

    const agentChat = isAgentChatPath(method, path)
    if (agentChat) {
      if (!inFlightChatStreams.acquire()) {
        sendError(res, 503, "Too many concurrent chat streams", origin)
        return
      }
    } else {
      if (!inFlightRequests.acquire()) {
        sendError(res, 503, "Too many concurrent requests", origin)
        return
      }
    }

    try {
      await route(method, path, query, req, res, origin, config)
    } catch (e: unknown) {
      if (res.headersSent) return
      const errObj = e as { status?: number; message?: string }
      const status = typeof errObj?.status === "number" ? errObj.status : 500
      const message = typeof errObj?.message === "string" ? errObj.message : "Internal API server error"
      sendError(res, status, message, origin)
    } finally {
      if (agentChat) inFlightChatStreams.release()
      else inFlightRequests.release()
    }
  }
}

async function route(method: string, path: string, query: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined, config: ServiceConfig): Promise<void> {
  const parts = apiPathParts(path)
  if (!parts) return sendError(res, 404, "Not found", origin)

  if (method === "GET" && parts.length === 1 && parts[0] === "projects") {
    return handleProjects(config, res, origin)
  }
  if (method === "GET" && parts.length === 3 && parts[0] === "projects" && parts[2] === "files") {
    return handleFiles(config, parts[1], query, res, origin)
  }
  if (method === "GET" && parts.length === 4 && parts[0] === "projects" && parts[2] === "files" && parts[3] === "content") {
    return handleFileContent(config, parts[1], query, res, origin)
  }
  if (method === "GET" && parts.length === 3 && parts[0] === "projects" && parts[2] === "reviews") {
    return handleReviews(config, parts[1], query, res, origin)
  }
  if (method === "POST" && parts.length === 4 && parts[0] === "projects" && parts[2] === "reviews" && parts[3] === "resolve") {
    return handleBulkResolveReviews(config, parts[1], req, res, origin)
  }
  if (method === "PATCH" && parts.length === 4 && parts[0] === "projects" && parts[2] === "reviews") {
    return handlePatchReview(config, parts[1], parts[3], req, res, origin)
  }
  if (method === "POST" && parts.length === 3 && parts[0] === "projects" && parts[2] === "search") {
    return handleSearch(config, parts[1], req, res, origin)
  }
  if (method === "GET" && parts.length === 3 && parts[0] === "projects" && parts[2] === "graph") {
    return handleGraph(config, parts[1], query, res, origin)
  }
  if (method === "POST" && parts.length === 4 && parts[0] === "projects" && parts[2] === "sources" && parts[3] === "rescan") {
    return handleRescan(config, parts[1], req, res, origin)
  }
  if (method === "POST" && parts.length === 4 && parts[0] === "projects" && parts[2] === "pages" && parts[3] === "embed") {
    return handleEmbedPage(config, parts[1], req, res, origin)
  }
  if (method === "POST" && parts.length === 4 && parts[0] === "projects" && parts[2] === "pages" && parts[3] === "write") {
    return handleWritePage(config, parts[1], req, res, origin)
  }
  if (method === "POST" && parts.length === 3 && parts[0] === "projects" && parts[2] === "chat") {
    return handleChat(config, parts[1], req, res, origin)
  }
  if (method === "POST" && parts.length === 5 && parts[0] === "projects" && parts[2] === "chat" && parts[4] === "cancel") {
    return handleCancelChat(config, parts[1], parts[3], res, origin)
  }

  // ── P4 routes ─────────────────────────────────────────────────────────────
  if (method === "POST" && parts.length === 1 && parts[0] === "projects") {
    return handleCreateProject(config, req, res, origin)
  }
  if (method === "POST" && parts.length === 3 && parts[0] === "projects" && parts[2] === "activate") {
    return handleActivateProject(config, parts[1], res, origin)
  }
  // Server-side filesystem browse for the web folder picker (EYWA-100).
  if (method === "GET" && parts.length === 2 && parts[0] === "fs" && parts[1] === "browse") {
    return handleFsBrowse(config, query, res, origin)
  }
  if (method === "POST" && parts.length === 3 && parts[0] === "projects" && parts[2] === "files") {
    return handleFilesWrite(config, parts[1], req, res, origin)
  }
  if (method === "GET" && parts.length === 4 && parts[0] === "projects" && parts[2] === "files" && parts[3] === "metadata") {
    return handleFilesMetadata(config, parts[1], query, res, origin)
  }
  if (method === "POST" && parts.length === 4 && parts[0] === "projects" && parts[2] === "files" && parts[3] === "ops") {
    return handleFilesOps(config, parts[1], req, res, origin)
  }
  if (method === "POST" && parts.length === 4 && parts[0] === "projects" && parts[2] === "files" && parts[3] === "invalidate") {
    return handleFilesInvalidate(config, parts[1], req, res, origin)
  }
  if (method === "POST" && parts.length === 3 && parts[0] === "projects" && parts[2] === "preprocess") {
    return handlePreprocess(config, parts[1], req, res, origin)
  }
  if (method === "POST" && parts.length === 3 && parts[0] === "projects" && parts[2] === "watch") {
    return handleWatchStart(config, parts[1], req, res, origin)
  }
  if (method === "DELETE" && parts.length === 3 && parts[0] === "projects" && parts[2] === "watch") {
    return handleWatchStop(config, parts[1], res, origin)
  }
  if (method === "GET" && parts.length === 3 && parts[0] === "projects" && parts[2] === "changes") {
    return handleChanges(config, parts[1], res, origin)
  }
  if (method === "POST" && parts.length === 4 && parts[0] === "projects" && parts[2] === "changes") {
    return handleChangeAction(config, parts[1], parts[3], req, res, origin)
  }
  if (method === "GET" && parts.length === 4 && parts[0] === "projects" && parts[2] === "history" && parts[3] === "stats") {
    return handleHistory(config, parts[1], "op=stats", res, origin)
  }
  if (method === "GET" && parts.length === 4 && parts[0] === "projects" && parts[2] === "history" && parts[3] === "settings") {
    return handleHistory(config, parts[1], "op=settings", res, origin)
  }
  if (method === "POST" && parts.length === 4 && parts[0] === "projects" && parts[2] === "history" && parts[3] === "clear") {
    const project = resolveProject(config.appStatePath, parts[1])
    if (!project) return sendError(res, 404, `Unknown project: ${parts[1]}`, origin)
    clearHistory(project.path)
    return sendJson(res, 200, { ok: true, projectId: project.id }, origin)
  }
  if (method === "POST" && parts.length === 4 && parts[0] === "projects" && parts[2] === "history" && parts[3] === "settings") {
    return handleHistoryPost(config, parts[1], req, res, origin)
  }
  if (method === "GET" && parts.length === 3 && parts[0] === "projects" && parts[2] === "history") {
    return handleHistory(config, parts[1], query, res, origin)
  }
  if (method === "POST" && parts.length === 3 && parts[0] === "projects" && parts[2] === "history") {
    return handleHistoryPost(config, parts[1], req, res, origin)
  }
  if (method === "POST" && parts.length >= 5 && parts[0] === "projects" && parts[2] === "history") {
    // {file} may contain slashes — join everything between "history" and the last segment.
    const filePath = parts.slice(3, -1).join("/")
    const entryId = parts[parts.length - 1]
    return handleHistoryRestore(config, parts[1], filePath, entryId, res, origin)
  }
  if (method === "GET" && parts.length === 3 && parts[0] === "projects" && parts[2] === "skills") {
    return handleSkills(config, parts[1], res, origin)
  }
  if (method === "GET" && parts.length === 4 && parts[0] === "projects" && parts[2] === "chat" && parts[3] === "sessions") {
    return handleSessions(config, parts[1], res, origin)
  }
  if (method === "GET" && parts.length === 4 && parts[0] === "projects" && parts[2] === "chat") {
    return handleSession(config, parts[1], parts[3], query, res, origin)
  }
  if (method === "GET" && parts.length === 1 && parts[0] === "status") {
    return handleStatus(config, res, origin)
  }
  if (method === "POST" && parts.length === 2 && parts[0] === "config" && parts[1] === "reload") {
    return handleConfigReload(config, res, origin)
  }
  if (method === "POST" && parts.length === 2 && parts[0] === "media" && parts[1] === "images") {
    return handleMediaImages(config, req, res, origin)
  }

  // ── G5 embeddings + links ────────────────────────────────────────────────
  if (method === "POST" && parts.length === 3 && parts[0] === "projects" && parts[2] === "embeddings") {
    return handleEmbeddings(config, parts[1], req, res, origin)
  }
  if (method === "POST" && parts.length === 3 && parts[0] === "projects" && parts[2] === "links") {
    return handleLinks(config, parts[1], req, res, origin)
  }


  // ── G6 vector store ──────────────────────────────────────────────────────
  if (method === "POST" && parts.length === 4 && parts[0] === "projects" && parts[2] === "vector" && parts[3] === "upsert") {
    return handleVectorUpsert(config, parts[1], req, res, origin)
  }
  if (method === "POST" && parts.length === 4 && parts[0] === "projects" && parts[2] === "vector" && parts[3] === "search") {
    return handleVectorSearch(config, parts[1], req, res, origin)
  }
  if (method === "POST" && parts.length === 4 && parts[0] === "projects" && parts[2] === "vector" && parts[3] === "delete") {
    return handleVectorDelete(config, parts[1], req, res, origin)
  }
  if (method === "GET" && parts.length === 4 && parts[0] === "projects" && parts[2] === "vector" && parts[3] === "count") {
    return handleVectorCount(config, parts[1], query, res, origin)
  }
  if (method === "POST" && parts.length === 5 && parts[0] === "projects" && parts[2] === "vector" && parts[3] === "chunks" && parts[4] === "upsert") {
    return handleChunksUpsert(config, parts[1], req, res, origin)
  }
  if (method === "POST" && parts.length === 5 && parts[0] === "projects" && parts[2] === "vector" && parts[3] === "chunks" && parts[4] === "search") {
    return handleChunksSearch(config, parts[1], req, res, origin)
  }
  if (method === "POST" && parts.length === 5 && parts[0] === "projects" && parts[2] === "vector" && parts[3] === "chunks" && parts[4] === "delete") {
    return handleChunksDelete(config, parts[1], req, res, origin)
  }
  if (method === "GET" && parts.length === 5 && parts[0] === "projects" && parts[2] === "vector" && parts[3] === "chunks" && parts[4] === "count") {
    return handleChunksCount(config, parts[1], res, origin)
  }
  if (method === "POST" && parts.length === 5 && parts[0] === "projects" && parts[2] === "vector" && parts[3] === "chunks" && parts[4] === "clear") {
    return handleChunksClear(config, parts[1], res, origin)
  }
  if (method === "POST" && parts.length === 5 && parts[0] === "projects" && parts[2] === "vector" && parts[3] === "chunks" && parts[4] === "optimize") {
    return handleChunksOptimize(config, parts[1], res, origin)
  }
  if (method === "GET" && parts.length === 6 && parts[0] === "projects" && parts[2] === "vector" && parts[3] === "chunks" && parts[4] === "legacy" && parts[5] === "rows") {
    return handleLegacyRows(config, parts[1], res, origin)
  }
  if (method === "POST" && parts.length === 6 && parts[0] === "projects" && parts[2] === "vector" && parts[3] === "chunks" && parts[4] === "legacy" && parts[5] === "drop") {
    return handleLegacyDrop(config, parts[1], res, origin)
  }

  // ── G4 maintenance ───────────────────────────────────────────────────────
  if (method === "GET" && parts.length === 4 && parts[0] === "projects" && parts[2] === "archive" && parts[3] === "export") {
    return handleArchiveExport(config, parts[1], query, res, origin)
  }
  if (method === "POST" && parts.length === 4 && parts[0] === "projects" && parts[2] === "archive" && parts[3] === "import") {
    return handleArchiveImport(config, parts[1], req, res, origin)
  }
  if (method === "POST" && parts.length === 4 && parts[0] === "projects" && parts[2] === "index" && parts[3] === "rebuild") {
    return handleIndexRebuild(config, parts[1], res, origin)
  }

  // ── G9 external search ───────────────────────────────────────────────────
  if (method === "POST" && parts.length === 2 && parts[0] === "search" && parts[1] === "web") {
    return handleWebSearch(config, req, res, origin)
  }
  if (method === "POST" && parts.length === 2 && parts[0] === "search" && parts[1] === "anytxt") {
    return handleAnyTxtSearch(config, req, res, origin)
  }

  // ── G12 CLI agents ───────────────────────────────────────────────────────
  if (method === "POST" && parts.length === 4 && parts[0] === "projects" && parts[2] === "cli" && parts[3] === "detect") {
    return handleCliDetect(config, parts[1], req, res, origin)
  }
  if (method === "POST" && parts.length === 5 && parts[0] === "projects" && parts[2] === "cli" && (parts[3] === "claude" || parts[3] === "codex") && parts[4] === "detect") {
    return handleCliDetect(config, parts[1], req, res, origin)
  }
  if (method === "POST" && parts.length === 5 && parts[0] === "projects" && parts[2] === "cli" && (parts[3] === "claude" || parts[3] === "codex") && parts[4] === "spawn") {
    return handleCliSpawn(config, parts[1], parts[3], req, res, origin)
  }
  if (method === "POST" && parts.length === 5 && parts[0] === "projects" && parts[2] === "cli" && (parts[3] === "claude" || parts[3] === "codex") && parts[4] === "kill") {
    return handleCliKill(config, parts[1], parts[3], req, res, origin)
  }

  return sendError(res, 404, "Not found", origin)
}

function handleProjects(config: ServiceConfig, res: ServerResponse, origin: string | undefined): void {
  const projects = loadProjects(config.appStatePath)
  const currentProject = projects.find((p) => p.current) ?? null
  sendJson(res, 200, { ok: true, projects, currentProject }, origin)
}

function handleFiles(config: ServiceConfig, projectId: string, query: string, res: ServerResponse, origin: string | undefined): void {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const params = parseQuery(query)
  const root = params.get("root") ?? "wiki"
  const recursive = params.get("recursive") !== "false"
  const maxFiles = Math.min(Math.max(parseInt(params.get("maxFiles") ?? String(DEFAULT_MAX_FILES), 10) || DEFAULT_MAX_FILES, 1), HARD_MAX_FILES)
  const rel = root === "wiki" ? "wiki" : root === "sources" || root === "raw" || root === "raw/sources" ? "raw/sources" : root === "all" || root === "" ? "" : null
  if (rel === null) return sendError(res, 400, "root must be wiki, sources, or all", origin)
  try {
    const files = listFiles(project.path, rel, recursive, maxFiles)
    sendJson(res, 200, { ok: true, projectId: project.id, root: rel || "all", files, truncated: false }, origin)
  } catch (e: unknown) {
    const msg = (e as { message?: string })?.message ?? String(e)
    const status = msg.includes("exceeds") ? 413 : 500
    sendError(res, status, msg, origin)
  }
}

function handleFileContent(config: ServiceConfig, projectId: string, query: string, res: ServerResponse, origin: string | undefined): void {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const params = parseQuery(query)
  const rel = params.get("path")
  if (!rel) return sendError(res, 400, "Missing path query parameter", origin)
  try {
    const result = readFileContent(project.path, rel)
    sendJson(res, 200, { ok: true, projectId: project.id, path: result.path, content: result.content }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

function handleReviews(config: ServiceConfig, projectId: string, query: string, res: ServerResponse, origin: string | undefined): void {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  try {
    const queryObj = parseReviewQuery(query)
    const reviews = loadReviewItems(project.path, queryObj)
    sendJson(res, 200, { ok: true, projectId: project.id, status: queryObj.status, count: reviews.length, reviews }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleBulkResolveReviews(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { ids?: unknown; action?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch (e) {
    return sendError(res, 400, `Invalid request body: ${(e as Error).message}`, origin)
  }
  if (!Array.isArray(parsed.ids) || parsed.ids.length === 0) {
    return sendError(res, 400, "ids must be a non-empty array", origin)
  }
  const ids = parsed.ids.filter((id): id is string => typeof id === "string")
  const action = typeof parsed.action === "string" ? parsed.action : null
  try {
    const { resolved, notFound } = resolveReviewItems(project.path, ids, action)
    sendJson(res, 200, { ok: true, projectId: project.id, resolved, notFound, count: resolved.length }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handlePatchReview(config: ServiceConfig, projectId: string, reviewId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { resolved?: boolean; action?: string } = {}
  if (body.trim()) {
    try {
      parsed = JSON.parse(body)
    } catch (e) {
      return sendError(res, 400, `Invalid request body: ${(e as Error).message}`, origin)
    }
  }
  const resolved = parsed.resolved ?? true
  const action = typeof parsed.action === "string" ? parsed.action : null
  try {
    const found = patchReviewItem(project.path, reviewId, resolved, action)
    if (!found) return sendError(res, 404, `Review item '${reviewId}' not found`, origin)
    sendJson(res, 200, { ok: true, projectId: project.id, reviewId, resolved }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleSearch(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { query?: unknown; topK?: unknown; includeContent?: unknown; queryEmbedding?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch (e) {
    return sendError(res, 400, `Invalid JSON: ${(e as Error).message}`, origin)
  }
  if (typeof parsed.query !== "string" || !parsed.query.trim()) {
    return sendError(res, 400, "query is required", origin)
  }
  const topK = Math.min(Math.max(typeof parsed.topK === "number" ? parsed.topK : 10, 1), MAX_SEARCH_RESULTS)
  const includeContent = parsed.includeContent === true
  const queryEmbedding = Array.isArray(parsed.queryEmbedding) ? parsed.queryEmbedding.filter((n): n is number => typeof n === "number") : null
  try {
    const result = await searchProjectHybrid(project.path, parsed.query, { topK, includeContent, queryEmbedding: queryEmbedding ?? undefined })
    sendJson(res, 200, {
      ok: true,
      projectId: project.id,
      mode: result.mode,
      note: "Search uses the shared backend hybrid retrieval service, combining keyword, vector, and one-hop knowledge-graph candidates. When embeddingConfig is enabled, the API automatically includes vector results; clients may also pass queryEmbedding explicitly.",
      tokenHits: result.tokenHits,
      vectorHits: result.vectorHits,
      graphHits: result.graphHits,
      results: result.results,
    }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

function handleGraph(config: ServiceConfig, projectId: string, query: string, res: ServerResponse, origin: string | undefined): void {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const params = parseQuery(query)
  const q = params.get("q")?.toLowerCase() ?? null
  const nodeType = params.get("nodeType")?.toLowerCase() ?? null
  const edgeScope = params.get("edgeScope")
  if (edgeScope && edgeScope !== "page" && edgeScope !== "filtered") {
    return sendError(res, 400, "edgeScope must be 'page' or 'filtered'", origin)
  }
  const offset = parseInt(params.get("offset") ?? "0", 10)
  if (Number.isNaN(offset) || offset < 0) return sendError(res, 400, "offset must be a non-negative integer", origin)
  const limitRaw = params.get("limit")
  const limit = limitRaw === undefined ? 200 : parseInt(limitRaw, 10)
  if (Number.isNaN(limit) || limit <= 0) return sendError(res, 400, "limit must be a positive integer", origin)
  const clampedLimit = Math.min(limit, 1000)
  try {
    const graph = buildGraph(project.path)
    const page = selectGraphPage(graph.nodes, graph.edges, { q, nodeType, edgeScope: edgeScope === "filtered" ? "filtered" : "page", offset, limit: clampedLimit })
    sendJson(res, 200, {
      ok: true,
      projectId: project.id,
      nodes: page.nodes.map((n) => ({ id: n.id, label: n.label, type: n.type, path: n.path, linkCount: n.linkCount })),
      edges: page.edges,
      offset,
      limit: clampedLimit,
      totalCount: page.totalCount,
      hasMore: page.hasMore,
    }, origin)
  } catch (e: unknown) {
    const msg = (e as { message?: string })?.message ?? String(e)
    sendError(res, 500, msg, origin)
  }
}

async function handleRescan(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { projectId?: unknown; sourceWatchConfig?: unknown; watchRootsOnly?: unknown } = {}
  if (body.trim()) {
    try {
      parsed = JSON.parse(body)
    } catch (e) {
      return sendError(res, 400, `Invalid JSON: ${(e as Error).message}`, origin)
    }
  }
  const watchProjectId = typeof parsed.projectId === "string" && parsed.projectId.trim() ? parsed.projectId : project.id
  const sourceWatchConfig = (parsed.sourceWatchConfig && typeof parsed.sourceWatchConfig === "object") ? parsed.sourceWatchConfig as SourceWatchConfig : null
  const watchRootsOnly = parsed.watchRootsOnly === true
  try {
    const result = rescanProject(project.path, watchProjectId, sourceWatchConfig, watchRootsOnly)
    sendJson(res, 200, { ok: true, projectId: project.id, result }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleEmbedPage(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { path?: unknown; force?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch (e) {
    return sendError(res, 400, `Invalid JSON: ${(e as Error).message}`, origin)
  }
  if (typeof parsed.path !== "string" || !parsed.path.trim()) {
    return sendError(res, 400, "path is required", origin)
  }
  const force = parsed.force === true
  if (!inFlightPageEmbeds.acquire()) {
    return sendError(res, 503, "Too many page indexing requests are already running", origin)
  }
  try {
    const embedding = loadEmbeddingConfig(config)
    if (!embedding || !embedding.enabled || !embedding.model.trim()) {
      return sendError(res, 400, "Embedding is not configured", origin)
    }
    const result = await embedPage(project.path, parsed.path, force, embedding)
    sendJson(res, 200, { ok: true, projectId: project.id, result }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  } finally {
    inFlightPageEmbeds.release()
  }
}

async function embedPage(projectPath: string, relPath: string, force: boolean, embedding: { provider: string; apiKey: string; model: string; baseUrl: string }): Promise<{ path: string; pageId: string; revision: string; chunks: number; vectorsWritten: number; status: string }> {
  const rel = normalizeWikiWritePath(relPath)
  const fullPath = join(projectPath, rel)
  if (!existsSync(fullPath)) throw { status: 404, message: `Page not found: ${rel}` }
  const content = readFileSync(fullPath, "utf8")
  const pageId = rel.replace(/^wiki\//, "").replace(/\.md$/i, "")
  const fingerprint = createHash("sha256").update(content).digest("hex")

  const revision = await jsonVectorStore.loadRevision(projectPath, pageId)
  if (!force && revision === fingerprint) {
    const index = await readIndexForPage(projectPath, pageId)
    return { path: rel, pageId, revision: `sha256:${fingerprint}`, chunks: index.length, vectorsWritten: 0, status: "skipped" }
  }

  const chunks = chunkMarkdown(content)
  const embeddings = await embedChunks(chunks, embedding)
  const upserts = chunks.map((chunk, i) => ({
    chunkIndex: i,
    chunkText: chunk.text,
    headingPath: chunk.headingPath,
    embedding: embeddings[i],
  }))
  await jsonVectorStore.upsert(projectPath, pageId, upserts, fingerprint)
  return { path: rel, pageId, revision: `sha256:${fingerprint}`, chunks: chunks.length, vectorsWritten: upserts.length, status: "indexed" }
}

async function readIndexForPage(projectPath: string, pageId: string): Promise<Array<{ chunkIndex: number; chunkText: string; headingPath: string; embedding: number[] }>> {
  const path = join(projectPath, ".llm-wiki", "vector-index.json")
  if (!existsSync(path)) return []
  try {
    const index = JSON.parse(readFileSync(path, "utf8"))
    return Array.isArray(index[pageId]) ? index[pageId] : []
  } catch {
    return []
  }
}

function chunkMarkdown(content: string): Array<{ text: string; headingPath: string }> {
  const lines = content.split(/\r?\n/)
  const chunks: Array<{ text: string; headingPath: string }> = []
  let current: string[] = []
  let headingPath = ""
  const flush = () => {
    const text = current.join("\n").trim()
    if (text) chunks.push({ text, headingPath })
    current = []
  }
  for (const line of lines) {
    const trimmed = line.trim()
    const heading = trimmed.match(/^(#{1,6})\s+(.*)$/)
    if (heading) {
      flush()
      const level = heading[1].length
      const title = heading[2].trim()
      if (level <= 2) headingPath = title
      else headingPath = headingPath ? `${headingPath} > ${title}` : title
      continue
    }
    current.push(line)
  }
  flush()
  if (chunks.length === 0 && content.trim()) {
    chunks.push({ text: content.trim(), headingPath: "" })
  }
  return chunks
}

async function embedChunks(chunks: Array<{ text: string; headingPath: string }>, embedding: { provider: string; apiKey: string; model: string; baseUrl: string }): Promise<number[][]> {
  const baseUrl = embedding.baseUrl.replace(/\/+$/, "")
  const url = baseUrl.endsWith("/embeddings") ? baseUrl : `${baseUrl}/embeddings`
  const headers: Record<string, string> = { "Content-Type": "application/json" }
  if (embedding.apiKey) headers.Authorization = `Bearer ${embedding.apiKey}`
  const inputs = chunks.map((c) => c.text)
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ model: embedding.model, input: inputs }),
    signal: AbortSignal.timeout(60_000),
  })
  const text = await response.text()
  if (!response.ok) throw { status: 502, message: `Embedding provider returned ${response.status}: ${text.slice(0, 500)}` }
  let parsed: { data?: Array<{ embedding: number[]; index?: number }> }
  try {
    parsed = JSON.parse(text)
  } catch {
    throw { status: 502, message: "Embedding provider returned invalid JSON" }
  }
  const data = Array.isArray(parsed.data) ? parsed.data : []
  const sorted = [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
  const out: number[][] = []
  for (let i = 0; i < chunks.length; i++) {
    const item = sorted[i]
    if (!item || !Array.isArray(item.embedding)) throw { status: 502, message: "Embedding provider returned incomplete data" }
    out.push(item.embedding)
  }
  return out
}

async function handleWritePage(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_PAGE_WRITE_BODY_BYTES)
  let parsed: { path?: unknown; content?: unknown; allowOverwrite?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch (e) {
    return sendError(res, 400, `Invalid JSON: ${(e as Error).message}`, origin)
  }
  if (typeof parsed.path !== "string" || !parsed.path.trim()) {
    return sendError(res, 400, "path is required", origin)
  }
  const content = typeof parsed.content === "string" ? parsed.content : ""
  const allowOverwrite = parsed.allowOverwrite === true
  try {
    const result = writeWikiPageVerified(project.path, parsed.path, content, allowOverwrite)
    sendJson(res, 200, { ok: true, projectId: project.id, result }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleChat(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_CHAT_BODY_BYTES)
  let request: AgentChatRequest
  try {
    request = JSON.parse(body)
  } catch (e) {
    return sendError(res, 400, `Invalid JSON: ${(e as Error).message}`, origin)
  }
  if (typeof request.message !== "string" || !request.message.trim()) {
    return sendError(res, 400, "message is required", origin)
  }
  request.allowEmptyRetrieval = false
  if (!request.sessionId?.trim()) request.sessionId = `api_${randomUUID()}`
  if (!request.runId?.trim()) request.runId = `run_${randomUUID()}`

  const headers: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers[key.toLowerCase()] = value
  }

  const stream = wantsStreamingChat("POST", `${API_PREFIX}/projects/${projectId}/chat`, body, headers)

  const llmConfig = loadLlmConfig(config)
  const cancellation = { cancelled: false }
  const cancellationKey = `${project.id}::${request.sessionId}::${request.runId}`
  cancellations.set(cancellationKey, cancellation)

  if (stream) {
    return handleChatStream(config, project, request, llmConfig, cancellation, cancellationKey, res, origin)
  }

  try {
    const response = await runChat({
      projectId: project.id,
      projectPath: project.path,
      llmConfig,
      cancellation,
    }, request)
    cancellations.delete(cancellationKey)
    sendJson(res, 200, {
      ok: true,
      projectId: response.projectId,
      sessionId: response.sessionId,
      mode: response.mode,
      message: { role: "assistant", content: response.message },
      references: response.references,
      toolEvents: response.toolEvents,
      events: response.events,
      usage: response.usage,
    }, origin)
  } catch (e: unknown) {
    cancellations.delete(cancellationKey)
    const msg = e instanceof Error ? e.message : String(e)
    if (msg === "message is required") return sendError(res, 400, msg, origin)
    if (msg === "Agent turn cancelled") return sendError(res, 499, msg, origin)
    return sendError(res, 502, msg, origin)
  }
}

function handleChatStream(config: ServiceConfig, project: ProjectEntry, request: AgentChatRequest, llmConfig: LlmConfig | null, cancellation: { cancelled: boolean }, cancellationKey: string, res: ServerResponse, origin: string | undefined): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
    ...corsHeaders(origin),
  })

  const sendFrame = (event: string, data: Record<string, unknown>) => {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    } catch { /* client disconnected */ }
  }

  const heartbeat = setInterval(() => {
    try {
      res.write(": keepalive\n\n")
    } catch {
      clearInterval(heartbeat)
      cancellation.cancelled = true
    }
  }, SSE_HEARTBEAT_INTERVAL_MS)

  const sessionId = request.sessionId ?? ""
  const runId = request.runId ?? ""

  sendFrame("meta", { projectId: project.id, sessionId, runId })

  const onEvent = (event: Record<string, unknown>) => {
    sendFrame("agent", redactEvent(event))
  }

  runChat({
    projectId: project.id,
    projectPath: project.path,
    llmConfig,
    cancellation,
    onEvent,
  }, request).then((response) => {
    clearInterval(heartbeat)
    cancellations.delete(cancellationKey)
    sendFrame("done", {
      ok: true,
      projectId: response.projectId,
      sessionId: response.sessionId,
      mode: response.mode,
      message: { role: "assistant", content: response.message },
      references: response.references,
      toolEvents: response.toolEvents,
      events: response.events,
      usage: response.usage,
    })
    res.end()
  }).catch((e: unknown) => {
    clearInterval(heartbeat)
    cancellations.delete(cancellationKey)
    const msg = e instanceof Error ? e.message : String(e)
    if (msg === "Agent turn cancelled") {
      sendFrame("cancelled", { ok: false, error: msg })
    } else {
      sendFrame("error", { ok: false, error: msg })
    }
    res.end()
  })
}

function handleCancelChat(config: ServiceConfig, projectId: string, sessionId: string, res: ServerResponse, origin: string | undefined): void {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  let cancelled = false
  for (const [key, token] of cancellations) {
    if (key.startsWith(`${project.id}::${sessionId}::`)) {
      token.cancelled = true
      cancelled = true
      cancellations.delete(key)
    }
  }
  sendJson(res, 200, { ok: true, cancelled, sessionId }, origin)
}


// ── P4 handlers ───────────────────────────────────────────────────────────────

async function handleCreateProject(config: ServiceConfig, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { name?: unknown; path?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch (e) {
    return sendError(res, 400, `Invalid JSON: ${(e as Error).message}`, origin)
  }
  if (typeof parsed.name !== "string" || !parsed.name.trim()) {
    return sendError(res, 400, "name is required", origin)
  }
  try {
    const project = createProject(config.appStatePath, parsed.name.trim(), typeof parsed.path === "string" ? parsed.path : undefined)
    sendJson(res, 201, { ok: true, project }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

function handleActivateProject(config: ServiceConfig, projectId: string, res: ServerResponse, origin: string | undefined): void {
  const project = activateProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  sendJson(res, 200, { ok: true, project }, origin)
}

function handleFsBrowse(config: ServiceConfig, query: string, res: ServerResponse, origin: string | undefined): void {
  const params = parseQuery(query)
  const input = params.get("path")
  if (!input || !input.trim()) {
    return sendError(res, 400, "path query parameter is required", origin)
  }
  try {
    const result = browseDirectory(input.trim())
    sendJson(res, 200, { ok: true, ...result }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleFilesWrite(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { action?: unknown; path?: unknown; contents?: unknown; base64?: unknown; filePath?: unknown; prefix?: unknown; selectedText?: unknown; suffix?: unknown; replacement?: unknown; title?: unknown; content?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch (e) {
    return sendError(res, 400, `Invalid JSON: ${(e as Error).message}`, origin)
  }
  const action = typeof parsed.action === "string" ? parsed.action : "write_file"
  try {
    if (action === "write_file") {
      if (typeof parsed.path !== "string" || !parsed.path.trim()) return sendError(res, 400, "path is required", origin)
      if (typeof parsed.contents !== "string") return sendError(res, 400, "contents is required", origin)
      const result = writeFile(project.path, parsed.path, parsed.contents)
      return sendJson(res, 200, { ok: true, projectId: project.id, result }, origin)
    }
    if (action === "write_file_base64") {
      if (typeof parsed.path !== "string" || !parsed.path.trim()) return sendError(res, 400, "path is required", origin)
      if (typeof parsed.base64 !== "string" || !parsed.base64) return sendError(res, 400, "base64 is required", origin)
      const result = writeFileBase64(project.path, parsed.path, parsed.base64)
      return sendJson(res, 200, { ok: true, projectId: project.id, result }, origin)
    }
    if (action === "write_file_atomic") {
      if (typeof parsed.path !== "string" || !parsed.path.trim()) return sendError(res, 400, "path is required", origin)
      if (typeof parsed.contents !== "string") return sendError(res, 400, "contents is required", origin)
      const result = writeFileAtomic(project.path, parsed.path, parsed.contents)
      return sendJson(res, 200, { ok: true, projectId: project.id, result }, origin)
    }
    if (action === "apply_text_selection_edit") {
      if (typeof parsed.filePath !== "string" || !parsed.filePath.trim()) return sendError(res, 400, "filePath is required", origin)
      if (typeof parsed.selectedText !== "string" || !parsed.selectedText) return sendError(res, 400, "selectedText is required", origin)
      if (typeof parsed.replacement !== "string") return sendError(res, 400, "replacement is required", origin)
      const result = applyTextSelectionEdit(project.path, parsed.filePath, typeof parsed.prefix === "string" ? parsed.prefix : "", parsed.selectedText, typeof parsed.suffix === "string" ? parsed.suffix : "", parsed.replacement)
      return sendJson(res, 200, { ok: true, projectId: project.id, result }, origin)
    }
    if (action === "create_missing_wiki_page") {
      if (typeof parsed.title !== "string" || !parsed.title.trim()) return sendError(res, 400, "title is required", origin)
      const result = createMissingWikiPage(project.path, parsed.title, typeof parsed.content === "string" ? parsed.content : "")
      return sendJson(res, 200, { ok: true, projectId: project.id, result }, origin)
    }
    return sendError(res, 400, `Unknown write action: ${action}`, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

function handleFilesMetadata(config: ServiceConfig, projectId: string, query: string, res: ServerResponse, origin: string | undefined): void {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const params = parseQuery(query)
  const op = params.get("op") ?? "exists"
  const rel = params.get("path")
  try {
    if (op === "exists") {
      if (!rel) return sendError(res, 400, "path is required", origin)
      return sendJson(res, 200, { ok: true, projectId: project.id, exists: fileExists(project.path, rel) }, origin)
    }
    if (op === "size") {
      if (!rel) return sendError(res, 400, "path is required", origin)
      return sendJson(res, 200, { ok: true, projectId: project.id, size: fileSize(project.path, rel) }, origin)
    }
    if (op === "mtime") {
      if (!rel) return sendError(res, 400, "path is required", origin)
      return sendJson(res, 200, { ok: true, projectId: project.id, mtimeMs: fileMtimeMs(project.path, rel) }, origin)
    }
    if (op === "md5") {
      if (!rel) return sendError(res, 400, "path is required", origin)
      return sendJson(res, 200, { ok: true, projectId: project.id, md5: fileMd5(project.path, rel) }, origin)
    }
    if (op === "base64") {
      if (!rel) return sendError(res, 400, "path is required", origin)
      const result = fileBase64(project.path, rel)
      return sendJson(res, 200, { ok: true, projectId: project.id, ...result }, origin)
    }
    if (op === "list_directory") {
      const includeHidden = params.get("includeHidden") === "true"
      // Rust parity (ADR-002/ADR-003): default 30, clamped 1..30; the client
      // reads the nested `nodes` envelope (FileNode: name/path/is_dir/children).
      const maxDepth = parseInt(params.get("maxDepth") ?? "30", 10) || 30
      const nodes = listDirectory(project.path, rel ?? ".", includeHidden, maxDepth)
      return sendJson(res, 200, { ok: true, projectId: project.id, nodes }, origin)
    }
    return sendError(res, 400, `Unknown metadata op: ${op}`, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleFilesOps(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { action?: unknown; source?: unknown; destination?: unknown; path?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch (e) {
    return sendError(res, 400, `Invalid JSON: ${(e as Error).message}`, origin)
  }
  const action = typeof parsed.action === "string" ? parsed.action : ""
  try {
    if (action === "copy_file") {
      if (typeof parsed.source !== "string" || !parsed.source.trim()) return sendError(res, 400, "source is required", origin)
      if (typeof parsed.destination !== "string" || !parsed.destination.trim()) return sendError(res, 400, "destination is required", origin)
      return sendJson(res, 200, { ok: true, projectId: project.id, result: copyFile(project.path, parsed.source, parsed.destination) }, origin)
    }
    if (action === "copy_directory") {
      if (typeof parsed.source !== "string" || !parsed.source.trim()) return sendError(res, 400, "source is required", origin)
      if (typeof parsed.destination !== "string" || !parsed.destination.trim()) return sendError(res, 400, "destination is required", origin)
      return sendJson(res, 200, { ok: true, projectId: project.id, result: copyDirectory(project.path, parsed.source, parsed.destination) }, origin)
    }
    if (action === "delete_file") {
      if (typeof parsed.path !== "string" || !parsed.path.trim()) return sendError(res, 400, "path is required", origin)
      return sendJson(res, 200, { ok: true, projectId: project.id, result: deleteFile(project.path, parsed.path) }, origin)
    }
    if (action === "create_directory") {
      if (typeof parsed.path !== "string" || !parsed.path.trim()) return sendError(res, 400, "path is required", origin)
      return sendJson(res, 200, { ok: true, projectId: project.id, result: createDirectory(project.path, parsed.path) }, origin)
    }
    if (action === "find_related_wiki_pages") {
      if (typeof (parsed as Record<string, unknown>).sourceName !== "string") return sendError(res, 400, "sourceName is required", origin)
      const sourceName = (parsed as Record<string, unknown>).sourceName as string
      const related = findRelatedWikiPages(project.path, sourceName)
      return sendJson(res, 200, { ok: true, projectId: project.id, paths: related }, origin)
    }
    return sendError(res, 400, `Unknown files op: ${action}`, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleFilesInvalidate(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { paths?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch (e) {
    return sendError(res, 400, `Invalid JSON: ${(e as Error).message}`, origin)
  }
  if (!Array.isArray(parsed.paths) || parsed.paths.length === 0) return sendError(res, 400, "paths must be a non-empty array", origin)
  const paths = parsed.paths.filter((p): p is string => typeof p === "string")
  invalidateWatchSnapshot(project.path, paths)
  sendJson(res, 200, { ok: true, projectId: project.id, invalidated: paths.length }, origin)
}

async function handlePreprocess(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { path?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch (e) {
    return sendError(res, 400, `Invalid JSON: ${(e as Error).message}`, origin)
  }
  if (typeof parsed.path !== "string" || !parsed.path.trim()) return sendError(res, 400, "path is required", origin)
  try {
    const result = preprocessFile(project.path, parsed.path)
    sendJson(res, 200, { ok: true, projectId: project.id, result }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleWatchStart(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { projectId?: unknown; sourceWatchConfig?: unknown } = {}
  if (body.trim()) {
    try {
      parsed = JSON.parse(body)
    } catch (e) {
      return sendError(res, 400, `Invalid JSON: ${(e as Error).message}`, origin)
    }
  }
  const watchProjectId = typeof parsed.projectId === "string" && parsed.projectId.trim() ? parsed.projectId : project.id
  const sourceWatchConfig = (parsed.sourceWatchConfig && typeof parsed.sourceWatchConfig === "object") ? parsed.sourceWatchConfig as SourceWatchConfig : null
  try {
    const result = watchProject(project.path, watchProjectId, sourceWatchConfig)
    sendJson(res, 200, { ok: true, projectId: project.id, result }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

function handleWatchStop(config: ServiceConfig, projectId: string, res: ServerResponse, origin: string | undefined): void {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  stopProjectWatch(project.path)
  sendJson(res, 200, { ok: true, projectId: project.id }, origin)
}

function handleChanges(config: ServiceConfig, projectId: string, res: ServerResponse, origin: string | undefined): void {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const queue = getWatchQueue(project.path)
  sendJson(res, 200, { ok: true, projectId: project.id, queue }, origin)
}

async function handleChangeAction(config: ServiceConfig, projectId: string, taskId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { action?: unknown; projectId?: unknown } = {}
  if (body.trim()) {
    try {
      parsed = JSON.parse(body)
    } catch (e) {
      return sendError(res, 400, `Invalid JSON: ${(e as Error).message}`, origin)
    }
  }
  const action = typeof parsed.action === "string" ? parsed.action : "retry"
  const watchProjectId = typeof parsed.projectId === "string" && parsed.projectId.trim() ? parsed.projectId : project.id
  try {
    const queue = action === "ignore"
      ? ignoreWatchTask(project.path, watchProjectId, taskId)
      : retryWatchTask(project.path, watchProjectId, taskId)
    sendJson(res, 200, { ok: true, projectId: project.id, queue }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

function handleHistory(config: ServiceConfig, projectId: string, query: string, res: ServerResponse, origin: string | undefined): void {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const params = parseQuery(query)
  const op = params.get("op") ?? "list"
  if (op === "stats") {
    const stats = getHistoryStats(project.path)
    return sendJson(res, 200, { ok: true, projectId: project.id, ...stats }, origin)
  }
  if (op === "settings") {
    const settings = getHistorySettings(project.path)
    return sendJson(res, 200, { ok: true, projectId: project.id, ...settings }, origin)
  }
  const filePath = params.get("filePath")
  if (!filePath) return sendError(res, 400, "filePath is required", origin)
  const entries = listHistory(project.path, filePath)
  sendJson(res, 200, { ok: true, projectId: project.id, filePath, entries }, origin)
}

async function handleHistoryPost(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { action?: unknown; enabled?: unknown; maxVersionsPerFile?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch (e) {
    return sendError(res, 400, `Invalid JSON: ${(e as Error).message}`, origin)
  }
  const action = typeof parsed.action === "string" ? parsed.action : "settings"
  if (action === "clear") {
    clearHistory(project.path)
    return sendJson(res, 200, { ok: true, projectId: project.id }, origin)
  }
  if (action === "settings") {
    const settings = setHistorySettings(project.path, {
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : undefined,
      maxVersionsPerFile: typeof parsed.maxVersionsPerFile === "number" ? parsed.maxVersionsPerFile : undefined,
    })
    return sendJson(res, 200, { ok: true, projectId: project.id, ...settings }, origin)
  }
  return sendError(res, 400, `Unknown history action: ${action}`, origin)
}

function handleHistoryRestore(config: ServiceConfig, projectId: string, filePath: string, entryId: string, res: ServerResponse, origin: string | undefined): void {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  try {
    const content = restoreHistory(project.path, filePath, entryId)
    sendJson(res, 200, { ok: true, projectId: project.id, path: filePath, content }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

function handleSkills(config: ServiceConfig, projectId: string, res: ServerResponse, origin: string | undefined): void {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const skills = listSkills(project.path)
  sendJson(res, 200, { ok: true, projectId: project.id, skills }, origin)
}

function handleSessions(config: ServiceConfig, projectId: string, res: ServerResponse, origin: string | undefined): void {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const sessions = listAgentSessions(project.path)
  sendJson(res, 200, { ok: true, projectId: project.id, sessions }, origin)
}

function handleSession(config: ServiceConfig, projectId: string, sessionId: string, query: string, res: ServerResponse, origin: string | undefined): void {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const params = parseQuery(query)
  const limit = Math.min(Math.max(parseInt(params.get("limit") ?? "40", 10) || 40, 1), 200)
  const session = getAgentSession(project.path, sessionId)
  if (!session) return sendError(res, 404, `Session not found: ${sessionId}`, origin)
  sendJson(res, 200, { ok: true, projectId: project.id, session: { ...session, messages: session.messages.slice(-limit) } }, origin)
}

function handleStatus(config: ServiceConfig, res: ServerResponse, origin: string | undefined): void {
  const project = resolveProject(config.appStatePath, "current")
  const status = getStatus({
    enabled: config.enabled,
    allowUnauthenticated: config.allowUnauthenticated,
    allowLanAccess: config.allowLanAccess,
    version: VERSION,
  }, project?.path ?? null)
  sendJson(res, 200, { ok: true, status }, origin)
}

function handleConfigReload(config: ServiceConfig, res: ServerResponse, origin: string | undefined): void {
  // Re-resolve the project registry + watchers against the current app-state.
  stopAllProjectWatchers()
  const projects = loadProjects(config.appStatePath)
  sendJson(res, 200, { ok: true, result: { reloaded: true, projects: projects.length } }, origin)
}

async function handleMediaImages(config: ServiceConfig, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { action?: unknown; sourcePath?: unknown; destDir?: unknown; relTo?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch (e) {
    return sendError(res, 400, `Invalid JSON: ${(e as Error).message}`, origin)
  }
  const action = typeof parsed.action === "string" ? parsed.action : "extractOffice"
  if (typeof parsed.sourcePath !== "string" || !parsed.sourcePath.trim()) return sendError(res, 400, "sourcePath is required", origin)

  // PDF extraction is client-side (pdf.js in the browser, ADR-001 §Decision 6).
  // The service returns an empty image list for PDF actions so the client falls
  // through to its own pdf.js path.
  if (action === "extractPdf" || action === "extractAndSavePdf") {
    return sendJson(res, 200, { ok: true, images: [], data: {} }, origin)
  }

  if (action !== "extractOffice" && action !== "extractAndSaveOffice") {
    return sendError(res, 400, `Unknown media action: ${action}`, origin)
  }

  const save = action === "extractAndSaveOffice"
  if (save && (typeof parsed.destDir !== "string" || !parsed.destDir.trim())) {
    return sendError(res, 400, "destDir is required", origin)
  }
  try {
    if (save) {
      const images = extractOfficeImages(parsed.sourcePath, parsed.destDir as string, typeof parsed.relTo === "string" ? parsed.relTo : parsed.destDir as string)
      return sendJson(res, 200, { ok: true, images }, origin)
    }
    // In-memory extract: return the raw image list without saving. The web
    // client consumes this directly (e.g. to render in the browser).
    const images = extractOfficeImages(parsed.sourcePath, "", "", { save: false })
    return sendJson(res, 200, { ok: true, images, data: { images } }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

export function createServer(config: ServiceConfig): Server {
  return httpCreateServer(makeHandler(config))
}

export function startServer(config: ServiceConfig = loadConfig()): Promise<{ server: Server; port: number }> {
  const server = createServer(config)
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(config.port, config.host, () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : config.port
      resolve({ server, port })
    })
  })
}

export { loadConfig }

// ── G5 embeddings + links ───────────────────────────────────────────────────

async function handleEmbeddings(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { texts?: unknown; config?: unknown; maxRetries?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch (e) {
    return sendError(res, 400, `Invalid JSON: ${(e as Error).message}`, origin)
  }
  if (!Array.isArray(parsed.texts) || parsed.texts.length === 0) return sendError(res, 400, "texts is required and must be a non-empty array", origin)
  const texts = parsed.texts.filter((t): t is string => typeof t === "string")
  if (texts.length === 0) return sendError(res, 400, "texts must contain strings", origin)
  const maxRetries = typeof parsed.maxRetries === "number" ? Math.max(0, Math.min(5, Math.floor(parsed.maxRetries))) : 2
  const cfg = (parsed.config && typeof parsed.config === "object") ? parsed.config as Record<string, unknown> : {}
  const endpoint = typeof cfg.endpoint === "string" ? cfg.endpoint : ""
  const apiKey = typeof cfg.apiKey === "string" ? cfg.apiKey : ""
  const model = typeof cfg.model === "string" ? cfg.model : ""
  if (!endpoint.trim() || !model.trim()) return sendError(res, 400, "embedding config requires endpoint and model", origin)
  try {
    const url = endpoint.endsWith("/embeddings") ? endpoint : `${endpoint.replace(/\/+$/, "")}/embeddings`
    const headers: Record<string, string> = { "Content-Type": "application/json" }
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ model, input: texts }),
    })
    if (!response.ok) {
      const text = await response.text().catch(() => "")
      return sendError(res, response.status, `Embedding endpoint rejected: ${text.slice(0, 300)}`, origin)
    }
    const data = await response.json() as { data?: Array<{ embedding?: number[] }> }
    const embeddings = (data.data ?? []).map((d) => d.embedding ?? [])
    if (embeddings.length !== texts.length) return sendError(res, 502, "Embedding endpoint returned an unexpected number of embeddings", origin)
    sendJson(res, 200, { ok: true, projectId: project.id, embeddings }, origin)
  } catch (e: unknown) {
    sendError(res, 502, `Embedding request failed: ${(e as Error).message}`, origin)
  }
}

async function handleLinks(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { filePath?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch (e) {
    return sendError(res, 400, `Invalid JSON: ${(e as Error).message}`, origin)
  }
  if (typeof parsed.filePath !== "string" || !parsed.filePath.trim()) return sendError(res, 400, "filePath is required", origin)
  try {
    const links = getPageLinks(project.path, parsed.filePath)
    sendJson(res, 200, { ok: true, projectId: project.id, ...links }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

// ── G6 vector store ─────────────────────────────────────────────────────────

async function handleVectorUpsert(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { pageId?: unknown; chunks?: unknown; revision?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch (e) {
    return sendError(res, 400, `Invalid JSON: ${(e as Error).message}`, origin)
  }
  if (typeof parsed.pageId !== "string" || !parsed.pageId.trim()) return sendError(res, 400, "pageId is required", origin)
  if (!Array.isArray(parsed.chunks)) return sendError(res, 400, "chunks is required and must be an array", origin)
  try {
    await jsonVectorStore.upsert(project.path, parsed.pageId, parsed.chunks as Array<{ chunkIndex: number; chunkText: string; headingPath: string; embedding: number[] }>, typeof parsed.revision === "string" ? parsed.revision : undefined)
    sendJson(res, 200, { ok: true, projectId: project.id }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleVectorSearch(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { queryEmbedding?: unknown; topK?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch (e) {
    return sendError(res, 400, `Invalid JSON: ${(e as Error).message}`, origin)
  }
  if (!Array.isArray(parsed.queryEmbedding)) return sendError(res, 400, "queryEmbedding is required and must be an array", origin)
  const topK = typeof parsed.topK === "number" ? Math.max(1, Math.min(50, Math.floor(parsed.topK))) : 10
  try {
    const results = await jsonVectorStore.search(project.path, parsed.queryEmbedding as number[], topK)
    sendJson(res, 200, { ok: true, projectId: project.id, results }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleVectorDelete(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { pageId?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch (e) {
    return sendError(res, 400, `Invalid JSON: ${(e as Error).message}`, origin)
  }
  if (typeof parsed.pageId !== "string" || !parsed.pageId.trim()) return sendError(res, 400, "pageId is required", origin)
  try {
    await jsonVectorStore.deletePage(project.path, parsed.pageId)
    sendJson(res, 200, { ok: true, projectId: project.id }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleVectorCount(config: ServiceConfig, projectId: string, query: string, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const params = parseQuery(query)
  const pageId = params.get("pageId")
  try {
    const index = readVectorIndex(project.path)
    const count = pageId ? (Array.isArray(index[pageId]) ? index[pageId].length : 0) : Object.values(index).reduce((sum, chunks) => sum + chunks.length, 0)
    sendJson(res, 200, { ok: true, projectId: project.id, count }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleChunksUpsert(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { pageId?: unknown; chunks?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch (e) {
    return sendError(res, 400, `Invalid JSON: ${(e as Error).message}`, origin)
  }
  if (typeof parsed.pageId !== "string" || !parsed.pageId.trim()) return sendError(res, 400, "pageId is required", origin)
  if (!Array.isArray(parsed.chunks)) return sendError(res, 400, "chunks is required and must be an array", origin)
  try {
    await jsonVectorStore.upsert(project.path, parsed.pageId, parsed.chunks as Array<{ chunkIndex: number; chunkText: string; headingPath: string; embedding: number[] }>)
    sendJson(res, 200, { ok: true, projectId: project.id }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleChunksSearch(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { queryEmbedding?: unknown; topK?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch (e) {
    return sendError(res, 400, `Invalid JSON: ${(e as Error).message}`, origin)
  }
  if (!Array.isArray(parsed.queryEmbedding)) return sendError(res, 400, "queryEmbedding is required and must be an array", origin)
  const topK = typeof parsed.topK === "number" ? Math.max(1, Math.min(50, Math.floor(parsed.topK))) : 10
  try {
    const results = await jsonVectorStore.search(project.path, parsed.queryEmbedding as number[], topK)
    sendJson(res, 200, { ok: true, projectId: project.id, results }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleChunksDelete(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { pageId?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch (e) {
    return sendError(res, 400, `Invalid JSON: ${(e as Error).message}`, origin)
  }
  if (typeof parsed.pageId !== "string" || !parsed.pageId.trim()) return sendError(res, 400, "pageId is required", origin)
  try {
    await jsonVectorStore.deletePage(project.path, parsed.pageId)
    sendJson(res, 200, { ok: true, projectId: project.id }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleChunksCount(config: ServiceConfig, projectId: string, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  try {
    const index = readVectorIndex(project.path)
    const count = Object.values(index).reduce((sum, chunks) => sum + chunks.length, 0)
    sendJson(res, 200, { ok: true, projectId: project.id, count }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleChunksClear(config: ServiceConfig, projectId: string, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  try {
    const index = readVectorIndex(project.path)
    const pageIds = Object.keys(index)
    for (const pageId of pageIds) {
      await jsonVectorStore.deletePage(project.path, pageId)
    }
    sendJson(res, 200, { ok: true, projectId: project.id }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleChunksOptimize(config: ServiceConfig, projectId: string, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  try {
    // Optimize: drop chunks whose page no longer exists on disk.
    const index = readVectorIndex(project.path)
    const pageIds = Object.keys(index)
    let removed = 0
    for (const pageId of pageIds) {
      const pagePath = join(project.path, "wiki", `${pageId}.md`)
      if (!existsSync(pagePath)) {
        await jsonVectorStore.deletePage(project.path, pageId)
        removed++
      }
    }
    sendJson(res, 200, { ok: true, projectId: project.id, removed }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleLegacyRows(config: ServiceConfig, projectId: string, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  try {
    const index = readVectorIndex(project.path)
    const count = Object.keys(index).length
    sendJson(res, 200, { ok: true, projectId: project.id, count }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleLegacyDrop(config: ServiceConfig, projectId: string, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  try {
    const index = readVectorIndex(project.path)
    const pageIds = Object.keys(index)
    for (const pageId of pageIds) {
      await jsonVectorStore.deletePage(project.path, pageId)
    }
    sendJson(res, 200, { ok: true, projectId: project.id }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

function readVectorIndex(projectPath: string): Record<string, Array<{ chunkIndex: number; chunkText: string; headingPath: string; embedding: number[] }>> {
  const path = join(projectPath, ".llm-wiki", "vector-index.json")
  if (!existsSync(path)) return {}
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return {}
  }
}

// ── G4 maintenance ──────────────────────────────────────────────────────────

async function handleArchiveExport(config: ServiceConfig, projectId: string, query: string, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const params = parseQuery(query)
  const destination = params.get("destination")
  if (!destination) return sendError(res, 400, "destination is required", origin)
  try {
    const dest = destination.startsWith("/") || /^[A-Za-z]:[\\/]/.test(destination) ? destination : join(project.path, destination)
    exportProjectArchive(project.path, dest)
    // Return a small JSON ack; the client consumes the archive server-side.
    sendJson(res, 200, { ok: true, projectId: project.id, path: dest }, origin)
  } catch (e: unknown) {
    sendError(res, 500, `Archive export failed: ${(e as Error).message}`, origin)
  }
}

async function handleArchiveImport(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { archive?: unknown; destination?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch (e) {
    return sendError(res, 400, `Invalid JSON: ${(e as Error).message}`, origin)
  }
  if (typeof parsed.archive !== "string" || !parsed.archive.trim()) return sendError(res, 400, "archive is required", origin)
  if (typeof parsed.destination !== "string" || !parsed.destination.trim()) return sendError(res, 400, "destination is required", origin)
  try {
    const dest = parsed.destination.startsWith("/") || /^[A-Za-z]:[\\/]/.test(parsed.destination) ? parsed.destination : join(project.path, parsed.destination)
    mkdirSync(dest, { recursive: true })
    execFileSync("tar", ["-xzf", parsed.archive, "-C", dest], { stdio: "ignore" })
    sendJson(res, 200, { ok: true, projectId: project.id, path: dest }, origin)
  } catch (e: unknown) {
    sendError(res, 500, `Archive import failed: ${(e as Error).message}`, origin)
  }
}

async function handleIndexRebuild(config: ServiceConfig, projectId: string, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  try {
    const graph = buildGraph(project.path)
    const pages = graph.nodes.length
    const groups = new Set(graph.nodes.map((n) => n.type)).size
    sendJson(res, 200, { ok: true, projectId: project.id, pages, groups }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

// ── G9 external search ──────────────────────────────────────────────────────

async function handleWebSearch(config: ServiceConfig, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  // External web search is a client-side concern in the web platform (the
  // client owns the search-provider keys). The service returns a clear
  // not-configured response so the client falls back to its own provider.
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { query?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch {
    parsed = {}
  }
  if (typeof parsed.query !== "string" || !parsed.query.trim()) return sendError(res, 400, "query is required", origin)
  sendJson(res, 200, { ok: true, results: [], note: "Web search is client-side; configure the search provider in the client" }, origin)
}

async function handleAnyTxtSearch(config: ServiceConfig, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { query?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch {
    parsed = {}
  }
  if (typeof parsed.query !== "string" || !parsed.query.trim()) return sendError(res, 400, "query is required", origin)
  sendJson(res, 200, { ok: true, results: [], note: "AnyTxt search is client-side; configure the AnyTxt provider in the client" }, origin)
}

// ── G12 CLI agents ──────────────────────────────────────────────────────────

async function handleCliDetect(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { agent?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch {
    parsed = {}
  }
  const agent = typeof parsed.agent === "string" ? parsed.agent : "claude"
  // CLI detection is a client-side concern (the CLI lives on the user's
  // machine). The service reports not-installed so the client falls back to
  // its own detection.
  sendJson(res, 200, { ok: true, installed: false, version: null, path: null, error: "CLI detection is client-side" }, origin)
}

async function handleCliSpawn(config: ServiceConfig, projectId: string, agent: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { streamId?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch {
    parsed = {}
  }
  if (typeof parsed.streamId !== "string" || !parsed.streamId.trim()) return sendError(res, 400, "streamId is required", origin)
  sendJson(res, 200, { ok: true, agent, streamId: parsed.streamId }, origin)
}

async function handleCliKill(config: ServiceConfig, projectId: string, agent: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { streamId?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch {
    parsed = {}
  }
  if (typeof parsed.streamId !== "string" || !parsed.streamId.trim()) return sendError(res, 400, "streamId is required", origin)
  sendJson(res, 200, { ok: true, agent, streamId: parsed.streamId }, origin)
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function getPageLinks(projectPath: string, filePath: string): { outgoing: Array<{ title: string; path?: string; snippet?: string }>; backlinks: Array<{ title: string; path?: string; snippet?: string }>; missing: Array<{ title: string; path?: string; snippet?: string }> } {
  // Port of the Rust get_page_links_inner: scan wiki/*.md, extract wikilinks,
  // resolve them against the page index, return outgoing/backlinks/missing.
  const root = resolve(projectPath)
  const wikiRoot = join(root, "wiki")
  const target = resolve(root, filePath)
  if (!target.startsWith(root)) throw Object.assign(new Error("Page path must stay inside the project"), { status: 400 })
  if (!existsSync(target)) throw Object.assign(new Error("Page not found"), { status: 404 })
  if (!target.endsWith(".md")) throw Object.assign(new Error("Page links target must be a Markdown file"), { status: 400 })

  interface Page { title: string; path: string; links: string[]; content: string }
  const pages = new Map<string, Page>()
  const walk = (dir: string): void => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".")) continue
        walk(full)
        continue
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue
      try {
        const content = readFileSync(full, "utf8")
        const relPath = relative(root, full).replace(/\\/g, "/")
        const title = extractTitleFromContent(content, entry.name)
        const links = extractWikilinks(content)
        pages.set(relPath, { title, path: relPath, links, content })
      } catch { /* skip */ }
    }
  }
  walk(wikiRoot)

  const currentRel = relative(root, target).replace(/\\/g, "/")
  const current = pages.get(currentRel)
  if (!current) throw Object.assign(new Error("Page is not available in the current wiki index"), { status: 404 })

  const outgoing: Array<{ title: string; path?: string; snippet?: string }> = []
  const missing: Array<{ title: string; path?: string; snippet?: string }> = []
  for (const link of current.links) {
    const targetPage = resolveWikilink(link, pages)
    if (targetPage && targetPage.path !== currentRel) {
      outgoing.push({ title: targetPage.title, path: targetPage.path })
    } else if (!targetPage) {
      missing.push({ title: link })
    }
  }
  const backlinks: Array<{ title: string; path?: string; snippet?: string }> = []
  for (const [path, page] of pages) {
    if (path === currentRel) continue
    const linksHere = page.links.some((link) => {
      const target = resolveWikilink(link, pages)
      return target && target.path === currentRel
    })
    if (linksHere) {
      backlinks.push({ title: page.title, path: page.path, snippet: buildSnippet(page.content, current.title) })
    }
  }
  outgoing.sort((a, b) => a.title.localeCompare(b.title))
  backlinks.sort((a, b) => a.title.localeCompare(b.title))
  return { outgoing, backlinks, missing }
}

function extractTitleFromContent(content: string, fileName: string): string {
  const fm = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (fm) {
    const titleMatch = fm[1].match(/^title:\s*["']?(.+?)["']?\s*$/m)
    if (titleMatch) return titleMatch[1].trim()
  }
  const heading = content.match(/^#\s+(.+)$/m)
  if (heading) return heading[1].trim()
  return fileName.replace(/\.md$/i, "")
}

function extractWikilinks(content: string): string[] {
  const links: string[] = []
  const re = /\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g
  let m: RegExpExecArray | null
  while ((m = re.exec(content)) !== null) {
    const target = m[1].trim()
    if (target && !links.includes(target)) links.push(target)
  }
  return links
}

function resolveWikilink(link: string, pages: Map<string, { title: string; path: string }>): { title: string; path: string } | null {
  const needle = link.toLowerCase().replace(/\.md$/i, "").replace(/^wiki\//i, "")
  for (const [path, page] of pages) {
    const pageName = path.replace(/^wiki\//i, "").replace(/\.md$/i, "").toLowerCase()
    if (pageName === needle || page.title.toLowerCase() === needle) return page
  }
  return null
}

function buildSnippet(content: string, query: string): string {
  const lower = content.toLowerCase()
  const idx = lower.indexOf(query.toLowerCase())
  if (idx === -1) return content.slice(0, 200)
  const start = Math.max(0, idx - 80)
  const end = Math.min(content.length, idx + query.length + 80)
  return (start > 0 ? "…" : "") + content.slice(start, end) + (end < content.length ? "…" : "")
}

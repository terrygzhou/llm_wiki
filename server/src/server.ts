// llm-wiki-server — Node web backend (ADR-001 / ADR-003).
//
// Single Node service owning filesystem/project storage, vector store, file
// watching, agent runtime, LLM provider calls. Route surface matches the Rust
// api_server.rs contract exactly (same paths, envelope, SSE semantics).
import { createServer as httpCreateServer, type IncomingMessage, type ServerResponse, type Server } from "node:http"
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { randomUUID, createHash } from "node:crypto"
import { loadConfig, type ServiceConfig } from "./config.js"
import { isTokenAuthorized } from "./auth.js"
import { RateLimiter, InFlight } from "./ratelimit.js"
import { loadProjects, resolveProject, createProject, openProject, registerProject, setCurrentProjectPath, type ProjectEntry } from "./projects.js"
import {
  resolveProjectPath as fsResolveProjectPath,
  writeFile as fsWriteFile,
  writeFileBase64 as fsWriteFileBase64,
  writeFileAtomic as fsWriteFileAtomic,
  applyTextSelectionEdit as fsApplyTextSelectionEdit,
  createMissingWikiPage as fsCreateMissingWikiPage,
  listDirectoryTree,
  copyFile as fsCopyFile,
  copyDirectory as fsCopyDirectory,
  deleteFile as fsDeleteFile,
  findRelatedWikiPages as fsFindRelatedWikiPages,
  createDirectory as fsCreateDirectory,
  readFileAsBase64 as fsReadFileAsBase64,
  fileExists as fsFileExists,
  getFileModifiedTime as fsGetFileModifiedTime,
  getFileSize as fsGetFileSize,
  getFileMd5 as fsGetFileMd5,
  preprocessFile as fsPreprocessFile,
  MIME_BY_EXT,
} from "./fs.js"
import {
  startWatcher as syncStartWatcher,
  stopWatcher as syncStopWatcher,
  rescanFiles as syncRescanFiles,
  invalidateSnapshotPaths as syncInvalidateSnapshotPaths,
  getFileChangeQueue as syncGetFileChangeQueue,
  retryFileChangeTask as syncRetryFileChangeTask,
  ignoreFileChangeTask as syncIgnoreFileChangeTask,
} from "./sync.js"
import { listFiles, readFileContent, DEFAULT_MAX_FILES, HARD_MAX_FILES } from "./files.js"
import { parseReviewQuery, loadReviewItems, patchReviewItem, resolveReviewItems } from "./reviews.js"
import { searchProjectHybrid } from "./search.js"
import { buildGraph, selectGraphPage } from "./graph.js"
import { writeWikiPageVerified, normalizeWikiWritePath } from "./pages.js"
import { runChat, type AgentChatRequest, type LlmConfig } from "./chat.js"
import { jsonVectorStore } from "./vector.js"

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
  if (method === "POST" && parts.length === 1 && parts[0] === "projects") {
    return handleCreateProject(config, req, res, origin)
  }
  if (method === "POST" && parts.length === 3 && parts[0] === "projects" && parts[2] === "activate") {
    return handleActivateProject(config, parts[1], req, res, origin)
  }
  if (method === "GET" && parts.length === 4 && parts[0] === "projects" && parts[2] === "files" && parts[3] === "media") {
    return handleFileMedia(config, parts[1], query, res, origin)
  }
  if (method === "POST" && parts.length === 3 && parts[0] === "projects" && parts[2] === "preprocess") {
    return handlePreprocess(config, parts[1], req, res, origin)
  }
  if (method === "GET" && parts.length === 4 && parts[0] === "projects" && parts[2] === "files" && parts[3] === "metadata") {
    return handleFileMetadata(config, parts[1], query, res, origin)
  }
  if (method === "POST" && parts.length === 3 && parts[0] === "projects" && parts[2] === "files") {
    return handleFileWrite(config, parts[1], req, res, origin)
  }
  if (method === "POST" && parts.length === 4 && parts[0] === "projects" && parts[2] === "files" && parts[3] === "ops") {
    return handleFileOps(config, parts[1], req, res, origin)
  }
  if (method === "POST" && parts.length === 4 && parts[0] === "projects" && parts[2] === "files" && parts[3] === "invalidate") {
    return handleFileInvalidate(config, parts[1], req, res, origin)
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
    return handleChangeTask(config, parts[1], parts[3], req, res, origin)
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


async function handleCreateProject(config: ServiceConfig, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { name?: unknown; path?: unknown }
  try { parsed = JSON.parse(body) } catch (e) { return sendError(res, 400, `Invalid request body: ${(e as Error).message}`, origin) }
  if (typeof parsed.name !== "string" || !parsed.name.trim()) return sendError(res, 400, "name is required", origin)
  if (typeof parsed.path !== "string" || !parsed.path.trim()) return sendError(res, 400, "path is required", origin)
  try {
    const project = createProject(parsed.name.trim(), parsed.path)
    registerProject(config.appStatePath, project)
    sendJson(res, 200, { ok: true, project }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleActivateProject(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  try {
    const opened = openProject(project.path)
    registerProject(config.appStatePath, opened)
    setCurrentProjectPath(config.appStatePath, opened.path)
    sendJson(res, 200, { ok: true, project: opened }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

function handleFileMedia(config: ServiceConfig, projectId: string, query: string, res: ServerResponse, origin: string | undefined): void {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const params = parseQuery(query)
  const rel = params.get("path")
  if (!rel) return sendError(res, 400, "Missing path query parameter", origin)
  try {
    const abs = fsResolveProjectPath(project.path, rel)
    const ext = abs.slice(abs.lastIndexOf(".") + 1).toLowerCase()
    const mime = MIME_BY_EXT[ext] ?? "application/octet-stream"
    const content = readFileSync(abs)
    res.writeHead(200, {
      ...corsHeaders(origin),
      "Content-Type": mime,
      "Cache-Control": "private, max-age=60",
      "Content-Length": content.length,
    })
    res.end(content)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handlePreprocess(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { path?: unknown }
  try { parsed = JSON.parse(body) } catch (e) { return sendError(res, 400, `Invalid request body: ${(e as Error).message}`, origin) }
  if (typeof parsed.path !== "string" || !parsed.path.trim()) return sendError(res, 400, "path is required", origin)
  try {
    const text = fsPreprocessFile(project.path, parsed.path)
    sendJson(res, 200, { ok: true, content: text }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

function handleFileMetadata(config: ServiceConfig, projectId: string, query: string, res: ServerResponse, origin: string | undefined): void {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const params = parseQuery(query)
  const op = params.get("op") ?? "exists"
  const rel = params.get("path") ?? ""
  try {
    switch (op) {
      case "list_directory": {
        const nodes = listDirectoryTree(project.path, rel, params.get("includeHidden") === "true", params.get("maxDepth") ? Number(params.get("maxDepth")) : 30)
        return sendJson(res, 200, { ok: true, nodes }, origin)
      }
      case "exists": {
        return sendJson(res, 200, { ok: true, exists: fsFileExists(project.path, rel) }, origin)
      }
      case "mtime": {
        const mtime = fsGetFileModifiedTime(project.path, rel)
        return sendJson(res, 200, { ok: true, mtime }, origin)
      }
      case "size": {
        const size = fsGetFileSize(project.path, rel)
        return sendJson(res, 200, { ok: true, size }, origin)
      }
      case "md5": {
        const md5 = fsGetFileMd5(project.path, rel)
        return sendJson(res, 200, { ok: true, md5 }, origin)
      }
      case "base64": {
        const result = fsReadFileAsBase64(project.path, rel)
        return sendJson(res, 200, { ok: true, base64: result.base64, mimeType: result.mimeType }, origin)
      }
      default:
        return sendError(res, 400, `Unknown metadata op: ${op}`, origin)
    }
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleFileWrite(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_PAGE_WRITE_BODY_BYTES)
  let parsed: { action?: unknown; path?: unknown; contents?: unknown; base64?: unknown; projectPath?: unknown; filePath?: unknown; prefix?: unknown; selectedText?: unknown; suffix?: unknown; replacement?: unknown; title?: unknown; content?: unknown }
  try { parsed = JSON.parse(body) } catch (e) { return sendError(res, 400, `Invalid request body: ${(e as Error).message}`, origin) }
  const action = typeof parsed.action === "string" ? parsed.action : ""
  try {
    switch (action) {
      case "write_file": {
        if (typeof parsed.path !== "string" || typeof parsed.contents !== "string") return sendError(res, 400, "path and contents are required", origin)
        fsWriteFile(project.path, parsed.path, parsed.contents)
        return sendJson(res, 200, { ok: true, path: parsed.path }, origin)
      }
      case "write_file_base64": {
        if (typeof parsed.path !== "string" || typeof parsed.base64 !== "string") return sendError(res, 400, "path and base64 are required", origin)
        fsWriteFileBase64(project.path, parsed.path, parsed.base64)
        return sendJson(res, 200, { ok: true, path: parsed.path }, origin)
      }
      case "write_file_atomic": {
        if (typeof parsed.path !== "string" || typeof parsed.contents !== "string") return sendError(res, 400, "path and contents are required", origin)
        fsWriteFileAtomic(project.path, parsed.path, parsed.contents)
        return sendJson(res, 200, { ok: true, path: parsed.path }, origin)
      }
      case "apply_text_selection_edit": {
        if (typeof parsed.filePath !== "string") return sendError(res, 400, "filePath is required", origin)
        const updated = fsApplyTextSelectionEdit(project.path, parsed.filePath,
          typeof parsed.prefix === "string" ? parsed.prefix : "",
          typeof parsed.selectedText === "string" ? parsed.selectedText : "",
          typeof parsed.suffix === "string" ? parsed.suffix : "",
          typeof parsed.replacement === "string" ? parsed.replacement : "")
        return sendJson(res, 200, { ok: true, result: updated }, origin)
      }
      case "create_missing_wiki_page": {
        if (typeof parsed.title !== "string") return sendError(res, 400, "title is required", origin)
        const path = fsCreateMissingWikiPage(project.path, parsed.title, typeof parsed.content === "string" ? parsed.content : undefined)
        return sendJson(res, 200, { ok: true, path }, origin)
      }
      default:
        return sendError(res, 400, `Unknown file write action: ${action}`, origin)
    }
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleFileOps(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { action?: unknown; source?: unknown; destination?: unknown; path?: unknown; sourceName?: unknown }
  try { parsed = JSON.parse(body) } catch (e) { return sendError(res, 400, `Invalid request body: ${(e as Error).message}`, origin) }
  const action = typeof parsed.action === "string" ? parsed.action : ""
  try {
    switch (action) {
      case "copy_file": {
        if (typeof parsed.source !== "string" || typeof parsed.destination !== "string") return sendError(res, 400, "source and destination are required", origin)
        fsCopyFile(project.path, parsed.source, parsed.destination)
        return sendJson(res, 200, { ok: true, path: parsed.destination }, origin)
      }
      case "copy_directory": {
        if (typeof parsed.source !== "string" || typeof parsed.destination !== "string") return sendError(res, 400, "source and destination are required", origin)
        const paths = fsCopyDirectory(project.path, parsed.source, parsed.destination)
        return sendJson(res, 200, { ok: true, paths }, origin)
      }
      case "delete_file": {
        if (typeof parsed.path !== "string") return sendError(res, 400, "path is required", origin)
        fsDeleteFile(project.path, parsed.path)
        return sendJson(res, 200, { ok: true }, origin)
      }
      case "find_related_wiki_pages": {
        if (typeof parsed.sourceName !== "string") return sendError(res, 400, "sourceName is required", origin)
        const paths = fsFindRelatedWikiPages(project.path, parsed.sourceName)
        return sendJson(res, 200, { ok: true, paths }, origin)
      }
      case "create_directory": {
        if (typeof parsed.path !== "string") return sendError(res, 400, "path is required", origin)
        fsCreateDirectory(project.path, parsed.path)
        return sendJson(res, 200, { ok: true, path: parsed.path }, origin)
      }
      default:
        return sendError(res, 400, `Unknown file op: ${action}`, origin)
    }
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleFileInvalidate(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { paths?: unknown }
  try { parsed = JSON.parse(body) } catch (e) { return sendError(res, 400, `Invalid request body: ${(e as Error).message}`, origin) }
  if (!Array.isArray(parsed.paths)) return sendError(res, 400, "paths must be an array", origin)
  const paths = parsed.paths.filter((p): p is string => typeof p === "string")
  try {
    syncInvalidateSnapshotPaths(project.path, paths)
    sendJson(res, 200, { ok: true }, origin)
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
    try { parsed = JSON.parse(body) } catch (e) { return sendError(res, 400, `Invalid request body: ${(e as Error).message}`, origin) }
  }
  const pid = typeof parsed.projectId === "string" && parsed.projectId ? parsed.projectId : project.id
  try {
    const result = syncStartWatcher(project.path, pid, parsed.sourceWatchConfig as never)
    sendJson(res, 200, { ok: true, queue: result.queue, changedTasks: result.changedTasks }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

function handleWatchStop(config: ServiceConfig, projectId: string, res: ServerResponse, origin: string | undefined): void {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  try {
    syncStopWatcher()
    sendJson(res, 200, { ok: true }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

function handleChanges(config: ServiceConfig, projectId: string, res: ServerResponse, origin: string | undefined): void {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  try {
    const queue = syncGetFileChangeQueue(project.path)
    sendJson(res, 200, { ok: true, queue, projectId: project.id }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleChangeTask(config: ServiceConfig, projectId: string, taskId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {
  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { action?: unknown; projectId?: unknown } = {}
  if (body.trim()) {
    try { parsed = JSON.parse(body) } catch (e) { return sendError(res, 400, `Invalid request body: ${(e as Error).message}`, origin) }
  }
  const action = typeof parsed.action === "string" ? parsed.action : "retry"
  const pid = typeof parsed.projectId === "string" && parsed.projectId ? parsed.projectId : project.id
  try {
    const queue = action === "ignore"
      ? syncIgnoreFileChangeTask(project.path, pid, taskId)
      : syncRetryFileChangeTask(project.path, pid, taskId)
    sendJson(res, 200, { ok: true, queue }, origin)
  } catch (e: unknown) {
    const errObj = e as { status?: number; message?: string }
    sendError(res, errObj.status ?? 500, errObj.message ?? "Internal error", origin)
  }
}

async function handleRescan(config: ServiceConfig, projectId: string, req: IncomingMessage, res: ServerResponse, origin: string | undefined): Promise<void> {  const project = resolveProject(config.appStatePath, projectId)
  if (!project) return sendError(res, 404, `Unknown project: ${projectId}`, origin)
  const body = await readBody(req, MAX_BODY_BYTES)
  let parsed: { projectId?: unknown; sourceWatchConfig?: unknown; watchRootsOnly?: unknown } = {}
  if (body.trim()) {
    try { parsed = JSON.parse(body) } catch (e) { return sendError(res, 400, `Invalid request body: ${(e as Error).message}`, origin) }
  }
  const projectId2 = typeof parsed.projectId === "string" && parsed.projectId ? parsed.projectId : project.id
  const watchRootsOnly = parsed.watchRootsOnly === true
  try {
    const result = syncRescanFiles(project.path, projectId2, parsed.sourceWatchConfig as never, watchRootsOnly)
    sendJson(res, 200, { ok: true, projectId: project.id, queue: result.queue, changedTasks: result.changedTasks }, origin)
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

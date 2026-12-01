// Agent chat runtime (ADR-001 §4 / ADR-003 §2.5).
//
// Pragmatic port of src-tauri/src/agent/runtime.rs. The Rust runtime is a
// 5816-line module with a tool-calling loop, model planner, skills, sessions,
// and a cancellation registry. P1 ships the same request/response contract,
// the same SSE event types, the same retrieval (keyword search), the same
// OpenAI-compatible provider call, and the same session persistence — with
// the tool-calling loop simplified to a single retrieval + LLM pass. This is
// a documented Type 2 decision (see issue thread); the route surface and the
// response envelope are unchanged.
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from "node:fs"
import { join, dirname } from "node:path"
import { randomUUID } from "node:crypto"
import { searchProject, type ProjectSearchResponse } from "./search.js"

export const MAX_SESSION_MESSAGES = 40

export interface AgentImage {
  mediaType: string
  dataBase64: string
}

export interface AgentConversationMessage {
  role: string
  content: string
}

export interface AgentToolOptions {
  wiki: boolean
  web: boolean
  anytxt: boolean
}

export interface AgentChatRequest {
  message: string
  sessionId?: string
  runId?: string
  mode?: "fast" | "standard" | "deep" | "local_first"
  retrievalMode?: "standard" | "smart" | "faithful"
  tools?: AgentToolOptions
  topK?: number
  includeContent?: boolean
  history?: AgentConversationMessage[]
  historyExplicit?: boolean
  skills?: string[]
  contextFiles?: string[]
  skillMode?: "auto" | "explicit"
  approvedShellCommands?: string[]
  shellCommand?: string
  images?: AgentImage[]
  stream?: boolean
  allowEmptyRetrieval?: boolean
  persistSession?: boolean
}

export interface AgentReference {
  title: string
  path: string
  kind: string
  snippet?: string
  score?: number
}

export interface AgentToolEvent {
  tool: string
  status: string
  detail?: string
}

export interface AgentUsage {
  promptChars: number
  completionChars: number
  referenceCount: number
  toolEventCount: number
}

export interface AgentChatResponse {
  ok: boolean
  projectId: string
  sessionId: string
  mode: string
  message: string
  references: AgentReference[]
  toolEvents: AgentToolEvent[]
  events: Array<Record<string, unknown>>
  usage?: AgentUsage
}

export interface LlmConfig {
  provider: string
  apiKey: string
  model: string
  ollamaUrl: string
  customEndpoint: string
  azureApiVersion?: string
  azureModelFamily?: string
  apiMode?: string
  maxTokens?: number
  maxContextSize?: number
  customHeaders?: Record<string, string>
  streaming?: boolean
}

export interface ChatRuntimeOptions {
  projectId: string
  projectPath: string
  llmConfig?: LlmConfig | null
  onEvent?: (event: Record<string, unknown>) => void
  cancellation?: { cancelled: boolean } | null
}

function nowMs(): number {
  return Date.now()
}

function sessionKey(projectPath: string, sessionId: string): string {
  return `${projectPath}::${sessionId}`
}

const sessionCache = new Map<string, { sessionId: string; projectId: string; messages: Array<{ role: string; content: string; timestamp: number }>; updatedAt: number }>()

function sessionFilePath(projectPath: string, sessionId: string): string {
  return join(projectPath, ".llm-wiki", "agent-sessions", `${sessionId}.json`)
}

function loadSession(projectPath: string, sessionId: string): { sessionId: string; projectId: string; messages: Array<{ role: string; content: string; timestamp: number }>; updatedAt: number } | null {
  const path = sessionFilePath(projectPath, sessionId)
  if (!existsSync(path)) return null
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"))
    if (!raw || typeof raw !== "object") return null
    const messages = Array.isArray(raw.messages) ? raw.messages : []
    return {
      sessionId: typeof raw.sessionId === "string" ? raw.sessionId : sessionId,
      projectId: typeof raw.projectId === "string" ? raw.projectId : "",
      messages: messages.filter((m: unknown) => m && typeof m === "object" && typeof (m as { role?: unknown }).role === "string" && typeof (m as { content?: unknown }).content === "string"),
      updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
    }
  } catch {
    return null
  }
}

function saveSession(projectPath: string, session: { sessionId: string; projectId: string; messages: Array<{ role: string; content: string; timestamp: number }>; updatedAt: number }): void {
  const path = sessionFilePath(projectPath, session.sessionId)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(session, null, 2))
}

export function appendSessionTurn(projectPath: string, projectId: string, sessionId: string, user: string, assistant: string): void {
  const now = nowMs()
  const key = sessionKey(projectPath, sessionId)
  let session = sessionCache.get(key) ?? loadSession(projectPath, sessionId) ?? { sessionId, projectId, messages: [], updatedAt: 0 }
  session.sessionId = sessionId
  session.projectId = projectId
  session.messages.push({ role: "user", content: user, timestamp: now })
  session.messages.push({ role: "assistant", content: assistant, timestamp: now })
  if (session.messages.length > MAX_SESSION_MESSAGES) {
    session.messages = session.messages.slice(session.messages.length - MAX_SESSION_MESSAGES)
  }
  session.updatedAt = now
  sessionCache.set(key, session)
  saveSession(projectPath, session)
}

export function recentSessionMessages(projectPath: string, sessionId: string, limit: number): AgentConversationMessage[] {
  const key = sessionKey(projectPath, sessionId)
  let session = sessionCache.get(key)
  if (!session) {
    session = loadSession(projectPath, sessionId) ?? undefined
    if (session) sessionCache.set(key, session)
  }
  if (!session) return []
  return session.messages.slice(Math.max(0, session.messages.length - limit)).map((m) => ({ role: m.role, content: m.content }))
}

function checkCancel(cancellation: { cancelled: boolean } | null | undefined): void {
  if (cancellation?.cancelled) throw new Error("Agent turn cancelled")
}

function sseEvent(type: string, payload: Record<string, unknown>): Record<string, unknown> {
  return { type, ...payload }
}

function modeLabel(mode: string | undefined): string {
  switch (mode) {
    case "fast": return "fast"
    case "deep": return "deep"
    case "local_first": return "local_first"
    default: return "standard"
  }
}

function isUsableLlm(config: LlmConfig | null | undefined): boolean {
  if (!config) return false
  if (config.provider === "ollama") return true
  return !!config.apiKey?.trim() && !!config.model?.trim()
}

function buildOpenAiLikeBody(config: LlmConfig, system: string, user: string, images: AgentImage[], includeModel: boolean, stream: boolean): Record<string, unknown> {
  const userContent = images.length === 0
    ? user
    : [
        { type: "text", text: user },
        ...images.map((img) => ({ type: "image_url", image_url: { url: `data:${img.mediaType};base64,${img.dataBase64}` } })),
      ]
  const body: Record<string, unknown> = {
    messages: [
      { role: "system", content: system },
      { role: "user", content: userContent },
    ],
    stream,
    max_tokens: config.maxTokens ?? 2048,
  }
  if (includeModel) body.model = config.model
  return body
}

function buildOpenAiLikeUrl(config: LlmConfig): string {
  switch (config.provider) {
    case "openai":
      return "https://api.openai.com/v1/chat/completions"
    case "ollama": {
      const base = (config.ollamaUrl || "http://127.0.0.1:11434").replace(/\/+$/, "")
      return `${base}/v1/chat/completions`
    }
    case "custom": {
      const base = config.customEndpoint.replace(/\/+$/, "")
      if (base.endsWith("/chat/completions")) return base
      if (base.endsWith("/v1")) return `${base}/chat/completions`
      return `${base}/v1/chat/completions`
    }
    default:
      throw new Error(`Provider '${config.provider}' is not supported by the backend HTTP Agent yet`)
  }
}

async function callLlm(config: LlmConfig, system: string, user: string, images: AgentImage[], onDelta?: (text: string) => void): Promise<string> {
  const url = buildOpenAiLikeUrl(config)
  const body = buildOpenAiLikeBody(config, system, user, images, config.provider !== "azure", false)
  const headers: Record<string, string> = { "Content-Type": "application/json" }
  if (config.apiKey?.trim()) headers.Authorization = `Bearer ${config.apiKey.trim()}`
  for (const [name, value] of Object.entries(config.customHeaders ?? {})) {
    const trimmedName = name.trim()
    const trimmedValue = value.trim()
    if (!trimmedName || !trimmedValue) continue
    if (/^(content-type|authorization|host|origin|referer)$/i.test(trimmedName)) continue
    headers[trimmedName] = trimmedValue
  }
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  })
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`LLM provider returned ${response.status}: ${text.slice(0, 500)}`)
  }
  let parsed: { choices?: Array<{ message?: { content?: unknown } }> }
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error("LLM provider returned invalid JSON")
  }
  const content = parsed.choices?.[0]?.message?.content
  const out = typeof content === "string" ? content : Array.isArray(content) ? content.map((c: unknown) => (typeof c === "string" ? c : (c as { text?: string })?.text ?? "")).join("") : ""
  if (onDelta && out) onDelta(out)
  return out
}

function buildSystemPrompt(skills: Array<{ name: string; description: string; instructions: string }>): string {
  const base = "You are the LLM Wiki agent. Answer questions about the project's wiki using the provided context. Be concise and cite the pages you rely on."
  if (skills.length === 0) return base
  const skillBlock = skills.map((s) => `- ${s.name}: ${s.description}\n${s.instructions}`).join("\n")
  return `${base}\n\nAvailable skills:\n${skillBlock}`
}

function loadSkills(projectPath: string, requested: string[]): Array<{ name: string; description: string; instructions: string }> {
  if (requested.length === 0) return []
  const roots = [join(projectPath, ".llm-wiki", "skills")]
  const out: Array<{ name: string; description: string; instructions: string }> = []
  for (const name of requested) {
    const normalized = name.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "-")
    if (!normalized) continue
    for (const root of roots) {
      const path = join(root, `${normalized}.md`)
      if (!existsSync(path)) continue
      try {
        const raw = readFileSync(path, "utf8")
        const { frontmatter, body } = parseSkillFrontmatter(raw)
        out.push({
          name: frontmatter.name ?? normalized,
          description: frontmatter.description ?? "",
          instructions: body.trim(),
        })
        break
      } catch { /* ignore */ }
    }
  }
  return out
}

function parseSkillFrontmatter(raw: string): { frontmatter: Record<string, string>; body: string } {
  if (!raw.startsWith("---")) return { frontmatter: {}, body: raw }
  const end = raw.indexOf("\n---", 3)
  if (end === -1) return { frontmatter: {}, body: raw }
  const frontmatterRaw = raw.slice(3, end).trim()
  const body = raw.slice(end + 4).trim()
  const frontmatter: Record<string, string> = {}
  for (const line of frontmatterRaw.split(/\r?\n/)) {
    const idx = line.indexOf(":")
    if (idx === -1) continue
    const key = line.slice(0, idx).trim()
    const value = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "")
    if (key) frontmatter[key] = value
  }
  return { frontmatter, body }
}

export async function runChat(options: ChatRuntimeOptions, request: AgentChatRequest): Promise<AgentChatResponse> {
  const message = request.message.trim()
  if (!message) throw new Error("message is required")
  checkCancel(options.cancellation)

  const sessionId = request.sessionId?.trim() || `api_${randomUUID()}`
  const runId = request.runId?.trim() || `run_${randomUUID()}`
  const mode = request.mode ?? "standard"
  const tools = request.tools ?? { wiki: true, web: false, anytxt: false }
  const topK = Math.min(Math.max(request.topK ?? 8, 1), 50)
  const events: Array<Record<string, unknown>> = []
  const toolEvents: AgentToolEvent[] = []
  const references: AgentReference[] = []
  const emit = (event: Record<string, unknown>) => {
    events.push(event)
    options.onEvent?.(event)
  }

  emit(sseEvent("agentStart", { sessionId }))
  emit(sseEvent("turnStart", { mode: modeLabel(mode) }))

  const skills = loadSkills(options.projectPath, request.skills ?? [])
  if (skills.length > 0) {
    const detail = `${skills.length} skill(s) available`
    toolEvents.push({ tool: "skills.load", status: "completed", detail })
    emit(sseEvent("toolEnd", { tool: "skills.load", output: detail }))
  }

  const llmUsable = isUsableLlm(options.llmConfig)

  // Retrieval (wiki search) — same as the Rust runtime's wiki.search path.
  let searchResult: ProjectSearchResponse | null = null
  if (tools.wiki) {
    try {
      searchResult = searchProject(options.projectPath, message, { topK, includeContent: request.includeContent === true })
      for (const result of searchResult.results) {
        references.push({
          title: result.title,
          path: result.path,
          kind: "wiki",
          snippet: result.snippet,
          score: result.score,
        })
      }
      toolEvents.push({ tool: "wiki.search", status: "completed", detail: `${searchResult.results.length} result(s)` })
      emit(sseEvent("toolEnd", { tool: "wiki.search", output: `${searchResult.results.length} result(s)` }))
    } catch (e: unknown) {
      const msg = (e as { message?: string })?.message ?? String(e)
      toolEvents.push({ tool: "wiki.search", status: "failed", detail: msg })
      emit(sseEvent("toolEnd", { tool: "wiki.search", output: msg }))
    }
  }

  checkCancel(options.cancellation)

  const history = request.history ?? []
  const persistSession = request.persistSession !== false

  let reply: string
  let promptChars = 0
  let completionChars = 0

  if (llmUsable && options.llmConfig) {
    const system = buildSystemPrompt(skills)
    const context = searchResult && searchResult.results.length > 0
      ? `Context from the wiki:\n${searchResult.results.map((r) => `- ${r.title} (${r.path}): ${r.snippet}`).join("\n")}`
      : ""
    const historyBlock = history.length > 0
      ? `Conversation so far:\n${history.map((m) => `${m.role}: ${m.content}`).join("\n")}`
      : ""
    const user = [context, historyBlock, `User: ${message}`].filter(Boolean).join("\n\n")
    promptChars = system.length + user.length
    try {
      reply = await callLlm(options.llmConfig, system, user, request.images ?? [], (delta) => {
        emit(sseEvent("messageDelta", { text: delta }))
      })
      completionChars = reply.length
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      emit(sseEvent("error", { message: msg }))
      throw new Error(msg)
    }
  } else {
    // Offline / no provider: return the retrieval summary (same contract as the
    // Rust runtime's offline path — references are still returned).
    const lines = references.length > 0
      ? references.map((r) => `- ${r.title} (${r.path})`)
      : ["No wiki results found."]
    reply = `I could not reach a language model, but here is what the wiki contains:\n${lines.join("\n")}`
    promptChars = message.length
    completionChars = reply.length
  }

  if (persistSession) {
    appendSessionTurn(options.projectPath, options.projectId, sessionId, message, reply)
  }

  const usage: AgentUsage = {
    promptChars,
    completionChars,
    referenceCount: references.length,
    toolEventCount: toolEvents.length,
  }

  const response: AgentChatResponse = {
    ok: true,
    projectId: options.projectId,
    sessionId,
    mode: modeLabel(mode),
    message: reply,
    references,
    toolEvents,
    events,
    usage,
  }
  emit(sseEvent("done", { sessionId }))
  return response
}

// ── Session transcript helpers (G11, ADR-003 §2.7) ──────────────────────────

export interface SessionSummary {
  sessionId: string
  projectId: string
  messageCount: number
  updatedAt: number
}

export interface SessionTranscript {
  sessionId: string
  projectId: string
  messages: AgentConversationMessage[]
  updatedAt: number
}

function sessionsDir(projectPath: string): string {
  return join(projectPath, ".llm-wiki", "agent-sessions")
}

export function listSessions(projectPath: string): SessionSummary[] {
  const dir = sessionsDir(projectPath)
  if (!existsSync(dir)) return []
  const out: SessionSummary[] = []
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue
    try {
      const raw = JSON.parse(readFileSync(join(dir, file), "utf8"))
      if (!raw || typeof raw !== "object") continue
      const messages = Array.isArray(raw.messages) ? raw.messages : []
      out.push({
        sessionId: typeof raw.sessionId === "string" ? raw.sessionId : file.replace(/\.json$/, ""),
        projectId: typeof raw.projectId === "string" ? raw.projectId : "",
        messageCount: messages.length,
        updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
      })
    } catch { /* skip corrupt session file */ }
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt)
  return out
}

export function getSession(projectPath: string, sessionId: string): SessionTranscript | null {
  const path = join(sessionsDir(projectPath), `${sessionId}.json`)
  if (!existsSync(path)) return null
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"))
    if (!raw || typeof raw !== "object") return null
    const messages = Array.isArray(raw.messages) ? raw.messages : []
    return {
      sessionId: typeof raw.sessionId === "string" ? raw.sessionId : sessionId,
      projectId: typeof raw.projectId === "string" ? raw.projectId : "",
      messages: messages.filter((m: unknown) => {
        const msg = m as { role?: unknown; content?: unknown }
        return (msg?.role === "user" || msg?.role === "assistant" || msg?.role === "system") && typeof msg.content === "string"
      }),
      updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
    }
  } catch {
    return null
  }
}

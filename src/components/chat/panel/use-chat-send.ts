import { useCallback, useRef } from "react"
import { platform, isTauriPlatform } from "@/lib/platform"
import type { AgentChatResponse } from "@/lib/platform"
import type { MessageImage, MessageReference } from "@/stores/chat-store"
import { useChatStore, chatMessagesToLLM } from "@/stores/chat-store"
import type { LlmConfig } from "@/stores/wiki-config-store"
import type { ChatAgentEvent, ChatAgentFileChange, ChatUserInputRequest } from "@/lib/chat/chat-agent-types"
import type { ChatMessage as LlmChatMessage, ContentBlock } from "@/lib/chat/llm-client"
import { isReasoningOnlyResponseError, streamChat } from "@/lib/chat/llm-client"
import type {
  BackendAgentToolEvent,
  BackendAgentEventPayload,
  BackendAgentResponse,
  AvailableAgentSkill,
} from "./backend-agent"
import {
  agentStreamIdleTimeoutMs,
  backendReferenceToMessageReference,
  backendToolToAgentStep,
  backendToolToAgentEvent,
  backendResponseText,
  enabledSkillIds,
  readAgentActivitySnapshot,
  projectAbsolutePath,
} from "./backend-agent"
import { conversationMessages } from "./history"
import { recordLastQueryPages } from "./hooks"
import { isAbortLikeError } from "../chat-path-utils"
import { getFileName } from "@/lib/utils/path-utils"
import type { ChatSendOptions } from "../input/skill-input-helpers"
import { summarizeAgentFileChange } from "@/lib/utils/agent-file-activity"
import type { ChatReferencePreview } from "@/components/chat/message/types"

type InternalChatSendOptions = ChatSendOptions & {
  suppressUserMessage?: boolean
  historyOverride?: { role: "user" | "assistant"; content: string }[]
}
export type { InternalChatSendOptions }

export interface UseChatSendDeps {
  project: { id?: string; path: string } | null
  llmConfig: LlmConfig
  t: (key: string, options?: Record<string, unknown>) => string
  maxHistoryMessages: number
  addMessageToConversation: (
    conversationId: string,
    role: "user" | "assistant",
    content: string,
    images: MessageImage[],
    contextFiles: string[],
  ) => void
  setStreaming: (value: boolean) => void
  appendStreamToken: (token: string) => void
  finalizeStreamForConversation: (
    conversationId: string,
    content: string,
    references?: MessageReference[] | undefined,
    agentSteps?: import("@/lib/chat/chat-agent-types").ChatAgentStep[] | undefined,
    userInputRequest?: ChatUserInputRequest | undefined,
    agentFileChanges?: import("@/lib/chat/chat-agent-types").ChatAgentFileChange[] | undefined,
  ) => void
  createConversation: () => string
  availableSkills: AvailableAgentSkill[]
  setAgentEvents: React.Dispatch<React.SetStateAction<ChatAgentEvent[]>>
  setStreamingConversationId: React.Dispatch<React.SetStateAction<string | null>>
  autoOpenSingleGeneratedOutput: (conversationId: string, references?: MessageReference[]) => void
  setGeneratedOutputPreviews: React.Dispatch<React.SetStateAction<ChatReferencePreview[]>>
  setReferencePreview: (preview: ChatReferencePreview | null) => void
}

export function useChatSend(deps: UseChatSendDeps) {
  const {
    project,
    llmConfig,
    t,
    maxHistoryMessages,
    addMessageToConversation,
    setStreaming,
    appendStreamToken,
    finalizeStreamForConversation,
    createConversation,
    availableSkills,
    setAgentEvents,
    setStreamingConversationId,
    autoOpenSingleGeneratedOutput,
    setGeneratedOutputPreviews,
    setReferencePreview,
  } = deps

  const runIdRef = useRef(0)
  const activeRunSessionIdRef = useRef<string | null>(null)
  const activeRunIdRef = useRef<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const dismissedGeneratedOutputsKeyRef = useRef<string | null>(null)

  /** Abort in-flight work and clear abort/run bookkeeping. */
  const abortInFlight = useCallback(() => {
    runIdRef.current += 1
    abortRef.current?.abort()
    abortRef.current = null
    activeRunSessionIdRef.current = null
    activeRunIdRef.current = null
    setAgentEvents([])
    setStreamingConversationId(null)
  }, [setAgentEvents, setStreamingConversationId])

  /** Cancel the backend agent turn (if any) for the active session. */
  const cancelAgentTurn = useCallback((backendRunId?: string | null) => {
    const sessionId = activeRunSessionIdRef.current
    if (!sessionId) return
    // EYWA-104: route through the platform — desktop wraps `agent_cancel_turn`,
    // web hits the service cancel route.
    void platform.agent.cancelTurn({
      projectId: project?.id ?? "current",
      sessionId,
      runId: backendRunId ?? undefined,
    }).catch(() => {})
  }, [project])

  const handleSend = useCallback(
    async (
      text: string,
      images: MessageImage[] = [],
      options?: InternalChatSendOptions,
    ) => {
      const sendOptions = options ?? {
        useWebSearch: useChatStore.getState().useWebSearch,
        useAnyTxtSearch: useChatStore.getState().useAnyTxtSearch,
        agentMode: useChatStore.getState().agentMode,
        retrievalMode: useChatStore.getState().retrievalMode,
        skills: useChatStore.getState().selectedSkills,
        contextFiles: useChatStore.getState().selectedContextFiles,
        skillMode: useChatStore.getState().selectedSkills.length > 0 ? "explicit" : "auto",
      }
      const allowedSkills = enabledSkillIds(
        availableSkills,
        useChatStore.getState().disabledSkills,
      )
      const requestedSkillMode = sendOptions.skillMode ?? (
        sendOptions.skills.length > 0 ? "explicit" : "auto"
      )
      const requestSkills = requestedSkillMode === "auto" && sendOptions.skills.length === 0
        ? Array.from(allowedSkills)
        : sendOptions.skills.filter((id) => allowedSkills.has(id))
      // Auto-create a conversation if none is active
      let convId = useChatStore.getState().activeConversationId
      if (!convId) {
        convId = createConversation()
      }

      if (!sendOptions.suppressUserMessage) {
        const messageContextFiles = project
          ? sendOptions.contextFiles.map((path) => projectAbsolutePath(project.path, path))
          : []
        addMessageToConversation(convId, "user", text, images, messageContextFiles)
      }
      setStreamingConversationId(convId)
      setStreaming(true)
      setAgentEvents([])
      let finalized = false
      const runId = ++runIdRef.current
      const backendRunId = `ui-${Date.now()}-${runId}`

      try {
        const controller = new AbortController()
        abortRef.current = controller
        activeRunSessionIdRef.current = convId
        activeRunIdRef.current = backendRunId
        const isCurrentRun = () => runIdRef.current === runId && !controller.signal.aborted

        const useBackendAgent =
          llmConfig.provider !== "claude-code" &&
          llmConfig.provider !== "codex-cli"

        // EYWA-104: the Tauri streaming turn (agent_start_turn_stream +
        // "agent-event" stream) is desktop-only; on web the backend agent
        // turn routes through the service /chat route via
        // platform.agent.startTurn (JSON reply, no event transport at P0).
        if (useBackendAgent && isTauriPlatform(platform)) {
          setAgentEvents([
            {
              stage: "routing",
              status: "running",
              message: t("chat.agent.routing"),
            },
          ])
          const visibleHistory = conversationMessages(convId)
            .filter((m) => m.role === "user" || m.role === "assistant")
          const activeConvMessages = sendOptions.historyOverride
            ?? (sendOptions.suppressUserMessage ? visibleHistory : visibleHistory.slice(0, -1))
              .slice(-maxHistoryMessages)
              .map((m) => ({ role: m.role, content: m.content }))
          let accumulated = ""
          const references: MessageReference[] = []
          const backendEvents: BackendAgentToolEvent[] = []
          const fileChanges = new Map<string, ChatAgentFileChange>()
          const fileEditChanges: ChatAgentFileChange[] = []
          let fileEditSequence = 0
          const fileEditOrder = new Map<string, number>()
          const trackedFilePaths = new Set<string>()
          const fileActivityTasks: Promise<void>[] = []
          const fileActivityChains = new Map<string, Promise<void>>()
          const seenRefs = new Set<string>()
          let pendingUserInputRequest: ChatUserInputRequest | undefined
          let streamFinished = false
          let streamUnlisten: (() => void) | null = null
          let resolveStream: (() => void) | null = null
          let rejectStream: ((err: Error) => void) | null = null
          const streamDone = new Promise<void>((resolve, reject) => {
            resolveStream = resolve
            rejectStream = reject
          })
          void streamDone.catch(() => {})
          const streamIdleTimeoutMs = agentStreamIdleTimeoutMs(sendOptions, requestSkills.length)
          let timeout: number | undefined
          const clearStreamTimeout = () => {
            if (timeout !== undefined) {
              window.clearTimeout(timeout)
              timeout = undefined
            }
          }
          const resetStreamTimeout = () => {
            clearStreamTimeout()
            timeout = window.setTimeout(() => {
              if (!streamFinished) {
                streamFinished = true
                rejectStream?.(new Error("Agent stream timed out"))
              }
            }, streamIdleTimeoutMs)
          }
          resetStreamTimeout()
          streamUnlisten = await platform.events.listen<BackendAgentEventPayload>("agent-event", (payload) => {
            if (payload.sessionId !== convId || payload.runId !== backendRunId || !isCurrentRun()) return
            resetStreamTimeout()
            const agentEvent = payload.event
            if (agentEvent.type === "done") {
              if (!streamFinished) {
                streamFinished = true
                clearStreamTimeout()
                resolveStream?.()
              }
              return
            }
            if (agentEvent.type === "messageDelta" && agentEvent.text) {
              accumulated += agentEvent.text
              appendStreamToken(agentEvent.text)
              return
            }
            if (agentEvent.type === "referenceAdded" && agentEvent.reference) {
              const ref = backendReferenceToMessageReference(agentEvent.reference)
              const key = `${ref.kind ?? "wiki"}:${ref.url ?? ref.path}`.toLowerCase()
              if (!seenRefs.has(key)) {
                seenRefs.add(key)
                references.push(ref)
              }
              if (ref.kind === "workspace" && project) {
                const outputPath = projectAbsolutePath(project.path, ref.path)
                const preview: ChatReferencePreview = {
                  title: ref.title || getFileName(outputPath),
                  path: outputPath,
                  source: ref.source ?? "Workspace",
                  content: "",
                  snippet: ref.snippet,
                }
                dismissedGeneratedOutputsKeyRef.current = null
                setReferencePreview(null)
                setGeneratedOutputPreviews((prev) => {
                  if (prev.some((item) => item.path === preview.path)) return prev
                  return [...prev, preview]
                })
                if (!trackedFilePaths.has(outputPath) && !fileChanges.has(outputPath)) {
                  const editSequence = ++fileEditSequence
                  const editId = `${backendRunId}:${outputPath}:${editSequence}`
                  const editTimestamp = Date.now()
                  fileEditOrder.set(editId, editSequence)
                  const task = readAgentActivitySnapshot(outputPath).then((afterContent) => {
                    if (afterContent === null) return
                    const change = summarizeAgentFileChange({
                      id: editId,
                      path: outputPath,
                      tool: "shell.exec",
                      // Shell can create or replace multiple files, but it cannot
                      // provide an atomic pre-write snapshot. Never guess that an
                      // observed file is new because Undo could delete user data.
                      beforeContent: "",
                      afterContent,
                      timestamp: editTimestamp,
                    })
                    change.operation = "modified"
                    change.additions = 0
                    change.deletions = 0
                    change.diff = t("chat.agentChanges.shellSnapshotUnavailable")
                    change.beforeContent = undefined
                    change.afterContent = undefined
                    fileChanges.set(outputPath, change)
                    fileEditChanges.push(change)
                  })
                  fileActivityTasks.push(task)
                }
              }
              return
            }
            if (agentEvent.type === "fileChanged" && project && agentEvent.path && agentEvent.tool) {
              const filePath = projectAbsolutePath(project.path, agentEvent.path)
              const editSequence = ++fileEditSequence
              const editId = `${backendRunId}:${filePath}:${editSequence}`
              const editTimestamp = Date.now()
              fileEditOrder.set(editId, editSequence)
              trackedFilePaths.add(filePath)
              const previousTask = fileActivityChains.get(filePath) ?? Promise.resolve()
              const task = previousTask.then(async () => {
                const afterContent = await readAgentActivitySnapshot(filePath)
                if (afterContent === null) return
                const originalBefore = agentEvent.existedBefore ? agentEvent.previousContent : null
                const beforeKnown = !agentEvent.existedBefore || typeof originalBefore === "string"
                const change = summarizeAgentFileChange({
                  id: editId,
                  path: filePath,
                  tool: agentEvent.tool!,
                  beforeContent: beforeKnown ? (originalBefore ?? null) : "",
                  afterContent,
                  timestamp: editTimestamp,
                })
                if (!beforeKnown) {
                  change.operation = "modified"
                  change.additions = 0
                  change.deletions = 0
                  change.diff = t("chat.agentChanges.diffUnavailable")
                  change.beforeContent = undefined
                  change.afterContent = undefined
                }
                fileChanges.set(filePath, change)
                fileEditChanges.push(change)
              })
              fileActivityChains.set(filePath, task)
              fileActivityTasks.push(task)
              return
            }
            if (agentEvent.type === "userInputRequired" && agentEvent.request) {
              pendingUserInputRequest = agentEvent.request
              if (!accumulated.trim()) {
                const intro = agentEvent.request.description
                  || t("chat.userInputRequiredDescription", { defaultValue: "Please provide the requested information to continue." })
                accumulated = intro
                appendStreamToken(intro)
              }
              return
            }
            if (agentEvent.type === "toolStart" && agentEvent.tool) {
              const toolEvent: BackendAgentToolEvent = {
                tool: agentEvent.tool,
                status: "started",
                detail: agentEvent.input,
                timestamp: Date.now(),
              }
              backendEvents.push(toolEvent)
              setAgentEvents((prev) => [...prev, backendToolToAgentEvent(toolEvent)].slice(-6))
              return
            }
            if (agentEvent.type === "toolEnd" && agentEvent.tool) {
              const failed = typeof agentEvent.output === "string" && agentEvent.output.startsWith("failed:")
              const skipped = typeof agentEvent.output === "string" && agentEvent.output.startsWith("approval required:")
              const toolEvent: BackendAgentToolEvent = {
                tool: agentEvent.tool,
                status: failed ? "failed" : skipped ? "available" : "completed",
                detail: agentEvent.output,
                timestamp: Date.now(),
              }
              backendEvents.push(toolEvent)
              setAgentEvents((prev) => [...prev, backendToolToAgentEvent(toolEvent)].slice(-6))
              return
            }
            if (agentEvent.type === "error" && agentEvent.message) {
              const toolEvent: BackendAgentToolEvent = {
                tool: "agent",
                status: "failed",
                detail: agentEvent.message,
                timestamp: Date.now(),
              }
              backendEvents.push(toolEvent)
              setAgentEvents((prev) => [...prev, backendToolToAgentEvent(toolEvent)].slice(-6))
              if (!streamFinished) {
                streamFinished = true
                clearStreamTimeout()
                rejectStream?.(new Error(agentEvent.message))
              }
            }
          })
          try {
            await platform.agent.startTurnStream({
              projectId: project?.id ?? "current",
              llmConfig,
              request: {
                message: text,
                sessionId: convId,
                runId: backendRunId,
                mode: sendOptions.agentMode,
                retrievalMode: sendOptions.retrievalMode,
                stream: true,
                tools: {
                  wiki: true,
                  web: sendOptions.useWebSearch,
                  anytxt: sendOptions.useAnyTxtSearch,
                },
                topK: sendOptions.agentMode === "deep" ? 8 : 5,
                includeContent: sendOptions.agentMode === "deep",
                history: activeConvMessages,
                historyExplicit: true,
                skills: requestSkills,
                contextFiles: sendOptions.contextFiles,
                skillMode: requestedSkillMode,
                approvedShellCommands: sendOptions.approvedShellCommands ?? [],
                shellCommand: sendOptions.shellCommand,
                images: images.map((image) => ({
                  mediaType: image.mediaType,
                  dataBase64: image.dataBase64,
                })),
              },
            })
            await streamDone
            await Promise.allSettled(fileActivityTasks)
            fileEditChanges.sort(
              (left, right) => (fileEditOrder.get(left.id) ?? 0) - (fileEditOrder.get(right.id) ?? 0),
            )
          } finally {
            clearStreamTimeout()
            streamUnlisten?.()
          }
          if (!isCurrentRun()) return
          recordLastQueryPages(references)
          const steps = backendEvents.map(backendToolToAgentStep)
          finalized = true
          finalizeStreamForConversation(
            convId,
            accumulated,
            references,
            steps,
            pendingUserInputRequest,
            fileEditChanges,
          )
          if (!pendingUserInputRequest) {
            autoOpenSingleGeneratedOutput(convId, references)
          }
          setAgentEvents([])
          setStreamingConversationId(null)
          abortRef.current = null
          activeRunSessionIdRef.current = null
          activeRunIdRef.current = null
          return
        }

        // EYWA-104: route the non-streaming backend turn through the
        // platform. Web reaches the service /chat route (JSON reply);
        // desktop keeps the `agent_start_turn` invoke via TauriPlatform.
        let backendResponse: BackendAgentResponse
        if (useBackendAgent) {
          const visibleHistory = conversationMessages(convId)
            .filter((m) => m.role === "user" || m.role === "assistant")
          const turn = await platform.agent.startTurn({
            projectId: project?.id ?? "current",
            llmConfig,
            request: {
              message: text,
              sessionId: convId,
              runId: backendRunId,
              mode: sendOptions.agentMode,
              retrievalMode: sendOptions.retrievalMode,
              stream: false,
              tools: {
                wiki: true,
                web: sendOptions.useWebSearch,
                anytxt: sendOptions.useAnyTxtSearch,
              },
              topK: sendOptions.agentMode === "deep" ? 8 : 5,
              includeContent: sendOptions.agentMode === "deep",
              history: sendOptions.historyOverride
                ?? (sendOptions.suppressUserMessage ? visibleHistory : visibleHistory.slice(0, -1))
                  .slice(-maxHistoryMessages)
                  .map((m) => ({ role: m.role, content: m.content })),
              historyExplicit: true,
              skills: requestSkills,
              contextFiles: sendOptions.contextFiles,
              skillMode: requestedSkillMode,
              approvedShellCommands: sendOptions.approvedShellCommands ?? [],
              shellCommand: sendOptions.shellCommand,
              images: images.map((image) => ({
                mediaType: image.mediaType,
                dataBase64: image.dataBase64,
              })),
            },
          })
          backendResponse = toBackendAgentResponse(turn, convId)
        } else {
          const activeConvMessages = conversationMessages(convId)
            .filter((m) => m.role === "user" || m.role === "assistant")
            .slice(-maxHistoryMessages)
          const priorMessages = activeConvMessages.slice(0, -1)
          const priorWireMessages = sendOptions.historyOverride
            ?? chatMessagesToLLM(priorMessages).map((m) => ({
              role: m.role,
              content: typeof m.content === "string"
                ? m.content
                : m.content
                    .filter((block) => block.type === "text")
                    .map((block) => block.text)
                    .join("\n"),
            }))
          const turn = await platform.agent.startTurn({
            projectId: project?.id ?? "current",
            llmConfig,
            request: {
              message: text,
              sessionId: convId,
              runId: backendRunId,
              persistSession: false,
              allowEmptyRetrieval: true,
              mode: sendOptions.agentMode,
              retrievalMode: sendOptions.retrievalMode,
              tools: {
                wiki: true,
                web: sendOptions.useWebSearch,
                anytxt: sendOptions.useAnyTxtSearch,
              },
              topK: sendOptions.agentMode === "deep" ? 8 : 5,
              includeContent: sendOptions.agentMode === "deep",
              skills: requestSkills,
              contextFiles: sendOptions.contextFiles,
              skillMode: requestedSkillMode,
              historyExplicit: true,
              approvedShellCommands: sendOptions.approvedShellCommands ?? [],
              shellCommand: sendOptions.shellCommand,
              history: priorWireMessages,
              images: images.map((image) => ({
                mediaType: image.mediaType,
                dataBase64: image.dataBase64,
              })),
            },
          })
          backendResponse = toBackendAgentResponse(turn, convId)
        }
        if (!isCurrentRun()) return

        const backendReferences = (backendResponse.references ?? []).map(backendReferenceToMessageReference)
        const backendSteps = (backendResponse.toolEvents ?? []).map(backendToolToAgentStep)
        const backendEvents = (backendResponse.toolEvents ?? []).map(backendToolToAgentEvent)
        setAgentEvents(backendEvents.slice(-6))
        recordLastQueryPages(backendReferences)

        if (useBackendAgent) {
          // Web backend agent turn (EYWA-104): the service already ran the
          // full agent loop — its reply is final. Finalize directly instead
          // of re-answering through streamChat (CLI-provider tail below).
          const replyText = backendResponseText(backendResponse)
          finalized = true
          finalizeStreamForConversation(
            convId,
            backendResponse.userInputRequest
              ? (replyText || (backendResponse.userInputRequest.description ?? t("chat.userInputRequiredDescription", { defaultValue: "Please provide the requested information to continue." })))
              : replyText,
            backendReferences,
            backendSteps,
            backendResponse.userInputRequest,
          )
          if (!backendResponse.userInputRequest) {
            autoOpenSingleGeneratedOutput(convId, backendReferences)
          }
          setAgentEvents([])
          setStreamingConversationId(null)
          abortRef.current = null
          activeRunSessionIdRef.current = null
          activeRunIdRef.current = null
          return
        }

        if (backendResponse.userInputRequest) {
          finalized = true
          finalizeStreamForConversation(
            convId,
            backendResponse.message
              ? backendResponseText(backendResponse)
              : (backendResponse.userInputRequest.description ?? t("chat.userInputRequiredDescription", { defaultValue: "Please provide the requested information to continue." })),
            backendReferences,
            backendSteps,
            backendResponse.userInputRequest,
          )
          setAgentEvents([])
          setStreamingConversationId(null)
          abortRef.current = null
          activeRunSessionIdRef.current = null
          activeRunIdRef.current = null
          return
        }

        const responseContext = backendResponseText(backendResponse).trim()
        const retrievedContext = responseContext || backendReferences
          .map((reference) => `${reference.title} (${reference.path})`)
          .join("\n")
        const contextText = retrievedContext
          ? [
              "You have access to the current LLM Wiki project context below. Use it as retrieved evidence when it is relevant.",
              "",
              retrievedContext,
              "",
              `User request: ${text}`,
            ].join("\n")
          : [
              "No relevant LLM Wiki evidence was retrieved for this request.",
              "Answer the request directly with the selected CLI provider. Clearly distinguish general knowledge from project evidence.",
              "",
              `User request: ${text}`,
            ].join("\n")
        const userContent: string | ContentBlock[] = images.length > 0
          ? [
              { type: "text", text: contextText },
              ...images.map((image) => ({
                type: "image" as const,
                mediaType: image.mediaType,
                dataBase64: image.dataBase64,
              })),
            ]
          : contextText
        const finalMessages: LlmChatMessage[] = [
          {
            role: "system",
            content: "Use retrieved LLM Wiki context when available. If none was retrieved, answer directly and do not imply that general knowledge came from the project.",
          },
          ...(sendOptions.historyOverride ?? chatMessagesToLLM(
            conversationMessages(convId)
              .filter((m) => m.role === "user" || m.role === "assistant")
              .slice(-maxHistoryMessages)
              .slice(0, -1),
          )),
          { role: "user", content: userContent },
        ]

        let accumulated = ""
        let thinkingOpen = false

        const appendReasoning = (token: string) => {
          if (!token) return
          if (!thinkingOpen) {
            thinkingOpen = true
            accumulated += "<think>"
            appendStreamToken("<think>")
          }
          accumulated += token
          appendStreamToken(token)
        }

        const closeReasoning = () => {
          if (!thinkingOpen) return
          thinkingOpen = false
          accumulated += "</think>"
          appendStreamToken("</think>")
        }

        const streamFinalAnswer = async (reasoningOff: boolean) => {
          let streamError: Error | null = null
          await streamChat(
            llmConfig,
            finalMessages,
            {
              onToken: (token) => {
                if (!isCurrentRun()) return
                closeReasoning()
                accumulated += token
                appendStreamToken(token)
              },
              onReasoningToken: (token) => {
                if (!isCurrentRun()) return
                if (reasoningOff) return
                appendReasoning(token)
              },
              onDone: () => {},
              onError: (err) => {
                streamError = err
              },
            },
            controller.signal,
            reasoningOff ? { reasoning: { mode: "off" } } : undefined,
          )
          if (streamError) throw streamError
        }

        try {
          await streamFinalAnswer(false)
        } catch (err) {
          if (!isCurrentRun()) return
          if (isReasoningOnlyResponseError(err)) {
            accumulated = ""
            thinkingOpen = false
            useChatStore.setState({ streamingContent: "" })
            await streamFinalAnswer(true)
          } else {
            throw err
          }
        }

        if (!isCurrentRun()) return
        closeReasoning()
        finalized = true
        finalizeStreamForConversation(convId, accumulated, backendReferences, backendSteps)
        autoOpenSingleGeneratedOutput(convId, backendReferences)
        setAgentEvents([])
        setStreamingConversationId(null)
        abortRef.current = null
        activeRunSessionIdRef.current = null
        activeRunIdRef.current = null
        // save-worthy detection removed — user has direct "Save to Wiki" button on each message
      } catch (err) {
        if (!finalized) {
          if (isAbortLikeError(err) || runIdRef.current !== runId) {
            setStreaming(false)
            setAgentEvents([])
            setStreamingConversationId(null)
            abortRef.current = null
            activeRunSessionIdRef.current = null
            activeRunIdRef.current = null
            return
          }
          const message = err instanceof Error ? err.message : String(err)
          finalizeStreamForConversation(convId, `Error: ${message}`, undefined)
          setAgentEvents([])
          setStreamingConversationId(null)
        }
        abortRef.current = null
        activeRunSessionIdRef.current = null
        activeRunIdRef.current = null
      }
    },
    [project, llmConfig, addMessageToConversation, setStreaming, appendStreamToken, finalizeStreamForConversation, createConversation, maxHistoryMessages, t, availableSkills, autoOpenSingleGeneratedOutput, setGeneratedOutputPreviews, setReferencePreview],
  )

  return {
    handleSend,
    abortInFlight,
    cancelAgentTurn,
  }
}

/**
 * Adapt a platform `AgentChatResponse` to the panel-local
 * `BackendAgentResponse` shape (EYWA-104). Desktop returns `message` as a
 * plain string; the web service maps its `{role, content}` envelope to
 * `content` — accept either.
 */
function toBackendAgentResponse(turn: AgentChatResponse, fallbackSessionId: string): BackendAgentResponse {
  return {
    sessionId: turn.sessionId ?? fallbackSessionId,
    mode: turn.mode,
    message: (turn.message ?? turn.content ?? "") as BackendAgentResponse["message"],
    references: (turn.references ?? []) as unknown as BackendAgentResponse["references"],
    toolEvents: (turn.toolEvents ?? []) as unknown as BackendAgentResponse["toolEvents"],
    userInputRequest: turn.userInputRequest as unknown as ChatUserInputRequest | undefined,
  }
}


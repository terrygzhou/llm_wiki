import { useCallback } from "react"
import type { LlmConfig } from "@/stores/wiki-config-store"
import type { InternalChatSendOptions } from "./use-chat-send"
import { useChatStore, type MessageImage } from "@/stores/chat-store"
import type { ChatUserInputRequest } from "@/lib/chat/chat-agent-types"
import { executeIngestWrites } from "@/lib/ingest/ingest"
import { refreshProjectFileTree } from "@/lib/tauri/project-file-tree-refresh"
import { normalizePath } from "@/lib/utils/path-utils"
import { compactChatHistoryForResume, summarizeAgentStepsForResume } from "./index"

export interface UseChatPanelActionsDeps {
  activeStreaming: boolean
  approvingShellMessageId: string | null
  setApprovingShellMessageId: (id: string | null) => void
  resetForNewConversation: () => void
  llmConfig: LlmConfig
  project: { path: string } | null
  handleSend: (message: string, images: MessageImage[], options?: InternalChatSendOptions) => Promise<void>
  abortInFlight: () => void
  cancelAgentTurn: () => void
  setStreaming: (v: boolean) => void
  createConversation: () => void
  removeLastAssistantMessage: () => void
  maxHistoryMessages: number
}

export function useChatPanelActions(deps: UseChatPanelActionsDeps) {
  const {
    activeStreaming,
    approvingShellMessageId,
    setApprovingShellMessageId,
    resetForNewConversation,
    llmConfig,
    project,
    handleSend,
    abortInFlight,
    cancelAgentTurn,
    setStreaming,
    createConversation,
    removeLastAssistantMessage,
    maxHistoryMessages,
  } = deps

  const handleStop = useCallback(() => {
    abortInFlight()
    cancelAgentTurn()
    setStreaming(false)
  }, [abortInFlight, cancelAgentTurn, setStreaming])

  const handleNewConversation = useCallback(() => {
    handleStop()
    resetForNewConversation()
    setApprovingShellMessageId(null)
    createConversation()
  }, [createConversation, handleStop, resetForNewConversation, setApprovingShellMessageId])

  const handleSelectConversation = useCallback((conversationId: string) => {
    useChatStore.getState().setActiveConversation(conversationId)
    setApprovingShellMessageId(null)
  }, [setApprovingShellMessageId])

  const handleRegenerate = useCallback(async () => {
    if (activeStreaming) return
    const active = useChatStore.getState().getActiveMessages()
    const lastUserMsg = [...active].reverse().find((m) => m.role === "user")
    if (!lastUserMsg) return
    removeLastAssistantMessage()
    await new Promise((r) => setTimeout(r, 50))
    const store = useChatStore.getState()
    const updatedActive = store.getActiveMessages()
    const lastUser = [...updatedActive].reverse().find((m) => m.role === "user")
    if (lastUser) {
      const activeId = useChatStore.getState().activeConversationId
      useChatStore.setState((s) => ({
        messages: s.messages.filter((m) => m.conversationId !== activeId || m.id !== lastUser.id),
      }))
    }
    handleSend(lastUserMsg.content, lastUserMsg.images ?? [])
  }, [activeStreaming, removeLastAssistantMessage, handleSend])

  const handleApproveShellCommand = useCallback(async (command: string, assistantMessageId: string) => {
    if (!command.trim() || approvingShellMessageId) return
    const active = useChatStore.getState().getActiveMessages()
    const assistantIndex = active.findIndex((message) => message.id === assistantMessageId)
    if (assistantIndex <= 0) {
      console.warn("[chat] shell approval ignored: assistant message not found", assistantMessageId)
      return
    }
    const priorUser = [...active.slice(0, assistantIndex)]
      .reverse()
      .find((message) => message.role === "user")
    if (!priorUser) {
      console.warn("[chat] shell approval ignored: no prior user message")
      return
    }
    const assistantMessage = active[assistantIndex]
    const resumeHistory = [
      ...compactChatHistoryForResume(active.slice(0, assistantIndex), maxHistoryMessages),
      {
        role: "assistant" as const,
        content: [
          "The previous Agent turn stopped at a shell approval boundary.",
          "Preserved tool progress before approval:",
          summarizeAgentStepsForResume(assistantMessage.agentSteps),
          "",
          assistantMessage.content,
        ].join("\n"),
      },
    ]
    const resumeMessage = [
      "Continue the same Agent task from the preserved tool progress. The user approved the pending shell command; execute only that approved command first, then continue from its result. Do not restart completed setup, file reads, or workspace writes unless the command result proves they are invalid.",
    ].join("\n")
    setApprovingShellMessageId(assistantMessageId)
    abortInFlight()
    setStreaming(false)
    try {
      await handleSend(resumeMessage, priorUser.images ?? [], {
        useWebSearch: useChatStore.getState().useWebSearch,
        useAnyTxtSearch: useChatStore.getState().useAnyTxtSearch,
        agentMode: useChatStore.getState().agentMode,
        retrievalMode: useChatStore.getState().retrievalMode,
        skills: useChatStore.getState().selectedSkills,
        contextFiles: useChatStore.getState().selectedContextFiles,
        skillMode: useChatStore.getState().selectedSkills.length > 0 ? "explicit" : "auto",
        approvedShellCommands: [command.trim()],
        shellCommand: command.trim(),
        suppressUserMessage: true,
        historyOverride: resumeHistory,
      })
    } finally {
      setApprovingShellMessageId(null)
    }
  }, [approvingShellMessageId, handleSend, setStreaming, abortInFlight, maxHistoryMessages, setApprovingShellMessageId])

  const handleSubmitUserInput = useCallback((request: ChatUserInputRequest, answers: Record<string, unknown>) => {
    if (activeStreaming) return false
    const answerLines = request.fields.map((field) => {
      const value = answers[field.id]
      const rendered = Array.isArray(value) ? value.join(", ") : String(value ?? "")
      return `- ${field.label} (${field.id}): ${rendered || "(empty)"}`
    })
    const resumeMessage = [
      `User provided answers for "${request.title}".`,
      "",
      ...answerLines,
      "",
      "Continue the previous task using these answers. Do not ask the same questions again unless required information is still missing.",
    ].join("\n")
    handleSend(resumeMessage, [], {
      useWebSearch: useChatStore.getState().useWebSearch,
      useAnyTxtSearch: useChatStore.getState().useAnyTxtSearch,
      agentMode: useChatStore.getState().agentMode,
      retrievalMode: useChatStore.getState().retrievalMode,
      skills: useChatStore.getState().selectedSkills,
      contextFiles: useChatStore.getState().selectedContextFiles,
      skillMode: useChatStore.getState().selectedSkills.length > 0 ? "explicit" : "auto",
    })
    return true
  }, [handleSend, activeStreaming])

  const handleWriteToWiki = useCallback(async () => {
    if (!project) return
    const pp = project.path
    try {
      const normalizedPp = normalizePath(pp)
      await executeIngestWrites(normalizedPp, llmConfig, undefined, undefined)
      await refreshProjectFileTree(normalizedPp, { bumpDataVersion: true })
    } catch (err) {
      console.error("Failed to write to wiki:", err)
    }
  }, [project, llmConfig])

  return {
    handleStop,
    handleNewConversation,
    handleSelectConversation,
    handleRegenerate,
    handleApproveShellCommand,
    handleSubmitUserInput,
    handleWriteToWiki,
  }
}

import { useEffect, useRef, useState, useMemo } from "react"
import { useTranslation } from "react-i18next"
import { BookOpen, MessageSquare } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ChatMessage, StreamingMessage, useSourceFiles } from "./chat-message"
import { ChatInput } from "./input/chat-input"
import { useChatStore } from "@/stores/chat-store"

import { useWikiFilesStore } from "@/stores/wiki-files-store"
import { useWikiConfigStore } from "@/stores/wiki-config-store"
import { resolveTaskLlmConfig } from "@/lib/chat/llm-task-routing"

import { supportsImageInput } from "@/lib/chat/llm-providers"
import { normalizePath } from "@/lib/utils/path-utils"
import { hasConfiguredAnyTxt } from "@/lib/utils/anytxt-search"
import type { ChatAgentEvent } from "@/lib/chat/chat-agent-types"
import {
  useAvailableAgentSkills,
  GeneratedOutputsPanel,
  GeneratedOutputPreviewDialog,
  ChatReferencePreviewPanel,
  ContextDetailsPanel,
  ConversationSidebar,
} from "./panel"
import { useChatSend } from "./panel/use-chat-send"
import { usePanelOverlays } from "./panel/use-panel-overlays"
import { useChatPanelActions } from "./panel/use-chat-panel-actions"

export function ChatPanel() {
  const { t } = useTranslation()
  useSourceFiles() // Keep source file cache warm
  const activeConversationId = useChatStore((s) => s.activeConversationId)
  const isStreaming = useChatStore((s) => s.isStreaming)
  const streamingContent = useChatStore((s) => s.streamingContent)
  const mode = useChatStore((s) => s.mode)
  const addMessageToConversation = useChatStore((s) => s.addMessageToConversation)
  const setStreaming = useChatStore((s) => s.setStreaming)
  const appendStreamToken = useChatStore((s) => s.appendStreamToken)
  const finalizeStreamForConversation = useChatStore((s) => s.finalizeStreamForConversation)
  const createConversation = useChatStore((s) => s.createConversation)
  const removeLastAssistantMessage = useChatStore((s) => s.removeLastAssistantMessage)
  const maxHistoryMessages = useChatStore((s) => s.maxHistoryMessages)
  const useWebSearch = useChatStore((s) => s.useWebSearch)
  const useAnyTxtSearch = useChatStore((s) => s.useAnyTxtSearch)
  const agentMode = useChatStore((s) => s.agentMode)
  const retrievalMode = useChatStore((s) => s.retrievalMode)
  const selectedSkills = useChatStore((s) => s.selectedSkills)
  const selectedContextFiles = useChatStore((s) => s.selectedContextFiles)
  const setUseWebSearch = useChatStore((s) => s.setUseWebSearch)
  const setUseAnyTxtSearch = useChatStore((s) => s.setUseAnyTxtSearch)
  const setAgentMode = useChatStore((s) => s.setAgentMode)
  const setRetrievalMode = useChatStore((s) => s.setRetrievalMode)
  const setSelectedSkills = useChatStore((s) => s.setSelectedSkills)
  const setSelectedContextFiles = useChatStore((s) => s.setSelectedContextFiles)

  // Derive active messages via selector to re-render on message changes
  const allMessages = useChatStore((s) => s.messages)
  const activeMessages = activeConversationId
    ? allMessages.filter((m) => m.conversationId === activeConversationId)
    : []

  const project = useWikiFilesStore((s) => s.project)
  const projectPathIndex = useWikiFilesStore((s) => s.projectPathIndex)
  const baseLlmConfig = useWikiConfigStore((s) => s.llmConfig)
  const providerConfigs = useWikiConfigStore((s) => s.providerConfigs)
  const taskModelRouting = useWikiConfigStore((s) => s.taskModelRouting)
  const projectLlmOverride = useWikiConfigStore((s) => s.projectLlmOverride)
  const customLlmPresets = useWikiConfigStore((s) => s.customLlmPresets)
  const llmConfig = useMemo(
    () => resolveTaskLlmConfig("chat", baseLlmConfig, providerConfigs, taskModelRouting, projectLlmOverride, customLlmPresets),
    [baseLlmConfig, providerConfigs, taskModelRouting, projectLlmOverride, customLlmPresets],
  )
  const searchApiConfig = useWikiConfigStore((s) => s.searchApiConfig)
  const anyTxtAvailable = hasConfiguredAnyTxt(searchApiConfig.anyTxt)
  const imageInputAvailable = supportsImageInput(llmConfig)
  const availableContextFiles = useMemo(() => {
    if (!project) return []
    const root = normalizePath(project.path).replace(/\/+$/g, "")
    const files = [...projectPathIndex.filesByName.values()].flat()
    return [...new Set(files
      .map((entry) => normalizePath(entry.path))
      .filter((path) => path.startsWith(`${root}/`))
      .map((path) => path.slice(root.length + 1))
      .filter((path) => !path.split("/").some((segment) => segment.startsWith("."))))]
      .sort((left, right) => left.localeCompare(right))
  }, [project, projectPathIndex])

  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const [agentEvents, setAgentEvents] = useState<ChatAgentEvent[]>([])
  const [approvingShellMessageId, setApprovingShellMessageId] = useState<string | null>(null)
  const [streamingConversationId, setStreamingConversationId] = useState<string | null>(null)
  const activeStreaming = Boolean(isStreaming && activeConversationId && streamingConversationId === activeConversationId)
  const activeAgentEvents = activeStreaming ? agentEvents : []
  const lastMessage = activeMessages[activeMessages.length - 1]
  const latestGeneratedOutputMessage = activeMessages.slice().reverse().find((message) =>
    message.role === "assistant"
    && (message.references ?? []).some((ref) => ref.kind === "workspace"),
  )
  const scrollKey = [
    activeConversationId ?? "",
    activeMessages.length,
    lastMessage?.id ?? "",
    lastMessage?.content.length ?? 0,
    activeStreaming ? streamingContent.length : 0,
  ].join(":")

  useEffect(() => {
    const container = scrollContainerRef.current
    if (container) {
      container.scrollTop = container.scrollHeight
    }
  }, [scrollKey])

  const {
    referencePreview,
    contextDetailReferences,
    generatedOutputPreviews,
    generatedOutputPreview,
    referencePreviewWidth,
    setReferencePreviewWidth,
    handleOpenContextDetails,
    autoOpenSingleGeneratedOutput,
    openGeneratedOutputModal,
    closeGeneratedOutputsPanel,
    openGeneratedOutputDirectory,
    handleOpenReferencePreview,
    resetForNewConversation,
    setGeneratedOutputPreviews,
    setReferencePreview,
    setContextDetailReferences,
    setGeneratedOutputPreview,
  } = usePanelOverlays(activeConversationId, activeStreaming, project?.path ?? null, latestGeneratedOutputMessage)

  const availableSkills = useAvailableAgentSkills(project)

  const { handleSend, abortInFlight, cancelAgentTurn } = useChatSend({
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
  })

  const { handleStop, handleNewConversation, handleSelectConversation, handleRegenerate, handleApproveShellCommand, handleSubmitUserInput, handleWriteToWiki } = useChatPanelActions({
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
  })

  const hasAssistantMessages = activeMessages.some((m) => m.role === "assistant")
  const showWriteButton = mode === "ingest" && !activeStreaming && hasAssistantMessages

  return (
    <div className="flex h-full flex-row overflow-hidden">
      <ConversationSidebar
        onNewConversation={handleNewConversation}
        onSelectConversation={handleSelectConversation}
      />

      <div className="flex flex-1 flex-col overflow-hidden">
        {!activeConversationId ? (
          <div className="flex flex-1 items-center justify-center text-muted-foreground">
            <div className="text-center">
              <MessageSquare className="mx-auto mb-3 h-8 w-8 opacity-30" />
              <p className="text-sm">{t("chat.startNewConversation")}</p>
              <p className="mt-1 text-xs opacity-60">{t("chat.clickNewChatToBegin")}</p>
            </div>
          </div>
          ) : (
            <>
              <div
                ref={scrollContainerRef}
                data-a11y-region="chat-messages"
                className="flex-1 overflow-y-auto px-3 py-2"
                aria-live="polite"
                aria-label={t("chat.messagesList")}
              >
                <div className="flex flex-col gap-3" role="list">
                  {activeMessages.map((msg, idx) => {
                    // Check if this is the last assistant message
                    const isLastAssistant = msg.role === "assistant" &&
                      !activeMessages.slice(idx + 1).some((m) => m.role === "assistant")
                    return (
                      <ChatMessage
                        key={`${msg.conversationId}:${msg.id}:${msg.timestamp}:${idx}`}
                        message={msg}
                        isLastAssistant={isLastAssistant && !activeStreaming}
                        onRegenerate={isLastAssistant ? handleRegenerate : undefined}
                        onOpenReferencePreview={handleOpenReferencePreview}
                        onOpenContextDetails={handleOpenContextDetails}
                        onApproveShellCommand={
                          isLastAssistant && approvingShellMessageId !== msg.id
                            ? handleApproveShellCommand
                            : undefined
                        }
                        onSubmitUserInput={isLastAssistant ? handleSubmitUserInput : undefined}
                      />
                    )
                  })}
                  {activeStreaming && (
                    <div role="listitem">
                      <StreamingMessage content={streamingContent} agentEvents={activeAgentEvents} />
                    </div>
                  )}
                </div>
              </div>

            {showWriteButton && (
              <div className="border-t px-3 py-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleWriteToWiki}
                  className="w-full gap-2"
                >
                  <BookOpen className="h-4 w-4" />
                  {t("chat.writeToWiki")}
                </Button>
              </div>
            )}
          </>
        )}

        <ChatInput
          onSend={handleSend}
          onStop={handleStop}
          isStreaming={activeStreaming}
          useWebSearch={useWebSearch}
          useAnyTxtSearch={useAnyTxtSearch}
          agentMode={agentMode}
          retrievalMode={retrievalMode}
          availableSkills={availableSkills}
          selectedSkills={selectedSkills}
          availableContextFiles={availableContextFiles}
          selectedContextFiles={selectedContextFiles}
          onUseWebSearchChange={setUseWebSearch}
          onUseAnyTxtSearchChange={setUseAnyTxtSearch}
          onAgentModeChange={setAgentMode}
          onRetrievalModeChange={setRetrievalMode}
          onSelectedSkillsChange={setSelectedSkills}
          onSelectedContextFilesChange={setSelectedContextFiles}
          anyTxtAvailable={anyTxtAvailable}
          imageInputAvailable={imageInputAvailable}
          placeholder={
            mode === "ingest"
              ? t("chat.ingestPlaceholder")
              : t("chat.typeAMessage")
          }
        />
      </div>

      {referencePreview && (
        <ChatReferencePreviewPanel
          preview={referencePreview}
          width={referencePreviewWidth}
          onResize={setReferencePreviewWidth}
          onClose={() => setReferencePreview(null)}
        />
      )}
      {contextDetailReferences && project && (
        <ContextDetailsPanel
          references={contextDetailReferences}
          projectPath={project.path}
          width={referencePreviewWidth}
          onResize={setReferencePreviewWidth}
          onClose={() => setContextDetailReferences(null)}
        />
      )}
      {generatedOutputPreviews.length > 0 && (
        <GeneratedOutputsPanel
          outputs={generatedOutputPreviews}
          onOpen={openGeneratedOutputModal}
          onOpenDirectory={project ? openGeneratedOutputDirectory : undefined}
          onClose={closeGeneratedOutputsPanel}
        />
      )}
      {generatedOutputPreview && (
        <GeneratedOutputPreviewDialog
          preview={generatedOutputPreview}
          onClose={() => setGeneratedOutputPreview(null)}
        />
      )}
    </div>
  )
}


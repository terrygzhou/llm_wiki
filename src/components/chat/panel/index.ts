// Panel-level hooks and helpers for the chat panel. Import as
// `@/components/chat/panel` — see tasks.md M3 (3.3).
export {
  AGENT_STREAM_IDLE_TIMEOUT_MS,
  AGENT_SKILL_STREAM_IDLE_TIMEOUT_MS,
  MAX_AGENT_ACTIVITY_SNAPSHOT_CHARS,
  agentStreamIdleTimeoutMs,
  backendReferenceToMessageReference,
  normalizeBackendToolName,
  backendToolToAgentStep,
  backendToolToAgentEvent,
  backendResponseText,
  enabledSkillIds,
  readAgentActivitySnapshot,
} from "./backend-agent"
export type {
  BackendAgentReference,
  BackendAgentToolEvent,
  BackendAgentEventPayload,
  BackendAgentResponse,
  AvailableAgentSkill,
} from "./backend-agent"
export {
  summarizeAgentStepsForResume,
  compactChatHistoryForResume,
  conversationMessages,
  formatDate,
} from "./history"
export { useAvailableAgentSkills, useGeneratedOutputPreviews, recordLastQueryPages, projectAbsolutePath } from "./hooks"
export { ContextDetailsPanel, contextDetailCategory, clampReferencePreviewWidth } from "./context-details"
export type { ContextDetailCategory, ContextDetailItem } from "./context-details"
export {
  GeneratedOutputsPanel,
  GeneratedOutputPreviewDialog,
  ChatReferencePreviewPanel,
  ChatReferencePreviewContent,
  isGeneratedOutputImage,
  commonDirectory,
  parentDirectory,
} from "./generated-outputs"
export { ConversationSidebar } from "./conversation-sidebar"
export { useMessageListScroll } from "./use-message-list-scroll"
export { lastQueryPages } from "./query-pages"
export type { QueryPage } from "./query-pages"

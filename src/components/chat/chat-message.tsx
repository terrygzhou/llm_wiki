import { memo, useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { Bot, User, FileText, RefreshCw } from "lucide-react"

import { useWikiFilesStore } from "@/stores/wiki-files-store"

import { listDirectory } from "@/commands/fs"
import type { DisplayMessage, MessageReference } from "@/stores/chat-store"
import type { FileNode } from "@/types/wiki"

import { getFileName, normalizePath } from "@/lib/utils/path-utils"
import { messageImageToDataUrl } from "@/lib/chat/chat-image-utils"
import type { ChatUserInputRequest } from "@/lib/chat/chat-agent-types"
import { filterRawSourceTree } from "@/lib/utils/source-filter"
import { AgentTurnActivity } from "./message/agent-turn-activity"
import { UserInputRequestPanel } from "./message/user-input-request-panel"
import { CopyButton, SaveToWikiButton } from "./message/message-actions"
import { CitedReferencesPanel } from "./message/cited-references-panel"
import { MarkdownContent } from "./message/markdown-content"
export { StreamingMessage } from "./message/agent-activity"

// Module-level cache of source file names
let cachedSourceFiles: string[] = []

export function useSourceFiles() {
  const project = useWikiFilesStore((s) => s.project)

  useEffect(() => {
    if (!project) return
    const pp = normalizePath(project.path)
    listDirectory(`${pp}/raw/sources`, true)
      .then(filterRawSourceTree)
      .then((tree) => {
        cachedSourceFiles = flattenNames(tree)
      })
      .catch(() => {
        cachedSourceFiles = []
      })
  }, [project])

  return cachedSourceFiles
}

function flattenNames(nodes: FileNode[]): string[] {
  const names: string[] = []
  for (const node of nodes) {
    if (node.is_dir && node.children) {
      names.push(...flattenNames(node.children))
    } else if (!node.is_dir) {
      names.push(node.name)
    }
  }
  return names
}

interface ChatMessageProps {
  message: DisplayMessage
  isLastAssistant?: boolean
  onRegenerate?: () => void
  onOpenReferencePreview?: (preview: ChatReferencePreview, relatedPreviews?: ChatReferencePreview[]) => void
  onOpenContextDetails?: (references: MessageReference[]) => void
  onApproveShellCommand?: (command: string, assistantMessageId: string) => void
  onSubmitUserInput?: (request: ChatUserInputRequest, answers: Record<string, unknown>) => boolean
}

import type { ChatReferencePreview } from "./message/types"
export type { ChatReferencePreview }
function ChatMessageImpl({
  message,
  isLastAssistant,
  onRegenerate,
  onOpenReferencePreview,
  onOpenContextDetails,
  onApproveShellCommand,
  onSubmitUserInput,
}: ChatMessageProps) {
  const { t } = useTranslation()
  const isUser = message.role === "user"
  const isSystem = message.role === "system"
  const isAssistant = message.role === "assistant"
  const [hovered, setHovered] = useState(false)

  return (
    <div
      role="listitem"
      aria-label={isUser ? "User message" : isSystem ? "System message" : "Assistant message"}
      className={`flex gap-2 ${isUser ? "flex-row-reverse" : "flex-row"}`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <div
        className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${
          isSystem
            ? "bg-accent text-accent-foreground"
            : isUser
              ? "bg-primary text-primary-foreground"
              : "bg-muted text-muted-foreground"
        }`}
      >
        {isUser ? <User className="h-4 w-4" /> : <Bot className="h-4 w-4" />}
      </div>
      <div className="max-w-[80%] flex flex-col gap-1.5">
        {isUser && message.contextFiles && message.contextFiles.length > 0 && (
          <div className="flex flex-wrap justify-end gap-1">
            {message.contextFiles.map((path) => (
              <span
                key={path}
                className="inline-flex h-7 max-w-[18rem] items-center gap-1.5 rounded-md border border-blue-500/25 bg-blue-500/10 px-2 text-xs font-medium text-blue-700 dark:text-blue-300"
                title={path}
              >
                <FileText className="h-3 w-3 shrink-0" />
                <span className="truncate">@{getFileName(path)}</span>
              </span>
            ))}
          </div>
        )}
        {isUser && message.images && message.images.length > 0 && (
          <div className={`flex flex-wrap gap-1.5 ${isUser ? "justify-end" : ""}`}>
            {message.images.map((img, i) => (
              <img
                key={i}
                src={messageImageToDataUrl(img)}
                alt=""
                className="max-h-40 max-w-[180px] rounded-lg border border-border/40 object-contain"
                loading="lazy"
              />
            ))}
          </div>
        )}
        {isAssistant && (
          (message.agentSteps?.some((step) => step.type !== "final") ?? false)
          || (message.agentFileChanges?.length ?? 0) > 0
        ) && (
          <AgentTurnActivity
            steps={message.agentSteps ?? []}
            changes={message.agentFileChanges ?? []}
            canApproveShellCommand={Boolean(isLastAssistant && onApproveShellCommand)}
            onApproveShellCommand={(command) => onApproveShellCommand?.(command, message.id)}
          />
        )}
        {(!isUser || message.content) && (
          <div
            className={`rounded-lg px-3 py-2 text-sm ${
              isUser
                ? "bg-primary text-primary-foreground"
                : "bg-muted text-foreground"
            }`}
          >
            {isUser ? (
              <p dir="auto" className="whitespace-pre-wrap break-words">{message.content}</p>
            ) : (
              <MarkdownContent content={message.content} />
            )}
          </div>
        )}
        {isAssistant && (
          <CitedReferencesPanel
            content={message.content}
            savedReferences={message.references}
            onOpenReferencePreview={onOpenReferencePreview}
            onOpenContextDetails={onOpenContextDetails}
          />
        )}
        {isAssistant && message.userInputRequest && (
          <UserInputRequestPanel
            request={message.userInputRequest}
            onSubmit={onSubmitUserInput}
          />
        )}
        {isAssistant && hovered && (
          <div className="flex items-center gap-1">
            <CopyButton content={message.content} />
            <SaveToWikiButton content={message.content} visible={true} />
            {isLastAssistant && onRegenerate && (
              <button
                type="button"
                onClick={onRegenerate}
                className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-muted-foreground hover:text-primary hover:bg-primary/10 transition-colors"
                title={t("chat.regenerateResponse")}
              >
                <RefreshCw className="h-3 w-3" /> {t("chat.regenerate")}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

export const ChatMessage = memo(ChatMessageImpl, (prev, next) =>
  prev.message === next.message
  && prev.isLastAssistant === next.isLastAssistant
  && prev.onRegenerate === next.onRegenerate
  && prev.onOpenReferencePreview === next.onOpenReferencePreview
  && prev.onApproveShellCommand === next.onApproveShellCommand
  && prev.onSubmitUserInput === next.onSubmitUserInput
)


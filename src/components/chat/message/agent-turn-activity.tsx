import { useMemo } from "react"
import { useTranslation } from "react-i18next"
import { Terminal } from "lucide-react"
import type { ChatAgentEvent, ChatAgentStep } from "@/lib/chat/chat-agent-types"
import type { DisplayMessage } from "@/stores/chat-store"
import { AgentActivity } from "./agent-activity"
import { AgentFileActivity } from "./agent-file-activity-block"

export function AgentTurnActivity({
  steps,
  changes,
  canApproveShellCommand,
  onApproveShellCommand,
}: {
  steps: ChatAgentStep[]
  changes: NonNullable<DisplayMessage["agentFileChanges"]>
  canApproveShellCommand?: boolean
  onApproveShellCommand?: (command: string) => void
}) {
  const { t } = useTranslation()
  return (
    <section className="rounded-md border border-border/50 bg-background/50" aria-label={t("chat.agentChanges.taskTitle")}>
      <div className="flex items-center justify-between border-b border-border/50 px-2.5 py-1.5">
        <span className="text-xs font-medium">{t("chat.agentChanges.taskTitle")}</span>
        {changes.length > 0 && (
          <span className="text-[10px] text-muted-foreground">
            {t("chat.agentChanges.fileCount", { count: new Set(changes.map((change) => change.path)).size })}
          </span>
        )}
      </div>
      <SavedAgentActivity
        steps={steps}
        canApproveShellCommand={canApproveShellCommand}
        onApproveShellCommand={onApproveShellCommand}
        embedded
      />
      {changes.length > 0 && <AgentFileActivity changes={changes} embedded />}
    </section>
  )
}

function SavedAgentActivity({
  steps,
  canApproveShellCommand,
  onApproveShellCommand,
  embedded = false,
}: {
  steps: ChatAgentStep[]
  canApproveShellCommand?: boolean
  onApproveShellCommand?: (command: string) => void
  embedded?: boolean
}) {
  const { t } = useTranslation()
  const events = useMemo<ChatAgentEvent[]>(() => steps
    .filter((step) => step.type !== "final")
    .map((step) => ({
      stage: step.type === "understanding"
        ? "understanding"
        : step.type === "routing"
          ? "routing"
          : step.type === "tool_call"
            ? "tool_call"
            : "tool_result",
      tool: step.tool,
      query: step.query,
      message: step.message,
      count: step.count,
      status: step.status,
      timestamp: step.timestamp,
    })), [steps])
  const shellCommand = useMemo(() => extractShellApprovalCommand(steps), [steps])
  if (events.length === 0 && !shellCommand) return null
  return (
    <div className={embedded ? "space-y-1 border-b border-border/40 px-2 py-1.5" : "space-y-1 rounded-md border border-border/50 bg-background/50 px-2 py-1"}>
      {events.length > 0 && <AgentActivity events={events} compact />}
      {shellCommand && canApproveShellCommand && (
        <button
          type="button"
          onClick={() => onApproveShellCommand?.(shellCommand)}
          className="flex w-full max-w-full items-start gap-1.5 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-left text-[11px] text-amber-700 transition-colors hover:bg-amber-500/20 dark:text-amber-300"
          title={shellCommand}
        >
          <Terminal className="h-3 w-3 shrink-0" />
          <span className="shrink-0">{t("chat.approveCommand")}</span>
          <code className="whitespace-pre-wrap break-all font-mono text-[10px] text-foreground dark:text-foreground">
            {shellCommand}
          </code>
        </button>
      )}
    </div>
  )
}

function extractShellApprovalCommand(steps: ChatAgentStep[]): string | null {
  for (const step of steps) {
    if (step.tool !== "shell_exec" || step.status !== "skipped") continue
    const message = step.message?.trim() ?? ""
    const command = message.startsWith("approval required:")
      ? message.slice("approval required:".length).trim()
      : ""
    if (command) return command
  }
  return null
}

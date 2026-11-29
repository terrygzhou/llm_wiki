import type { ChatAgentMode, ChatRetrievalMode } from "@/lib/chat/chat-agent-types"

export const AGENT_MODE_OPTIONS: ChatAgentMode[] = ["fast", "standard", "deep", "local_first"]
export const RETRIEVAL_MODE_OPTIONS: ChatRetrievalMode[] = ["standard", "smart", "faithful"]

export interface ChatSendOptions {
  useWebSearch: boolean
  useAnyTxtSearch: boolean
  agentMode: ChatAgentMode
  retrievalMode: ChatRetrievalMode
  skills: string[]
  contextFiles: string[]
  skillMode?: "auto" | "explicit"
  approvedShellCommands?: string[]
  shellCommand?: string
}

export interface ChatSkillOption {
  id: string
  name: string
  description?: string
  source: string
}

export interface SlashSkillTrigger {
  start: number
  end: number
  query: string
}

export interface SlashSkillTokenEdit {
  value: string
  cursor: number
}

export type SkillChipDeleteTarget = "first" | "last" | null

export function findSlashSkillTrigger(value: string, cursor: number): SlashSkillTrigger | null {
  if (cursor < 1) return null
  const before = value.slice(0, cursor)
  const match = before.match(/(^|\s)\/(\S*)$/)
  if (!match) return null
  const start = before.lastIndexOf(match[1]) + match[1].length
  const query = match[2]
  return { start, end: cursor, query }
}

export function findContextFileTrigger(value: string, cursor: number): SlashSkillTrigger | null {
  if (cursor < 1) return null
  const before = value.slice(0, cursor)
  const match = before.match(/(^|\s)@(\S*)$/)
  if (!match) return null
  const start = before.lastIndexOf(match[1]) + match[1].length
  const query = match[2]
  return { start, end: cursor, query }
}

export function filterSlashSkillOptions(
  skills: ChatSkillOption[],
  query: string,
  sourceLabel: (source: string) => string,
): ChatSkillOption[] {
  const normalized = query.toLowerCase()
  const filtered = skills.filter((skill) => {
    if (normalized.length > 0) {
      return skill.name.toLowerCase().includes(normalized)
        || skill.description?.toLowerCase().includes(normalized)
        || sourceLabel(skill.source).toLowerCase().includes(normalized)
    }
    return true
  })
  // Rank: name matches first, then source matches, then description matches.
  return filtered
}

export function removeSlashSkillToken(value: string, trigger: SlashSkillTrigger): SlashSkillTokenEdit {
  const before = value.slice(0, trigger.start)
  const after = value.slice(trigger.end)
  const needsSpacer = before.length > 0 && after.length > 0 && !/\s$/.test(before) && !/^\s/.test(after)
  return {
    value: `${before}${needsSpacer ? " " : ""}${after}`,
    cursor: before.length + (needsSpacer ? 1 : 0),
  }
}

export function skillChipDeleteTarget(
  key: string,
  value: string,
  selectionStart: number,
  selectionEnd: number,
  selectedSkillCount: number,
): SkillChipDeleteTarget {
  if (selectedSkillCount === 0 || selectionStart !== 0 || selectionEnd !== 0) return null
  if (key === "Backspace") return "last"
  if (key === "Delete" && value.length === 0) return "first"
  return null
}

/**
 * Un-exported helper: stable key for a slash trigger so dismissed state can
 * be per-token rather than per-render.
 */
export function slashSkillTokenKey(value: string, trigger: SlashSkillTrigger | null): string | null {
  if (!trigger) return null
  const token = value.slice(trigger.start, trigger.end)
  return `${trigger.start}:${token}`
}

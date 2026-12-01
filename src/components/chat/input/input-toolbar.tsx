import { BrainCircuit, ChevronDown, FileSearch, Globe2, ImagePlus, Send, Square, Sparkles } from "lucide-react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import type { ChatAgentMode, ChatRetrievalMode } from "@/lib/chat/chat-agent-types"
import { MAX_IMAGES_PER_MESSAGE } from "@/lib/chat/chat-image-utils"
import { AGENT_MODE_OPTIONS, RETRIEVAL_MODE_OPTIONS, type ChatSkillOption } from "./skill-input-helpers"

interface InputToolbarProps {
  isStreaming: boolean
  useWebSearch: boolean
  useAnyTxtSearch: boolean
  anyTxtAvailable: boolean
  agentMode: ChatAgentMode
  retrievalMode: ChatRetrievalMode
  availableSkills: ChatSkillOption[]
  selectedSkills: string[]
  showSkills: boolean
  imageInputAvailable: boolean
  imagesCount: number
  hasText: boolean
  fileInputRef: React.RefObject<HTMLInputElement | null>
  searchToggleClass: (active: boolean) => string
  agentModeLabel: (mode: ChatAgentMode) => string
  skillSourceLabel: (source: string) => string
  onUseWebSearchChange: (enabled: boolean) => void
  onUseAnyTxtSearchChange: (enabled: boolean) => void
  onAgentModeChange: (mode: ChatAgentMode) => void
  onRetrievalModeChange: (mode: ChatRetrievalMode) => void
  onToggleSkill: (id: string) => void
  onShowSkillsChange: (open: boolean) => void
  onSend: () => void
  onStop: () => void
}

/**
 * The bottom toolbar row: image attach, search toggles, skill picker,
 * mode selects, and the send/stop button.
 */
export function InputToolbar({
  isStreaming,
  useWebSearch,
  useAnyTxtSearch,
  anyTxtAvailable,
  agentMode,
  retrievalMode,
  availableSkills,
  selectedSkills,
  showSkills,
  imageInputAvailable,
  imagesCount,
  hasText,
  fileInputRef,
  searchToggleClass,
  agentModeLabel,
  skillSourceLabel,
  onUseWebSearchChange,
  onUseAnyTxtSearchChange,
  onAgentModeChange,
  onRetrievalModeChange,
  onToggleSkill,
  onShowSkillsChange,
  onSend,
  onStop,
}: InputToolbarProps) {
  const { t } = useTranslation()

  return (
    <div className="mt-1 flex items-center justify-between gap-3 border-t border-border/50 pt-2">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span
          className="inline-flex"
          title={!imageInputAvailable ? t("chat.imageInputUnavailable") : t("chat.attachImage")}
        >
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={isStreaming || !imageInputAvailable || imagesCount >= MAX_IMAGES_PER_MESSAGE}
            className={searchToggleClass(false)}
          >
            <ImagePlus className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">{t("chat.attachImage")}</span>
          </button>
        </span>
        <button
          type="button"
          aria-pressed={useWebSearch}
          onClick={() => onUseWebSearchChange(!useWebSearch)}
          disabled={isStreaming}
          className={searchToggleClass(useWebSearch)}
        >
          <Globe2 className="h-3.5 w-3.5" />
          {t("chat.useWebSearch")}
          <span
            className={`ml-0.5 h-1.5 w-1.5 rounded-full ${
              useWebSearch ? "bg-emerald-500" : "bg-muted-foreground/30"
            }`}
          />
        </button>
        <TooltipProvider delay={0}>
          <Tooltip>
            <TooltipTrigger
              render={
                <span className="inline-flex" />
              }
            >
              <button
                type="button"
                aria-pressed={useAnyTxtSearch}
                onClick={() => onUseAnyTxtSearchChange(!useAnyTxtSearch)}
                disabled={isStreaming || !anyTxtAvailable}
                className={searchToggleClass(useAnyTxtSearch)}
              >
                <FileSearch className="h-3.5 w-3.5" />
                {t("chat.useAnyTxtSearch")}
                <span
                  className={`ml-0.5 h-1.5 w-1.5 rounded-full ${
                    useAnyTxtSearch ? "bg-emerald-500" : "bg-muted-foreground/30"
                  }`}
                />
              </button>
            </TooltipTrigger>
            {!anyTxtAvailable && (
              <TooltipContent side="top" className="max-w-64 whitespace-normal leading-relaxed">
                {t("chat.enableAnyTxtInSettings")}
              </TooltipContent>
            )}
          </Tooltip>
        </TooltipProvider>
        <div className="relative">
          <button
            type="button"
            aria-expanded={showSkills}
            onClick={() => onShowSkillsChange(!showSkills)}
            disabled={isStreaming || availableSkills.length === 0}
            className={searchToggleClass(selectedSkills.length > 0)}
            title={availableSkills.length === 0 ? t("chat.noSkillsAvailable") : t("chat.skills")}
          >
            <Sparkles className="h-3.5 w-3.5" />
            {t("chat.skills")}
            {selectedSkills.length > 0 && (
              <span className="ml-0.5 rounded bg-emerald-500/15 px-1 text-[10px] font-semibold text-emerald-600 dark:text-emerald-400">
                {selectedSkills.length}
              </span>
            )}
          </button>
          {showSkills && availableSkills.length > 0 && (
            <div className="absolute bottom-full left-0 z-20 mb-2 w-72 rounded-md border border-border bg-popover p-2 text-popover-foreground shadow-lg">
              <div className="mb-1 px-1 text-xs font-medium text-muted-foreground">
                {t("chat.enabledSkills")}
                {selectedSkills.length === 0 && (
                  <span className="ml-1 font-normal text-muted-foreground">
                    {t("chat.skillsAutoMode", { defaultValue: "Auto" })}
                  </span>
                )}
              </div>
              <div className="max-h-56 overflow-y-auto">
                {availableSkills.map((skill) => {
                  const active = selectedSkills.includes(skill.id)
                  return (
                    <button
                      key={`${skill.source}:${skill.id}`}
                      type="button"
                      onClick={() => onToggleSkill(skill.id)}
                      className={`mb-1 flex w-full items-start gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors ${
                        active ? "bg-accent text-foreground" : "hover:bg-accent/60"
                      }`}
                    >
                      <span
                        className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${
                          active ? "bg-emerald-500" : "bg-muted-foreground/30"
                        }`}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">{skill.name}</span>
                        <span className="block truncate text-muted-foreground">
                          {skill.description || skillSourceLabel(skill.source)}
                        </span>
                      </span>
                      <span className="shrink-0 text-[10px] uppercase text-muted-foreground">
                        {skillSourceLabel(skill.source)}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>
          )}
        </div>
        <label
          className="relative inline-flex h-7 items-center rounded-md border border-border/70 bg-muted/30 text-xs font-medium text-foreground transition-colors hover:bg-accent/60 focus-within:border-ring/60 focus-within:ring-1 focus-within:ring-ring/30"
          title={t("chat.retrievalModeHint")}
        >
          <BrainCircuit className="ml-2 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <select
            value={retrievalMode}
            onChange={(event) => onRetrievalModeChange(event.target.value as ChatRetrievalMode)}
            disabled={isStreaming}
            aria-label={t("chat.retrievalMode")}
            className="h-full max-w-36 appearance-none bg-transparent py-0 pl-1.5 pr-7 text-xs font-medium text-foreground outline-none [color-scheme:light] disabled:pointer-events-none disabled:opacity-50 dark:[color-scheme:dark]"
          >
            {RETRIEVAL_MODE_OPTIONS.map((retrieval) => (
              <option key={retrieval} value={retrieval} className="bg-popover text-popover-foreground">
                {t(`chat.retrievalModes.${retrieval}`)}
              </option>
            ))}
          </select>
          <ChevronDown className="pointer-events-none absolute right-1.5 h-3.5 w-3.5 text-muted-foreground" />
        </label>
        <label
          className="relative inline-flex h-7 items-center rounded-md border border-border/70 bg-muted/30 text-xs font-medium text-foreground transition-colors hover:bg-accent/60 focus-within:border-ring/60 focus-within:ring-1 focus-within:ring-ring/30"
          title={t("chat.agentMode")}
        >
          <select
            value={agentMode}
            onChange={(event) => onAgentModeChange(event.target.value as ChatAgentMode)}
            disabled={isStreaming}
            aria-label={t("chat.agentMode")}
            className="h-full max-w-28 appearance-none bg-transparent py-0 pl-2 pr-7 text-xs font-medium text-foreground outline-none [color-scheme:light] disabled:pointer-events-none disabled:opacity-50 dark:[color-scheme:dark]"
          >
            {AGENT_MODE_OPTIONS.map((mode) => (
              <option key={mode} value={mode} className="bg-popover text-popover-foreground">
                {agentModeLabel(mode)}
              </option>
            ))}
          </select>
          <ChevronDown className="pointer-events-none absolute right-1.5 h-3.5 w-3.5 text-muted-foreground" />
        </label>
      </div>
      {isStreaming ? (
        <Button
          variant="destructive"
          size="sm"
          onClick={onStop}
          className="h-8 shrink-0 gap-1.5 rounded-md px-3"
          title={t("chat.stopGeneration")}
        >
          <Square className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">{t("chat.stopGeneration")}</span>
        </Button>
      ) : (
        <Button
          size="sm"
          onClick={onSend}
          disabled={!hasText && imagesCount === 0}
          className="h-8 shrink-0 gap-1.5 rounded-md px-3"
          title={t("chat.sendMessage")}
        >
          <Send className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">{t("chat.sendMessage")}</span>
        </Button>
      )}
    </div>
  )
}

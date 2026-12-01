import { FileText, Sparkles } from "lucide-react"
import { useTranslation } from "react-i18next"
import type { ChatSkillOption } from "./skill-input-helpers"

/**
 * The slash-skill and context-file dropdowns that float above the
 * composer when a trigger is active.
 */

export function SlashSkillDropdown({
  options,
  selectedSkills,
  activeIndex,
  onSelect,
  sourceLabel,
}: {
  options: ChatSkillOption[]
  selectedSkills: string[]
  activeIndex: number
  onSelect: (skill: ChatSkillOption) => void
  sourceLabel: (source: string) => string
}) {
  const { t } = useTranslation()
  return (
    <div className="absolute bottom-[4.75rem] left-4 right-4 z-30 max-w-xl rounded-md border border-border bg-popover p-1.5 text-popover-foreground shadow-lg">
      <div className="px-2 pb-1 text-[11px] font-medium text-muted-foreground">
        {t("chat.slashSkillHint")}
      </div>
      <div className="max-h-64 overflow-y-auto">
        {options.map((skill, index) => {
          const active = index === activeIndex
          const selected = selectedSkills.includes(skill.id)
          return (
            <button
              key={`${skill.source}:${skill.id}`}
              type="button"
              onMouseDown={(event) => {
                event.preventDefault()
                onSelect(skill)
              }}
              className={`flex w-full items-start gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors ${
                active ? "bg-accent text-foreground" : "hover:bg-accent/60"
              }`}
            >
              <Sparkles className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${selected ? "text-emerald-500" : "text-muted-foreground"}`} />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{skill.name}</span>
                <span className="block truncate text-muted-foreground">
                  {skill.description || sourceLabel(skill.source)}
                </span>
              </span>
              <span className="shrink-0 text-[10px] uppercase text-muted-foreground">
                {sourceLabel(skill.source)}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function ContextFileDropdown({
  options,
  activeIndex,
  onSelect,
}: {
  options: string[]
  activeIndex: number
  onSelect: (path: string) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="absolute bottom-[4.75rem] left-4 right-4 z-30 max-w-xl rounded-md border border-border bg-popover p-1.5 text-popover-foreground shadow-lg">
      <div className="px-2 pb-1 text-[11px] font-medium text-muted-foreground">
        {t("chat.contextFileHint")}
      </div>
      <div className="max-h-64 overflow-y-auto">
        {options.map((path, index) => (
          <button
            key={path}
            type="button"
            onMouseDown={(event) => {
              event.preventDefault()
              onSelect(path)
            }}
            className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs ${index === activeIndex ? "bg-accent" : "hover:bg-accent/60"}`}
          >
            <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate">{path}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

import { useEffect, useState } from "react"
import {
  MessageSquare, FileText, FolderOpen, Search, Network, ClipboardCheck,
  ClipboardList, Sparkles, Settings, MoreHorizontal, Sun, Moon, Monitor,
  ArrowLeftRight, X,
} from "lucide-react"
import { useWikiFilesStore } from "@/stores/wiki-files-store"
import { useChatStore } from "@/stores/chat-store"
import { useTranslation } from "react-i18next"
import { applyTheme, loadAndApplyTheme, type AppTheme } from "@/lib/utils/theme"
import { saveTheme } from "@/lib/utils/project-store"

import { isMoreView as isMoreViewName, type MobileNavView } from "./mobile-chrome-nav"

type NavView = MobileNavView

const PRIMARY_TABS: { view: NavView; icon: typeof MessageSquare; labelKey: string }[] = [
  { view: "chat", icon: MessageSquare, labelKey: "nav.chat" },
  { view: "wiki", icon: FileText, labelKey: "nav.wiki" },
  { view: "sources", icon: FolderOpen, labelKey: "nav.sources" },
]

const MORE_VIEWS: { view: NavView; icon: typeof Search; labelKey: string }[] = [
  { view: "search", icon: Search, labelKey: "nav.search" },
  { view: "graph", icon: Network, labelKey: "nav.graph" },
  { view: "lint", icon: ClipboardCheck, labelKey: "nav.lint" },
  { view: "review", icon: ClipboardList, labelKey: "nav.review" },
  { view: "skills", icon: Sparkles, labelKey: "nav.skills" },
  { view: "settings", icon: Settings, labelKey: "nav.settings" },
]

function isMoreView(view: NavView): boolean {
  return isMoreViewName(view)
}

/** Bottom sheet for the secondary views (Search, Graph, Lint, Review, Skills, Settings). */
function MoreSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation()
  const activeView = useWikiFilesStore((s) => s.activeView)
  const setActiveView = useWikiFilesStore((s) => s.setActiveView)

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose() }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [open, onClose])

  if (!open) return null

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("nav.more", "More")}
        className="w-full max-w-md rounded-t-2xl border-t bg-background p-4 pb-[calc(1rem+env(safe-area-inset-bottom))] shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center justify-between">
          <span className="text-sm font-semibold">{t("nav.more", "More")}</span>
          <button type="button" onClick={onClose} aria-label={t("common.close", "Close")} className="flex h-9 w-9 items-center justify-center rounded-md text-muted-foreground hover:bg-accent">
            <X className="h-5 w-5" />
          </button>
        </div>
        <div className="grid grid-cols-2 gap-2">
          {MORE_VIEWS.map(({ view, icon: Icon, labelKey }) => (
            <button
              key={view}
              type="button"
              onClick={() => { setActiveView(view); onClose() }}
              className={`flex items-center gap-3 rounded-lg border px-3 py-3 text-left text-sm font-medium transition-colors ${
                activeView === view ? "bg-accent text-accent-foreground" : "hover:bg-accent/60"
              }`}
            >
              <Icon className="h-5 w-5 shrink-0" />
              {t(labelKey)}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

function ThemeToggle() {
  const [theme, setTheme] = useState<AppTheme>("system")

  useEffect(() => {
    loadAndApplyTheme().then((t) => setTheme(t)).catch(() => {})
  }, [])

  async function cycle() {
    const next: AppTheme = theme === "light" ? "dark" : theme === "dark" ? "system" : "light"
    setTheme(next)
    applyTheme(next)
    try { await saveTheme(next) } catch { /* web: theme persists via localStorage fallback */ }
  }

  const Icon = theme === "light" ? Sun : theme === "dark" ? Moon : Monitor
  return (
    <button
      type="button"
      onClick={cycle}
      aria-label="Toggle theme"
      className="flex h-10 w-10 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
    >
      <Icon className="h-5 w-5" />
    </button>
  )
}

export function MobileTopBar({ onSwitchProject }: { onSwitchProject: () => void }) {
  const project = useWikiFilesStore((s) => s.project)
  const isStreaming = useChatStore((s) => s.isStreaming)
  const { t } = useTranslation()

  return (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b bg-background px-2 pt-[env(safe-area-inset-top)] md:hidden">
      <button
        type="button"
        onClick={onSwitchProject}
        className="flex h-10 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left transition-colors hover:bg-accent"
        aria-label={t("nav.switchProject")}
      >
        <ArrowLeftRight className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="truncate text-sm font-semibold">{project?.name ?? t("welcome.openProject", "Open project")}</span>
      </button>
      <span
        role="status"
        aria-live="polite"
        title={isStreaming ? "Agent thinking" : "Agent idle"}
        className={`flex h-6 w-6 items-center justify-center rounded-full ${isStreaming ? "bg-primary/10" : "bg-muted"}`}
      >
        <span className={`h-2.5 w-2.5 rounded-full ${isStreaming ? "bg-primary animate-pulse" : "bg-muted-foreground"}`} />
      </span>
      <ThemeToggle />
    </header>
  )
}

export function MobileTabBar() {
  const { t } = useTranslation()
  const activeView = useWikiFilesStore((s) => s.activeView)
  const setActiveView = useWikiFilesStore((s) => s.setActiveView)
  const [moreOpen, setMoreOpen] = useState(false)
  const moreActive = isMoreView(activeView as NavView)

  return (
    <>
      <nav
        role="tablist"
        aria-label="Primary"
        className="flex shrink-0 border-t bg-background pb-[env(safe-area-inset-bottom)] md:hidden"
      >
        {PRIMARY_TABS.map(({ view, icon: Icon, labelKey }) => {
          const active = activeView === view
          return (
            <button
              key={view}
              role="tab"
              aria-selected={active}
              type="button"
              onClick={() => setActiveView(view)}
              className={`flex min-h-[56px] flex-1 flex-col items-center justify-center gap-0.5 px-1 text-[11px] font-medium transition-colors ${
                active ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/50"
              }`}
            >
              <Icon className="h-5 w-5" />
              <span>{t(labelKey)}</span>
            </button>
          )
        })}
        <button
          role="tab"
          aria-selected={moreActive}
          aria-expanded={moreOpen}
          type="button"
          onClick={() => setMoreOpen((v) => !v)}
          className={`flex min-h-[56px] flex-1 flex-col items-center justify-center gap-0.5 px-1 text-[11px] font-medium transition-colors ${
            moreActive ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/50"
          }`}
        >
          <MoreHorizontal className="h-5 w-5" />
          <span>{t("nav.more", "More")}</span>
        </button>
      </nav>
      <MoreSheet open={moreOpen} onClose={() => setMoreOpen(false)} />
    </>
  )
}


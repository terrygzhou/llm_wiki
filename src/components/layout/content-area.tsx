import { useEffect, useState } from "react"

import { useWikiFilesStore } from "@/stores/wiki-files-store"

import { SkillsSection } from "@/components/settings/sections/skills-section"
import { SourcesView } from "@/components/sources/sources-view"
import { ReviewView } from "@/components/review/review-view"
import { LintView } from "@/components/lint/lint-view"
import { SearchView } from "@/components/search/search-view"
import { lazyViewNode, type LazyViewRegistry } from "./lazy-views"
import { PreviewPanel } from "./preview-panel"

/**
 * Heavy views (chat panel with its markdown/mermaid renderers, settings with
 * all its sections, and the sigma/cytoscape graph view) are lazy-loaded by
 * `src/App.tsx` and injected via the `lazyViews` prop. Each is rendered
 * through `lazyViewNode` so it gets a named `<Suspense>` fallback plus a
 * per-chunk error boundary with a retry action.
 */
export function ContentArea({
  lazyViews,
}: {
  lazyViews: LazyViewRegistry
}) {
  const activeView = useWikiFilesStore((s) => s.activeView)

  // Keep SourcesView mounted after its first visit. Opening a source uses the
  // full-width wiki preview, and unmounting the source tree here would discard
  // its scroll position, expanded folders, and incremental row limit. Hiding
  // the mounted view makes closing the preview a true return operation.
  const [hasMountedSources, setHasMountedSources] = useState(activeView === "sources")

  useEffect(() => {
    if (activeView === "sources") setHasMountedSources(true)
  }, [activeView])

  // Include the current view directly so the first navigation to Sources does
  // not wait for the effect above and briefly render an empty content area.
  if (hasMountedSources || activeView === "sources") {
    return (
      <>
        <div className={activeView === "sources" ? "h-full" : "hidden"}>
          <SourcesView />
        </div>
        {activeView !== "sources" && (
          <ActiveContent activeView={activeView} lazyViews={lazyViews} />
        )}
      </>
    )
  }

  return <ActiveContent activeView={activeView} lazyViews={lazyViews} />
}

function ActiveContent({
  activeView,
  lazyViews,
}: {
  activeView: ReturnType<typeof useWikiFilesStore.getState>["activeView"]
  lazyViews: LazyViewRegistry
}) {
  switch (activeView) {
    case "chat":
      return lazyViewNode(lazyViews.chat, "Chat")
    case "wiki":
      return <PreviewPanel />
    case "settings":
      return lazyViewNode(lazyViews.settings, "Settings")
    case "skills":
      return <SkillsView />
    case "sources":
      return null
    case "review":
      return <ReviewView />
    case "lint":
      return <LintView />
    case "search":
      return <SearchView />
    case "graph":
      return lazyViewNode(lazyViews.graph, "Graph")
    default:
      return <PreviewPanel />
  }
}

function SkillsView() {
  return (
    <div className="h-full overflow-y-auto px-8 py-6">
      <div className="mx-auto max-w-3xl">
        <SkillsSection />
      </div>
    </div>
  )
}

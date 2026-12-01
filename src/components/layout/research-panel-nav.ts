import type { WikiActiveView } from "@/stores/wiki-files-store"

export function isStandaloneView(view: WikiActiveView): boolean {
  return view === "chat" || view === "skills" || view === "settings"
}

export function isResearchPanelVisible(
  activeView: WikiActiveView,
  researchPanelOpen: boolean,
): boolean {
  return researchPanelOpen && !isStandaloneView(activeView)
}

export function nextResearchPanelNavState(
  activeView: WikiActiveView,
  researchPanelOpen: boolean,
): { activeView: WikiActiveView; researchPanelOpen: boolean } {
  if (isStandaloneView(activeView)) {
    return { activeView: "wiki", researchPanelOpen: true }
  }
  return { activeView, researchPanelOpen: !researchPanelOpen }
}

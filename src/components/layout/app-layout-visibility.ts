import type { WikiActiveView } from "@/stores/wiki-files-store"
import { isStandaloneView } from "./research-panel-nav"

export function getAppLayoutVisibility(
  activeView: WikiActiveView,
  researchPanelOpen: boolean,
): { showLeftPanel: boolean; hasRightPanel: boolean } {
  const isStandalone = isStandaloneView(activeView)
  return {
    showLeftPanel: !isStandalone,
    hasRightPanel: !isStandalone && researchPanelOpen,
  }
}

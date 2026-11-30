/**
 * Mobile chrome navigation model (EYWA-53 §3.4).
 *
 * The bottom tab bar carries 4 destinations: Chat, Wiki, Sources, and a
 * "More" sheet holding the lower-frequency views (Search, Graph, Lint,
 * Review, Skills, Settings). Extracting the classification here keeps the
 * rule unit-testable without a DOM.
 */

export type MobileNavView =
  | "chat" | "wiki" | "sources" | "search" | "graph" | "lint" | "review" | "skills" | "settings"

export const PRIMARY_TABS: readonly MobileNavView[] = ["chat", "wiki", "sources"]

export const MORE_VIEWS: readonly MobileNavView[] = [
  "search", "graph", "lint", "review", "skills", "settings",
]

export function isMoreView(view: string): boolean {
  return (MORE_VIEWS as readonly string[]).includes(view)
}

export function isPrimaryTab(view: string): boolean {
  return (PRIMARY_TABS as readonly string[]).includes(view)
}

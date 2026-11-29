import { create } from "zustand"

/**
 * Domain store: user selection state that is not tied to the file tree or
 * the ingest pipeline — pinned files and scroll positions.
 *
 * Owns exactly one domain — selection. See `docs/stores.md` for the public
 * API and the no-cross-store-reach rule.
 */
export interface WikiSelectionState {
  /**
   * Wiki file paths the user has pinned to the file tree so they stay
   * visible regardless of which node is expanded. Order is stable; a
   * pinned path that no longer exists in the tree is ignored on render.
   */
  pinnedFiles: string[]
  /**
   * Last scroll offset (in pixels) of the active wiki pane. Restored on
   * re-selecting a previously viewed file; `null` until first scrolled.
   * Transient UI state — never persisted.
   */
  scrollPosition: number | null

  togglePinnedFile: (path: string) => void
  setPinnedFiles: (paths: string[]) => void
  setScrollPosition: (position: number | null) => void
}

export const useWikiSelectionStore = create<WikiSelectionState>((set) => ({
  pinnedFiles: [],
  scrollPosition: null,

  togglePinnedFile: (path) =>
    set((state) => ({
      pinnedFiles: state.pinnedFiles.includes(path)
        ? state.pinnedFiles.filter((p) => p !== path)
        : [...state.pinnedFiles, path],
    })),
  setPinnedFiles: (pinnedFiles) => set({ pinnedFiles }),
  setScrollPosition: (scrollPosition) => set({ scrollPosition }),
}))

import { create } from "zustand"

/**
 * Progress of an import batch in the activity panel: `completed` counts
 * finished tasks, `total` is the batch size (0 while nothing is queued).
 */
export interface ImportProgress {
  completed: number
  total: number
}

/**
 * Domain store: in-flight ingest / import runtime state — which ingest
 * tasks are running right now, the most recent import error, and overall
 * import progress. Populated by the ingest pipeline; surfaced to the
 * activity panel and maintenance view.
 *
 * Owns exactly one domain — ingest status. See `docs/stores.md` for the
 * public API and the no-cross-store-reach rule.
 */
export interface WikiIngestStatusState {
  /** Task ids of ingest runs currently executing. */
  inFlightIngest: string[]
  /** Last import/ingest error message, or `null` when the last run succeeded. */
  lastImportError: string | null
  /** Overall import progress; `{ 0, 0 }` when no import is in flight. */
  importProgress: ImportProgress

  setInFlightIngest: (taskIds: string[]) => void
  setLastImportError: (error: string | null) => void
  setImportProgress: (progress: ImportProgress) => void
  /** Clears all three fields — used when switching projects or finishing an import. */
  resetIngestStatus: () => void
}

export const useWikiIngestStatusStore = create<WikiIngestStatusState>((set) => ({
  inFlightIngest: [],
  lastImportError: null,
  importProgress: { completed: 0, total: 0 },

  setInFlightIngest: (inFlightIngest) => set({ inFlightIngest }),
  setLastImportError: (lastImportError) => set({ lastImportError }),
  setImportProgress: (importProgress) => set({ importProgress }),
  resetIngestStatus: () =>
    set({ inFlightIngest: [], lastImportError: null, importProgress: { completed: 0, total: 0 } }),
}))

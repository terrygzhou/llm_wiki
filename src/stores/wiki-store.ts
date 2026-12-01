/**
 * DEPRECATED re-export shim — kept for one release.
 *
 * The monolithic `useWikiStore` was split in M4 of
 * `openspec/changes/refactor-web-app` into four domain stores:
 *
 *   - `./wiki-files-store`         — file tree, selected file, preview, view navigation
 *   - `./wiki-selection-store`     — pinned files, scroll position
 *   - `./wiki-ingest-status-store` — in-flight ingest, last import error, import progress
 *   - `./wiki-config-store`        — all persisted application configuration
 *
 * Every call site inside `src/` now imports from the domain stores
 * directly.  This file remains so that out-of-tree consumers
 * (plugins, external test harnesses) that still reference
 * `@/stores/wiki-store` keep compiling.  Remove in the next major
 * release.
 *
 * See `docs/stores.md` for the public API of each store and the
 * "no cross-store reach" rule.
 */

// ── type re-exports ──────────────────────────────────────────────────────

export type {
  CustomApiMode,
  AzureModelFamily,
  ReasoningMode,
  ReasoningConfig,
  LlmConfig,
  SearchProvider,
  DeepResearchSource,
  SerpApiEngine,
  SearXngCategory,
  SearchProviderOverride,
  SearchProviderConfigs,
  AnyTxtConfig,
  SearchApiConfig,
  EmbeddingConfig,
  MultimodalConfig,
  ProxyConfig,
  ScheduledImportConfig,
  CloseBehavior,
  GraphColorMode,
  GraphUiState,
  GeneralConfig,
  MineruModelVersion,
  MineruLocalBackend,
  MineruParseMethod,
  MineruEffort,
  MineruConfig,
  ProviderOverride,
  ProviderConfigs,
  CustomLlmPreset,
  TaskModelRoutingConfig,
  ProjectLlmOverride,
  SourceWatchConfig,
  ApiConfig,
  OutputLanguage,
} from "./wiki-config-store"

export { createDefaultGraphUiState } from "./wiki-config-store"

export type {
  WikiFilesState,
  ExternalPreview,
  WikiActiveView,
} from "./wiki-files-store"

export type {
  WikiSelectionState,
} from "./wiki-selection-store"

export type {
  WikiIngestStatusState,
  ImportProgress,
} from "./wiki-ingest-status-store"

export type { WikiConfigState } from "./wiki-config-store"

/**
 * Legacy combined state interface — mirrors the old `WikiState` so
 * `import type { WikiState }` still resolves.
 */
export type WikiState = import("./wiki-files-store").WikiFilesState &
  import("./wiki-selection-store").WikiSelectionState &
  import("./wiki-ingest-status-store").WikiIngestStatusState &
  import("./wiki-config-store").WikiConfigState

// ── store re-exports ─────────────────────────────────────────────────────

export { useWikiFilesStore } from "./wiki-files-store"
export { useWikiSelectionStore } from "./wiki-selection-store"
export { useWikiIngestStatusStore } from "./wiki-ingest-status-store"
export { useWikiConfigStore } from "./wiki-config-store"

// ── legacy hook (deprecated) ─────────────────────────────────────────────

import { useWikiFilesStore } from "./wiki-files-store"
import { useWikiSelectionStore } from "./wiki-selection-store"
import { useWikiIngestStatusStore } from "./wiki-ingest-status-store"
import { useWikiConfigStore } from "./wiki-config-store"

/**
 * @deprecated Use `useWikiFilesStore`, `useWikiSelectionStore`,
 *             `useWikiIngestStatusStore`, and `useWikiConfigStore`
 *             directly.  This legacy hook merges the four domain
 *             stores into a single object so that out-of-tree
 *             consumers compiled against the pre-M4 API keep working.
 *             Remove in the next major release.
 */
export function useWikiStore() {
  const files = useWikiFilesStore()
  const selection = useWikiSelectionStore()
  const ingest = useWikiIngestStatusStore()
  const config = useWikiConfigStore()
  return { ...files, ...selection, ...ingest, ...config }
}

# Zustand Domain Stores

M4 of `openspec/changes/refactor-web-app` split the monolithic
`useWikiStore` (701 lines, 30+ state fields, 123 import sites) into
four single-domain stores.  Each store owns exactly one domain and
exposes a minimal, explicit public API.

## The No-Cross-Store-Reach Rule

> A component or hook must only import the store that owns the state
> it reads or writes.  If two features need the same value, they share
> the store that *owns* that value — they do not import each other's
> stores.

- **File-tree / preview / navigation state** → `useWikiFilesStore`
- **Selection (pinned files, scroll position)** → `useWikiSelectionStore`
- **Ingest / import runtime status** → `useWikiIngestStatusStore`
- **All persisted configuration** → `useWikiConfigStore`

Violating this rule (e.g. reading `llmConfig` from the files store,
or writing `pinnedFiles` from a config component) is a code-review
blocker.

---

## `wiki-files-store.ts`

`useWikiFilesStore` — file tree, selected file, preview surface, and
view navigation.

### State

| Field                | Type                                          | Notes                                            |
|----------------------|-----------------------------------------------|--------------------------------------------------|
| `project`            | `WikiProject \| null`                          | Current project                                  |
| `fileTree`          | `FileNode[]`                                   | Root nodes of the project file tree              |
| `projectPathIndex`  | `ProjectPathIndex`                             | Derived index; kept in sync by `setFileTree`     |
| `selectedFile`      | `string \| null`                               | Path of the file open in the editor              |
| `fileContent`       | `string`                                       | Raw text of `selectedFile`                       |
| `previewContentPath`| `string \| null`                               | Path shown in the full-width preview             |
| `externalPreview`   | `ExternalPreview \| null`                      | Non-project resource preview (e.g. AnyTXT hit)   |
| `previewReturnView` | `Exclude<WikiActiveView, "wiki"> \| null`      | Where to return after closing a preview          |
| `pendingScrollImageSrc` | `string \| null`                           | One-shot scroll target for markdown preview      |
| `activeView`        | `WikiActiveView`                               | `"chat" \| "wiki" \| "sources" \| …`             |
| `dataVersion`       | `number`                                       | Monotonic counter bumped on on-disk data change  |

### Actions

| Action                          | Effect                                          |
|---------------------------------|-------------------------------------------------|
| `setProject(project)`           | Set / clear the active project                   |
| `setFileTree(tree, opts?)`     | Replace the tree; syncs path index unless `opts.syncPathIndex === false` |
| `setProjectPathIndexFromTree(tree)` | Rebuild only the index without touching the display tree |
| `setSelectedFile(path)`        | Select a file; clears preview + external preview |
| `setFileContent(content)`      | Update the editor buffer                         |
| `openPathInPreview(path)`      | Navigate to a path in the wiki view              |
| `openFileInPreview(path, content)` | Open a loaded file in the full-width preview |
| `closePreview()`               | Return to `previewReturnView ?? "wiki"`          |
| `setExternalPreview(preview)`  | Show / hide a non-project resource               |
| `setPendingScrollImageSrc(src)`| One-shot image scroll target                     |
| `setActiveView(view)`          | Switch the active panel                          |
| `bumpDataVersion()`            | Increment the data-change counter                |

---

## `wiki-selection-store.ts`

`useWikiSelectionStore` — user selection state that is not tied to the
file tree or the ingest pipeline.

### State

| Field            | Type           | Notes                                          |
|------------------|----------------|------------------------------------------------|
| `pinnedFiles`   | `string[]`     | Wiki paths pinned in the file tree             |
| `scrollPosition`| `number \| null` | Last scroll offset; transient, never persisted |

### Actions

| Action                  | Effect                                    |
|-------------------------|-------------------------------------------|
| `togglePinnedFile(path)`| Add / remove a path from `pinnedFiles`    |
| `setPinnedFiles(paths)` | Replace the full pinned list               |
| `setScrollPosition(pos)`| Record or clear the scroll offset          |

---

## `wiki-ingest-status-store.ts`

`useWikiIngestStatusStore` — in-flight ingest / import runtime state.
Populated by the ingest pipeline; read by the activity panel and the
maintenance view.

### State

| Field            | Type              | Notes                                      |
|------------------|-------------------|--------------------------------------------|
| `inFlightIngest` | `string[]`        | Task ids currently executing                |
| `lastImportError`| `string \| null`  | Most recent import error; `null` = clean   |
| `importProgress` | `ImportProgress`  | `{ completed, total }`; `{0,0}` when idle  |

### Actions

| Action                     | Effect                                        |
|----------------------------|-----------------------------------------------|
| `setInFlightIngest(ids)`  | Replace the in-flight list                     |
| `setLastImportError(msg)` | Set or clear the last error                    |
| `setImportProgress(p)`    | Update overall import progress                 |
| `resetIngestStatus()`     | Clear all three fields (project switch / done) |

---

## `wiki-config-store.ts`

`useWikiConfigStore` — all persisted application configuration.  This
is the largest store by surface area; it groups the settings that
were previously spread across the monolithic store.

### State (grouped)

| Group                    | Key fields                                                          |
|-------------------------|---------------------------------------------------------------------|
| LLM                     | `llmConfig`, `globalLlmConfig`, `providerConfigs`, `customLlmPresets`, `activePresetId` |
| Task routing            | `taskModelRouting`, `projectLlmOverride`                             |
| Search                  | `searchApiConfig`                                                   |
| Embedding               | `embeddingConfig`                                                   |
| Multimodal / captioning | `multimodalConfig`                                                  |
| Output language         | `outputLanguage`                                                    |
| Proxy                   | `proxyConfig`                                                       |
| Scheduled import        | `scheduledImportConfig`                                             |
| Source watch            | `sourceWatchConfig`, `sourceWatchAllProjects`                        |
| MinerU                  | `mineruConfig`                                                      |
| API server              | `apiConfig`                                                         |
| General                 | `generalConfig`                                                     |
| Graph UI                | `graphUiState`                                                      |

### Actions

Each state group has a corresponding `set*` action
(`setLlmConfig`, `setSearchApiConfig`, `setEmbeddingConfig`,
`setMultimodalConfig`, `setOutputLanguage`, `setProxyConfig`,
`setScheduledImportConfig`, `setSourceWatchConfig`,
`setSourceWatchAllProjects`, `setMineruConfig`, `setApiConfig`,
`setGeneralConfig`, `setGraphUiState`, `resetGraphUiState`, …).

---

## Re-export shim

`src/stores/wiki-store.ts` remains as a thin re-export shim for one
release.  It re-exports all types and the four domain hooks, plus a
`useWikiStore()` that merges the four stores into a single object for
out-of-tree consumers compiled against the pre-M4 API.  The shim is
marked `@deprecated` and will be removed in the next major release.

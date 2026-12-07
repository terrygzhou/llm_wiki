/**
 * Platform registry (EYWA-51 — P0).
 *
 * One singleton, detected once per runtime (per session), exposed via a
 * lazily-bound `platform` proxy. Consumers never import from
 * `@tauri-apps/...` directly once P1 wires the app through the interface.
 *
 * Detection rule (ADR-001 — Tauri retained as the default form factor):
 *  - `window` present + Tauri internals (`__TAURI_INTERNALS__` /
 *    `__TAURI__`) → `TauriPlatform` (desktop, unchanged).
 *  - `window` present without Tauri internals → `WebPlatform` (P1).
 *  - `window` absent (Node tooling, vitest, build-time) → `TauriPlatform`
 *    (parity with the current app; keeps the suite runnable under either).
 *
 * Note: the P0 web implementation delivers `appState` (localStorage-backed)
 * and fetch-style capabilities immediately; capabilities whose web design
 * lands with P1 (service-backed streams, CLI spawn, media preview) throw a
 * `WebCapabilityPendingError` from their member — they are not "stubs that
 * silently pass". See `web.ts` for the P0 picks and open questions.
 */

import { TauriPlatform } from "./tauri"
import { WebPlatform } from "./web"
import type { Platform } from "./types"

export { TauriPlatform } from "./tauri"
export { WebPlatform } from "./web"
export type { WebPlatformOptions, WebStorageLike } from "./web"
export { DEFAULT_BASE_URL, resolveDefaultBaseUrl } from "./web"
export {
  WebCapabilityPendingError,
  desktopOnly,
  isTauriPlatform,
} from "./types"
export type {
  Platform,
  DesktopPlatform,
  WebPlatformInterface,
  NativeWindowTheme,
  AppStateCapability,
  AppStateStore,
  AssetCapability,
  EventCapability,
  HttpCapability,
  UiCapability,
  TauriOnlyCapability,
  FsCapability,
  ProjectsCapability,
  MaintenanceCapability,
  SearchCapability,
  VectorCapability,
  FileSyncCapability,
  FileHistoryCapability,
  ExternalSearchCapability,
  MediaCapability,
  AgentCapability,
  CliAgentsCapability,
  StatusCapability,
  FileBase64,
  ListDirectoryOptions,
  FileHistoryEntry,
  FileHistoryStats,
  FileHistorySettings,
  PageLinkEntry,
  PageLinksResponse,
  TextSelectionEditInput,
  FileChangeKind,
  FileChangeStatus,
  FileChangeTask,
  FileChangeQueue,
  FileChangeRescanResult,
  FileSyncPayload,
  RawProjectInfo,
  VectorChunkUpsertRow,
  VectorChunkSearchRow,
  SavedImage,
  AgentSkill,
  AgentHistoryMessage,
  AgentTurnBody,
  AgentTurnRequest,
  BackendAgentReference,
  BackendAgentToolEvent,
  AgentStreamEventPayload,
  AgentChatResponse,
  AgentCancelTurnInput,
  CliDetectResult,
  CliSpawnPayload,
  CliStreamDonePayload,
  BackendSearchResponse,
  SearchProjectRequest,
} from "./types"

/** Resolve the platform for this runtime. */
export function detectPlatform(): Platform {
  const w = (globalThis as unknown as { window?: Record<string, unknown> }).window
  if (w) {
    const inTauri = "__TAURI_INTERNALS__" in w || "__TAURI__" in w
    if (inTauri) return new TauriPlatform()
    return new WebPlatform()
  }
  return new TauriPlatform()
}

let explicit: Platform | null = null
let cached: Platform | null = null

/** Current platform — the explicit binding (tests) or the detected one. */
export function getPlatform(): Platform {
  return explicit ?? (cached ??= detectPlatform())
}

/** Override the ambient platform (used by tests; reset with `null`). */
export function setPlatform(p: Platform | null): void {
  explicit = p
  cached = p
}

/**
 * Convenience live binding. Accessors resolve through `getPlatform()`, so
 * `setPlatform()` in tests affects every consumer of this object.
 */
export const platform: Platform = new Proxy({} as Platform, {
  get(_target, prop: string | symbol) {
    const impl = getPlatform() as unknown as Record<string | symbol, unknown>
    const value = impl[prop]
    return typeof value === "function" ? (value as Function).bind(impl) : value
  },
  has(_target, prop: string | symbol) {
    const impl = getPlatform() as unknown as Record<string | symbol, unknown>
    return impl[prop] !== undefined
  },
  ownKeys(_target) {
    return Reflect.ownKeys(getPlatform() as unknown as object)
  },
  getOwnPropertyDescriptor(_target, prop: string | symbol) {
    const impl = getPlatform() as unknown as object
    return Object.getOwnPropertyDescriptor(impl, prop)
  },
})

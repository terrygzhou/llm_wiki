/**
 * Shared Tauri mock fixture (hoisted `vi`-safe variant).
 *
 * Consolidates the Tauri event/listen/invoke stubs that every CLI-transport
 * test builds by hand. `tauriMocks` is a factory returning the same mock
 * API used in `claude-cli-transport.test.ts` / `codex-cli-transport.test.ts`:
 *   - `invoke(command, payload?)` — resolved immediately; inspect via
 *     `invoke.mock.calls`.
 *   - `listen(event, cb)` — registers a listener; returns an unlisten fn.
 *   - `emit(event, payload)` — synchronously delivers to a registered
 *     listener (mirrors Tauri's async delivery closely enough for tests).
 *   - `reset()` — clears all listeners and invoke history.
 *
 * Tests must call `vi.mock("@tauri-apps/api/core", ...)` and
 * `vi.mock("@tauri-apps/api/event", ...)` pointing at the returned fns.
 */
import { vi } from "vitest"

export interface TauriMocks {
  invoke: ReturnType<typeof vi.fn>
  listen: ReturnType<typeof vi.fn>
  emit(event: string, payload: unknown): void
  reset(): void
}

/**
 * Build the Tauri mock set. Must be called inside `vi.hoisted(() => ...)`
 * so the returned fns are stable across the module-import boundary:
 *
 *   const tauriMocks = vi.hoisted(() => createTauriMocks())
 */
export function createTauriMocks(): TauriMocks {
  const listeners: Record<string, (event: { payload: unknown }) => void> = {}
  return {
    invoke: vi.fn(async (_command: string, _payload?: unknown): Promise<unknown> => undefined),
    listen: vi.fn(async (event: string, cb: (event: { payload: unknown }) => void) => {
      listeners[event] = cb
      return vi.fn(() => {
        delete listeners[event]
      })
    }),
    emit: (event, payload) => {
      listeners[event]?.({ payload })
    },
    reset: () => {
      for (const event of Object.keys(listeners)) {
        delete listeners[event]
      }
    },
  }
}

export type { TauriMocks as TauriMocksType }

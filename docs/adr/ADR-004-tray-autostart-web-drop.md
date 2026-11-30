# ADR-004: Tray & autostart in the web form factor — documented drop decision

| Field | Value |
|---|---|
| Status | Accepted |
| Decision type | Type 2 (two-way door) × scope: team — trivially reversible; the decision is a *documentation* of an already-frozen desktop-only surface, not a code migration |
| Decision scope | Tray icon (`src-tauri/src/tray.rs`) and launch-at-login autostart (`tauri-plugin-autostart`) in the web/PWA form factor |
| O-AA grid | Technical × Is (form-factor behavior); no capability-group change — this does not touch P0's `Platform` interface |
| Created | 2026-11-30 · EYWA-60 (Chief Engineer) |
| Supersedes | — |
| Consumed by | EYWA-60 (P4.4), EYWA-56 (P5 regression gate) |

## Context

The desktop build ships two OS-level affordances that have no browser equivalent:

1. **System tray icon** (`src-tauri/src/tray.rs`) — a tray menu with "Show LLM Wiki" and "Quit LLM Wiki", plus left-click-to-show. Registered in `src-tauri/src/lib.rs` (`tray::create_tray`), with a `TrayAvailabilityState` flag so the UI can hide tray-dependent affordances when the tray is unavailable.
2. **Launch at login** (`tauri-plugin-autostart`, `src-tauri/src/lib.rs` `.plugin(tauri_plugin_autostart::init(...))`) — toggled from Settings → General (`src/components/settings/sections/general-section.tsx`, `src/App.tsx` startup sync), backed by `@tauri-apps/plugin-autostart` (`enable`/`disable`/`isEnabled`).

ADR-001 §Decision 6 already freezes both as desktop-only after P5 ("tray, autostart, native dialogs, pdfium, pdfium-driven preprocessing are frozen, not ported, unless a client asks"). ADR-002 §3 keeps `tray.rs` and the clip-server desktop glue with the desktop build, and row 11 (`set_close_behavior`) is KEEP-TAURI with the note "PWA has no equivalent (user closes the tab)". This ADR is the explicit, citable drop decision for the tray/autostart pair — the issue EYWA-60 asked for — so P5's regression gate can assert it.

Note on references: EYWA-60's title cites "ADR-002 G12", but G12 is the CLI-agent-backend group (`claude_cli_*` / `codex_cli_*`). Tray/autostart is not a Tauri-command row at all — it is covered by ADR-001 §Decision 6 and ADR-002 §3. This ADR records the correct citation.

## Decision

**Drop both in the web form factor.** Neither gets a PWA equivalent in v1 of the web build:

- **Tray → DROP.** PWA equivalents considered and rejected:
  - *Installed-app icon / Add to Home Screen* — the closest thing to a launchable "app", but it is a browser-shell icon, not a system tray; it cannot host a menu, a quit action, or a "show window" affordance. The web app is a single-user, single-tab-per-project browser experience; the tab is the window.
  - *Service worker notifications* — the closest thing to "running in the background", but notifications are event-driven and user-permissioned, not a persistent presence indicator; wiring them up for tray parity would add a service worker and notification surface for zero user-visible gain in v1.
  - Decision: no tray in web mode. "Show" = reopen the app URL; "Quit" = close the tab. The desktop build keeps the tray unchanged.
- **Autostart → DROP.** PWA equivalents considered and rejected:
  - *PWA install + service worker* — browsers do not auto-launch installed PWAs at login; there is no "launch at system startup" hook in the web platform.
  - *Browser bookmark / home-screen pin* — a user-managed convenience, not an app-controlled setting; the app cannot read or write it.
  - Decision: no autostart in web mode. The Settings → General "Launch at system startup" toggle is hidden in web mode (the setting is meaningless and would be a no-op otherwise). The desktop build keeps the toggle unchanged.

Close behavior (`set_close_behavior`, ADR-002 row 11) is unchanged by this decision: it stays KEEP-TAURI, and is already documented as having no PWA equivalent.

## Consequences

- Settings UI: the autostart toggle in `general-section.tsx` renders only in the Tauri runtime (`__TAURI_INTERNALS__` / `__TAURI__` present). Web mode shows the section without the toggle. The desktop path is byte-identical to today.
- `App.tsx` startup autostart sync (`isAutostartEnabled` / `enableAutostart` / `disableAutostart`) is already Tauri-only by construction (the plugin import and `invoke` calls only run in the desktop build); no change needed there.
- P5 regression gate (EYWA-56): for the web form factor, assert (a) no tray icon/menu is rendered, (b) no autostart toggle in Settings → General, (c) the app still loads and the tab is the only window.
- If a client later asks for a tray-like affordance (e.g. a persistent "app running" indicator with notifications), that is a new decision — reopen this ADR, don't silently add a service worker.

## Acceptance criteria

1. This ADR is committed to `docs/adr/` and linked from the ADR index.
2. `general-section.tsx` hides the autostart toggle in web mode (non-Tauri runtime); desktop renders it unchanged.
3. Typecheck and the existing test suite pass.

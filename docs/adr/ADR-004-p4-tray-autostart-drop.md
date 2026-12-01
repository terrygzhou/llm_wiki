# ADR-004 — P4 tray/autostart drop decision

**Status:** Accepted (P4, EYWA-55)
**Date:** 2026-11-30
**Related:** ADR-001 §Decision 6, ADR-002 §3

## Context

P4 (EYWA-55) ports desktop-only features to the web build. The five hard features include tray/autostart. The desktop tray (`tray.rs`) and the autostart plugin (`tauri_plugin_autostart`, `MacosLauncher::LaunchAgent`) are desktop-only affordances with no PWA equivalent.

## Decision

**Tray and autostart are dropped for the web build — KEEP-TAURI, not ported.**

- `tray.rs` (Show/Quit menu, left-click shows window, `app.exit(0)` on quit) stays with the desktop build.
- The autostart plugin (`tauri_plugin_autostart`) stays with the desktop build.
- Both are excluded from P0's `Platform` interface — the web implementation must not declare them.
- No PWA equivalent is implemented. The web build is a browser tab; it has no system tray and no OS autostart hook.

This is consistent with ADR-001 §Decision 6 (desktop-only code frozen, not ported, after P5) and ADR-002 §3 (KEEP-TAURI rows).

## Consequences

- The web build has no tray menu and no OS autostart. Users who want autostart use the desktop build.
- The desktop build is retained in parallel until P5 passes (ADR-001 §Decision 6). After P5, tray/autostart code is frozen, not ported.
- QA (EYWA-56) should verify the desktop-only affordance is hidden in web mode (no tray icon, no autostart prompt).

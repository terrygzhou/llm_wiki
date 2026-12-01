# ADR-005 — G12 CLI agent backends: drop for web build

**Status:** Accepted (P4.3, EYWA-59)
**Date:** 2026-12-01
**Related:** ADR-002 §G12 (rows 12–17), ADR-003 route table, ADR-001 §Decision 6

## Context

P4.3 (EYWA-59) asks what remains of the residual Rust agent-runtime work not covered by P1. P1 (EYWA-52) ported the agent chat runtime (G11) as `POST /api/v1/projects/{id}/chat` (JSON + SSE) with session persistence and cancel. The remaining ADR-002 G12 group — `claude_cli_detect/spawn/kill` and `codex_cli_detect/spawn/kill` (6 commands) — was not ported.

## Decision

**G12 is dropped for the web build — KEEP-TAURI, not ported.**

- The CLI transports are Tauri-subprocess-based (`invoke("claude_cli_spawn", …)` + `claude-cli:{stream_id}` events) — inherently desktop/host-local. The web UI's chat path goes through the service's OpenAI-compatible provider route, not a subprocess.
- The web deployment has no guarantee of a `claude`/`codex` binary on the service host. ADR-002 classifies G12 as PORT (optional) with graceful degradation; the web build chooses the graceful-degradation default: the `claude-code` and `codex-cli` providers are hidden/disabled in web mode.
- Desktop keeps G12 unchanged (frozen with the desktop build, ADR-001 §Decision 6).

## Consequences

- Web UI hides/disables the `claude-code` and `codex-cli` providers (P3/P4.1 scope; QA's E2E pass should assert hidden/disabled, not functional).
- No new service routes; ADR-003 contract unchanged. The `/api/v1/projects/{p}/cli/{detect|spawn|kill}` row in ADR-003 is not implemented in the web build.
- Reversible: if a web deployment later wants CLI-subscription reuse, it is additive — `server/src/cli-backends.ts` + a detect route + SSE spawn route.

## Acceptance criteria

- [x] ADR-005 documents the G12 drop decision and rationale
- [x] ADR-002 G12 rows remain as the source of truth for desktop
- [x] Web UI hides/disables `claude-code` and `codex-cli` providers (P3/P4.1 scope)

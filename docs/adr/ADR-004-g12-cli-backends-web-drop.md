# ADR-004: G12 CLI agent backends — drop decision for the web build

| Field | Value |
|---|---|
| Status | Accepted |
| Decision type | Type 2 (two-way door) — the classification is cheap to correct per-row; the drop is reversible by re-adding service-side sidecar support |
| Decision scope | Web deployment only (`llm-wiki-server` + P3 web shell). Desktop build keeps G12 unchanged (frozen with the desktop build per ADR-001 §Decision 6) |
| Created | 2026-11-30 · EYWA-59 (Chief Engineer) |
| Source | ADR-002 §1 G12 + §2 rows 12–17; ADR-001 §Decision 4; P1 (EYWA-52) delivery |

## Context

ADR-002 classifies the six CLI-backend commands as **PORT (optional)**:

| # | Command | Source |
|---|---|---|
| 12 | `claude_cli_detect` | `claude_cli.rs:173` |
| 13 | `claude_cli_spawn` | `claude_cli.rs:251` |
| 14 | `claude_cli_kill` | `claude_cli.rs:514` |
| 15 | `codex_cli_detect` | `codex_cli.rs:72` |
| 16 | `codex_cli_spawn` | `codex_cli.rs:136` |
| 17 | `codex_cli_kill` | `codex_cli.rs:357` |

P1 (EYWA-52) delivered the Node web backend (`server/`) with the agent chat runtime (G11) — `POST /api/v1/projects/{id}/chat` (JSON + SSE), session persistence, cancel — but no CLI-backend support. What remains of the Rust agent runtime for the web build is exactly this G12 group.

What G12 does: the desktop app spawns the user's locally-installed `claude` / `codex` binaries as subprocesses (`claude -p --output-format stream-json --input-format stream-json --verbose --model <model>`), pipes serialized history over stdin, and streams stdout back to the frontend as `claude-cli:{stream_id}` events (one line per event), with a final `:done` event carrying the exit code. Detection probes `<binary> --version` with a bounded timeout and surfaces installer/quarantine/missing-PATH errors verbatim. The frontend transports (`src/lib/chat/claude-cli-transport.ts`, `codex-cli-transport.ts`) are Tauri-subprocess-based: they call `invoke("claude_cli_spawn", …)` and listen for the `claude-cli:{stream_id}` events.

## Decision

**G12 is dropped for the web build.** The web deployment does not port the six CLI-backend commands. Concretely:

1. The web UI's chat path goes through the service (`POST /api/v1/projects/{id}/chat`, G11, ported by P1). The service calls the configured OpenAI-compatible provider directly — it does not spawn `claude`/`codex` subprocesses.
2. The web build hides the `claude-code` and `codex-cli` providers in the LLM provider picker (graceful degradation per ADR-002 G12). If a user configures one of those providers in the web build, the UI shows "unavailable" with the reason ("CLI backend is desktop-only") rather than failing the chat.
3. The desktop build keeps G12 unchanged — the Tauri commands, subprocess transports, and the `claude-cli:{stream_id}` event contract are frozen with the desktop build (ADR-001 §Decision 6) and are not touched by the web refactory.

This is the ADR-002 G12 "graceful degradation" path, not a silent omission: the alternative (service-managed CLI sidecars behind a tool registry) is optional and is explicitly not required by the web UI or by P1's contract.

## Consequences

- Web build: `claude-code` / `codex-cli` providers are unavailable; the provider picker hides them (or shows them disabled with the reason). The service needs no new routes for G12.
- Desktop build: unchanged. G12 stays in `src-tauri/` and the frontend transports.
- Reversibility: if a web deployment later wants CLI-subscription reuse, the work is additive — a `server/src/cli-backends.ts` with `detect`/`spawn`/`kill` per binary behind the tool registry, plus a `GET /api/v1/projects/{id}/cli/{binary}/detect` route and an SSE spawn route. No existing route or contract changes.
- ADR-002 rows 12–17 remain accurate as written (PORT (optional)); this ADR records the web-deployment drop decision. P5's E2E gate should assert the CLI providers are hidden/disabled in web mode, not that they are functional.

## Acceptance criteria

1. This ADR is merged to `main` and linked from the P4.3 issue thread.
2. The web UI hides or disables the `claude-code` / `codex-cli` providers (P3/P4.1 scope — verified by QA's E2E pass).
3. No new service routes are added for G12; the service contract (ADR-003) is unchanged.

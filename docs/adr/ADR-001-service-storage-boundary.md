# ADR-001: Service & storage boundary — Node web backend service

| Field | Value |
|---|---|
| Status | Proposed |
| Decision type | Type 1 (one-way door) × scope: team-of-teams |
| Decision scope | Service boundary, storage model, runtime choice, deployment topology |
| O-AA grid | Technical perspective × Does (capabilities) + Is (deployment shape) |
| Created | 2026-11-29 · EYWA-49 (Enterprise Architect) |
| Supersedes | — |
| Consumed by | EYWA-51 (P0), EYWA-52 (P1), EYWA-54 (P3), EYWA-55 (P4), EYWA-56 (P5) |

## Context

LLM Wiki v0.6.12 ships as a Tauri 2 desktop app. The repo scan (EYWA-48 plan) verified:

- `src-tauri/` — ~6.2k lines of Rust, 78 `#[tauri::command]`s across `agent/`, `api_server`, `clip_server`, `proxy`, `commands/`, `lib.rs`.
- An **existing local HTTP API** already exists: `src-tauri/src/api_server.rs` (tiny_http) serving `/api/v1` on `127.0.0.1:19828` with token auth, rate limiting, SSE chat streaming, plus a clip daemon on `19827`.
- `mcp-server/` — Node 20 sub-package (v0.4.26) that consumes that local API and exposes it over MCP. It is the only Node-based code path today and the only existing server-side foundation.
- `src/` — ~97k lines React/TS; 49 files import `@tauri-apps`; `src/lib/tauri/` + `src/lib/tauri-fetch.ts` are the abstraction seam.
- Storage is **per-project-root**: a plain wiki directory tree + `/.llm-wiki/lancedb` vector store (LanceDB embedded) + app state / project registry in the tauri-plugin-store app file.

The desktop trust model (local user = trusted, filesystem = storage) does not survive a web deployment. We need a target-state boundary between the browser/PWA client and a deployable backend service, with zero lock-in (self-hosted, portable).

## Decision

1. **Single Node 20 backend service** ("`llm-wiki-server`") that owns all server-side capability: filesystem/project storage, LanceDB-equivalent vector store, file watching (fs-events), agent runtime, LLM provider calls, web/external search, ingestion & preprocessing.
   - It is a new top-level package in the repo (alongside `mcp-server/`), **reusing `mcp-server/`'s `api-client.ts`/tool models as the contract template**. The MCP server is re-pointed at the new service (protocol adapter only — no domain logic inside it).
2. **The Rust `api_server.rs` route surface is the baseline contract.** Every route the Rust API exposes (`/api/v1/…`, see ADR-003) must exist in the Node service with the same path shape, JSON envelope, and SSE semantics **before** P1 is considered parity-complete. The Node service extends it (new routes allowed; breaking changes only via ADR + deprecation window).
3. **Storage model is unchanged — portability is preserved.** Per-project wiki root: plain `wiki/` + `raw/` markdown tree, `.llm-wiki/lancedb` vector store, `.cache/` preprocessing cache. The web backend runs **on the same host as the project root it serves** (single-host, multi-project); it does not invent a new database. Data never leaves the client's infrastructure (sovereignty pillar).
4. **Agent runtime ports to the Node service.** The Rust `agent/` module (provider router, tool registry, skills, sessions, cancel) is re-implemented in TS inside the server package, reusing:
   - `LlmClient`/provider router — the provider set (Anthropic/OpenAI-compatible/Ollama/custom/Azure, streaming) already has a TS equivalent in the client (`src/lib/llm-client.ts`, `src/lib/embed/embedding.ts`); the server port consumes those clients' logic, not the Rust `reqwest` stack.
   - Client-side LLM calls that need no server (dedup, embedding fetch, chat for the "bring your own model" use case) stay in the browser via the P0 `Platform` interface, so the service is optional.
5. **Deployment topology (default):** one service process bound to `127.0.0.1:19828` (existing port, so extensions and MCP clients keep working), token auth (`LLM_WIKI_API_TOKEN` / `x-llm-wiki-token` / `Authorization: Bearer`, all supported today), CORS restricted to the deployed UI origin(s). Optional LAN exposure stays an explicit operator toggle (`allowLanAccess`) — off by default.
6. **The Tauri desktop build is retained in parallel** until P5 passes: the Rust binary keeps working against the same on-disk project layout, so both form factors co-exist. After P5, desktop-only code (tray, autostart, native dialogs, pdfium, pdfium-driven preprocessing) is frozen, not ported, unless a client asks.

**Decision types of the sub-decisions:** (1), (3), (5) are Type 1 × team-of-teams (service boundary + storage + topology — cannot be undone without data migration and re-shipping every integration); (2) is a Type 1 sub-decision of the contract (contract itself stays Type 2/evolvable, see ADR-003); the Node-vs-other-runtime choice inside (1) is Type 2 (two-way door, delegated — Node is chosen because `mcp-server` and the TS LLM/embedding stacks already exist in-repo; revisiting is cheap).

## Consequences

- P0 (EYWA-51) defines a `Platform` interface with two impls: `TauriPlatform` (today's `invoke`/`tauri-fetch`) and `WebPlatform` (fetch against the service). All 49 `@tauri-apps` importers are routed through it.
- P1 (EYWA-52) implements the service against ADR-003; parity gate = every baseline route + SSE + auth passes the contract test suite.
- MCP clients and the browser extension keep their contracts unchanged (they already speak the local API).
- Secrets: LLM provider keys remain **server-side config** (`LLM_WIKI_*` env or app state on the service host) — the browser never sees raw provider keys in the web form factor; "bring your own key" chat keeps using the client-side `LlmClient` path (keys in browser storage, operator's choice).
- Risk: LanceDB embedded (Rust) has no Node binding of equivalent maturity → P1 must either (a) adopt a Node vector store behind the same `vectorstore` command surface (e.g. sqlite-vec / lancedb-node), or (b) keep a thin Rust helper binary. This is flagged as the top technical risk for EYWA-52; the vectorstore **API shape** (12 commands, ADR-002 §6) is fixed so the backing store is a swappable Type 2 decision.
- Security & compliance review (EYWA-48 spec track, AI Safety & Compliance Architect) owns authn/z hardening; this ADR sets the surface, not the policy.

## Acceptance criteria

1. This ADR + ADR-002 + ADR-003 are committed to `docs/adr/` and referenced from EYWA-51/52/54/55/56.
2. P0's `Platform` interface exposes **exactly** the capability groups listed in ADR-002 §2 (fs, projects, watching, agent, search, vector, media, platform-native) — no capability may exist in only one implementation.
3. P1's service runs standalone (`npm` in the server package → health endpoint 200 on `127.0.0.1:19828`) with zero Tauri dependencies.
4. Project layout on disk after the refactor is byte-compatible with v0.6.12 projects (open a v0.6.12 project in the web form factor without migration).

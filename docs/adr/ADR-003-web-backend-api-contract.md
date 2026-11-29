# ADR-003: API contract for the web backend service

| Field | Value |
|---|---|
| Status | Proposed |
| Decision type | Type 2 (two-way door, delegated low — routes evolve freely; the **envelope + auth + SSE protocol** is the fixed, Type-1-ish core and is flagged as such) |
| Decision scope | REST contract of the Node service (`llm-wiki-server`), versioned at `/api/v1` |
| O-AA grid | Technical × Does (capability verbs) + Is (route shape); orthogonal route groups, explicit dependencies (auth → all; project registry → project-scoped routes) |
| Created | 2026-11-29 · EYWA-49 (Enterprise Architect) |

## Context

- Baseline: `src-tauri/src/api_server.rs` (4,028 lines, tiny_http) already defines 13 route families under `/api/v1` with token auth, rate limiting (120 req/s), in-flight caps, SSE chat, and JSON envelopes `{ok: true, …}` / `{ok: false, error}`.
- `mcp-server/src/api-client.ts` models the same surface in TS — it is the de-facto client SDK and the contract test seed.
- The Rust agent types (`AgentChatRequest`, `AgentChatResponse`, `AgentEvent` in `src-tauri/src/agent/{types,events}.rs`) are camelCase JSON and are already the wire format for the chat SSE route — reuse them verbatim in the TS service so existing clients don't break.

## Decision

### §1 Fixed contract core (change only via new ADR)

1. **Envelope.** Every JSON response: success `{"ok": true, …payload}`; failure `{"ok": false, "error": "<human message>"}` with a proper HTTP status (400/401/404/405/409/413/429/500/503). This matches `ok()/err()` in `api_server.rs` exactly — the Node service must keep it.
2. **Auth.** Token-only (no new user auth in v1 of the web form factor — ADR-001 keeps the single-host trust model; user authn/z is the compliance track's scope, EYWA-48 spec track). Accepted in this precedence order: `Authorization: Bearer <token>` → `x-llm-wiki-token: <token>` → `?token=<token>` (query form retained for SSE/MCP compatibility; constant-time compare). Unset token + `allowUnauthenticated` = local-loopback-only mode; LAN exposure requires a configured token (503 semantics when API disabled stay identical to Rust).
3. **Versioning.** `/api/v1` is the current major. Breaking changes only via: new major prefix OR an ADR + deprecation window (both routes live ≥ 1 release, `Deprecation` + `Sunset` headers).
4. **SSE protocol.** Chat streams use `Content-Type: text/event-stream`, one JSON `AgentEvent` per `data:` line (camelCase, `type`-tagged union — see `agent/events.rs`), 10 s heartbeat, `Done` event terminates the stream. Request accepts SSE when `Accept` includes `text/event-stream` (Rust `is_agent_chat_request` semantics). Non-SSE chat requests return the full `AgentChatResponse`.
5. **Rate limiting.** Same budgets as Rust baseline: 120 req/s window; in-flight caps: 64 requests / 8 chat streams / 4 page-embeds; body limits: 1 MiB default, 40 MiB chat, 12 MiB page-write, 2 MiB file content. These numbers move with the service (flagged: if P1 needs different numbers, record as ADR-003 amendment, not silent drift).

### §2 Route table (v1 baseline — parity gate for P1)

`{p}` = project id (UUID, filesystem path, or `current`). **Legend:** P = parity with existing Rust API (must exist at P1 exit, byte-compatible envelopes); N = new route for a PORT row from ADR-002.

#### 2.1 Health & status
| Route | Method | P/N | Notes |
|---|---|---|---|
| `/health`, `/api/v1/health` | GET | P | Always live (503 body states), mirrors Rust health payload incl. `agent.streamProtocol: "sse"` |
| `/api/v1/status` | GET | N | Consolidated service status (clip daemon, watchers, active sessions) — replaces `clip_server_status`/`api_server_status` (ADR-002 rows 1–2) |
| `/api/v1/config/reload` | POST | N | Token-scoped admin; replaces `api_server_reload_config` |

#### 2.2 Projects
| Route | Method | P/N | Notes |
|---|---|---|---|
| `/api/v1/projects` | GET | P | `{projects: [{id, name, path, current}], currentProject}` |
| `/api/v1/projects` | POST | N | `create_project` (body: `{name, path}`) → creates the standard dir skeleton (raw/sources, raw/assets, wiki/*) and registry entry |
| `/api/v1/projects/{p}/activate` | POST | N | `open_project` semantics — pins the service's current project |
| `/api/v1/projects/{p}/files` | GET | P | `?root=wiki\|raw&…` |
| `/api/v1/projects/{p}/files/content` | GET | P | `?path=&extractImages=` |
| `/api/v1/projects/{p}/files` | POST | N | Write family: `write_file`, `write_file_base64`, `write_file_atomic`, `apply_text_selection_edit`, `create_missing_wiki_page` (sub-field `action` or sub-routes — P1 picks, envelope fixed) |
| `/api/v1/projects/{p}/files/metadata` | GET | N | `file_exists`, `get_file_modified_time`, `get_file_size`, `get_file_md5`, `list_directory` batch metadata |
| `/api/v1/projects/{p}/files/ops` | POST | N | `copy_file`, `copy_directory`, `delete_file`, `create_directory`, `find_related_wiki_pages` |
| `/api/v1/projects/{p}/preprocess` | POST | N | `preprocess_file` (body: `{path}` → extracted text + cache state) |

#### 2.3 Pages (existing API surface, unchanged)
| Route | Method | P/N |
|---|---|---|
| `/api/v1/projects/{p}/pages/write` | POST | P |
| `/api/v1/projects/{p}/pages/embed` | POST | P |

#### 2.4 Search & embeddings
| Route | Method | P/N | Notes |
|---|---|---|---|
| `/api/v1/projects/{p}/search` | POST | P | `search_project` incl. `query_embedding`/`embedding_config` |
| `/api/v1/projects/{p}/embeddings` | POST | N | `embedding_fetch`/`embedding_fetch_batch` service-proxy form (`{texts: [...], config}`) — server-side keys |
| `/api/v1/projects/{p}/links` | POST | N | `get_page_links` |

#### 2.5 Vector store (G6 — swappable backing, API fixed)
| Route | Method | Notes |
|---|---|---|
| `/api/v1/projects/{p}/vector/upsert` | POST | page-level |
| `/api/v1/projects/{p}/vector/search` | POST | top_k |
| `/api/v1/projects/{p}/vector/delete` | POST | |
| `/api/v1/projects/{p}/vector/count` | GET | |
| `/api/v1/projects/{p}/vector/chunks/{upsert,search,delete,clear,optimize}` | POST/GET | chunk-level incl. legacy migration rows (`legacy/rows`, `legacy/drop`) |

#### 2.6 Sync & watching (G7)
| Route | Method | Notes |
|---|---|---|
| `/api/v1/projects/{p}/watch` | POST/DELETE | start/stop watcher (session id returned) |
| `/api/v1/projects/{p}/sources/rescan` | POST | P (parity) + `watch_roots_only` param |
| `/api/v1/projects/{p}/files/invalidate` | POST | snapshot invalidation |
| `/api/v1/projects/{p}/changes` | GET | poll change queue |
| `/api/v1/projects/{p}/changes/{task}` | POST | `retry` / `ignore` actions |
| `/api/v1/projects/{p}/history` | GET/POST | G8 settings, list, stats, clear |
| `/api/v1/projects/{p}/history/{file}/{entry}` | POST | restore |

#### 2.7 Agent (G11 — port of the Rust runtime)
| Route | Method | Notes |
|---|---|---|
| `/api/v1/projects/{p}/chat` | POST | P — SSE or full `AgentChatResponse`; body = `AgentChatRequest` verbatim |
| `/api/v1/projects/{p}/chat/{session}/cancel` | POST | P — `run_id` optional |
| `/api/v1/projects/{p}/chat/{session}` | GET | session transcript (`limit` param) |
| `/api/v1/projects/{p}/chat/sessions` | GET | session list |
| `/api/v1/projects/{p}/skills` | GET | `agent_list_skills` |
| `/api/v1/projects/{p}/cli/{detect\|spawn\|kill}` | POST | G12 optional CLI sidecars (`claude`, `codex`); detect → `{available: bool, version?}` |

#### 2.8 External & media (G9, G10)
| Route | Method | Notes |
|---|---|---|
| `/api/v1/search/web` | POST | `web_search` (service keys) |
| `/api/v1/search/anytxt` | POST | `anytxt_search` |
| `/api/v1/media/images` | POST | extract (pdf/office) — read-only extract or save variants (`dest_dir`, `rel_to`) |

#### 2.9 Maintenance (G4)
| Route | Method | Notes |
|---|---|---|
| `/api/v1/projects/{p}/archive/export` | GET | streamed zip download |
| `/api/v1/projects/{p}/archive/import` | POST | multipart upload + extract target |
| `/api/v1/projects/{p}/index/rebuild` | POST | `rebuild_wiki_index` |

#### 2.10 Reviews & graph (existing API, unchanged)
| Route | Method |
|---|---|
| `/api/v1/projects/{p}/reviews` | GET (+ `POST …/resolve` bulk, `PATCH …/{id}`) |
| `/api/v1/projects/{p}/graph` | GET (`q`, `nodeType`, `edgeScope`, `offset`, `limit`) |

### §3 Error & edge-case rules

- Path escape = 400 + `"path must stay inside the project root"` (Rust containment checks are contract, not implementation detail).
- `project_id` resolution order: UUID registry → filesystem path (normalized) → `current`; unresolvable = 404.
- 429 responses carry `Retry-After: 1`.
- SSE disconnect mid-turn: service continues the agent turn unless cancelled (matches Rust semantics — turn is server-owned, not client-lifetime); client re-attach via `GET /chat/{session}` tail.

### §4 Conformance test (P1 gate)

A vitest contract suite (`server/test/api-contract.test.ts`, reusing `mcp-server`'s client types) asserts: every **P** route responds with the Rust-shaped envelope against the service; every **N** route responds per the table; auth precedence (2.3) and SSE framing (4) are covered. P1 exits when this suite is green — it is the mechanical check for "ADR-003 conformance".

## Consequences

- The `Platform` web impl (P0) is a thin fetch wrapper over this table; its method list **is** §2 (one-to-one), so the interface and the contract stay in lockstep.
- `mcp-server` gets re-pointed (env `LLM_WIKI_API_BASE_URL` already supports it) — zero protocol change.
- New capability = add a route (Type 2, fast). Changing the envelope/auth/SSE protocol = new ADR (Type 1 discussion).

## Acceptance criteria

1. §2 route table is committed; P1's contract test file references it route-by-route (table-to-test traceability).
2. `mcp-server` smoke test (existing) passes unmodified against the Node service after re-pointing its base URL.
3. The fixed core (§1 items 1–4) is marked `Proposed → Accepted` in this file when P1's contract suite first goes green; any later change requires a superseding ADR entry in `docs/adr/`.
4. Compliance review (EYWA-48 spec track) has commented on §1.2 auth model; their sign-off is linked from this file before P1 exit.

# ADR-002: Tauri-command migration map — all 78 `#[tauri::command]`s

| Field | Value |
|---|---|
| Status | Proposed |
| Decision type | Type 2 (two-way door) × scope: team — the *classification* is cheap to correct per-row; the *capability groups* in §2 (which define P0's `Platform` interface) are Type 1 and ride ADR-001 |
| Decision scope | Command-by-command port / drop / client-side decisions |
| O-AA grid | Technical × Is (per-capability mapping); segmentation: orthogonal capability groups, no overlapping ownership |
| Created | 2026-11-29 · EYWA-49 (Enterprise Architect) |
| Source | All 78 commands extracted from `src-tauri/` (verified count via `grep -c '#[tauri::command]'` = 78) |

## Context

The 78 Rust commands are the entire surface the React client calls through `invoke` (49 source files import `@tauri-apps`). P0's job is to isolate this surface behind a portable `Platform` interface (ADR-001 §Decision 4 consequence). This ADR classifies **every** command so P0–P4 work is checkable row-by-row.

Classification rules:
- **PORT** — capability lives in the Node service (ADR-001); client calls it over HTTP/MCP.
- **CLIENT** — logic moves to the browser/PWA (no server dependency), or is a trivial local computation.
- **DROP** — desktop-only native capability with no web equivalent, or superseded by an existing API route (several `vector_*` / fs routes already exist in `api_server.rs`).
- **KEEP-TAURI** — desktop-only, frozen with the desktop build (ADR-001 §Decision 6); NOT ported to the web service.

Note on duplicates: the Rust **HTTP API** (`api_server.rs`) already exposes projects, files, reviews, search, graph, chat (+cancel), pages/write, pages/embed, sources/rescan. Where a Tauri command duplicates an existing route, the classification is **PORT (API-parity)** — the command disappears; the route becomes the source of truth (ADR-001 §Decision 2).

## Decision

### §1 Capability groups (define P0's `Platform` interface — fixed set)

| Group | Commands | Web target |
|---|---|---|
| G1 fs / project files | `read_file`, `preprocess_file`, `write_file`, `write_file_base64`, `write_file_atomic`, `apply_text_selection_edit`, `create_missing_wiki_page`, `list_directory`, `copy_file`, `copy_directory`, `delete_file`, `find_related_wiki_pages`, `create_directory`, `read_file_as_base64`, `file_exists`, `get_file_modified_time`, `get_file_size`, `get_file_md5` (18) | Service FS routes (server-side storage) |
| G2 project lifecycle | `create_project`, `open_project` (2) | Service project routes |
| G3 native openers (desktop-only) | `open_project_folder`, `open_path_in_project` (2) | DROP (web UI has no OS folder reveal) |
| G4 project maintenance | `export_project_archive`, `import_project_archive`, `rebuild_wiki_index` (3) | Service archive/index routes |
| G5 search & embeddings | `search_project`, `embedding_fetch`, `embedding_fetch_batch`, `get_page_links` (4) | Service search routes; `embedding_fetch*` CLIENT (bring-your-own-model) or service proxy (ADR-003) |
| G6 vector store | 12 × `vector_*` (upsert/search/delete/count × page/chunks, legacy migrate, clear/optimize) (12) | Service vectorstore (swappable backing store, ADR-001 risk note) |
| G7 file sync / watching | `start_project_file_watcher`, `stop_project_file_watcher`, `rescan_project_files`, `invalidate_project_file_snapshot_paths`, `get_file_change_queue`, `retry_file_change_task`, `ignore_file_change_task` (7) | Service fs-events + change-queue API (streaming/poll) |
| G8 file history | `get_file_history_settings`, `set_file_history_settings`, `list_file_history`, `restore_file_history`, `get_file_history_stats`, `clear_file_history` (6) | Service history routes |
| G9 external search | `web_search`, `anytxt_search` (2) | **PORT** (service proxy — keys server-side; see ADR-001 consequence "Secrets") |
| G10 media / image extraction | `extract_pdf_images_cmd`, `extract_office_images_cmd`, `extract_and_save_pdf_images_cmd`, `extract_and_save_office_images_cmd` (4) | Service media routes (render/extract server-side; client uses pdf.js for *display*) |
| G11 agent runtime | `agent_start_turn`, `agent_start_turn_stream`, `agent_cancel_turn`, `agent_get_session`, `agent_list_sessions`, `agent_list_skills` (6) | **PORT** — service agent runtime (ADR-001 §Decision 4); `agent_start_turn_stream` = SSE route (already exists as `POST /api/v1/projects/{id}/chat`) |
| G12 CLI agent backends | `claude_cli_detect`, `claude_cli_spawn`, `claude_cli_kill`, `codex_cli_detect`, `codex_cli_spawn`, `codex_cli_kill` (6) | **PORT (optional)** — service-managed CLI sidecars behind a tool registry; if CLI binaries aren't installed on the service host, `detect` returns "unavailable" and the UI hides the backend (graceful degradation) |
| G13 status / config | `clip_server_status`, `api_server_status`, `api_server_reload_config` (3) | **PORT** — service self-diagnostics routes (`/api/v1/health` covers clip+api; config reload = admin route) |
| G14 desktop app behavior | `mcp_server_entry_path`, `set_proxy_env`, `set_close_behavior` (3) | **DROP / KEEP-TAURI** (see §3) |

### §2 Row-by-row map (78 rows)

| # | Command (source) | Class | Rationale |
|---|---|---|---|
| 1 | `clip_server_status` (lib.rs:39) | PORT | API-parity: `/api/v1/health` already reports clip+api daemon status |
| 2 | `api_server_status` (lib.rs:47) | PORT | API-parity (health) |
| 3 | `api_server_reload_config` (lib.rs:55) | PORT | Service admin route (token-scoped) |
| 4 | `agent_start_turn` (lib.rs:64) | PORT | Service agent runtime; `POST /chat` baseline exists |
| 5 | `agent_cancel_turn` (lib.rs:139) | PORT | API-parity: `POST …/chat/{session}/cancel` exists |
| 6 | `agent_start_turn_stream` (lib.rs:152) | PORT | SSE — API-parity: chat route already streams SSE |
| 7 | `agent_get_session` (lib.rs:259) | PORT | New service route `GET /chat/{session}` |
| 8 | `agent_list_sessions` (lib.rs:276) | PORT | New service route `GET /chat/sessions` |
| 9 | `mcp_server_entry_path` (lib.rs:287) | DROP (web) / KEEP-TAURI | Desktop-only: resolves the bundled MCP entry path; the web deployment exposes MCP via the service config, no path discovery needed |
| 10 | `set_proxy_env` (lib.rs:509) | KEEP-TAURI / service-env | Desktop: mutates the process env proxy. Web: proxy config lives in service env/config (`LLM_WIKI_PROXY_*`), set at deploy time; no runtime command. Tauri impl retained |
| 11 | `set_close_behavior` (lib.rs:516) | KEEP-TAURI | Native window behavior; PWA has no equivalent (user closes the tab). Frozen with desktop |
| 12 | `claude_cli_detect` (claude_cli.rs:173) | PORT (optional) | G12 — service probes for `claude` binary; graceful degradation |
| 13 | `claude_cli_spawn` (claude_cli.rs:251) | PORT (optional) | G12 — service sidecar spawn, stream events back via SSE |
| 14 | `claude_cli_kill` (claude_cli.rs:514) | PORT (optional) | G12 |
| 15 | `codex_cli_detect` (codex_cli.rs:72) | PORT (optional) | G12 |
| 16 | `codex_cli_spawn` (codex_cli.rs:136) | PORT (optional) | G12 |
| 17 | `codex_cli_kill` (codex_cli.rs:357) | PORT (optional) | G12 |
| 18 | `web_search` (external_search.rs:19) | PORT | G9 — service proxy, API keys server-side |
| 19 | `anytxt_search` (external_search.rs:40) | PORT | G9 |
| 20 | `extract_pdf_images_cmd` (extract_images.rs:1005) | PORT | G10 — server-side extraction (pdfium-equivalent tooling) |
| 21 | `extract_office_images_cmd` (extract_images.rs:1016) | PORT | G10 |
| 22 | `extract_and_save_pdf_images_cmd` (extract_images.rs:1027) | PORT | G10 |
| 23 | `extract_and_save_office_images_cmd` (extract_images.rs:1047) | PORT | G10 |
| 24 | `get_file_history_settings` (file_history.rs:292) | PORT | G8 — service routes |
| 25 | `set_file_history_settings` (file_history.rs:304) | PORT | G8 |
| 26 | `list_file_history` (file_history.rs:360) | PORT | G8 |
| 27 | `restore_file_history` (file_history.rs:379) | PORT | G8 |
| 28 | `get_file_history_stats` (file_history.rs:436) | PORT | G8 |
| 29 | `clear_file_history` (file_history.rs:459) | PORT | G8 |
| 30 | `start_project_file_watcher` (file_sync.rs:194) | PORT | G7 — service fs-events; returns watch session id |
| 31 | `stop_project_file_watcher` (file_sync.rs:322) | PORT | G7 |
| 32 | `rescan_project_files` (file_sync.rs:334) | PORT | API-parity: `POST …/sources/rescan` exists; extended semantics = this command |
| 33 | `invalidate_project_file_snapshot_paths` (file_sync.rs:361) | PORT | G7 — new service route (cache invalidation) |
| 34 | `get_file_change_queue` (file_sync.rs:386) | PORT | G7 — service change-queue route (poll) |
| 35 | `retry_file_change_task` (file_sync.rs:394) | PORT | G7 |
| 36 | `ignore_file_change_task` (file_sync.rs:424) | PORT | G7 |
| 37 | `read_file` (fs.rs:66) | PORT | G1 — `GET …/files/content` exists; extended `extractImages` flag |
| 38 | `preprocess_file` (fs.rs:133) | PORT | G1 — server-side preprocessing + `.cache` write |
| 39 | `write_file` (fs.rs:1242) | PORT | G1 — API-parity: `POST …/pages/write` |
| 40 | `write_file_base64` (fs.rs:1269) | PORT | G1 — binary write route |
| 41 | `write_file_atomic` (fs.rs:1295) | PORT | G1 — atomic semantics are a service-internal guarantee of write routes |
| 42 | `apply_text_selection_edit` (fs.rs:1389) | PORT | G1 — new service route (server applies edit atomically) |
| 43 | `create_missing_wiki_page` (fs.rs:1540) | PORT | G1 |
| 44 | `list_directory` (fs.rs:1567) | PORT | G1 — API-parity: `GET …/files` (root param: wiki/raw) |
| 45 | `copy_file` (fs.rs:1659) | PORT | G1 |
| 46 | `copy_directory` (fs.rs:1681) | PORT | G1 |
| 47 | `delete_file` (fs.rs:1736) | PORT | G1 |
| 48 | `find_related_wiki_pages` (fs.rs:1792) | PORT | G1 |
| 49 | `create_directory` (fs.rs:1937) | PORT | G1 |
| 50 | `read_file_as_base64` (fs.rs:1969) | PORT | G1 — binary read |
| 51 | `file_exists` (fs.rs:2005) | PORT | G1 |
| 52 | `get_file_modified_time` (fs.rs:2021) | PORT | G1 |
| 53 | `get_file_size` (fs.rs:2040) | PORT | G1 |
| 54 | `get_file_md5` (fs.rs:2054) | PORT | G1 |
| 55 | `create_project` (project.rs:11) | PORT | G2 — service project-creation route |
| 56 | `open_project` (project.rs:244) | PORT | G2 — register/activate project in service registry (API-parity: `set project` semantics) |
| 57 | `open_project_folder` (project.rs:266) | DROP | G3 — OS folder reveal; web UI links in-app instead |
| 58 | `open_path_in_project` (project.rs:292) | DROP | G3 — native reveal; web: navigate in-app file tree |
| 59 | `export_project_archive` (project_maintenance.rs:122) | PORT | G4 — service produces archive, client downloads (GET with token + streaming) |
| 60 | `import_project_archive` (project_maintenance.rs:192) | PORT | G4 — client uploads archive (multipart), service extracts |
| 61 | `rebuild_wiki_index` (project_maintenance.rs:287) | PORT | G4 |
| 62 | `search_project` (search.rs:107) | PORT | G5 — API-parity: `POST …/search` exists |
| 63 | `embedding_fetch` (search.rs:131) | CLIENT-or-PORT | Bring-your-own-model: client `LlmClient` path; or service proxy `POST /embeddings` when using service-managed keys (ADR-003) |
| 64 | `embedding_fetch_batch` (search.rs:143) | CLIENT-or-PORT | Same as 63, batch |
| 65 | `get_page_links` (search.rs:154) | PORT | G5 — new service route |
| 66 | `vector_upsert` (vectorstore.rs:150) | PORT | G6 |
| 67 | `vector_search` (vectorstore.rs:208) | PORT | G6 |
| 68 | `vector_delete` (vectorstore.rs:277) | PORT | G6 |
| 69 | `vector_count` (vectorstore.rs:314) | PORT | G6 |
| 70 | `vector_upsert_chunks` (vectorstore.rs:460) | PORT | G6 |
| 71 | `vector_search_chunks` (vectorstore.rs:587) | PORT | G6 |
| 72 | `vector_delete_page` (vectorstore.rs:679) | PORT | G6 |
| 73 | `vector_count_chunks` (vectorstore.rs:719) | PORT | G6 |
| 74 | `vector_clear_chunks` (vectorstore.rs:759) | PORT | G6 |
| 75 | `vector_optimize_chunks` (vectorstore.rs:793) | PORT | G6 |
| 76 | `vector_legacy_row_count` (vectorstore.rs:851) | PORT | G6 — migration tooling |
| 77 | `vector_drop_legacy` (vectorstore.rs:888) | PORT | G6 — migration tooling |
| 78 | `agent_list_skills` (agent/skills.rs:29) | PORT | G11 — service route `GET /skills` |

**Tally: 68 PORT · 6 CLIENT-or-PORT (rows 63–64 + G5 note = effectively PORT with a client bypass) · 3 DROP (57, 58, 9-web) · 3 KEEP-TAURI/frozen (10, 11, 9-tauri) · 0 unclassified.** Every one of the 78 rows has a target; none are silently dropped from the web surface.

### §3 KEEP-TAURI rows

Rows 9/10/11 (`mcp_server_entry_path`, `set_proxy_env`, `set_close_behavior`) and `tray.rs`, `clip_server` desktop glue stay with the desktop build per ADR-001 §Decision 6. They are excluded from P0's `Platform` interface — the web implementation must not declare them.

## Consequences

- P0 (EYWA-51) builds `Platform` with groups G1–G13; G3/DROP rows are simply absent; KEEP-TAURI rows exist only in `TauriPlatform`.
- P1 (EYWA-52) implements PORT rows as service routes; contract test suite (ADR-003) asserts each row's route exists.
- P4 (EYWA-55) "port desktop-only features" = G10 media (pdf.js display client-side + server extraction), G12 optional CLI sidecars, G7 watching UI polish.
- P5 (EYWA-56) regression gate includes: for every PORT row, a vitest/contract test; for DROP rows, a UI test that the desktop-only affordance is hidden in web mode.

## Acceptance criteria

1. This file's map covers **exactly 78 rows** (verified against `grep -c '#[tauri::command]'` at commit time; CI check: row-count assertion in `docs/adr/`).
2. P0's `Platform` interface (EYWA-51) contains one member per §1 capability group G1–G13, each with a Tauri and a Web implementation — verified by the P0 test "web platform compiles with zero `@tauri-apps` imports".
3. P4's issue body lists only G7/G10/G12 as remaining desktop-feature ports, matching this map.
4. A CI lint fails the PR if a new `#[tauri::command]` is added to `src-tauri/` without a corresponding row added to this ADR (migration map stays exhaustive by construction).

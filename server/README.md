# llm-wiki-server

Deployable Node 20+ web backend for LLM Wiki (ADR-001 / ADR-003). Owns filesystem/project storage, vector store, file watching, agent runtime, LLM calls, web/external search, and ingestion — the same route surface as the Rust `api_server.rs`, so the desktop app and the web service share one contract.

## Requirements

- Node.js 20+
- An LLM Wiki project (a folder with `.llm-wiki/project.json`) or a registry entry in `app-state.json`

## Install & build

```bash
cd server
npm install
npm run build
```

## Run

```bash
# Default: reads app-state.json from the platform app-data dir
node dist/src/index.js

# Or point at a specific app-state file and port
LLM_WIKI_APP_DATA_DIR=/path/to/app-data LLM_WIKI_PORT=19828 LLM_WIKI_BIND_HOST=127.0.0.1 node dist/src/index.js
```

The service listens on `127.0.0.1:19828` by default (loopback only). Set `LLM_WIKI_BIND_HOST=0.0.0.0` to expose on the LAN (requires a token — see Auth).

## Configuration

Environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `LLM_WIKI_API_TOKEN` | — | Token override (highest precedence) |
| `LLM_WIKI_BIND_HOST` | `127.0.0.1` | Bind host |
| `LLM_WIKI_PORT` | `19828` | Bind port |
| `LLM_WIKI_APP_DATA_DIR` | platform app-data dir | Folder containing `app-state.json` |
| `LLM_WIKI_CURRENT_PROJECT` | — | Current project path override |

`app-state.json` (in the app-data dir) holds the project registry, current project, `apiConfig`, `llmConfig`, `embeddingConfig`, and recent projects. See the desktop app's `app-state.json` for the full schema.

## Auth

Token auth with constant-time compare (ADR-003 §1.2). Precedence:

1. `Authorization: Bearer <token>`
2. `x-llm-wiki-token: <token>`
3. `?token=<token>`

`POST /api/v1/projects/{id}/chat` and `POST /api/v1/projects/{id}/pages/write` require a valid token. Other routes are open when `allowUnauthenticated` is set (loopback only).

Rate limit: 120 req/s per IP. In-flight caps: 64 requests / 8 chat streams / 4 page embeds.

## API surface

All routes are under `/api/v1` and return the `{ok:true,...}` / `{ok:false,error}` envelope.

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | Service status (no auth) |
| GET | `/api/v1/projects` | List projects + current |
| GET | `/api/v1/projects/{id}/files?root=wiki\|sources\|all&recursive=true&maxFiles=N` | List files |
| GET | `/api/v1/projects/{id}/files/content?path=...` | Read a text file |
| GET | `/api/v1/projects/{id}/reviews?status=unresolved\|resolved\|all&type=...&limit=N` | List review items |
| POST | `/api/v1/projects/{id}/reviews/resolve` | Bulk resolve `{ids:[...]}` |
| PATCH | `/api/v1/projects/{id}/reviews/{reviewId}` | Resolve/reopen one item |
| POST | `/api/v1/projects/{id}/search` | Hybrid search `{query, topK, includeContent, queryEmbedding}` |
| GET | `/api/v1/projects/{id}/graph?q=&nodeType=&edgeScope=&offset=&limit=` | Knowledge graph |
| POST | `/api/v1/projects/{id}/sources/rescan` | Rescan sources (stub) |
| POST | `/api/v1/projects/{id}/pages/embed` | Embed a wiki page `{path, force}` |
| POST | `/api/v1/projects/{id}/pages/write` | Write a wiki page `{path, content, allowOverwrite}` |
| POST | `/api/v1/projects/{id}/chat` | Agent chat (JSON or SSE) |
| POST | `/api/v1/projects/{id}/chat/{sessionId}/cancel` | Cancel a chat session |

### Chat streaming

`POST /api/v1/projects/{id}/chat` with `{"message":"...","stream":true}` or `Accept: text/event-stream` returns an SSE stream:

```
event: meta
data: {"projectId":"...","sessionId":"...","runId":"..."}

event: agent
data: {"type":"agentStart","sessionId":"..."}

...

event: done
data: {"ok":true,"projectId":"...","sessionId":"...","mode":"standard","message":{...},"references":[...],"toolEvents":[...],"events":[...],"usage":{...}}
```

Terminal frames: `done` (success), `cancelled` (client cancelled), `error` (failure). Heartbeats are `: keepalive` comments every 10s.

## Vector store

The vector backing is a pure-JS JSON file (`.llm-wiki/vector-index.json` + `.llm-wiki/vector-revisions.json`) behind the fixed `VectorStore` command surface (`upsert` / `search` / `deletePage` / `revisionMatch` / `saveRevision` / `invalidateRevision` / `loadRevision`). This is a documented Type 2 decision (ADR-001 risk note): the Rust app uses LanceDB, which has no equivalent-maturity Node binding. The command surface is stable — a LanceDB/sqlite-vec/pgvector backing can be swapped in without changing the routes.

## Tests

```bash
npm test
```

Runs `tsc` then `node --test` over `dist/test/*.test.js` (42 tests).

## Layout

```
server/
  src/
    index.ts      bin entry (loadConfig + startServer)
    server.ts     HTTP server, routing, SSE, handlers
    config.ts     env + app-state loading
    auth.ts       token auth (constant-time compare)
    ratelimit.ts  rate limiter + in-flight caps
    projects.ts   project registry + resolution
    files.ts      file listing + content reading (safeJoin)
    reviews.ts    review item load/patch/resolve
    search.ts     keyword + hybrid search
    graph.ts      knowledge graph builder + paging
    pages.ts      verified wiki page write
    vector.ts     JSON-file vector store
    chat.ts       agent chat runtime (session, retrieval, LLM call)
    envelope.ts   {ok,...} / {ok:false,error} envelope
  test/           node:test suites
```

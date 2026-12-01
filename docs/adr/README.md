# Architecture Decision Records — LLM-Wiki web refactory

Spec-track deliverables for EYWA-48/EYWA-49 (refactory the Tauri desktop app to a web app).

| ADR | Topic | Status |
|---|---|---|
| [ADR-001](ADR-001-service-storage-boundary.md) | Service & storage boundary: Node `llm-wiki-server`, storage model, deployment topology | Proposed |
| [ADR-002](ADR-002-tauri-command-migration-map.md) | Migration map: all 78 `#[tauri::command]`s classified PORT / DROP / CLIENT / KEEP-TAURI | Proposed |
| [ADR-003](ADR-003-web-backend-api-contract.md) | API contract for the web backend (`/api/v1` route table, envelope, auth, SSE) | Proposed |
| [ADR-004](ADR-004-p4-tray-autostart-drop.md) | P4 tray/autostart drop decision | Accepted |
| [ADR-005](ADR-005-g12-cli-backends-web-drop.md) | G12 CLI agent backends drop decision (web build) | Accepted |

**Reading order:** 001 → 002 → 003. The capability groups in ADR-002 §1 define P0's `Platform` interface (EYWA-51); the route table in ADR-003 is P1's parity gate (EYWA-52).

**Process** (O-AA / C208):
- Each ADR carries O-AA fields: Status · Context · Decision · Decision scope · Decision type · Consequences + acceptance criteria.
- Type 1 (one-way door) decisions require careful discussion + last-responsible-moment timing; Type 2 (two-way door) decisions are delegated low and corrected cheaply.
- New `#[tauri::command]` must get a row in ADR-002 in the same PR (exhaustiveness lint, ADR-002 acceptance #4).
- Supersede, don't edit: an accepted ADR is frozen; record the new decision as ADR-00N with a `Supersedes` field.

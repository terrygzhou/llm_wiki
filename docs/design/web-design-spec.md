# LLM-Wiki Web Design Spec (P2)

Status: ready for Chief Engineer review · Owner: UI Designer · Links: [EYWA-53](EYWA-53), parent [EYWA-48](EYWA-48)
Upstream contracts: `docs/adr/ADR-001-service-storage-boundary.md`, `ADR-002-tauri-command-migration-map.md`, `ADR-003-web-backend-api-contract.md`
Token tooling: `docs/design/tokens.json` (machine-readable), `docs/design/tokens.schema.json`, `scripts/check-design-tokens.mjs`, `scripts/generate-tokens-audit.mjs`, `scripts/oklch-utils.mjs`

## 1. Scope

LLM-Wiki ships today as a Tauri desktop app. The refactor (parent EYWA-48) moves the runtime to a Node backend and the UI to a web app installable as a PWA. This spec defines:

- the responsive layout system and the desktop → web UX mapping (§3–§4),
- the design-token system and component conventions, CI-enforceable (§5, §10),
- the PWA manifest + icon system (§7),
- the accessibility bar (§8) and the state system (§9).

Out of scope: backend API shape (ADR-003), auth, pricing, marketing.

**Non-goals (dark-pattern guardrail):** no fake engagement, no autoplay media, no data collection beyond task needs (data minimization). The PWA is an offline-capable work surface, not a marketing funnel.

## 2. Principles (lenses applied)

| Lens | Application in this spec |
|---|---|
| Progressive disclosure + Hick's Law | 7 nav views on desktop; mobile collapses to 4 tabs + overflow (§3.4). Power views (Graph, Lint, Review) stay one tap away, not buried. |
| Jakob's Law / Recognition over Recall | Shell keeps the desktop mental model: left rail (icons + labels on desktop), content zone, per-view settings. Users moving from desktop must not relearn navigation. |
| Fitts's Law | Touch targets ≥ 44×44 px on mobile; primary actions (New chat, Ask) placed in thumb zone (bottom 30 % of viewport). |
| Doherty threshold (<400 ms) | All PWA interactions are local until a network call; perceived performance via skeletons + optimistic UI for edits (§9). |
| Forgiveness (Norman) | Destructive actions (delete project, clear history, drop vector store) always confirm with an undo affordance where the backend supports it; confirm on discard, recover on delete. |
| Aesthetic-Usability effect | Visual-craft bar: hierarchy, spacing scale, no programmer-default states. Empty/loading/error states get the same polish as the happy path (§9). |
| Tesler's Law | Complexity moved to the backend/UI framework, not the user: no manual file paths, no watch-config UIs in v1 — the PWA inherits the desktop's simplified UX. |
| Peak-End rule | Chat completion (peak) and project hand-off (end) get dedicated result-summary UI, not a raw log tail. |

## 3. Layout system

### 3.1 Viewport model

| Band | Width | Shell |
|---|---|---|
| Mobile | < 768 px (design at 390 × 844) | Single column; bottom tab bar; top app bar with project switcher; drawers for Settings/overflow (§3.4). |
| Tablet | 768–1279 px | Icon rail (no labels) + content; settings as a right sheet; panels (activity, preview) collapse to accordions. |
| Desktop | ≥ 1280 px (design at 1440 × 900) | 3-zone shell: left rail (48 px icons, 240 px expanded on hover) + main content + contextual right panel (preview/activity, auto-hide). |
| Ultra-wide | ≥ 1920 px | Content zone caps at 1200 px, centered; right panel pinned. No stretching of chat bubbles (max-width 720 px). |

Density is **dashboard-tight, form-roomy**: wiki/editor and search views use compact 8 px rhythm; chat and settings use 16–24 px rhythm (Pareto: the 80 % of time is chat + wiki).

### 3.2 App shell (desktop)

```
┌──────┬───────────────────────────────────────┬──────────────┐
│ rail │ toolbar: project switcher · view tabs │ preview /   │
│ 48px │ · search · agent status chip          │ activity    │
│ +    ├───────────────────────────────────────┤ (360 px,    │
│ 240  │ main content (per-view)               │ auto-hide)  │
│ hover┴───────────────────────────────────────┴──────────────┘
```

- **Left rail** (replaces desktop icon-sidebar): 7 views + Settings + Project menu. Collapsed = 48 px icons-only (Tooltips per §6); hover expands to 240 px with labels (no animation jank: transform/opacity only, 120 ms, ease-out).
- **Toolbar**: project switcher (primary control, Von Restorff: the only non-icon element), per-view action group, agent status chip (idle/thinking/error — persistent, never a toast).
- **Right panel**: preview (md/image/chart) and activity (file sync, ingest jobs) — the desktop's preview-panel + activity-panel ports. Auto-hides on mobile; pinned on desktop with a collapse handle.

### 3.3 View map (desktop nav items → web)

| View | Desktop component | Web notes |
|---|---|---|
| Chat | `chat-panel` + `chat-input` | Mobile: input bar docked above tab bar (safe-area inset); thread list in a drawer. |
| Wiki | `wiki-editor` + `file-preview` | Mobile: single-pane; file tree is a drawer from the top-left; editor toolbar collapses to 2 rows (primary row always visible). |
| Sources | `sources-view` + `sources-panel` | Mobile: list → detail push navigation (no dual pane). |
| Search | `search-view` | Identical; results are single-column at all widths (recognition over recall: keep one result language). |
| Graph | `graph-view` | Mobile: pan/zoom canvas + bottom-sheet legend. |
| Lint | `lint-view` | Mobile: accordion groups (errors/warnings/infos). |
| Review | `review` (project review) | Mobile: checklist with progress; sticky "n remaining" bar. |
| Settings | `settings-view` + 6 sections | Web: right sheet (desktop) / full-screen modal (mobile); sections stay one level deep (no nested IA — Occam). |

### 3.4 Mobile chrome (390 × 844)

- **Top app bar (56 px)**: project switcher (menu), agent status dot, theme toggle.
- **Bottom tab bar (56 px + safe area)**: Chat · Wiki · Sources · More. `More` opens a sheet with Search, Graph, Lint, Review, Settings (Hick: 4+5 beats 9 options at 11 px labels; the 5 secondary items are lower-frequency — serial position / 80-20).
- Primary input (chat) docks **above** the tab bar; no in-tab-bar actions (thumb-zone purity).
- Drawers: file tree (left, 80 % width), thread list (left), preview (full-screen sheet).
- No horizontal scrollbars in v1; graph view is the only scrollable canvas.

## 4. Desktop capability → web mapping

Mapping rules: every Tauri API the UI touches today gets a named web equivalent **or** an explicit v1 omission (with user-impact note). Backend hosts the capabilities per ADR-001/ADR-003; the PWA is a thin client.

| Desktop capability | Web equivalent | Where |
|---|---|---|
| System tray (hide/quit; `tray.rs`, close-to-tray) | **Omit tray.** Close tab = close app; session state is persisted (localStorage + backend). Background agent turns: if a turn is running when the tab closes, the backend **finishes it server-side** and the PWA shows a "3 results ready" badge on reopen (Zeigarnik-friendly, no loss). `beforeunload` warning only when an *unsaved draft* exists (forgiveness: never block, always recover). | `app-layout` close behavior port |
| Autostart (`tauri_plugin_autostart`) | **PWA install prompts** (Chrome/Edge installable state; iOS "Add to Home Screen" first-run hint on first visit). Install = the web-native autostart. No background autostart in v1 (no push-based idle work). | first-run sheet |
| Native dialogs (`tauri_plugin_dialog`: confirm close, warning) | In-app modals (`<Dialog size="md">`): project delete → confirm with typed project name (destructive guard, Norman constraints); close-dirty → inline banner, not modal (less interruption, same safety). | `dialog-host` port |
| Window controls / close behavior | No window chrome in web. Title bar height token (`--window-titlebar-height`) is **desktop-only**: web shell sets it to 0 px; the CSS keeps the token so desktop CSS keeps rendering (recorded in tokens.json). | `app-layout.tsx` |
| File watching (`file_sync`: notify-based project watcher + change queue) | **Filesystem Access API** (Chromium/Edge, and Safari 18+): user opens a project folder via the folder picker once; the PWA reads the dir handle and uses `FileSystemDirectoryHandle.queryPermission` + the backend's inotify poll for change detection. The backend remains the source of truth for the change queue (ADR-001: services on the Node backend, storage in the user's chosen folder). Firefox/Safari-gap fallback: backend-poll every 5 s + "Sync now" button (graceful degradation, no broken UI). | `project-file-sync.ts` port |
| Project open/create (`project.rs`: native folder picker) | Folder picker (Filesystem Access API) + backend `POST /projects` (ADR-003). Mobile: projects are synced by the backend (mobile is a read/research surface in v1 — editing happens on the machine that owns the folder). | `project-store.ts` port |
| Auto-update check (`update-check.ts`) | PWA updates are the browser's job (SW swap). Keep the manual "check for update" in Settings as a re-install/refresh CTA. No updater UI. | `about-section` |
| Native menu / shortcuts | Keyboard shortcuts kept (⌘K command palette — **add**, PWA has no menus; the palette covers all view jumps + top actions). | new: command palette |
| Clipboard watcher (`clip-watcher.ts`) | Omit in v1 (desktop only; needs a daemon). The web ingest path is: URL import + manual paste + folder sync. | `ingest/clip-watcher.ts` (skip port) |
| Local API server (`tauri-fetch.ts` → user's HTTP fetch) | The PWA talks to the **web backend** (ADR-003 contract) over `fetch` on the same origin. `getHttpFetch()` abstraction becomes `apiFetch()` with the same error surface. | `tauri-fetch.ts` port |
| CLI agent transport (claude/codex) | No change to UI; backend runs the CLI; chat view is transport-agnostic. | out of UI scope |

**Capabilities matrix (PWA):** online-first; offline = read wiki sources + view cached chat (SW precache of app shell + wiki markdown fetched on demand, opaque-cache TTL 24 h); no offline writes in v1 (queue-and-sync is a P3 candidate).

## 5. Design tokens (single source of truth)

The token set lives in `src/index.css` (`:root` / `.dark`) — Tailwind 4 `@theme inline` + shadcn `base-nova`, oklch() colors. The machine-readable extract is **`docs/design/tokens.json`** (34 tokens, schema `docs/design/tokens.schema.json`), verified by **`npm run check:design`** in CI (5 gates: shape, CSS↔JSON sync both directions, off-scale dimension audit, WCAG AA contrast audit, manifest colors).

### 5.1 Color (oklch, in-gamut, AA-audited — see `tokens.json → audit`)

Semantic scale (light → dark value, WCAG ratio for body text on background: light 19.80:1, dark 18.63:1 — both AA/AAA pass):

| Token | Light | Dark |
|---|---|---|
| background | oklch(1 0 0) = #FFFFFF | oklch(0.16 0.005 260) = #0C0D0F |
| foreground | oklch(0.145 0 0) = #0A0A0A | oklch(0.985 0 0) = #FAFAFA |
| primary | oklch(0.205 0 0) = #171717 | oklch(0.922 0 0) = #E5E5E5 |
| secondary / muted / accent | oklch(0.97 0 0) = #F5F5F5 | oklch(0.269 0.005 260) = #252629 |
| destructive | oklch(0.577 0.245 27.325) = #E7000B | oklch(0.704 0.191 22.216) = #FF6467 |
| sidebar | oklch(0.985 0 0) = #FAFAFA | oklch(0.18 0.005 260) = #101214 |
| sidebar-primary | oklch(0.205 0 0) | oklch(0.488 0.243 264.376) = #1447E6 (active item) |
| ring | oklch(0.708 0 0) = #A1A1A1 | oklch(0.556 0 0) = #737373 |

Charts keep the 5-step grayscale scale (`--chart-1…5`) — colorblind-safe by construction (chroma-neutral); destructive red is the only hue in the system (color-independence: no meaning encoded by hue alone).

**Rule: no one-off color values.** New need → new token in `:root`+`.dark` + tokens.json (system-level change, called out in the PR).

### 5.2 Type scale

Geist Variable (already loaded). Base 14 px/1.6 (0.875rem/1.4rem body via `text-sm` default on dense surfaces; 16 px base for wiki prose).

| Step | Size/LH | Use |
|---|---|---|
| caption | 10/16 (`--text-caption`, **new token**, registered in `@theme` + `:root`) | panel labels, badges, kbd hints — replaces all off-scale `text-[10px]` (108 sites normalized in this change) |
| xs | 12/16 | button sm, secondary meta |
| sm/base | 14/1.6 | UI default (chat, lists, controls) |
| lg | 18/1.5 | view titles |
| xl/2xl | 20/24, 24/28 | wiki headings (chat-markdown h1 1.45rem keeps its own scoped scale — document vs. UI scales are distinct, intentional) |

Off-scale values removed by this spec's PR: `text-[10px]`→`text-caption` (108), `text-[11px]`→`text-xs` (16), `text-[0.8rem]`→`text-xs` (button sm), `ring-[3px]`→`ring-4` (scroll-area focus), `rounded-[2px]`→`rounded-sm` (tooltip arrow).

### 5.3 Radius / spacing / shadow / motion

- **Radius:** base `--radius: 0.625rem` (10 px), scale `sm 6 · md 8 · lg 10 · xl 14 · 2xl 18` (calc multiples already in CSS). Token-driven caps `rounded-[min(var(--radius-md),12px)]` on button sizes are allowed (gate treats `var(`/`calc(` values as token-driven).
- **Spacing:** Tailwind 4 default scale (4 px base) — all gutters on 8 px multiples; no 7 px strays. The gate (`check:design`) flags off-scale literals in `src/components/ui/**` and `layout/**`.
- **Shadow:** shadcn elevation set only (popover/modal: `0 4px 12px rgba(0,0,0,.12)`); no per-component custom shadows.
- **Motion:** single easing token (`cubic-bezier(.2,0,0,1)` ~200 ms) for enter/exit; hover 120 ms; all motion transform/opacity only; `prefers-reduced-motion` collapses everything to instant (WCAG 2.3.3).

## 6. Component conventions (shadcn base-nova, explicit handoff)

Handoff language for P3 — name the primitive, the size variant, the tokens:

- **Dialog**: `<Dialog size="md">` for confirms; `space-4` padding; `text-secondary` helper copy; one primary CTA, left-aligned cancel (destructive CTA right, `variant="destructive"`).
- **Command palette** (new, K): `CommandPrimitive` combobox, 560 px max, grouped (Views / Actions / Settings), `space-2` groups, kbd hints use `text-caption` + `bg-muted` rounded-sm.
- **Bottom tabs / rail**: `size-11` (44 px) targets on mobile, icon 20 px + 11 px caption label; active = `bg-accent` + `text-foreground` + 2 px `bg-primary` indicator bar (Von Restorff on the rail).
- **Sheet** (mobile settings, More menu): full-bleed on mobile, 480 px right-anchored on desktop; `bg-background`, no backdrop blur (perf).
- **Agent status chip**: persistent, top-right of toolbar; states idle/thinking/streaming/error with `bg-muted`/`bg-primary`/`bg-destructive/10`; text label always visible (no icon-only state — color independence).
- **Skeletons**: `animate-pulse bg-muted` blocks matching final layout (wiki editor: tree + toolbar + 3 md blocks; chat: 3 bubbles). Shown <300 ms only (Doherty: spinner beats skeleton past 400 ms).
- **Empty states**: one illustration-free pattern: centered 20 px icon in `bg-muted` rounded-lg, one `text-sm` line (`text-foreground`), one `text-caption` sub-line (`text-muted-foreground`), single CTA `variant="secondary"` size sm. (No fake content, no stock art.)
- **Toasts**: bottom-center (desktop) / above tab bar (mobile), auto-dismiss 4 s, max 3 stacked, `bg-popover` shadow popover.

## 7. Icons + PWA manifest

**Icon system**: single mark = the LLM-Wiki wordmark "L" + book glyph (current `public/` assets; P3 produces the raster set). PNGs: 48, 72, 96, 128, 144, 192, 512 (+ 512 `maskable` with 20 % safe-zone padding). SVG (`purpose: "any"`). No emoji icons in the shell (Fitts + platform convention: Lucide 20 px, 1.5 px stroke — already the desktop set).

**`manifest.webmanifest`** (values derived from the token audit; regenerate via `npm run generate:tokens`):

```json
{
  "name": "LLM Wiki",
  "short_name": "LLM-Wiki",
  "description": "Private AI research workbench — your wiki, your rules.",
  "start_url": "/",
  "display": "standalone",
  "orientation": "any",
  "background_color": "#FFFFFF",
  "theme_color": "#FFFFFF",
  "categories": ["productivity", "reference"],
  "icons": [ /* 48/72/96/128/144/192/512 any + 512 maskable */ ],
  "shortcuts": [
    { "name": "New chat", "url": "/?view=chat" },
    { "name": "Search", "url": "/?view=search" }
  ]
}
```

Dark-mode install theme is handled by the browser (theme-color follows `--background` of the active theme in the app; manifest carries light values as the install-time default).

**iOS**: `apple-touch-icon` 180, `apple-mobile-web-app-capable`, `status-bar-style: black-translucent` (dark) — the mobile PWA *is* the tablet/laptop surface on iOS; iOS folder access is limited, so iOS = read/review surface in v1 (state this in the install hint, no broken promises).

## 8. Accessibility bar (WCAG 2.1 AA, enforced)

- **Contrast**: every semantic pair in both themes ≥ 4.5:1 — verified in `tokens.json → audit` (CI gate; light worst pair `muted-foreground/background` = 4.74:1 PASS).
- **Targets**: ≥ 44 × 44 px mobile (rail items 44; tab bar 56 px total height); desktop hover-targets ≥ 32 px.
- **Keyboard**: full shell keyboard-navigable; palette ⌘K; views switchable via arrow keys in the rail; focus-visible ring = `ring` token (3 px, never removed).
- **Color-independence**: status uses icon + text + color together; charts grayscale; destructive never signaled by hue alone (button label "Delete" + destructive color).
- **Reading level**: UI copy plain language, sentence case, no jargon in actions ("Sync now", not "Reconcile file queue").
- **Reduced motion**: honored globally (§5.3).
- **Screen readers**: rail = `nav` with `aria-label` per view; tab bar `role="tablist"`; agent status chip `role="status"` (aria-live polite) so streaming state is announced, not spammed (updates throttled to state *changes*).

## 9. State system (forgiveness-first)

| State | Pattern |
|---|---|
| Loading | skeletons (wiki/editor/search) · inline spinner in buttons (no double-click disable) · chat: streaming tokens (perceived <400 ms feedback) |
| Empty | §6 empty pattern; first-run = one screen, 3 CTA max (open folder / import URL / sample project) |
| Error | inline, near the failing control, `text-destructive` + retry CTA; global errors = banner, not modal; never red on white without text |
| Offline | banner "Offline — showing cached wiki" (`bg-muted`); write actions disabled with reason (Tesler: say why, not "disabled") |
| Conflict (folder changed under watch) | non-blocking banner: "3 files changed outside the app — Refresh" (undo semantics: the app never auto-overwrites user files) |

## 10. CI-enforceable token form (the deliverable gate)

`npm run check:design` (node, zero deps) — 5 gates:
1. `tokens.json` shape (schema `docs/design/tokens.schema.json`).
2. Every token present in **both** `:root` and `.dark` with identical values (theme-independent tokens marked `"(inherited)"`).
3. No CSS custom property in `:root`/`.dark` unrecorded in tokens.json.
4. No off-scale literal dimensions in `src/components/ui/**` + `layout/**` (`var(`/`calc(` values are token-driven and allowed).
5. WCAG AA contrast audit (all 10 semantic pairs × 2 themes, ratios in tokens.json) + manifest hex colors present.

Regenerate after CSS changes: `npm run generate:tokens`. The oklch → sRGB converter (`scripts/oklch-utils.mjs`) is validated against browser-computed colors (Firefox ground truth, 8/8 exact on 2026-11-29).

**Acceptance criteria (P3 to hit):**
- [ ] `npm run check:design` green in CI (new job, ~5 s).
- [ ] PWA installable in Chrome/Edge; manifest validates (web.dev).
- [ ] Screenshots at 1440×900 + 390×844, light + dark, filed with the PR.
- [ ] Lighthouse a11y ≥ 95 on the shell (no JS needed for a11y structure).

## 11. Residual risks & P3 notes

- Filesystem Access API permission re-prompt on each browser session (Chromium) — mitigated by `queryPermission` silent-upgrade; UX copy prepared ("Reconnect folder" CTA in the Sources view banner).
- Firefox has no folder-access in v1 → Sources view degrades to backend-poll sync only (documented in the view's footer, 1 line).
- 512 maskable icon: 20 % safe-zone — P3 design task (rasterize from vector, no hand-pixel).
- `--text-caption` literal duplicated between `:root` and `@theme inline` (documented in CSS comment; keep in sync).

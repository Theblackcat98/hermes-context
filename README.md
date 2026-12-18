# hermes-context

A Hermes Desktop / Webapp plugin that shows what Hermes actually injects into a chat, in the
same layout as OpenCode Desktop's **Context** tab: header ring + gauge, proportional usage
treemap, growth-over-time strip, and a two-group ledger (Session vs Setup & rules) with
drilldown and a raw-context viewer.

> **Also in this repo:** `token-lens/` — the Token Lens Webapp/Desktop page in the same
> OpenCode Context design language, plus an **original read-only backend** for it
> (`backend/dashboard/plugin_api.py`): windowed summaries, the calibrated category
> decomposition, stacked time series, per-model totals, per-session drilldowns and
> deterministic reduction findings computed straight from the recorder's `token_lens.db`
> (billed = input + output + cache_read + cache_write; a call is *exact* when the recorder
> calibrated its estimates against provider usage). No LLM: the AI-evaluated suggestion
> engine, the suggestion lifecycle (mark-done / dismiss / acted-on measuring / refresh
> runs) and the transcript backfill are upstream features and are deliberately not
> included. Recording still comes from the upstream recorder hooks — install `token-lens`
> from the Hermes plugin catalog (or your fork) first, then let `./install.sh` overlay
> this repo's UI + backend on top of it.


Nothing here calls a model provider. The backend is a read-only pass over the active profile's
`state.db` (stored system prompt, tool pin, messages) plus Hermes' own
`session.context_breakdown` RPC for the live gauge.

## What it shows

- **Header** — `~35% · ~353k / 1M · Cache hit 97.73%`. The cache figure is a button that
  toggles the chart's Cache mode; its tooltip carries the read / fresh / write tokens and
  request count. **Raw** opens the raw-context dialog; the download button exports the
  session snapshot as JSON.
- **Compaction rail** — 4px proportional segments per bucket with a notch at the profile's
  auto-compact threshold (`compression.threshold` in `config.yaml`).
- **Context used** — squarified treemap of the buckets below. Buckets under 1.8% fold into an
  **Other** / **Setup** tile; click a tile to filter the rest of the page, hover to
  cross-highlight.
- **Added over time** — per-assistant-turn prompt growth. **Added** (delta per step), **Total**
  (cumulative prompt), **Cache** (session hit rate, reads and last request).
- **Ledger** — two groups with totals:
  - **Session** — Messages · Thinking · Shell · Files · Code Mode · Subagents · Web · Other tools
  - **Setup & rules** — System · Runtime guidance · Project rules · Skills · Memory ·
    Tool catalog · MCP instructions · Environment
  Click a row to expand its largest items; click an item to open that exact block verbatim in
  the **Raw context** dialog (All / Setup / Session filters, search, copy).

## Interactions (ported from the opencode sources)

- Explicit hover state machine with a **115 ms leave-grace** (60 ms in the raw modal), so
  sweeping across tiles, rail segments, bars and ledger rows never flickers.
- **Two-tier dimming** everywhere: hover-dim vs selection-dim with the opencode alphas
  (tiles .62/.42, rows .70/.54, rail .36/.28, bars .30); the focused rail segment and chart
  bars flip to the inverse ink.
- Hover fill transitions .18 s (tiles/rows), .14 s (drilldown rows), .12 s (buttons/chips),
  instant in the raw rail, plus press feedback; `prefers-reduced-motion` disables all of it.
- The header **cache button toggles the chart's Cache mode** (tap again → Added); the
  read/fresh/write/requests breakdown rides the tooltip. **Raw** dims while the dialog loads.
- Ledger drilldown rows reveal a chevron on hover; "Show N more" and "Largest X of Y" are
  full-width hover rows; the Unattributed row expands an explanatory note instead of Raw.
- **Raw context dialog**: proportional **wire-order tape** with slot dividers — segments grow
  6→10→12 px on hover/selection with a readout line (label · tokens · offset %); click a
  segment to jump (auto scroll-into-view); **‹ ›** step through parts and auto-reset the
  filter when the target is hidden; setup/session group headers carry counts and tokens;
  entrance fade/scale animation; Esc and backdrop-click close.

## Buckets

**Setup & rules** come from the session's stored system prompt (`sessions.system_prompt` /
`system_prompts`) and tool pin (`sessions.tool_names` → tool schemas in `system_prompts`):

| id | label | contents |
| --- | --- | --- |
| `baseline` | System | identity / preamble before the first known section |
| `guidance` | Runtime guidance | tool-use enforcement, execution discipline, finishing-the-job, tool persistence, steering |
| `rules` | Project rules | `# Project Context` files (`.hermes.md` / `AGENTS.md` / ...) and `Operating Policy` |
| `skills` | Skills | `<available_skills>` index lines, one item per skill |
| `memory` | Memory | USER PROFILE, MEMORY, memory-provider (Hindsight) block |
| `catalog` | Tool catalog | each built-in tool schema |
| `mcp` | MCP instructions | `mcp_*` tool schemas (+ MCP block if present) |
| `env` | Environment | profile/session info lines and the runtime environment block |

**Session** comes from active `messages` rows:

| id | label | source |
| --- | --- | --- |
| `chat` | Messages | user + assistant content |
| `reasoning` | Thinking | `reasoning` / `reasoning_content` |
| `shell` | Shell | `terminal` |
| `files` | Files | `read_file`, `write_file`, `patch`, `search_files` |
| `codemode` | Code Mode | `execute_code` |
| `subagents` | Subagents | `delegate_task` |
| `web` | Web | `web_search`, `web_extract`, `browser_exec` |
| `tools` | Other tools | everything else |

`Unattributed` is the residual between the gauge's used tokens and the sum of buckets.

Token counts use the same rough estimator as Hermes' `/context` breakdown
(`ceil(UTF-8 bytes / 4)`, CJK codepoints = 1). Rows are scaled to the provider total when a
measured gauge is available.

## Install

Requirements: Hermes Agent with `state.db` (`~/.hermes/state.db`, or `$HERMES_HOME`), and a
Webapp / Desktop surface to view it.

```sh
git clone https://github.com/Theblackcat98/hermes-context.git
cd hermes-context
./install.sh
```

`install.sh` copies

- `desktop/plugin.js` → `$HERMES_HOME/desktop-plugins/hermes-context/plugin.js`
- `backend/*` → `$HERMES_HOME/plugins/hermes-context/`

Then enables the backend plugin (`hermes plugins enable hermes-context`; requires it in
`plugins.enabled` so `/api/plugins/hermes-context/*` is allowed to mount). Open the Webapp /
Desktop app and pick **Context** in the sidebar (or ⌘K → *Open Context*).

Manual install is the same copy — the desktop half loads from
`$HERMES_HOME/desktop-plugins/<id>/plugin.js` and the FastAPI router mounts from
`$HERMES_HOME/plugins/<id>/dashboard/plugin_api.py` on its first request.

## API

Mounted at `/api/plugins/hermes-context/`:

- `GET /health` — `{ok, db, time}`
- `GET /sessions?limit=30` — recent sessions (`include_subagents=1` to include subagent runs, `q=` to search)
- `GET /session/{sid}` — snapshot: `setup[]`, `session_buckets[]`, `steps[]`, `cache`,
  `cache_clock`, `estimated_total`, `gauge`, `session`
- `GET /session/{sid}/raw?group=setup|session&bucket=<id>` — verbatim parts (system blocks,
  tool schemas, messages) capped at 120k chars per part and 3 MB per response

`sid` is the durable session id from `state.db` (what `host.state.focusedStoredSessionId`
returns). When the selected session is the focused chat, the page also calls
`host.request('session.context_breakdown', { session_id: focusedRuntimeId })` and uses Hermes'
own `context_used` / `context_max` / `context_percent` / `context_source` as the gauge.

## Plugin SDK surface used

Desktop half (`desktop/plugin.js`, plain ESM, no build step):

- imports only `react` and `@hermes/plugin-sdk`
- registers `ROUTES_AREA` (`/hermes-context`), `SIDEBAR_NAV_AREA` (label **Context**) and
  `PALETTE_AREA` (command `hermes-context.open`)
- backend calls go through `ctx.rest('/session/...')`; live state via
  `host.state.focusedStoredSessionId` / `focusedSessionId` / `busy` and `host.request`

Backend half (`backend/dashboard/plugin_api.py`): a FastAPI `APIRouter`, stdlib + FastAPI only.
Reads `state.db` with `mode=ro`; never writes.

## Development notes

- The Webapp loads desktop plugins asynchronously a few seconds after page load and a reload
  lands on `#/` — click the **Context** nav row instead of trusting a cold deep link.
- Editing `plugin_api.py` does not reload the mounted FastAPI routes. Force a remount without
  restarting the gateway:
  `POST /api/dashboard/agent-plugins/activate` (session cookie) with
  `{"name":"hermes-context","home":"$HERMES_HOME"}`. The reply may say
  "Plugin did not load in the backend" — the remount still happens.
- The Webapp's global button CSS can set a touch-target `min-height: 44px` on coarse-pointer
  viewports. The page scopes a reset (`.hc-root button, .hc-dialog button { min-height:0!important; ... }`)
  because the treemap tiles are absolutely positioned buttons that must be able to be 20px tall.
- Treemap bar heights scale against the **binned** max, not the per-step max, once steps
  outnumber columns.

Inspired by OpenCode Desktop's Context tab (`packages/desktop/plugins/context` in
anomalyco/opencode, MIT). Not affiliated with OpenCode.

## License

MIT — see [LICENSE](LICENSE).

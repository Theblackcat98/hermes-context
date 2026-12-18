/**
 * Token Lens — Hermes Desktop Plugin SDK page, restyled to the OpenCode
 * "Context" design language used by the hermes-context plugin.
 *
 *   $HERMES_HOME/desktop-plugins/token-lens/plugin.js
 *
 * Data still comes from the agent plugin's existing backend (token-lens/
 * dashboard/plugin_api.py, mounted at /api/plugins/token-lens/) through
 * `ctx.rest`. No new endpoints, no build step, no backend changes.
 *
 * What changed vs the previous port (visual only — the information
 * architecture keeps the approved D-decisions):
 *   - OpenCode Context visual system: 13px base type, hero header with a
 *     cache-hit ring, 4px proportional rail, ghost buttons, .5px ledger
 *     rows, chip selectors, dotgrid chart cards, dialog modals, skeletons,
 *     prefers-reduced-motion, 640/420px collapse
 *   - "Where tokens go" is now a squarified treemap in a tray (same
 *     Bruls-Huizing-van Wijk layout as hermes-context), with the same
 *     two-tier hover/selection dimming; D14 palette slots unchanged
 *   - suggestion siblings, acted-on strip and by-model all render as
 *     Context-style ledger rows instead of tables/cards
 *   - session drilldown moved into a Context-style dialog
 *   - window pills moved into the topbar as chips (they still scope
 *     analytics only; the suggestion block stays window-independent)
 *   - button min-height reset carried over from the hermes-context QA fix
 *     (mobile host inflation) and the dark-text-on-accent rule for primary
 *     buttons (--ui-accent is near-white in dark themes)
 */

import { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  PALETTE_AREA,
  ROUTES_AREA,
  SIDEBAR_NAV_AREA,
  host,
  useQuery,
  useQueryClient
} from '@hermes/plugin-sdk'

// Bound in register(). Every component reaches the backend through this —
// ctx.rest is scoped to /api/plugins/token-lens by construction.
let rest = null

// ── strings (single module, utility tone) ─────────────────────────────────
const S = {
  tabTitle: 'Token Lens',
  wasteMapHeading: 'Where tokens go',
  overTimeHeading: 'Tokens over time',
  byModelHeading: 'By model',
  calibBadge: 'calibrated',
  estBadge: '~estimated',
  exactBadge: 'exact',
  emptyWindow: 'No recorded calls in this window yet',
  firstRunTitle: 'No data recorded yet.',
  firstRunBody: 'Run a Hermes session — or import your last 30 days.',
  firstRunButton: 'Import 30 days of history',
  recorderBanner: "Token Lens isn't recording — restart your gateway/CLI session (hooks load at process start).",
  breakerBanner: 'Recording paused after repeated errors — see /health.',
  gatePreData: (n, min) => `Findings appear after ${min} recorded sessions — ${n}/${min} so far.`,
  gateSplit: (n, min) =>
    n >= min
      ? 'Deterministic findings below · AI-evaluated suggestions active'
      : `Deterministic findings below · AI-evaluated suggestions unlock at ${min} sessions (${n}/${min})`,
  refreshQueued: 'refresh queued — runs at next session activity',
  copied: 'Copied ✓',
  copyPlan: 'Copy plan',
  dismiss: 'Dismiss',
  markDone: 'Mark done',
  actedHeading: 'Acted on',
  actedObservedLabel: 'change since acted',
  measuring: (n, need) => `measuring… (${n} of ${need} sessions)`,
  noBaseline: 'no pre-action baseline',
  dailyHeading: 'Daily tokens by category',
  perSessionHeading: 'Tokens by session',
  hatchedLegend: 'hatched = estimated',
  errorRetry: "Couldn't load · Retry",
  suggUnavailable: "Couldn't load suggestions",
  dbNewer:
    'Token Lens database was written by a NEWER plugin version. Upgrade the plugin (git pull + restart) or remove ~/.hermes/token_lens.db.'
}

// ── number formatting (hermes-context style) ──────────────────────────────
function fmtTok(n) {
  n = Number(n) || 0
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '') + 'M'
  if (n >= 1e4) return Math.round(n / 1e3) + 'k'
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k'
  return String(Math.round(n))
}
function fmtInt(n) {
  return (Number(n) || 0).toLocaleString()
}
function fmtPct(frac) {
  const p = frac * 100
  if (p > 0 && p < 1) return '<1%'
  return Math.round(p) + '%'
}
const errText = e => String((e && (e.message || e)) || 'unknown').replace(/^\d+:\s*/, '')
const is409 = e => Boolean(e) && (e.status === 409 || /(^|\D)409(\D|$)/.test(String(e.message || e)))

// ── D14 fixed palette slots (assignment pinned; unattributed always gray) ─
const CAT = {
  'history.user': { hue: 'hsl(215 60% 58%)', label: 'History (user)', icon: 'bubble' },
  'history.assistant': { hue: 'hsl(195 55% 55%)', label: 'History (assistant)', icon: 'bubble' },
  tool_results: { hue: 'hsl(130 45% 50%)', label: 'Tool results', icon: 'terminal' },
  'tool_schemas.mcp': { hue: 'hsl(270 50% 62%)', label: 'Tool schemas (MCP)', icon: 'plug' },
  'tool_schemas.builtin': { hue: 'hsl(320 45% 60%)', label: 'Tool schemas (built-in)', icon: 'list' },
  system_prompt: { hue: 'hsl(5 60% 58%)', label: 'System prompt', icon: 'sliders' },
  skill_loading: { hue: 'hsl(45 70% 52%)', label: 'Skills', icon: 'cap' },
  memory: { hue: 'hsl(170 50% 45%)', label: 'Memory', icon: 'stack' },
  output: { hue: 'hsl(95 40% 52%)', label: 'Output', icon: 'code' },
  reasoning: { hue: 'hsl(240 35% 60%)', label: 'Reasoning', icon: 'bulb' },
  unattributed: { hue: 'hsl(220 8% 55%)', label: 'Unattributed', icon: 'dots' },
  other: { hue: 'hsl(220 8% 45%)', label: 'Other', icon: 'dots' }
}
const SMALL_KEY = '__small'
const catOf = id => CAT[id] || { hue: 'hsl(220 8% 45%)', label: id, icon: 'dots' }
const hueOf = id => (id === SMALL_KEY ? 'hsl(220 10% 60%)' : catOf(id).hue)

function topLevelOf(cat) {
  if (!cat) return null
  if (cat.indexOf('tool_schemas.mcp') === 0) return 'tool_schemas.mcp'
  if (cat.indexOf('tool_schemas') === 0) return 'tool_schemas.builtin'
  if (cat.indexOf('tool_results') === 0) return 'tool_results'
  return cat
}

// inline 24×24 stroke icons (no external assets) — same set as hermes-context
function Icon({ name, size = 13, color, opacity = 1 }) {
  const paths = {
    terminal: ['M4 5h16v14H4z', 'M7.5 9.5l2.5 2.5-2.5 2.5', 'M12.5 14.5h4'],
    code: ['M9 7l-5 5 5 5', 'M15 7l5 5-5 5'],
    bulb: ['M9 18h6', 'M10 21h4', 'M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z'],
    bubble: ['M4 5h16v11H9l-5 4z'],
    cap: ['M3 9l9-4 9 4-9 4z', 'M7 11.5V16c1.4 1 3.2 1.5 5 1.5s3.6-.5 5-1.5v-4.5'],
    list: ['M5 7h14', 'M5 12h14', 'M5 17h14', 'M3 7h.01', 'M3 12h.01', 'M3 17h.01'],
    plug: ['M9 3v5', 'M15 3v5', 'M6 8h12v4a6 6 0 0 1-12 0z', 'M12 18v3'],
    sliders: ['M4 7h10', 'M18 7h2', 'M4 17h2', 'M10 17h10', 'M14 5v4', 'M8 15v4'],
    stack: ['M12 3l9 5-9 5-9-5z', 'M3 12l9 5 9-5', 'M3 16l9 5 9-5'],
    dots: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
    x: ['M6 6l12 12', 'M18 6L6 18'],
    chev: ['M9 6l6 6-6 6'],
    copy: ['M8 8h11v11H8z', 'M5 16V5h11']
  }
  const d = paths[name] || paths.dots
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: color || 'currentColor',
      strokeWidth: 1.6,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      style: { display: 'block', flexShrink: 0, opacity }
    },
    d.map((p, i) => h('path', { key: i, d: p }))
  )
}

// ── hover state machine (hermes-context / opencode tab_shared.js) ─────────
const HOVER_LEAVE_MS = 115
function useGraceHover(delay = HOVER_LEAVE_MS) {
  const [hov, setHov] = useState(null)
  const tRef = useRef(null)
  const enter = useCallback(
    id => {
      if (tRef.current) {
        clearTimeout(tRef.current)
        tRef.current = null
      }
      setHov(cur => (cur === id ? cur : id))
    },
    []
  )
  const leave = useCallback(
    id => {
      if (tRef.current) clearTimeout(tRef.current)
      tRef.current = setTimeout(() => {
        tRef.current = null
        setHov(cur => (cur === id ? null : cur))
      }, delay)
    },
    [delay]
  )
  const reset = useCallback(() => {
    if (tRef.current) {
      clearTimeout(tRef.current)
      tRef.current = null
    }
    setHov(null)
  }, [])
  useEffect(
    () => () => {
      if (tRef.current) clearTimeout(tRef.current)
    },
    []
  )
  return [hov, enter, leave, reset]
}

// ── styles: OpenCode Context design language, tl- prefix ──────────────────
const CSS = `
.tl-scroll{height:100%;overflow-y:auto;overflow-x:hidden;-webkit-overflow-scrolling:touch;}
.tl-root{
  --tl-text:var(--ui-text-primary,#e8e8ea);
  --tl-text2:var(--ui-text-secondary,#b9b9c0);
  --tl-text3:var(--ui-text-tertiary,#8a8a93);
  --tl-text4:var(--ui-text-quaternary,#66666e);
  --tl-line:var(--ui-stroke-tertiary,#2a2a2f);
  --tl-line2:var(--ui-stroke-secondary,#3a3a42);
  --tl-card:var(--ui-bg-secondary,var(--ui-bg-tertiary,#17171a));
  --tl-card2:var(--ui-bg-tertiary,var(--ui-bg-quaternary,#1d1d21));
  --tl-hover:var(--ui-control-hover-background,rgba(255,255,255,.06));
  --tl-active:var(--ui-control-active-background,rgba(255,255,255,.08));
  --tl-press:var(--ui-control-press-background,rgba(255,255,255,.12));
  --tl-accent:var(--ui-accent,#7c9cff);
  --tl-warn:var(--ui-yellow,#e2b341);
  --tl-danger:var(--ui-red,#e5534b);
  --tl-mono:var(--font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);
  color:var(--tl-text);font-size:13px;line-height:1.35;
  max-width:940px;margin:0 auto;padding:16px 22px 64px;box-sizing:border-box;
}
.tl-root *{box-sizing:border-box;}
.tl-root button,.tl-dialog button{min-height:0!important;min-width:0!important;font-family:inherit;line-height:inherit;}
.tl-root *:focus-visible{outline:2px solid var(--tl-accent);outline-offset:1px;border-radius:3px;}
.tl-num{font-variant-numeric:tabular-nums;}
.tl-muted{color:var(--tl-text3);}
.tl-topbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px;}
.tl-title{font-size:15px;font-weight:600;letter-spacing:-.01em;margin:0;}
.tl-chips{display:flex;gap:2px;}
.tl-chip{background:none;border:none;padding:2px 7px;border-radius:3px;font-size:11px;color:var(--tl-text4);opacity:.48;cursor:pointer;transition:background-color .12s ease,color .12s ease,opacity .12s ease;}
.tl-chip:hover{background:var(--tl-hover);color:var(--tl-text2);opacity:.8;}
.tl-chip:active{background:var(--tl-press);}
.tl-chip.on{color:var(--tl-text2);font-weight:500;opacity:.92;}
.tl-meta{font-size:11px;color:var(--tl-text4);margin-left:auto;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:46%;}
.tl-head{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:26px;}
.tl-head-l{display:flex;align-items:center;gap:7px;min-width:0;flex-wrap:wrap;}
.tl-hero{font-size:16px;font-weight:500;letter-spacing:-.02em;}
.tl-dot{width:3px;height:3px;border-radius:50%;background:var(--tl-text4);display:inline-block;}
.tl-head-r{display:flex;align-items:center;gap:2px;flex-shrink:0;}
.tl-btn{
  display:inline-flex;align-items:center;justify-content:center;gap:5px;height:24px;padding:0 8px;
  border:none;border-radius:4px;background:transparent;color:var(--tl-text3);font-size:11px;cursor:pointer;
  transition:background-color .12s ease,color .12s ease;
}
.tl-btn:hover{background:var(--tl-hover);color:var(--tl-text);}
.tl-btn:active{background:var(--tl-press);}
.tl-btn.primary{background:var(--tl-accent);color:var(--ui-bg-editor,#101010);font-weight:600;height:26px;padding:0 10px;font-size:12px;}
.tl-btn.primary:hover{filter:brightness(1.08);background:var(--tl-accent);color:var(--ui-bg-editor,#101010);}
.tl-btn.primary:active{filter:brightness(.92);}
.tl-btn.big{height:30px;padding:0 14px;font-size:12.5px;}
.tl-tag{font-size:10.5px;padding:1px 7px;border-radius:999px;border:1px solid var(--tl-line);display:inline-block;color:var(--tl-text3);white-space:nowrap;}
.tl-tag.exact{color:var(--tl-accent);border-color:color-mix(in srgb,var(--tl-accent) 55%,transparent);}
.tl-tag.est{color:var(--tl-warn);border-style:dashed;}
.tl-tag.risk-low{color:var(--tl-accent);border-color:color-mix(in srgb,var(--tl-accent) 55%,transparent);}
.tl-tag.risk-medium{color:var(--tl-warn);border-color:color-mix(in srgb,var(--tl-warn) 55%,transparent);}
.tl-tag.risk-high{color:var(--tl-danger);border-color:color-mix(in srgb,var(--tl-danger) 55%,transparent);}
.tl-rail{position:relative;height:8px;margin:8px 0 2px;flex-shrink:0;}
.tl-rail-track{position:absolute;left:0;right:0;top:2px;height:4px;border-radius:2px;background:var(--tl-card2);}
.tl-rail-segs{position:absolute;left:0;right:0;top:2px;height:4px;display:flex;gap:1px;align-items:center;overflow:hidden;border-radius:2px;}
.tl-rail-seg{height:4px;border-radius:1px;min-width:1px;flex-shrink:0;transition:opacity .18s ease,background-color .18s ease;}
.tl-sec{margin-top:16px;}
.tl-sec-h{display:flex;align-items:center;justify-content:space-between;gap:8px;height:22px;margin-bottom:4px;}
.tl-sec-t{font-size:12px;color:var(--tl-text2);letter-spacing:-.01em;}
.tl-work{display:grid;grid-template-columns:11fr 9fr;gap:24px;margin-top:12px;align-items:start;}
.tl-work>*{min-width:0;}
.tl-savings{font-size:22px;font-weight:600;letter-spacing:-.02em;color:var(--tl-text);}
.tl-sugg-title{font-size:14px;font-weight:500;letter-spacing:-.01em;margin:3px 0 5px;display:flex;align-items:center;gap:7px;flex-wrap:wrap;}
.tl-ev{font-size:12px;color:var(--tl-text3);}
.tl-ev + .tl-ev{margin-top:2px;}
.tl-plan{font-family:var(--tl-mono);font-size:11.5px;line-height:1.55;color:var(--tl-text2);
  background:var(--tl-card);border:.5px solid var(--tl-line);border-radius:6px;
  padding:8px 11px;margin-top:9px;white-space:pre-wrap;word-break:break-word;}
.tl-actions{display:flex;gap:6px;margin-top:9px;align-items:center;flex-wrap:wrap;}
.tl-map-tray{position:relative;padding:3px;border-radius:7px;background:var(--tl-card);border:.5px solid var(--tl-line);width:100%;box-sizing:border-box;}
.tl-map-inner{position:relative;width:100%;}
.tl-tile{position:absolute;padding:1px;border:none;background:none;cursor:pointer;border-radius:5px;}
.tl-tile-in{
  width:100%;height:100%;border-radius:4px;overflow:hidden;position:relative;padding:6px 7px;
  display:flex;flex-direction:column;justify-content:space-between;border:1px solid transparent;
  transition:background-color .18s ease,border-color .18s ease,box-shadow .18s ease,filter .15s ease;
}
.tl-tile:hover .tl-tile-in{filter:brightness(1.12);}
.tl-tile:active .tl-tile-in{filter:brightness(.88);}
.tl-tile.soft .tl-tile-in{box-shadow:inset 0 0 0 1.5px color-mix(in srgb,var(--tl-accent) 70%,transparent);}
.tl-tile-name{display:flex;align-items:center;gap:5px;min-width:0;}
.tl-tile-name span{font-size:11px;font-weight:500;letter-spacing:-.01em;color:var(--tl-text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.tl-tile-val{display:flex;align-items:baseline;gap:5px;white-space:nowrap;}
.tl-tile-pct{font-size:11px;color:var(--tl-text2);}
.tl-tile.tall .tl-tile-pct{font-size:14px;font-weight:500;color:var(--tl-text);letter-spacing:-.02em;}
.tl-tile-tok{font-size:10px;color:var(--tl-text3);}
.tl-tile-ico{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;}
.tl-tile-mini{position:absolute;left:0;top:0;right:0;bottom:0;padding:5px 6px;display:flex;flex-direction:column;justify-content:space-between;}
.tl-group{margin-top:14px;}
.tl-group-h{display:flex;align-items:center;justify-content:space-between;font-size:12px;color:var(--tl-text2);margin-bottom:4px;}
.tl-rows{border:.5px solid var(--tl-line);border-radius:6px;background:var(--tl-card);overflow:hidden;}
.tl-row{
  display:flex;align-items:center;gap:8px;width:100%;height:28px;padding:0 12px;border:none;background:none;
  color:var(--tl-text);font-size:13px;letter-spacing:-.01em;cursor:pointer;text-align:left;position:relative;
  transition:background-color .18s ease,opacity .18s ease;
}
.tl-row + .tl-row::before{content:'';position:absolute;left:0;right:0;top:0;height:.5px;background:var(--tl-line);}
.tl-row:hover,.tl-row.hov{background:var(--tl-hover);}
.tl-row:active{background:var(--tl-press);}
.tl-row.sel{background:var(--tl-active);}
.tl-row.dim1{opacity:.54;}
.tl-row.dim2{opacity:.70;}
.tl-row-lbl{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.tl-row-hint{font-size:11px;color:var(--tl-text3);white-space:nowrap;}
.tl-row-bar{width:96px;height:3px;border-radius:1.5px;background:var(--tl-card2);position:relative;flex-shrink:0;overflow:hidden;transition:opacity .18s ease;}
.tl-row-bar i{position:absolute;left:0;top:0;bottom:0;border-radius:1.5px;display:block;}
.tl-row-tok{width:64px;text-align:right;white-space:nowrap;}
.tl-row-pct{width:38px;text-align:right;white-space:nowrap;font-size:11px;color:var(--tl-text3);}
.tl-row-chev{color:var(--tl-text4);transition:transform .15s ease;flex-shrink:0;}
.tl-row-chev.open{transform:rotate(90deg);}
.tl-sub{padding:4px 12px 8px 33px;background:var(--tl-card);}
.tl-sub-row{
  display:flex;align-items:center;gap:8px;width:100%;min-height:25px;padding:2px 0;border:none;background:none;
  color:var(--tl-text2);font-size:12px;cursor:pointer;text-align:left;border-radius:4px;
  transition:background-color .14s ease,color .14s ease;
}
.tl-sub-row:hover{color:var(--tl-text);background:var(--tl-hover);}
.tl-sub-row:active{background:var(--tl-press);}
.tl-sub-dot{width:4px;height:4px;border-radius:50%;flex-shrink:0;}
.tl-sub-lbl{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.tl-sub-tok{color:var(--tl-text3);white-space:nowrap;}
.tl-gate{font-size:12px;color:var(--tl-text3);margin:8px 0 2px;}
.tl-status{border:.5px solid var(--tl-line);border-radius:6px;background:var(--tl-card);padding:22px 16px;text-align:center;color:var(--tl-text2);display:flex;flex-direction:column;align-items:center;gap:8px;margin-top:14px;}
.tl-status .t{color:var(--tl-text);font-weight:500;}
.tl-status .d{font-size:12px;color:var(--tl-text3);max-width:520px;}
.tl-status.warn{border-color:color-mix(in srgb,var(--tl-warn) 45%,transparent);}
.tl-status.danger{border-color:color-mix(in srgb,var(--tl-danger) 45%,transparent);}
.tl-warn{font-size:11px;color:var(--tl-warn);margin-top:6px;}
.tl-card{background:var(--tl-card);border:.5px solid var(--tl-line);border-radius:6px;padding:8px 10px 6px;}
.tl-dotgrid{background-image:radial-gradient(color-mix(in srgb,currentColor 11%,transparent) 1px,transparent 1px);background-size:9px 9px;background-position:center;}
.tl-chart{position:relative;display:flex;align-items:flex-end;gap:2px;height:72px;}
.tl-chart.sm{height:56px;}
.tl-bar{flex:1;min-width:1px;border-radius:1.5px 1.5px 1px 1px;position:relative;display:flex;flex-direction:column-reverse;overflow:hidden;border:none;background:none;padding:0;cursor:pointer;transition:opacity .15s ease;}
.tl-bar:disabled{cursor:default;}
.tl-bar.est::after{content:'';position:absolute;inset:0;background-image:repeating-linear-gradient(45deg,rgba(128,128,128,.35) 0 1px,transparent 1px 5px);pointer-events:none;border-radius:inherit;}
.tl-seg{width:100%;transition:opacity .15s ease;}
.tl-axis{display:flex;justify-content:space-between;gap:8px;font-size:10px;color:var(--tl-text3);margin-top:3px;}
.tl-axis span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.tl-axis .r{color:var(--tl-text2);}
.tl-acted-row{display:flex;align-items:center;gap:10px;width:100%;min-height:26px;padding:2px 12px;font-size:12px;color:var(--tl-text2);text-align:left;}
.tl-acted-row .t{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.tl-skel{background:var(--tl-line);opacity:.4;border-radius:4px;animation:tlp 1.2s infinite;}
@keyframes tlp{0%,100%{opacity:.32}50%{opacity:.14}}
.tl-backdrop{
  position:fixed;inset:0;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:20px;z-index:60;
  animation:tlFade .15s ease-out;
}
.tl-dialog{
  width:min(860px,100%);height:min(84vh,720px);background:var(--ui-bg-card,var(--ui-bg-elevated,#141416));
  border:1px solid var(--tl-line2);border-radius:10px;display:flex;flex-direction:column;overflow:hidden;
  box-shadow:0 24px 64px rgba(0,0,0,.5);color:var(--tl-text);
  animation:tlPop .18s cubic-bezier(.2,.8,.3,1);
}
@keyframes tlFade{from{opacity:0}to{opacity:1}}
@keyframes tlPop{from{opacity:0;transform:scale(.985) translateY(5px)}to{opacity:1;transform:none}}
.tl-dialog-h{display:flex;align-items:center;gap:8px;padding:10px 14px;border-bottom:1px solid var(--tl-line);flex-shrink:0;}
.tl-dialog-t{font-size:13px;font-weight:600;}
.tl-dialog-b{flex:1;min-height:0;overflow-y:auto;padding:6px 14px 14px;}
.tl-foot{margin-top:18px;font-size:10px;color:var(--tl-text4);display:flex;gap:12px;flex-wrap:wrap;}
@media (prefers-reduced-motion: reduce){
  .tl-root *,.tl-dialog,.tl-backdrop{transition:none!important;animation:none!important;}
}
@media (max-width:760px){
  .tl-root{padding:12px 12px 48px;font-size:12.5px;}
  .tl-meta{max-width:100%;margin-left:0;flex-basis:100%;}
  .tl-work{grid-template-columns:1fr;gap:14px;}
  .tl-row{padding:0 9px;gap:6px;height:30px;}
  .tl-row-bar{width:52px;}
  .tl-row-tok{width:52px;}
  .tl-chart{height:56px;}
}
@media (max-width:420px){
  .tl-row-bar{display:none;}
  .tl-tile-in{padding:5px;}
}
`

// ── squarified treemap (hermes-context / opencode tab_charts.js) ──────────
function layoutTreemap(items, x0, y0, w0, h0) {
  const out = []
  const list = items.filter(it => it.value > 0).sort((a, b) => b.value - a.value)
  const total = list.reduce((a, it) => a + it.value, 0)
  if (!list.length || total <= 0 || w0 <= 0 || h0 <= 0) return out
  function worstAspect(row, rowSum, side, remSum, remArea) {
    if (rowSum <= 0 || side <= 0 || remSum <= 0 || remArea <= 0) return Infinity
    const thickness = ((rowSum / remSum) * remArea) / side
    if (thickness <= 0) return Infinity
    let worst = 0
    for (const it of row) {
      const len = ((it.value / remSum) * remArea) / thickness
      const r = len > thickness ? len / thickness : thickness / Math.max(0.0001, len)
      if (r > worst) worst = r
    }
    return worst
  }
  let x = x0, y = y0, w = w0, hh = h0, remSum = total, idx = 0
  while (idx < list.length) {
    const horiz = w >= hh
    const side = horiz ? hh : w
    const remArea = w * hh
    const row = [list[idx]]
    let rowSum = list[idx++].value
    while (idx < list.length) {
      const cand = list[idx]
      const curW = worstAspect(row, rowSum, side, remSum, remArea)
      row.push(cand)
      if (worstAspect(row, rowSum + cand.value, side, remSum, remArea) <= curW) {
        rowSum += cand.value
        idx++
      } else {
        row.pop()
        break
      }
    }
    const frac = Math.max(0, Math.min(1, rowSum / Math.max(1e-9, remSum)))
    if (horiz) {
      const stripW = w * frac
      let cy = y
      for (const it of row) {
        const ih = hh * (it.value / Math.max(1e-9, rowSum))
        out.push({ item: it, x, y: cy, w: stripW, h: ih })
        cy += ih
      }
      x += stripW
      w = Math.max(0, w - stripW)
    } else {
      const stripH = hh * frac
      let cx = x
      for (const it of row) {
        const iw = w * (it.value / Math.max(1e-9, rowSum))
        out.push({ item: it, x: cx, y, w: iw, h: stripH })
        cx += iw
      }
      y += stripH
      hh = Math.max(0, hh - stripH)
    }
    remSum -= rowSum
  }
  return out
}

// buckets <1.8% fold into an Other tile (opencode computeSmallSet)
function buildMap(categories, mapW) {
  const entries = Object.entries(categories || {})
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1])
  const total = entries.reduce((a, [, v]) => a + v, 0)
  if (!entries.length || total <= 0) return null
  const denom = Math.max(1, total)
  const trayPad = 3
  const mapH = mapW >= 500 ? 96 : 88
  const innerW = Math.max(180, mapW - trayPad * 2 - 1)
  const known = []
  let smallSum = 0
  for (const [k, v] of entries) {
    if (v / denom < 0.018) {
      smallSum += v
      continue
    }
    known.push({ id: k, cat: k, label: catOf(k).label, value: v, share: v / denom, kind: 'cat' })
  }
  if (smallSum > 0 && smallSum / denom >= 0.008) {
    known.push({ id: 'c-small', cat: SMALL_KEY, label: 'Other', value: smallSum, share: smallSum / denom, kind: 'small' })
  }
  const rects = layoutTreemap(known, 0, 0, innerW, mapH)
  const tiles = rects.map(r => {
    const rw = Math.max(2, r.w - 2)
    const rh = Math.max(2, r.h - 2)
    const needW = Math.ceil(String(r.item.label).length * 7.2) + 34
    const tall = rw >= 90 && rh >= 56
    return {
      id: r.item.id,
      cat: r.item.cat,
      label: r.item.label,
      value: r.item.value,
      share: r.item.share,
      x: Math.round(r.x),
      y: Math.round(r.y),
      w: Math.max(2, Math.round(r.w)),
      h: Math.max(2, Math.round(r.h)),
      rw,
      rh,
      showName: rw >= needW && rh >= 24,
      showVal: rw >= 48 && rh >= 42,
      tall,
      mini: !(rw >= needW && rh >= 24) && rw >= 22 && rh >= 22
    }
  })
  return { tiles, mapH, total, denom, entries }
}

function Treemap({ categories, mapW, sel, hov, softFocus, onSel, onEnter, onLeave }) {
  const map = mapW > 0 ? buildMap(categories, mapW) : null
  if (!map) return h('div', { className: 'tl-muted', style: { padding: '14px 2px' } }, S.emptyWindow)
  const smalls = new Set(
    Object.entries(categories)
      .filter(([, v]) => v > 0 && v / map.denom < 0.018)
      .map(([k]) => k)
  )
  const hitOf = id => {
    if (!sel && !hov) return false
    const focus = sel || hov
    if (focus === SMALL_KEY) return id === SMALL_KEY || smalls.has(id)
    return focus === id || (id === SMALL_KEY && smalls.has(focus))
  }
  const dimOf = id => {
    if (!sel && !hov) return 0
    return hitOf(id) ? 0 : (sel && hov ? 1 : 2)
  }
  const summary = map.entries
    .map(([k, v]) => `${catOf(k).label} ${fmtTok(v)} tokens ${fmtPct(v / map.denom)}`)
    .join(', ')
  return h(
    'div',
    { className: 'tl-map-tray' },
    h(
      'div',
      {
        className: 'tl-map-inner',
        style: { height: map.mapH },
        role: 'img',
        'aria-label': S.wasteMapHeading + ': ' + summary
      },
      map.tiles.map(t => {
        const hue = hueOf(t.cat)
        const isUnattr = t.cat === 'unattributed'
        const dim = dimOf(t.cat)
        const dimA = dim === 2 ? 0.62 : dim === 1 ? 0.42 : 1
        const fillMix = dim === 2 ? 10.5 : dim === 1 ? 7 : 17
        const isSel = sel && (sel === t.cat || (sel === SMALL_KEY && t.cat === SMALL_KEY))
        const foc = hitOf(t.cat)
        const bAlpha = isSel ? 80 : foc ? 55 : 24
        const baseFill = `color-mix(in srgb, ${hue} ${fillMix}%, var(--tl-card))`
        const bg = isUnattr
          ? `repeating-linear-gradient(45deg, ${hue} 0 1px, transparent 1px 5px), ${baseFill}`
          : `linear-gradient(rgba(255,255,255,.05), rgba(255,255,255,0) 60%), ${baseFill}`
        return h(
          'button',
          {
            key: t.id,
            type: 'button',
            className: 'tl-tile' + (t.tall ? ' tall' : '') + (isSel ? ' sel' : '') + (!isSel && !foc && softFocus === t.cat ? ' soft' : ''),
            style: { left: t.x + 2, top: t.y + 2, width: t.w - 2, height: t.h - 2 },
            title: `${t.label} · ${fmtTok(t.value)} tokens (${fmtPct(t.share)}) — click to ${isSel ? 'clear filter' : 'filter'}`,
            'aria-pressed': isSel ? 'true' : 'false',
            onMouseEnter: () => onEnter(t.cat),
            onMouseLeave: () => onLeave(t.cat),
            onClick: () => onSel(t.cat)
          },
          h(
            'span',
            {
              className: 'tl-tile-in',
              style: { background: bg, borderColor: `color-mix(in srgb, ${hue} ${bAlpha}%, transparent)` }
            },
            t.showName
              ? [
                  h(
                    'span',
                    { key: 'name', className: 'tl-tile-name' },
                    h(Icon, { name: catOf(t.cat).icon, size: 12, color: hue, opacity: dimA }),
                    h('span', { style: { opacity: dimA } }, t.label)
                  ),
                  t.showVal
                    ? h(
                        'span',
                        { key: 'val', className: 'tl-tile-val', style: { opacity: dimA } },
                        h('span', { className: 'tl-tile-pct tl-num' }, fmtPct(t.share)),
                        t.tall ? h('span', { className: 'tl-tile-tok tl-num' }, fmtTok(t.value)) : null
                      )
                    : null
                ]
              : t.mini
                ? t.rw >= 46 && t.rh >= 58
                  ? [
                      h('span', { key: 'i', className: 'tl-tile-ico', style: { position: 'static', alignItems: 'flex-start', justifyContent: 'flex-start' } }, h(Icon, { name: catOf(t.cat).icon, size: 13, color: hue, opacity: dimA })),
                      h('span', { key: 'p', className: 'tl-tile-pct tl-num', style: { position: 'static', fontSize: 12, fontWeight: 500, color: 'var(--tl-text)' } }, fmtPct(t.share))
                    ]
                  : h('span', { className: 'tl-tile-ico' }, h(Icon, { name: catOf(t.cat).icon, size: 14, color: hue, opacity: dimA }))
                : null
          )
        )
      })
    )
  )
}

// ── ring (cache hit) — same as hermes-context header ring ─────────────────
function Ring({ pct, size = 18, stroke = 2 }) {
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  const p = Math.max(0, Math.min(100, Number(pct) || 0))
  return h(
    'svg',
    { width: size, height: size, viewBox: `0 0 ${size} ${size}`, style: { display: 'block', flexShrink: 0 } },
    h('circle', { cx: size / 2, cy: size / 2, r, fill: 'none', stroke: 'var(--ui-stroke-secondary, #3a3a42)', strokeWidth: stroke }),
    h('circle', {
      cx: size / 2,
      cy: size / 2,
      r,
      fill: 'none',
      stroke: p < 50 ? 'var(--tl-warn)' : 'var(--tl-accent)',
      strokeWidth: stroke,
      strokeLinecap: 'round',
      strokeDasharray: `${(c * p) / 100} ${c}`,
      transform: `rotate(-90 ${size / 2} ${size / 2})`
    })
  )
}

function useElWidth() {
  const [node, setNode] = useState(null)
  const [w, setW] = useState(0)
  useEffect(() => {
    if (!node) return
    const upd = () => setW(Math.round(node.getBoundingClientRect().width))
    upd()
    let ro
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(upd)
      ro.observe(node)
    }
    window.addEventListener('resize', upd)
    return () => {
      if (ro) ro.disconnect()
      window.removeEventListener('resize', upd)
    }
  }, [node])
  return [setNode, w]
}

function Skeleton({ w, hgt }) {
  return h('div', { className: 'tl-skel', style: { width: w || '100%', height: hgt || 16 } })
}

function ErrorRetry({ onRetry }) {
  return h('button', { type: 'button', className: 'tl-btn', onClick: onRetry }, S.errorRetry)
}

function PrecisionTag({ precision, estimatedSharePct }) {
  const exact = precision === 'exact'
  return h(
    'span',
    {
      className: 'tl-tag ' + (exact ? 'exact' : 'est'),
      title: exact
        ? 'matches Analytics → Usage'
        : (estimatedSharePct || 0) + '% of tokens in this window are estimated (backfill/no-usage)'
    },
    exact ? S.exactBadge : S.estBadge
  )
}

function riskTag(risk) {
  return h('span', { className: 'tl-tag risk-' + (risk || 'medium') }, (risk || 'medium') + ' risk')
}

// ── category ledger group (treemap companion; children drill-down) ────────
function CategoryLedger({ entries, total, sel, hov, onSel, onEnter, onLeave, expanded, setExpanded, childrenMap }) {
  if (!entries || !entries.length) {
    return h('div', { className: 'tl-muted', style: { padding: '10px 2px', fontSize: 12 } }, S.emptyWindow)
  }
  const smalls = new Set(entries.filter(([k, v]) => v / Math.max(1, total) < 0.018).map(([k]) => k))
  const hitOf = id => {
    if (!sel && !hov) return false
    const focus = sel || hov
    if (focus === SMALL_KEY) return id === SMALL_KEY || smalls.has(id)
    return focus === id || (id === SMALL_KEY && smalls.has(focus))
  }
  const dimOf = id => {
    if (!sel && !hov) return 0
    return hitOf(id) ? 0 : (sel && hov ? 1 : 2)
  }
  const maxV = Math.max(1, ...entries.map(([, v]) => v))
  return h(
    'div',
    { className: 'tl-rows', style: { marginTop: 10 } },
    entries.map(([k, v]) => {
      const hue = hueOf(k)
      const kids = childrenMap && childrenMap[k]
      const isOpen = Boolean(expanded[k])
      const dim = dimOf(k)
      const hit = hitOf(k)
      return [
        h(
          'button',
          {
            key: 'r-' + k,
            type: 'button',
            className: 'tl-row' + (dim === 1 ? ' dim1' : dim === 2 ? ' dim2' : '') + (hov === k ? ' hov' : '') + (sel === k ? ' sel' : ''),
            onMouseEnter: () => onEnter(k),
            onMouseLeave: () => onLeave(k),
            onClick: () => {
              onSel(k)
              if (kids) setExpanded(prev => ({ ...prev, [k]: !prev[k] }))
            },
            'aria-expanded': kids ? isOpen : undefined
          },
          h(Icon, { name: catOf(k).icon, size: 13, color: hue, opacity: dim ? (dim === 2 ? 0.7 : 0.54) : hit ? 1 : 0.9 }),
          h('span', { className: 'tl-row-lbl' }, catOf(k).label),
          h(
            'span',
            { className: 'tl-row-bar', style: { opacity: dim === 2 ? 0.5 : dim === 1 ? 0.4 : 1 } },
            h('i', {
              style: {
                width: Math.max(2, Math.min(100, (v / maxV) * 100)) + '%',
                background: hit ? 'var(--tl-text)' : hue,
                opacity: dim ? (dim === 2 ? 0.62 : 0.42) : 0.9,
                ...(k === 'unattributed'
                  ? { backgroundImage: `repeating-linear-gradient(45deg, ${hue} 0 1px, transparent 1px 4px)` }
                  : {})
              }
            })
          ),
          h('span', { className: 'tl-row-tok tl-num' }, fmtTok(v)),
          h('span', { className: 'tl-row-pct tl-num' }, fmtPct(v / Math.max(1, total))),
          kids ? h('span', { className: 'tl-row-chev' + (isOpen ? ' open' : '') }, h(Icon, { name: 'chev', size: 11 })) : null
        ),
        isOpen && kids
          ? h(
              'div',
              { key: 'x-' + k, className: 'tl-sub' },
              Object.entries(kids)
                .sort((a, b) => b[1] - a[1])
                .map(([ck, cv]) =>
                  h(
                    'div',
                    { key: ck, className: 'tl-sub-row', style: { cursor: 'default' } },
                    h('i', { className: 'tl-sub-dot', style: { background: hue, opacity: 0.85 } }),
                    h('span', { className: 'tl-sub-lbl' }, ck.split('.').pop()),
                    h('span', { className: 'tl-sub-tok tl-num' }, fmtTok(cv))
                  )
                )
            )
          : null
      ]
    })
  )
}

// ── suggestions ───────────────────────────────────────────────────────────
function PlanActions({ sugg, onChanged }) {
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)

  const copy = () => {
    const done = () => {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(sugg.plan_md || '').then(done).catch(() => {})
    }
  }

  const post = verb => {
    setBusy(true)
    rest(`/suggestions/${sugg.id}/${verb}`, { method: 'POST' })
      .then(() => onChanged())
      .catch(() => {})
      .finally(() => setBusy(false))
  }

  return h(
    'div',
    { className: 'tl-actions' },
    h(
      'button',
      { type: 'button', className: 'tl-btn primary', onClick: copy },
      copied ? S.copied : S.copyPlan
    ),
    h('button', { type: 'button', className: 'tl-btn', onClick: () => post('done'), disabled: busy }, S.markDone),
    h('button', { type: 'button', className: 'tl-btn', onClick: () => post('dismiss'), disabled: busy }, S.dismiss)
  )
}

function TopSuggestion({ sugg, onChanged }) {
  const evidence = String(sugg.evidence || '').split('\n')
  return h(
    'div',
    null,
    h('div', { className: 'tl-savings tl-num' }, '−' + sugg.est_savings_pct + '%/week'),
    h('div', { className: 'tl-sugg-title' }, h('span', null, sugg.title), riskTag(sugg.risk)),
    evidence[0] ? h('div', { className: 'tl-ev' }, evidence[0]) : null,
    evidence
      .slice(1)
      .map((line, i) => h('div', { key: i, className: 'tl-ev' }, line)),
    h('div', { className: 'tl-plan' }, sugg.plan_md),
    h(PlanActions, { sugg, onChanged })
  )
}

function SiblingRow({ sugg, expanded, onToggle, onChanged }) {
  return h(
    'div',
    null,
    h(
      'button',
      {
        type: 'button',
        className: 'tl-row' + (expanded ? ' sel' : ''),
        onClick: onToggle,
        'aria-expanded': expanded,
        style: { height: 30 }
      },
      h('span', { className: 'tl-row-lbl' }, sugg.title),
      h(
        'span',
        { style: { whiteSpace: 'nowrap', display: 'inline-flex', gap: 6, alignItems: 'center' } },
        h('span', { className: 'tl-tag exact tl-num' }, '−' + sugg.est_savings_pct + '%/wk'),
        riskTag(sugg.risk)
      ),
      h('span', { className: 'tl-row-chev' + (expanded ? ' open' : '') }, h(Icon, { name: 'chev', size: 11 }))
    ),
    expanded
      ? h(
          'div',
          { className: 'tl-sub' },
          h('div', { className: 'tl-ev' }, sugg.evidence),
          h('div', { className: 'tl-plan' }, sugg.plan_md),
          h(PlanActions, { sugg, onChanged })
        )
      : null
  )
}

function ActedOnStrip({ acted }) {
  if (!acted || !acted.length) return null
  return h(
    'div',
    { className: 'tl-group' },
    h('div', { className: 'tl-group-h' }, h('span', null, S.actedHeading)),
    h(
      'div',
      { className: 'tl-rows' },
      acted.map(a => {
        const o = a.observed || {}
        let observed
        if (o.state === 'measured') {
          observed = `${o.pct > 0 ? '+' : ''}${Math.round(o.pct)}% (${fmtTok(Math.abs(o.abs_per_session))}/session) — ${S.actedObservedLabel}`
        } else if (o.state === 'no_baseline') {
          observed = S.noBaseline
        } else {
          observed = S.measuring(o.post_sessions || 0, o.needed || 5)
        }
        return h(
          'div',
          { key: a.id, className: 'tl-acted-row' },
          h('span', { className: 't' }, a.title),
          h('span', { className: 'tl-num tl-muted' }, 'predicted −' + a.est_savings_pct + '%'),
          h('span', { className: 'tl-num', style: { color: 'var(--tl-text)' } }, observed)
        )
      })
    )
  )
}

// ── stacked time series (category-stacked only — board rule D20) ──────────
function StackedBars({ data, heading, onBarClick }) {
  if (!data) return null
  const bars = data.bars || []
  const max = Math.max(1, ...bars.map(b => Object.values(b.segments).reduce((a, v) => a + v, 0)))
  const peakIdx = bars.findIndex(b => {
    const t = Object.values(b.segments).reduce((a, v) => a + v, 0)
    return t === max
  })
  const summary = bars
    .map(b => {
      const t = Object.values(b.segments).reduce((a, v) => a + v, 0)
      return `${b.label}: ${fmtTok(t)}${b.estimated ? ' (estimated)' : ''}`
    })
    .join('; ')

  return h(
    'div',
    null,
    h(
      'div',
      { className: 'tl-card' },
      h(
        'div',
        {
          className: 'tl-chart tl-dotgrid',
          role: 'img',
          'aria-label': heading + '. ' + summary
        },
        bars.map((b, i) => {
          const total = Object.values(b.segments).reduce((a, v) => a + v, 0)
          const isPeak = i === peakIdx && bars.length > 1
          return h(
            'button',
            {
              key: i,
              type: 'button',
              className: 'tl-bar' + (b.estimated ? ' est' : ''),
              style: { height: Math.max(2, (total / max) * 64) + 'px', opacity: isPeak ? 1 : 0.82 },
              onClick: onBarClick ? () => onBarClick(b) : undefined,
              disabled: !onBarClick,
              title: `${b.label}: ${fmtTok(total)} tokens${b.estimated ? ' (estimated)' : ''}${onBarClick ? ' — click for per-call breakdown' : ''}`,
              'aria-label': b.label + ': ' + fmtTok(total) + ' tokens' + (b.estimated ? ' (estimated)' : '')
            },
            (data.stack_categories || []).map(cat => {
              const v = b.segments[cat] || 0
              if (v <= 0) return null
              return h('div', {
                key: cat,
                className: 'tl-seg',
                style: { height: (v / (total || 1)) * 100 + '%', background: hueOf(cat) }
              })
            })
          )
        })
      ),
      h(
        'div',
        { className: 'tl-axis tl-num' },
        h('span', null, bars.length ? String(bars[0].label) : ''),
        h('span', null, bars.length > 1 && peakIdx >= 0 ? `peak ${fmtTok(max)}` : ''),
        h('span', { className: 'r' }, bars.length ? String(bars[bars.length - 1].label) : '')
      )
    ),
    h('div', { className: 'tl-foot' }, h('span', null, S.hatchedLegend))
  )
}

// ── by model as ledger rows ───────────────────────────────────────────────
function ByModelRows({ models }) {
  const list = models || []
  if (!list.length) return h('div', { className: 'tl-muted', style: { fontSize: 12, padding: '8px 2px' } }, S.emptyWindow)
  const maxIn = Math.max(1, ...list.map(m => m.input || 0))
  return h(
    'div',
    { className: 'tl-rows' },
    list.map(m => {
      const share = (m.input || 0) / maxIn
      return h(
        'div',
        { key: m.model, className: 'tl-row', style: { cursor: 'default' } },
        h(Icon, { name: 'code', size: 13, color: 'var(--tl-text4)', opacity: 0.9 }),
        h('span', { className: 'tl-row-lbl' }, m.model),
        h(
          'span',
          { className: 'tl-row-bar' },
          h('i', { style: { width: Math.max(2, Math.min(100, share * 100)) + '%', background: 'var(--tl-text3)', opacity: 0.75 } })
        ),
        h('span', { className: 'tl-row-tok tl-num', style: { width: 110 } }, `${fmtTok(m.input)} in · ${fmtTok(m.output)} out`),
        h('span', { className: 'tl-row-pct tl-num', style: { width: 52 } }, fmtInt(m.calls))
      )
    })
  )
}

// ── session drilldown (Context-style dialog) ──────────────────────────────
function Drilldown({ sessionId, onClose }) {
  const st = useQuery({
    queryKey: ['token-lens', 'session', sessionId],
    queryFn: () => rest('/sessions/' + encodeURIComponent(sessionId)),
    retry: false,
    refetchOnWindowFocus: false
  })
  const [mapNodeRef, mapW] = useElWidth()
  const [sel, setSel] = useState(null)
  const [hov, enterHov, leaveHov] = useGraceHover()

  useEffect(() => {
    const esc = e => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', esc)
    return () => document.removeEventListener('keydown', esc)
  }, [onClose])

  const d = st.data
  return h(
    'div',
    { className: 'tl-backdrop', onMouseDown: e => e.target === e.currentTarget && onClose() },
    h(
      'div',
      { className: 'tl-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Session token breakdown' },
      h(
        'div',
        { className: 'tl-dialog-h' },
        h('span', { className: 'tl-dialog-t tl-num' }, 'Session ' + sessionId.slice(0, 12)),
        st.isLoading
          ? h('span', { className: 'tl-muted', style: { fontSize: 11 } }, 'loading…')
          : d
            ? h(
                'span',
                { className: 'tl-muted tl-num', style: { fontSize: 11 } },
                `${fmtTok((d.totals && d.totals.billed) || 0)} tokens · ${fmtInt(d.api_calls)} calls`,
                ' ',
                h('span', { className: 'tl-tag ' + (d.precision === 'exact' ? 'exact' : 'est') }, d.precision || '')
              )
            : null,
        h('span', { style: { flex: 1 } }),
        h(
          'button',
          { type: 'button', className: 'tl-btn', onClick: onClose, title: 'Close (Esc)', 'aria-label': 'Close' },
          h(Icon, { name: 'x', size: 14 })
        )
      ),
      h(
        'div',
        { className: 'tl-dialog-b' },
        st.isLoading
          ? h(Skeleton, { hgt: 96 })
          : st.isError || !d
            ? h('div', { className: 'tl-muted', style: { padding: '16px 2px' } }, 'No per-call data for this session')
            : [
                h('div', { key: 'map', ref: mapNodeRef }, h(Treemap, { categories: d.categories, mapW, sel, hov, onSel: c => setSel(v => (v === c ? null : c)), onEnter: enterHov, onLeave: leaveHov })),
                h(
                  CategoryLedger,
                  {
                    key: 'ledger',
                    entries: Object.entries(d.categories || {}).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]),
                    total: (d.totals && d.totals.billed) || 1,
                    sel,
                    hov,
                    onSel: c => setSel(v => (v === c ? null : c)),
                    onEnter: enterHov,
                    onLeave: leaveHov,
                    expanded: {},
                    setExpanded: () => {},
                    childrenMap: d.children
                  }
                )
              ]
      )
    )
  )
}

// ── first run (one-click 30-day backfill + progress) ──────────────────────
function FirstRun({ onDataAppeared }) {
  const [job, setJob] = useState(null)
  const [startErr, setStartErr] = useState(null)
  const notified = useRef(false)

  const status = useQuery({
    queryKey: ['token-lens', 'backfill-status'],
    queryFn: () => rest('/backfill/status'),
    enabled: Boolean(job),
    refetchInterval: query => {
      const j = (query.state.data && query.state.data.job) || job
      return j && j.state === 'running' ? 800 : false
    },
    refetchOnWindowFocus: false
  })

  const cur = (status.data && status.data.job) || job

  useEffect(() => {
    if (cur && cur.state === 'done' && !notified.current) {
      notified.current = true
      onDataAppeared()
    }
  }, [cur && cur.state])

  const start = () => {
    setStartErr(null)
    rest('/backfill', { method: 'POST' })
      .then(r => setJob(r.job))
      .catch(e => setStartErr(errText(e)))
  }

  let body
  if (cur == null) {
    body = h(
      'div',
      null,
      h('button', { type: 'button', className: 'tl-btn primary big', onClick: start }, S.firstRunButton),
      startErr
        ? h('div', { className: 'tl-muted', style: { marginTop: 8, fontSize: 12 } }, startErr)
        : null
    )
  } else if (cur.state === 'running') {
    body = h('div', { className: 'tl-num tl-muted' }, 'Analyzing session ' + (cur.done || 0) + (cur.total ? ' of ' + cur.total : '') + '…')
  } else if (cur.state === 'failed') {
    body = h('div', { className: 'tl-muted' }, 'Import failed: ' + (cur.error || 'unknown'))
  } else {
    body = h('div', { className: 'tl-muted' }, 'Imported ' + (cur.sessions || 0) + ' sessions ✓')
  }

  return h(
    'div',
    { className: 'tl-status' },
    h('div', { className: 't' }, S.firstRunTitle),
    h('div', { className: 'd' }, S.firstRunBody),
    body
  )
}

// ── main page ─────────────────────────────────────────────────────────────
function TokenLensBody() {
  const qc = useQueryClient()
  const [window_, setWindow] = useState('7d')
  const [drill, setDrill] = useState(null)
  const [expandedRow, setExpandedRow] = useState(null)
  const [refreshMsg, setRefreshMsg] = useState(null)
  const [selCat, setSelCat] = useState(null)
  const [catExpanded, setCatExpanded] = useState({})
  const [hovCat, enterCat, leaveCat, resetCat] = useGraceHover()
  const [mapNodeRef, mapW] = useElWidth()

  const summarySt = useQuery({
    queryKey: ['token-lens', 'summary', window_],
    queryFn: () => rest('/summary?window=' + window_),
    retry: false,
    staleTime: 20000,
    refetchOnWindowFocus: false
  })
  const suggSt = useQuery({
    queryKey: ['token-lens', 'suggestions'],
    queryFn: () => rest('/suggestions'),
    retry: false,
    staleTime: 20000,
    refetchOnWindowFocus: false
  })
  const catSt = useQuery({
    queryKey: ['token-lens', 'categories', window_],
    queryFn: () => rest('/categories?window=' + window_),
    retry: false,
    staleTime: 20000,
    refetchOnWindowFocus: false
  })
  const tsSt = useQuery({
    queryKey: ['token-lens', 'timeseries', window_ === 'session' ? '24h' : window_],
    queryFn: () => rest('/timeseries?window=' + (window_ === 'session' ? '24h' : window_)),
    retry: false,
    staleTime: 20000,
    refetchOnWindowFocus: false
  })
  const modelsSt = useQuery({
    queryKey: ['token-lens', 'by-model', window_],
    queryFn: () => rest('/by-model?window=' + window_),
    retry: false,
    staleTime: 20000,
    refetchOnWindowFocus: false
  })
  const healthSt = useQuery({
    queryKey: ['token-lens', 'health'],
    queryFn: () => rest('/health'),
    retry: false,
    staleTime: 20000,
    refetchOnWindowFocus: false
  })
  const metaSt = useQuery({
    queryKey: ['token-lens', 'meta'],
    queryFn: () => rest('/meta'),
    retry: false,
    staleTime: 60000,
    refetchOnWindowFocus: false
  })

  const invalidateAll = () => qc.invalidateQueries({ queryKey: ['token-lens'] })
  const reloadSugg = () => qc.invalidateQueries({ queryKey: ['token-lens', 'suggestions'] })

  const manualRefresh = () => {
    rest('/suggestions/refresh', { method: 'POST' })
      .then(r => setRefreshMsg((r && r.message) || S.refreshQueued))
      .catch(e => setRefreshMsg(errText(e)))
  }

  if (is409(summarySt.error)) {
    return h('div', { className: 'tl-root' }, h('div', { className: 'tl-status danger', role: 'alert' }, h('div', { className: 'd' }, S.dbNewer)))
  }

  const health = healthSt.data || {}
  const summary = summarySt.data
  const firstRun = summary && !summary.has_any_data
  const sugg = suggSt.data
  const gates = (sugg && sugg.gates) || {}
  const top = sugg && sugg.suggestions && sugg.suggestions[0]
  const restSuggs = ((sugg && sugg.suggestions) || []).slice(1)
  const highlightCat = top ? topLevelOf(top.category) : null
  const cats = (catSt.data && catSt.data.categories) || {}
  const catTotal = (catSt.data && catSt.data.total) || 1
  const catEntries = Object.entries(cats)
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1])

  const pickCat = c => {
    setSelCat(v => (v === c || (c === SMALL_KEY && v === SMALL_KEY) ? null : c))
  }

  const topbar = h(
    'div',
    { className: 'tl-topbar' },
    h('h2', { className: 'tl-title' }, S.tabTitle),
    h(
      'div',
      { className: 'tl-chips', role: 'tablist', 'aria-label': 'Analytics window' },
      ['session', '24h', '7d'].map(w =>
        h(
          'button',
          {
            key: w,
            type: 'button',
            role: 'tab',
            'aria-selected': window_ === w,
            className: 'tl-chip' + (window_ === w ? ' on' : ''),
            onClick: () => {
              setWindow(w)
              setDrill(null)
              setSelCat(null)
              resetCat()
            }
          },
          w === 'session' ? 'Last session' : w === '24h' ? '24 hrs' : '7 days'
        )
      )
    ),
    metaSt.data
      ? h(
          'span',
          { className: 'tl-meta tl-num', title: 'Plugin overhead and analyzer versions' },
          `overhead ${fmtTok(metaSt.data.overhead_tokens_week)} tok/wk · analyzer v${metaSt.data.analyzer_version} · rules v${metaSt.data.rules_version}`
        )
      : null
  )

  const banners = []
  if (health.recorder_warning) {
    banners.push(h('div', { key: 'rec', className: 'tl-status warn', role: 'alert' }, h('div', { className: 'd' }, S.recorderBanner)))
  } else if (health.breaker && health.breaker.tripped) {
    banners.push(h('div', { key: 'brk', className: 'tl-status warn', role: 'alert' }, h('div', { className: 'd' }, S.breakerBanner)))
  }

  // hero header: window totals with the Context header grammar
  let hero = null
  if (summarySt.isLoading) {
    hero = h('div', { className: 'tl-head' }, h(Skeleton, { w: 420, hgt: 22 }))
  } else if (summarySt.isError) {
    hero = h('div', { className: 'tl-head' }, h(ErrorRetry, { onRetry: () => summarySt.refetch() }))
  } else if (summary) {
    const cachePct = summary.cache_hit_rate != null ? summary.cache_hit_rate * 100 : null
    hero = h(
      'div',
      { className: 'tl-head' },
      h(
        'div',
        {
          className: 'tl-head-l',
          title: `${fmtInt(summary.total_tokens)} billed tokens · ${fmtInt(summary.api_calls)} API calls · ${fmtInt(summary.sessions)} sessions · cache hit ${cachePct != null ? cachePct.toFixed(2) : '—'}%`
        },
        h('span', { className: 'tl-hero tl-num' }, fmtTok(summary.total_tokens) + ' tokens'),
        h(PrecisionTag, { precision: summary.precision, estimatedSharePct: summary.estimated_share_pct }),
        h('span', { className: 'tl-dot' }),
        cachePct != null
          ? [
              h(Ring, { key: 'ring', pct: cachePct, size: 16, stroke: 2 }),
              h(
                'span',
                { key: 'pct', className: 'tl-num', style: { fontSize: 13, color: cachePct < 50 ? 'var(--tl-warn)' : 'var(--tl-text2)' } },
                'Cache hit ' + cachePct.toFixed(2).replace(/\.?0+$/, '') + '%'
              )
            ]
          : null,
        h('span', { className: 'tl-dot' }),
        h('span', { className: 'tl-num', style: { fontSize: 13, color: 'var(--tl-text2)' } }, fmtInt(summary.api_calls) + ' calls'),
        h('span', { className: 'tl-dot' }),
        h('span', { className: 'tl-num', style: { fontSize: 13, color: 'var(--tl-text2)' } }, fmtInt(summary.sessions) + ' sessions')
      ),
      h(
        'div',
        { className: 'tl-head-r' },
        h(
          'button',
          {
            type: 'button',
            className: 'tl-btn',
            onClick: manualRefresh,
            title: 'Queue a suggestion re-scan (runs at next session activity)'
          },
          'Refresh suggestions'
        )
      )
    )
  }

  // proportional rail mirroring the treemap shares
  const railSegs = catEntries.filter(([, v]) => v / Math.max(1, catTotal) >= 0.0025)
  const rail = h(
    'div',
    { className: 'tl-rail' },
    h('div', { className: 'tl-rail-track' }),
    h(
      'div',
      { className: 'tl-rail-segs' },
      railSegs.map(([k, v]) => {
        const hit = selCat || hovCat ? (selCat || hovCat) === k || k === (selCat || hovCat) : false
        const dim = selCat || hovCat ? (hit ? 0 : 2) : 0
        return h('span', {
          key: k,
          className: 'tl-rail-seg',
          style: {
            flexGrow: Math.max(1, v),
            flexBasis: 0,
            background: hit ? 'var(--tl-text)' : hueOf(k),
            opacity: dim === 2 ? 0.36 : hit ? 1 : 0.9
          }
        })
      })
    )
  )

  // first viewport: top suggestion | waste map (D3 composition)
  const workNode = suggSt.isLoading
    ? h('div', { className: 'tl-work' }, h(Skeleton, { hgt: 120 }), h(Skeleton, { hgt: 120 }))
    : suggSt.isError
      ? h('div', { className: 'tl-muted' }, S.suggUnavailable, ' ', h(ErrorRetry, { onRetry: reloadSugg }))
      : h(
          'div',
          { className: 'tl-work' },
          h(
            'div',
            null,
            top
              ? h(TopSuggestion, { sugg: top, onChanged: reloadSugg })
              : h(
                  'div',
                  null,
                  h(
                    'div',
                    { className: 'tl-gate' },
                    gates.detector && !gates.detector.open
                      ? S.gatePreData(gates.observed_sessions || 0, gates.detector.min_sessions || 3)
                      : S.gateSplit(gates.observed_sessions || 0, (gates.llm || {}).min_sessions || 10)
                  )
                ),
            top && gates.llm && !gates.llm.open
              ? h('div', { className: 'tl-gate' }, S.gateSplit(gates.observed_sessions || 0, gates.llm.min_sessions || 10))
              : null,
            restSuggs.length > 0
              ? h(
                  'div',
                  { className: 'tl-rows', style: { marginTop: 12 } },
                  restSuggs.map(sg =>
                    h(SiblingRow, {
                      key: sg.id,
                      sugg: sg,
                      expanded: expandedRow === sg.id,
                      onToggle: () => setExpandedRow(expandedRow === sg.id ? null : sg.id),
                      onChanged: reloadSugg
                    })
                  )
                )
              : null,
            sugg && h(ActedOnStrip, { acted: sugg.acted_on }),
            sugg
              ? h(
                  'div',
                  { className: 'tl-foot' },
                  h('span', null, refreshMsg || (sugg.refresh && sugg.refresh.status === 'running' ? 'refresh running…' : sugg.refresh && sugg.refresh.status === 'skipped' && sugg.refresh.reason ? 'last refresh skipped: ' + sugg.refresh.reason : '')),
                  sugg.hidden_count > 0 ? h('span', null, `${sugg.hidden_count} below quality bar`) : null
                )
              : null
          ),
          h(
            'div',
            null,
            h('div', { className: 'tl-sec-h' }, h('span', { className: 'tl-sec-t' }, S.wasteMapHeading, ' ', h('span', { className: 'tl-tag exact' }, S.calibBadge))),
            catSt.isLoading
              ? h(Skeleton, { hgt: 96 })
              : catSt.isError
                ? h(ErrorRetry, { onRetry: () => catSt.refetch() })
                : h(
                    'div',
                    null,
                    h('div', { ref: mapNodeRef }, h(Treemap, { categories: cats, mapW, sel: selCat, hov: hovCat, softFocus: highlightCat, onSel: pickCat, onEnter: enterCat, onLeave: leaveCat })),
                    h(CategoryLedger, {
                      entries: catEntries,
                      total: catTotal,
                      sel: selCat,
                      hov: hovCat,
                      onSel: pickCat,
                      onEnter: enterCat,
                      onLeave: leaveCat,
                      expanded: catExpanded,
                      setExpanded: setCatExpanded,
                      childrenMap: (catSt.data && catSt.data.children) || null
                    })
                  )
          )
        )

  return h(
    'div',
    { className: 'tl-root' },
    topbar,
    banners,
    firstRun
      ? h(FirstRun, { onDataAppeared: invalidateAll })
      : [
          hero,
          hero ? rail : null,
          workNode,
          // ── time series ──────────────────────────────────────────────
          h(
            'div',
            { key: 'ts', className: 'tl-sec' },
            h(
              'div',
              { className: 'tl-sec-h' },
              h('span', { className: 'tl-sec-t' }, tsSt.data && tsSt.data.window === '24h' ? S.perSessionHeading : S.dailyHeading)
            ),
            tsSt.isLoading
              ? h(Skeleton, { hgt: 90 })
              : tsSt.isError
                ? h(ErrorRetry, { onRetry: () => tsSt.refetch() })
                : h(StackedBars, {
                    data: tsSt.data,
                    heading: tsSt.data.window === '24h' ? S.perSessionHeading : S.dailyHeading,
                    onBarClick:
                      tsSt.data.window === '24h'
                        ? b => setDrill(drill === b.label ? null : b.label)
                        : null
                  })
          ),
          // ── by model ─────────────────────────────────────────────────
          h(
            'div',
            { key: 'models', className: 'tl-sec' },
            h(
              'div',
              { className: 'tl-sec-h' },
              h(
                'span',
                { className: 'tl-sec-t' },
                S.byModelHeading,
                modelsSt.data && modelsSt.data.estimated ? [' ', h('span', { key: 'b', className: 'tl-tag est' }, S.estBadge)] : null
              )
            ),
            modelsSt.isLoading
              ? h(Skeleton, { hgt: 60 })
              : modelsSt.isError
                ? h(ErrorRetry, { onRetry: () => modelsSt.refetch() })
                : h(ByModelRows, { models: modelsSt.data && modelsSt.data.models })
          )
        ],
    drill ? h(Drilldown, { sessionId: drill, onClose: () => setDrill(null) }) : null
  )
}

function TokenLensPage() {
  return h('div', { className: 'tl-scroll' }, h('style', null, CSS), h(TokenLensBody))
}

// ── registration ──────────────────────────────────────────────────────────
export default {
  id: 'token-lens',
  name: 'Token Lens',
  description:
    'Where your tokens go, calibrated to billed totals — with evidence-backed suggestions to cut waste.',
  register(ctx) {
    rest = ctx.rest

    ctx.registerMany([
      {
        id: 'page',
        area: ROUTES_AREA,
        data: { path: '/token-lens' },
        render: () => h(TokenLensPage)
      },
      {
        id: 'nav',
        area: SIDEBAR_NAV_AREA,
        order: 60,
        data: { path: '/token-lens', label: 'Token Lens', codicon: 'graph' }
      },
      {
        id: 'open',
        area: PALETTE_AREA,
        data: {
          id: 'token-lens.open',
          label: 'Open Token Lens',
          keywords: ['token', 'lens', 'tokens', 'waste', 'usage', 'analytics'],
          run: () => host.navigate('/token-lens')
        }
      }
    ])
  }
}

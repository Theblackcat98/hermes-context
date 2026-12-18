/**
 * Hermes Context — Desktop / Webapp page in the OpenCode Desktop "Context" tab look.
 *
 *   $HERMES_HOME/desktop-plugins/hermes-context/plugin.js
 *
 * Reads the active profile's state.db through the sibling Python backend
 * (/api/plugins/hermes-context/, enabled in config.yaml plugins.enabled) and
 * merges the live `session.context_breakdown` RPC gauge when the focused chat
 * has a runtime agent. Nothing here calls a provider.
 *
 * Layout (matches opencode packages/desktop/plugins/context):
 *   1. Header   — ring + % · tokens / window · cache-hit button · Raw · Export
 *   2. Rail     — 4px proportional segments + auto-compact notch
 *   3. Map      — squarified treemap of buckets ("Context used")
 *   4. Strip    — "Added over time" with Added / Total / Cache modes
 *   5. Ledger   — Session vs Setup & rules, inline drilldown rows
 *   6. Raw modal— wire-order tape + grouped rail + verbatim viewer
 *
 * Interactions ported from the opencode sources (tab_shared.js, tab_charts.js,
 * tab_ledger.js, raw_modal.js, raw_modal_views.js):
 *   - explicit hover state machine with a 115 ms leave-grace (60 ms in the raw
 *     modal) so sweeping across tiles/bins/rows never flickers
 *   - two-tier dimming: hover-dim (tiles .62 · rows .70 · rail .36) vs
 *     selection-dim (tiles .42 · rows .54 · rail .28)
 *   - hover fill transitions .18 s (rows/tiles), .14 s (drilldown), .12 s
 *     (buttons), instant in the raw rail; press (`surface-press`) feedback
 *   - focused rail segments/bars flip to the inverse ink instead of only
 *     brightening; treemap borders 1px pinned / .55 focused / .24 rest
 *   - header cache button toggles the chart's Cache mode (tap again → Added),
 *     breakdown rides the tooltip; Raw button dims while the modal loads
 *   - ledger drilldown: chevron reveals on hover, "Show N more" / "Largest X
 *     of Y" as full-width hover rows; Unattributed row expands a note
 *   - raw modal: proportional wire-order tape with slot dividers, hover growth
 *     (6→10→12 px) + readout line, prev/next stepping with filter auto-reset,
 *     scroll-into-view of the picked row, group headers with counts+tokens
 *   - dialog entrance fade/scale, dot-matrix plot backdrop, tile sheen,
 *     hatched unattributed surfaces; honors prefers-reduced-motion
 */
import { createElement as h, useEffect, useMemo, useRef, useState, useCallback } from 'react'
import {
  PALETTE_AREA,
  ROUTES_AREA,
  SIDEBAR_NAV_AREA,
  host,
  useQuery,
  useValue
} from '@hermes/plugin-sdk'

let rest = null

// ── format ────────────────────────────────────────────────────────────────
function fmtTok(n) {
  n = Number(n) || 0
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '') + 'M'
  if (n >= 1e4) return Math.round(n / 1e3) + 'k'
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k'
  return String(Math.round(n))
}
function fmtNum(n) {
  n = Number(n) || 0
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M'
  if (n >= 1e4) return Math.round(n / 1e3) + 'k'
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k'
  return String(Math.round(n))
}
function fmtPct(frac) {
  const p = frac * 100
  if (p > 0 && p < 1) return '<1%'
  return Math.round(p) + '%'
}
function fmtInt(n) {
  return (Number(n) || 0).toLocaleString()
}
const errText = e => String((e && (e.message || e)) || 'unknown').replace(/^\d+:\s*/, '')

// ── category palette & icons ──────────────────────────────────────────────
const CAT = {
  // setup & rules
  baseline: { hue: 'hsl(215 28% 62%)', label: 'System', icon: 'sliders' },
  guidance: { hue: 'hsl(258 34% 66%)', label: 'Runtime guidance', icon: 'shield' },
  rules: { hue: 'hsl(45 42% 58%)', label: 'Project rules', icon: 'book' },
  skills: { hue: 'hsl(38 58% 58%)', label: 'Skills', icon: 'cap' },
  memory: { hue: 'hsl(172 45% 50%)', label: 'Memory', icon: 'stack' },
  catalog: { hue: 'hsl(232 48% 66%)', label: 'Tool catalog', icon: 'list' },
  mcp: { hue: 'hsl(300 40% 62%)', label: 'MCP instructions', icon: 'plug' },
  env: { hue: 'hsl(210 10% 56%)', label: 'Environment', icon: 'globe' },
  // session
  chat: { hue: 'hsl(210 55% 60%)', label: 'Messages', icon: 'bubble' },
  reasoning: { hue: 'hsl(270 45% 65%)', label: 'Thinking', icon: 'bulb' },
  shell: { hue: 'hsl(165 40% 50%)', label: 'Shell', icon: 'terminal' },
  files: { hue: 'hsl(28 45% 58%)', label: 'Files', icon: 'file' },
  codemode: { hue: 'hsl(200 50% 58%)', label: 'Code Mode', icon: 'code' },
  subagents: { hue: 'hsl(250 45% 64%)', label: 'Subagents', icon: 'branch' },
  web: { hue: 'hsl(190 50% 58%)', label: 'Web', icon: 'globe' },
  tools: { hue: 'hsl(345 45% 62%)', label: 'Other tools', icon: 'dots' },
  unattributed: { hue: 'hsl(220 8% 55%)', label: 'Unattributed', icon: 'dots' }
}
const SMALL_KEY = '__small'
const catOf = id => CAT[id] || { hue: 'hsl(220 8% 55%)', label: id, icon: 'dots' }
const hueOf = id => (id === SMALL_KEY ? 'hsl(220 10% 60%)' : catOf(id).hue)

// inline 24×24 stroke icons (no external assets)
function Icon({ name, size = 13, color, opacity = 1 }) {
  const paths = {
    terminal: ['M4 5h16v14H4z', 'M7.5 9.5l2.5 2.5-2.5 2.5', 'M12.5 14.5h4'],
    file: ['M7 3h7l4 4v14H7z', 'M14 3v4h4', 'M9.5 12h6', 'M9.5 15.5h6'],
    branch: ['M6 4v16', 'M6 8a2.5 2.5 0 1 0 0-.01', 'M6 17a2.5 2.5 0 1 0 0-.01', 'M18 9a2.5 2.5 0 1 0 0-.01', 'M6 8c0 4 12 0 12 1'],
    code: ['M9 7l-5 5 5 5', 'M15 7l5 5-5 5'],
    bulb: ['M9 18h6', 'M10 21h4', 'M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z'],
    bubble: ['M4 5h16v11H9l-5 4z'],
    cap: ['M3 9l9-4 9 4-9 4z', 'M7 11.5V16c1.4 1 3.2 1.5 5 1.5s3.6-.5 5-1.5v-4.5'],
    list: ['M5 7h14', 'M5 12h14', 'M5 17h14', 'M3 7h.01', 'M3 12h.01', 'M3 17h.01'],
    plug: ['M9 3v5', 'M15 3v5', 'M6 8h12v4a6 6 0 0 1-12 0z', 'M12 18v3'],
    globe: ['M3 12a9 9 0 1 0 18 0 9 9 0 0 0-18 0z', 'M3 12h18', 'M12 3c2.5 2.6 2.5 15.4 0 18', 'M12 3c-2.5 2.6-2.5 15.4 0 18'],
    sliders: ['M4 7h10', 'M18 7h2', 'M4 17h2', 'M10 17h10', 'M14 5v4', 'M8 15v4'],
    shield: ['M12 3l8 3v6c0 4.5-3.2 7.6-8 9-4.8-1.4-8-4.5-8-9V6z'],
    book: ['M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z', 'M5 17a3 3 0 0 1 3-3h11'],
    stack: ['M12 3l9 5-9 5-9-5z', 'M3 12l9 5 9-5', 'M3 16l9 5 9-5'],
    dots: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
    download: ['M12 4v11', 'M8 11l4 4 4-4', 'M4 20h16'],
    x: ['M6 6l12 12', 'M18 6L6 18'],
    chev: ['M9 6l6 6-6 6'],
    chevl: ['M15 6l-6 6 6 6'],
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

// ── hover state machine (opencode tab_shared.js) ──────────────────────────
// `idle → active(id) → leaving(id)` with a leave-grace timer: sweeping from A
// to B across the 1px moats never drops focus, duplicate enter/leave pairs
// don't churn state, and re-entering a leaving id cancels the expire.
const HOVER_LEAVE_MS = 115
const RAW_HOVER_LEAVE_MS = 60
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

// ── styles ────────────────────────────────────────────────────────────────
const CSS = `
.hc-scroll{height:100%;overflow-y:auto;overflow-x:hidden;-webkit-overflow-scrolling:touch;}
.hc-root{
  --hc-text:var(--ui-text-primary,#e8e8ea);
  --hc-text2:var(--ui-text-secondary,#b9b9c0);
  --hc-text3:var(--ui-text-tertiary,#8a8a93);
  --hc-text4:var(--ui-text-quaternary,#66666e);
  --hc-line:var(--ui-stroke-tertiary,#2a2a2f);
  --hc-line2:var(--ui-stroke-secondary,#3a3a42);
  --hc-card:var(--ui-bg-secondary,var(--ui-bg-tertiary,#17171a));
  --hc-card2:var(--ui-bg-tertiary,var(--ui-bg-quaternary,#1d1d21));
  --hc-hover:var(--ui-control-hover-background,rgba(255,255,255,.06));
  --hc-active:var(--ui-control-active-background,rgba(255,255,255,.08));
  --hc-press:var(--ui-control-press-background,rgba(255,255,255,.12));
  --hc-accent:var(--ui-accent,#7c9cff);
  --hc-warn:var(--ui-yellow,#e2b341);
  --hc-danger:var(--ui-red,#e5534b);
  --hc-mono:var(--font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);
  color:var(--hc-text);
  font-size:13px;line-height:1.35;
  max-width:940px;margin:0 auto;padding:16px 22px 80px;
  box-sizing:border-box;
}
.hc-root *{box-sizing:border-box;}
.hc-root button,.hc-dialog button{min-height:0!important;min-width:0!important;font-family:inherit;line-height:inherit;}
.hc-root *:focus-visible{outline:2px solid var(--hc-accent);outline-offset:1px;border-radius:3px;}
.hc-num{font-variant-numeric:tabular-nums;}
.hc-muted{color:var(--hc-text3);}
.hc-topbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px;}
.hc-title{font-size:15px;font-weight:600;letter-spacing:-.01em;margin:0;}
.hc-sel{
  background:transparent;color:var(--hc-text2);border:1px solid var(--hc-line);
  border-radius:6px;padding:4px 8px;font-size:12px;max-width:260px;min-width:0;cursor:pointer;
  transition:border-color .12s ease,color .12s ease;
}
.hc-sel:hover{border-color:var(--hc-line2);}
.hc-meta{font-size:11px;color:var(--hc-text4);margin-left:auto;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:46%;}
.hc-head{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:26px;}
.hc-head-l{display:flex;align-items:center;gap:7px;min-width:0;flex-wrap:wrap;}
.hc-hero{font-size:16px;font-weight:500;letter-spacing:-.02em;}
.hc-dot{width:3px;height:3px;border-radius:50%;background:var(--hc-text4);display:inline-block;}
.hc-cache{
  display:inline-flex;align-items:center;gap:5px;background:none;border:none;padding:2px 5px;
  color:var(--hc-text3);font-size:12px;cursor:pointer;border-radius:4px;
  transition:background-color .12s ease,color .12s ease,opacity .18s ease;
}
.hc-cache:hover{background:var(--hc-hover);color:var(--hc-text2);}
.hc-cache:active{background:var(--hc-press);}
.hc-cache.on{color:var(--hc-text);background:var(--hc-active);}
.hc-cache.warn{color:var(--hc-warn);}
.hc-head-r{display:flex;align-items:center;gap:2px;flex-shrink:0;}
.hc-btn{
  display:inline-flex;align-items:center;justify-content:center;gap:5px;height:24px;padding:0 7px;
  border:none;border-radius:4px;background:transparent;color:var(--hc-text3);font-size:11px;cursor:pointer;
  transition:background-color .12s ease,color .12s ease;
}
.hc-btn:hover{background:var(--hc-hover);color:var(--hc-text);}
.hc-btn:active{background:var(--hc-press);}
.hc-btn.icon{width:24px;padding:0;}
.hc-btn.on{background:var(--hc-active);color:var(--hc-text);}
.hc-rail{position:relative;height:8px;margin:8px 0 2px;flex-shrink:0;}
.hc-rail-track{position:absolute;left:0;right:0;top:2px;height:4px;border-radius:2px;background:var(--hc-card2);}
.hc-rail-segs{position:absolute;left:0;right:0;top:2px;height:4px;display:flex;gap:1px;align-items:center;overflow:hidden;border-radius:2px;}
.hc-rail-seg{height:4px;border-radius:1px;min-width:1px;flex-shrink:0;transition:opacity .18s ease,background-color .18s ease;}
.hc-rail-notch{position:absolute;top:0;width:1.5px;height:8px;border-radius:1px;background:var(--hc-text3);opacity:.85;}
.hc-sec{margin-top:16px;}
.hc-sec-h{display:flex;align-items:center;justify-content:space-between;gap:8px;height:22px;margin-bottom:4px;}
.hc-sec-t{font-size:12px;color:var(--hc-text2);letter-spacing:-.01em;}
.hc-modes{display:flex;gap:2px;}
.hc-mode{background:none;border:none;padding:2px 5px;border-radius:3px;font-size:11px;color:var(--hc-text4);opacity:.48;cursor:pointer;transition:background-color .12s ease,color .12s ease,opacity .12s ease;}
.hc-mode:hover{background:var(--hc-hover);color:var(--hc-text2);opacity:.8;}
.hc-mode:active{background:var(--hc-press);}
.hc-mode.on{color:var(--hc-text2);font-weight:500;opacity:.92;}
.hc-map-tray{position:relative;padding:3px;border-radius:7px;background:var(--hc-card);border:.5px solid var(--hc-line);width:100%;box-sizing:border-box;}
.hc-map-inner{position:relative;width:100%;}
.hc-tile{
  position:absolute;padding:1px;border:none;background:none;cursor:pointer;border-radius:5px;
}
.hc-tile-in{
  width:100%;height:100%;border-radius:4px;overflow:hidden;position:relative;padding:6px 7px;
  display:flex;flex-direction:column;justify-content:space-between;
  border:1px solid transparent;
  transition:background-color .18s ease,border-color .18s ease,box-shadow .18s ease,filter .15s ease;
}
.hc-tile:hover .hc-tile-in{filter:brightness(1.12);}
.hc-tile:active .hc-tile-in{filter:brightness(.88);}
.hc-tile-name{display:flex;align-items:center;gap:5px;min-width:0;}
.hc-tile-name span{font-size:11px;font-weight:500;letter-spacing:-.01em;color:var(--hc-text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.hc-tile-val{display:flex;align-items:baseline;gap:5px;white-space:nowrap;}
.hc-tile-pct{font-size:11px;color:var(--hc-text2);}
.hc-tile.tall .hc-tile-pct{font-size:14px;font-weight:500;color:var(--hc-text);letter-spacing:-.02em;}
.hc-tile-tok{font-size:10px;color:var(--hc-text3);}
.hc-tile-ico{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;}
.hc-tile-mini{position:absolute;left:0;top:0;right:0;bottom:0;padding:5px 6px;display:flex;flex-direction:column;justify-content:space-between;}
.hc-card{background:var(--hc-card);border:.5px solid var(--hc-line);border-radius:6px;padding:8px 10px 6px;}
.hc-dotgrid{background-image:radial-gradient(color-mix(in srgb,currentColor 11%,transparent) 1px,transparent 1px);background-size:9px 9px;background-position:center;}
.hc-chart{position:relative;display:flex;align-items:flex-end;gap:2px;height:44px;}
.hc-bar{flex:1;min-width:1px;border-radius:1.5px 1.5px 1px 1px;position:relative;transition:opacity .15s ease,background-color .15s ease;}
.hc-axis{display:flex;justify-content:space-between;gap:8px;font-size:10px;color:var(--hc-text3);margin-top:3px;}
.hc-axis span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.hc-axis .r{color:var(--hc-text2);}
.hc-cache-card{min-height:56px;display:flex;flex-direction:column;justify-content:center;gap:6px;}
.hc-cache-big{font-size:20px;font-weight:600;letter-spacing:-.02em;}
.hc-cache-bar{height:4px;border-radius:2px;background:var(--hc-card2);position:relative;overflow:hidden;}
.hc-cache-fill{position:absolute;left:0;top:0;bottom:0;border-radius:2px;background:var(--hc-text2);opacity:.7;transition:width .3s ease;}
.hc-cache-meta{display:flex;gap:14px;flex-wrap:wrap;font-size:10px;color:var(--hc-text3);}
.hc-group{margin-top:14px;}
.hc-group-h{display:flex;align-items:center;justify-content:space-between;font-size:12px;color:var(--hc-text2);margin-bottom:4px;}
.hc-rows{border:.5px solid var(--hc-line);border-radius:6px;background:var(--hc-card);overflow:hidden;}
.hc-row{
  display:flex;align-items:center;gap:8px;width:100%;height:28px;padding:0 12px;border:none;background:none;
  color:var(--hc-text);font-size:13px;letter-spacing:-.01em;cursor:pointer;text-align:left;position:relative;
  transition:background-color .18s ease,opacity .18s ease;
}
.hc-row + .hc-row::before{content:'';position:absolute;left:0;right:0;top:0;height:.5px;background:var(--hc-line);}
.hc-row:hover,.hc-row.hov{background:var(--hc-hover);}
.hc-row:active{background:var(--hc-press);}
.hc-row.sel{background:var(--hc-active);}
.hc-row.dim1{opacity:.54;}
.hc-row.dim2{opacity:.70;}
.hc-row-lbl{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.hc-row-hint{font-size:11px;color:var(--hc-text3);white-space:nowrap;}
.hc-row-bar{width:96px;height:3px;border-radius:1.5px;background:var(--hc-card2);position:relative;flex-shrink:0;overflow:hidden;transition:opacity .18s ease;}
.hc-row-bar i{position:absolute;left:0;top:0;bottom:0;border-radius:1.5px;display:block;}
.hc-row-tok{width:44px;text-align:right;white-space:nowrap;}
.hc-row-pct{width:38px;text-align:right;white-space:nowrap;font-size:11px;color:var(--hc-text3);}
.hc-row-chev{color:var(--hc-text4);transition:transform .15s ease;flex-shrink:0;}
.hc-row-chev.open{transform:rotate(90deg);}
.hc-sub{padding:2px 12px 4px 34px;background:var(--hc-card);}
.hc-sub-row{
  display:flex;align-items:center;gap:8px;width:100%;min-height:25px;padding:2px 0;border:none;background:none;
  color:var(--hc-text2);font-size:12px;cursor:pointer;text-align:left;border-radius:4px;
  transition:background-color .14s ease,color .14s ease;
}
.hc-sub-row:hover{color:var(--hc-text);background:var(--hc-hover);}
.hc-sub-row:active{background:var(--hc-press);}
.hc-sub-dot{width:4px;height:4px;border-radius:50%;flex-shrink:0;}
.hc-sub-lbl{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.hc-sub-tok{color:var(--hc-text3);white-space:nowrap;}
.hc-sub-chev{color:var(--hc-text4);opacity:0;transform:translateX(-3px);transition:opacity .14s ease,transform .14s ease;flex-shrink:0;display:inline-flex;}
.hc-sub-row:hover .hc-sub-chev{opacity:1;transform:none;}
.hc-sub-footrow{
  display:flex;align-items:center;gap:8px;width:100%;min-height:24px;padding:2px 0;border:none;background:none;border-radius:4px;
  color:var(--hc-text3);font-size:11px;cursor:pointer;text-align:left;font-variant-numeric:tabular-nums;
  transition:background-color .14s ease,color .14s ease;
}
.hc-sub-footrow:hover{color:var(--hc-text2);background:var(--hc-hover);}
.hc-sub-footrow:active{background:var(--hc-press);}
.hc-sub-note{font-size:11px;color:var(--hc-text4);padding:4px 2px 4px 0;line-height:1.5;}
.hc-status{border:.5px solid var(--hc-line);border-radius:6px;background:var(--hc-card);padding:22px 16px;text-align:center;color:var(--hc-text2);display:flex;flex-direction:column;align-items:center;gap:8px;margin-top:14px;}
.hc-status .t{color:var(--hc-text);font-weight:500;}
.hc-status .d{font-size:12px;color:var(--hc-text3);}
.hc-warn{font-size:11px;color:var(--hc-warn);margin-top:6px;}
.hc-skel{background:var(--hc-line);opacity:.4;border-radius:4px;animation:hcp 1.2s infinite;}
@keyframes hcp{0%,100%{opacity:.32}50%{opacity:.14}}
.hc-backdrop{
  position:fixed;inset:0;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:20px;z-index:60;
  animation:hcFade .15s ease-out;
}
.hc-dialog{
  width:min(1000px,100%);height:min(86vh,760px);background:var(--ui-bg-card,var(--ui-bg-elevated,#141416));
  border:1px solid var(--hc-line2);border-radius:10px;display:flex;flex-direction:column;overflow:hidden;
  box-shadow:0 24px 64px rgba(0,0,0,.5);color:var(--hc-text);
  animation:hcPop .18s cubic-bezier(.2,.8,.3,1);
}
@keyframes hcFade{from{opacity:0}to{opacity:1}}
@keyframes hcPop{from{opacity:0;transform:scale(.985) translateY(5px)}to{opacity:1;transform:none}}
.hc-dialog-h{display:flex;align-items:center;gap:8px;padding:10px 14px;border-bottom:1px solid var(--hc-line);flex-shrink:0;}
.hc-dialog-t{font-size:13px;font-weight:600;}
.hc-dialog-b{display:flex;flex:1;min-height:0;}
.hc-tape{flex-shrink:0;padding:2px 6px 0;}
.hc-tape-frame{position:relative;height:12px;}
.hc-tape-track{position:absolute;left:0;right:0;top:3px;height:6px;border-radius:1.5px;background:var(--hc-card2);}
.hc-tape-segs{position:absolute;left:0;right:0;top:0;bottom:0;display:flex;gap:1px;align-items:center;}
.hc-tape-seg{min-width:1.5px;border:none;padding:0;background:none;cursor:pointer;border-radius:1.5px;flex-basis:0;transition:height .15s ease,opacity .15s ease,background-color .15s ease;}
.hc-tape-div{width:1px;height:12px;margin:0 2px;background:var(--hc-line2);opacity:.7;flex-shrink:0;}
.hc-tape-read{display:flex;align-items:center;justify-content:space-between;gap:12px;height:16px;margin-top:5px;font-size:11px;color:var(--hc-text3);}
.hc-tape-read .l{display:flex;align-items:center;gap:6px;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.hc-raw-list{width:270px;border-right:1px solid var(--hc-line);overflow-y:auto;flex-shrink:0;padding:6px;}
.hc-raw-filter{display:flex;gap:4px;padding:6px 6px 8px;flex-wrap:wrap;border-bottom:1px solid var(--hc-line);flex-shrink:0;}
.hc-chip{background:none;border:1px solid var(--hc-line);border-radius:999px;padding:2px 9px;font-size:11px;color:var(--hc-text3);cursor:pointer;transition:background-color .12s ease,color .12s ease,border-color .12s ease;}
.hc-chip:hover{color:var(--hc-text);background:var(--hc-hover);}
.hc-chip:active{background:var(--hc-press);}
.hc-chip.on{border-color:var(--hc-text3);color:var(--hc-text);}
.hc-raw-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 7px 3px;font-size:10.5px;font-weight:500;letter-spacing:.02em;color:var(--hc-text4);}
.hc-raw-head b{font-weight:500;font-variant-numeric:tabular-nums;color:var(--hc-text4);}
.hc-raw-item{
  display:flex;align-items:center;gap:7px;width:100%;padding:5px 7px;border:none;background:none;border-radius:5px;
  color:var(--hc-text2);font-size:12px;cursor:pointer;text-align:left;
}
.hc-raw-item:hover{background:var(--hc-hover);color:var(--hc-text);}
.hc-raw-item:active{background:var(--hc-press);}
.hc-raw-item.on{background:var(--hc-active);color:var(--hc-text);}
.hc-raw-item.on span.l{font-weight:500;}
.hc-raw-item span.l{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.hc-raw-item span.t{font-size:10px;color:var(--hc-text4);white-space:nowrap;font-variant-numeric:tabular-nums;}
.hc-raw-item.on span.t{color:var(--hc-text3);}
.hc-raw-view{flex:1;min-width:0;display:flex;flex-direction:column;}
.hc-raw-view-h{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 12px;border-bottom:1px solid var(--hc-line);font-size:11px;color:var(--hc-text3);flex-shrink:0;}
.hc-raw-view-h .l{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--hc-text2);}
.hc-nav-btn{width:26px;height:26px;padding:0;border-radius:5px;font-size:15px;}
.hc-nav-btn:disabled{opacity:.25;cursor:default;background:none!important;}
.hc-raw-pre{
  flex:1;overflow:auto;margin:0;padding:12px 14px;font-family:var(--hc-mono);font-size:11.5px;line-height:1.55;
  white-space:pre-wrap;word-break:break-word;color:var(--hc-text2);
}
.hc-empty-raw{flex:1;display:flex;align-items:center;justify-content:center;color:var(--hc-text3);font-size:12px;}
@media (prefers-reduced-motion: reduce){
  .hc-root *,.hc-dialog,.hc-backdrop{transition:none!important;animation:none!important;}
}
@media (max-width:640px){
  .hc-root{padding:12px 12px 64px;font-size:12.5px;}
  .hc-meta{max-width:100%;margin-left:0;flex-basis:100%;}
  .hc-hero{font-size:15px;}
  .hc-row{padding:0 9px;gap:6px;height:30px;}
  .hc-row-bar{width:52px;}
  .hc-row-tok{width:40px;}
  .hc-row-pct{width:34px;}
  .hc-row-hint{display:none;}
  .hc-raw-list{width:100%;max-height:38%;border-right:none;border-bottom:1px solid var(--hc-line);}
  .hc-dialog-b{flex-direction:column;}
  .hc-dialog{height:92vh;}
  .hc-backdrop{padding:8px;}
  .hc-sub{padding-left:22px;}
}
@media (max-width:420px){
  .hc-row-bar{display:none;}
  .hc-tile-in{padding:5px;}
}
`

// ── treemap (Bruls-Huizing-van Wijk, same as opencode tab_charts.js) ──────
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

function buildMap(buckets, mapW, gauge) {
  const denom = Math.max(1, Number(gauge.used) || 0)
  const trayPad = 3
  const mapH = mapW >= 500 ? 96 : 88
  const innerW = Math.max(180, mapW - trayPad * 2 - 1)
  const known = []
  let smallSum = 0
  let smallAllSetup = true
  for (const b of buckets) {
    if (b.tokens <= 0) continue
    if (b.tokens / denom < 0.018) {
      smallSum += b.tokens
      if (b.group !== 'setup') smallAllSetup = false
      continue
    }
    known.push({ id: b.id, cat: b.id, label: b.label, value: b.tokens, share: b.tokens / denom, kind: 'cat', group: b.group })
  }
  if (smallSum > 0 && smallSum / denom >= 0.008) {
    known.push({
      id: 'c-small',
      cat: SMALL_KEY,
      label: smallAllSetup ? 'Setup' : 'Other',
      value: smallSum,
      share: smallSum / denom,
      kind: 'small'
    })
  }
  const rects = layoutTreemap(known, 0, 0, innerW, mapH)
  const tiles = rects.map(r => {
    const isSmall = r.item.kind === 'small'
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
  return { tiles, innerW, mapH, trayPad, total: known.reduce((a, x) => a + x.value, 0) }
}

// ── small components ──────────────────────────────────────────────────────
function Ring({ pct, size = 16, stroke = 2 }) {
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  const p = Math.max(0, Math.min(100, Number(pct) || 0))
  return h(
    'svg',
    { width: size, height: size, viewBox: `0 0 ${size} ${size}`, style: { display: 'block', flexShrink: 0 } },
    h('circle', {
      cx: size / 2,
      cy: size / 2,
      r,
      fill: 'none',
      stroke: 'var(--ui-stroke-secondary, #3a3a42)',
      strokeWidth: stroke
    }),
    h('circle', {
      cx: size / 2,
      cy: size / 2,
      r,
      fill: 'none',
      stroke: p >= 90 ? 'var(--hc-danger)' : 'var(--hc-accent)',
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

// ── wire-order tape (opencode raw_modal_views.js buildOrderTape) ──────────
function OrderTape({ parts, pickedId, hovId, onSelect, onEnter, onLeave }) {
  const { bins, offsets } = useMemo(() => {
    const tot = Math.max(1, parts.reduce((a, p) => a + (p.tokens || 0), 0))
    const minShare = parts.length > 180 ? 0.011 : parts.length > 80 ? 0.006 : 0.003
    const off = new Map()
    let run = 0
    for (const p of parts) {
      off.set(p.id, run)
      run += p.tokens || 0
    }
    const bs = []
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]
      const w = Math.max(1, p.tokens || 0)
      const isSel = p.id === pickedId
      const prev = bs[bs.length - 1]
      if (!isSel && prev && !prev.hasSel && prev.group === p.group && w / tot < minShare && prev.weight / tot < minShare * 2.4) {
        prev.weight += w
        prev.endI = i
        if (w > prev.maxW) {
          prev.maxW = w
          prev.rep = p
        }
      } else {
        bs.push({ group: p.group, weight: w, maxW: w, startI: i, endI: i, rep: p, hasSel: isSel })
      }
    }
    return { bins: bs, offsets: off, tot }
  }, [parts, pickedId])

  const hovIdx = hovId != null ? parts.findIndex(p => p.id === hovId) : -1
  const tot = Math.max(1, parts.reduce((a, p) => a + (p.tokens || 0), 0))
  const active = (hovIdx >= 0 ? parts[hovIdx] : null) || parts.find(p => p.id === pickedId) || parts[0] || null
  const activeOff = active ? offsets.get(active.id) || 0 : 0

  const segs = []
  let prevGroup = null
  for (let i = 0; i < bins.length; i++) {
    const b = bins[i]
    if (prevGroup !== null && prevGroup !== b.group) {
      segs.push(h('span', { key: 'd' + i, className: 'hc-tape-div' }))
    }
    prevGroup = b.group
    const selHere = pickedId != null && pickedRange(b, parts, pickedId)
    const hovHere = hovIdx >= 0 && hovIdx >= b.startI && hovIdx <= b.endI
    const segH = selHere ? 12 : hovHere ? 10 : 6
    const fill = selHere ? 'var(--hc-text)' : hueOf(b.rep.bucket)
    const op = selHere ? 1 : hovHere ? 0.96 : hovIdx >= 0 ? 0.22 : 0.46
    segs.push(
      h('button', {
        key: 's' + i,
        type: 'button',
        className: 'hc-tape-seg',
        style: { flexGrow: b.weight, height: segH, background: fill, opacity: op },
        title: `${b.rep.label} · ${fmtTok(b.rep.tokens)} tok — click to open`,
        'aria-label': b.rep.label,
        onMouseEnter: () => onEnter(b.rep.id),
        onMouseLeave: () => onLeave(b.rep.id),
        onClick: () => onSelect(b.rep)
      })
    )
  }

  return h(
    'div',
    { className: 'hc-tape' },
    h('div', { className: 'hc-tape-frame' }, h('div', { className: 'hc-tape-track' }), h('div', { className: 'hc-tape-segs' }, segs)),
    h(
      'div',
      { className: 'hc-tape-read' },
      active
        ? h(
            'span',
            { className: 'l' },
            h('i', { style: { width: 5, height: 5, borderRadius: 2, background: hueOf(active.bucket), opacity: 0.9, flexShrink: 0, display: 'inline-block' } }),
            h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, active.label),
            active.tokens > 0 ? h('span', { className: 'hc-num', style: { color: 'var(--hc-text4)', flexShrink: 0 } }, fmtTok(active.tokens)) : null
          )
        : h('span'),
      active
        ? h('span', { className: 'hc-num', title: `~${fmtNum(activeOff)} tokens into the prompt` }, `${Math.round((activeOff / tot) * 100)}%`)
        : null
    )
  )
}
function pickedRange(bin, parts, pickedId) {
  // selected part id → index, kept cheap by scanning bin boundaries only
  for (let i = bin.startI; i <= bin.endI; i++) {
    if (parts[i] && parts[i].id === pickedId) return true
  }
  return false
}

// ── raw modal ─────────────────────────────────────────────────────────────
function RawModal({ sid, profile, initialId, initialQuery, initialBucket, onBusy, onClose }) {
  const [data, setData] = useState(null)
  const [err, setErr] = useState(null)
  const [group, setGroup] = useState(initialBucket ? (initialBucket === 'catalog' || initialBucket === 'mcp' ? 'setup' : 'all') : 'all')
  const [bucket, setBucket] = useState(initialBucket || null)
  const [q, setQ] = useState(initialId ? '' : initialQuery || '')
  const [picked, setPicked] = useState(initialId || null)
  const [copied, setCopied] = useState(false)
  const [hovP, enterP, leaveP, resetP] = useGraceHover(RAW_HOVER_LEAVE_MS)
  const listRef = useRef(null)

  useEffect(() => {
    let alive = true
    setData(null)
    setErr(null)
    if (onBusy) onBusy(true)
    const url = `/session/${encodeURIComponent(sid)}/raw${profile && profile !== 'default' ? `?profile=${encodeURIComponent(profile)}` : ''}`
    rest(url)
      .then(d => {
        if (!alive) return
        setData(d)
        if (!initialId && d.parts && d.parts.length) setPicked(d.parts[0].id)
      })
      .catch(e => alive && setErr(errText(e)))
      .finally(() => {
        if (alive && onBusy) onBusy(false)
      })
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sid, profile])

  useEffect(() => {
    const esc = e => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', esc)
    return () => document.removeEventListener('keydown', esc)
  }, [onClose])

  const parts = (data && data.parts) || []
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return parts.filter(p => {
      if (group !== 'all' && p.group !== group) return false
      if (bucket && p.bucket !== bucket) return false
      if (needle && !(String(p.label || '') + ' ' + String(p.text || '')).toLowerCase().includes(needle)) return false
      return true
    })
  }, [parts, group, q, bucket])

  // grouped rail entries with setup/session headers carrying counts + tokens
  const entries = useMemo(() => {
    const stats = {}
    for (const p of parts) {
      const s = stats[p.group] || (stats[p.group] = { n: 0, tok: 0 })
      s.n++
      s.tok += p.tokens || 0
    }
    const out = []
    let lastG = null
    for (const p of shown) {
      if (p.group !== lastG) {
        lastG = p.group
        const s = stats[p.group] || { n: 0, tok: 0 }
        out.push({ kind: 'head', key: 'h-' + p.group, g: p.group, n: s.n, tok: s.tok })
      }
      out.push({ kind: 'item', key: p.id, p })
    }
    return out
  }, [shown, parts])

  const cur = parts.find(p => p.id === picked) || shown[0] || null

  // scroll the rail to the picked row whenever the selection changes from
  // anywhere (tape click, prev/next, ledger deep-link). Effects run after
  // commit, so the row node already exists — no rAF needed.
  useEffect(() => {
    if (!picked || !listRef.current) return
    const el = listRef.current.querySelector(`[data-part="${(window.CSS && CSS.escape ? CSS.escape(picked) : picked)}"]`)
    if (el) el.scrollIntoView({ block: 'nearest' })
  }, [picked, group, bucket, data])

  // opencode selectPartFromNav: stepping to a part hidden by the active
  // filter resets the filter instead of failing silently
  const selectPart = useCallback(
    p => {
      if (group !== 'all' && p.group !== group) {
        resetP()
        setGroup('all')
        setBucket(null)
      } else if (bucket && p.bucket !== bucket) {
        setBucket(null)
      }
      setPicked(p.id)
    },
    [group, bucket, resetP]
  )

  const curIdx = cur ? parts.findIndex(p => p.id === cur.id) : -1
  const step = useCallback(
    delta => {
      if (curIdx < 0 || !parts.length) return
      const ni = curIdx + delta
      if (ni < 0 || ni >= parts.length) return
      selectPart(parts[ni])
    },
    [curIdx, parts, selectPart]
  )

  const copy = () => {
    if (!cur) return
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(cur.text || '').then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      })
    }
  }

  return h(
    'div',
    { className: 'hc-backdrop', onMouseDown: e => e.target === e.currentTarget && onClose() },
    h(
      'div',
      { className: 'hc-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Raw context' },
      h(
        'div',
        { className: 'hc-dialog-h' },
        h('span', { className: 'hc-dialog-t' }, 'Raw context'),
        data ? h('span', { className: 'hc-muted', style: { fontSize: 11 } }, `${parts.length} parts · ${fmtTok(parts.reduce((a, p) => a + (p.tokens || 0), 0))} tokens`) : null,
        h('span', { style: { flex: 1 } }),
        h(
          'button',
          { type: 'button', className: 'hc-btn icon', onClick: onClose, title: 'Close (Esc)', 'aria-label': 'Close' },
          h(Icon, { name: 'x', size: 14 })
        )
      ),
      parts.length
        ? h(OrderTape, {
            parts,
            pickedId: cur ? cur.id : null,
            hovId: hovP,
            onSelect: selectPart,
            onEnter: enterP,
            onLeave: leaveP
          })
        : null,
      h(
        'div',
        { className: 'hc-dialog-b' },
        h(
          'div',
          { className: 'hc-raw-list', ref: listRef },
          h(
            'div',
            { className: 'hc-raw-filter' },
            [
              ['all', 'All'],
              ['setup', 'Setup'],
              ['session', 'Session']
            ].map(([k, label]) =>
              h(
                'button',
                {
                  key: k,
                  type: 'button',
                  className: 'hc-chip' + (group === k ? ' on' : ''),
                  onClick: () => setGroup(k)
                },
                label
              )
            ),
            h('input', {
              value: q,
              onChange: e => setQ(e.target.value),
              placeholder: 'Filter…',
              'aria-label': 'Filter raw parts',
              style: {
                width: '100%',
                marginTop: 4,
                background: 'transparent',
                border: '1px solid var(--hc-line)',
                borderRadius: 5,
                color: 'var(--hc-text)',
                fontSize: 11,
                padding: '4px 7px',
                outline: 'none'
              }
            })
          ),
          err
            ? h('div', { className: 'hc-status' }, h('div', { className: 'd' }, 'Could not load raw context: ' + err))
            : !data
              ? h('div', { style: { padding: 12 } }, [h('div', { key: 1, className: 'hc-skel', style: { height: 22, marginBottom: 6 } }), h('div', { key: 2, className: 'hc-skel', style: { height: 22, marginBottom: 6 } }), h('div', { key: 3, className: 'hc-skel', style: { height: 22 } })])
              : entries.map(e =>
                  e.kind === 'head'
                    ? h(
                        'div',
                        { key: e.key, className: 'hc-raw-head' },
                        h('span', null, e.g === 'setup' ? 'SETUP & RULES' : 'SESSION'),
                        h('b', null, `${e.n} · ${fmtTok(e.tok)}`)
                      )
                    : h(
                        'button',
                        {
                          key: e.key,
                          type: 'button',
                          'data-part': e.p.id,
                          className: 'hc-raw-item' + (cur && cur.id === e.p.id ? ' on' : '') + (hovP === e.p.id ? ' hovp' : ''),
                          onMouseEnter: () => enterP(e.p.id),
                          onMouseLeave: () => leaveP(e.p.id),
                          onClick: () => setPicked(e.p.id)
                        },
                        h('i', {
                          style: {
                            width: 6,
                            height: 6,
                            borderRadius: 2,
                            background: hueOf(e.p.bucket),
                            opacity: cur && cur.id === e.p.id ? 1 : 0.52,
                            flexShrink: 0,
                            display: 'inline-block'
                          }
                        }),
                        h('span', { className: 'l' }, e.p.label),
                        h('span', { className: 't' }, fmtTok(e.p.tokens))
                      )
                )
        ),
        h(
          'div',
          { className: 'hc-raw-view' },
          cur
            ? [
                h(
                  'div',
                  { key: 'h', className: 'hc-raw-view-h' },
                  h(
                    'span',
                    { className: 'l' },
                    cur.label,
                    ' · ',
                    fmtTok(cur.tokens),
                    ' tok · ',
                    fmtInt(cur.chars),
                    ' chars',
                    cur.truncated ? ' · truncated' : ''
                  ),
                  h(
                    'span',
                    { style: { display: 'inline-flex', gap: 4, alignItems: 'center', flexShrink: 0 } },
                    h(
                      'button',
                      { type: 'button', className: 'hc-btn hc-nav-btn', onClick: () => step(-1), disabled: curIdx <= 0, title: 'Previous part', 'aria-label': 'Previous part' },
                      h(Icon, { name: 'chevl', size: 12 })
                    ),
                    h(
                      'button',
                      { type: 'button', className: 'hc-btn hc-nav-btn', onClick: () => step(1), disabled: curIdx < 0 || curIdx >= parts.length - 1, title: 'Next part', 'aria-label': 'Next part' },
                      h(Icon, { name: 'chev', size: 12 })
                    ),
                    h(
                      'button',
                      { type: 'button', className: 'hc-btn', onClick: copy, title: 'Copy text' },
                      h(Icon, { name: 'copy', size: 12 }),
                      copied ? 'Copied' : 'Copy'
                    )
                  )
                ),
                h('pre', { key: 'p', className: 'hc-raw-pre' }, cur.text || '(empty)')
              ]
            : h('div', { className: 'hc-empty-raw' }, data ? 'No parts match.' : 'Loading…')
        )
      )
    )
  )
}

// ── page ──────────────────────────────────────────────────────────────────
function ContextPage() {
  const focusedStored = useValue(host.state.focusedStoredSessionId)
  const focusedRuntime = useValue(host.state.focusedSessionId)
  const busy = useValue(host.state.busy)
  const [pickedSid, setPickedSid] = useState(null)
  const [profile, setProfile] = useState(null)
  const prevFocus = useRef(focusedStored)
  const [sel, setSel] = useState(null)
  const [hov, enterHov, leaveHov, resetHov] = useGraceHover(HOVER_LEAVE_MS)
  const [expanded, setExpanded] = useState({})
  const [mode, setMode] = useState('added')
  const [rawBusy, setRawBusy] = useState(false)
  const [raw, setRaw] = useState(null)
  const [mapNodeRef, mapW] = useElWidth()

  useEffect(() => {
    if (focusedStored !== prevFocus.current) {
      prevFocus.current = focusedStored
      setPickedSid(null)
      setSel(null)
      resetHov()
    }
  }, [focusedStored])

  const sessionsSt = useQuery({
    queryKey: ['hermes-context', 'sessions'],
    queryFn: () => rest('/sessions?limit=30'),
    staleTime: 15000,
    refetchOnWindowFocus: false,
    retry: false
  })
  const sessionList = (sessionsSt.data && sessionsSt.data.sessions) || []
  const fallbackSid = (() => {
    const solid = sessionList.find(s => (s.source || '') !== 'subagent' && (s.message_count || 0) >= 4)
    return (solid && solid.id) || (sessionList[0] && sessionList[0].id) || null
  })()
  const sid = pickedSid || focusedStored || fallbackSid
  const isFocusedSession = Boolean(sid && focusedStored && sid === focusedStored)

  const snapSt = useQuery({
    queryKey: ['hermes-context', 'session', sid, profile || 'default'],
    queryFn: () => rest(`/session/${encodeURIComponent(sid)}${profile && profile !== 'default' ? `?profile=${encodeURIComponent(profile)}` : ''}`),
    enabled: Boolean(sid),
    staleTime: 2000,
    refetchOnWindowFocus: false,
    retry: false,
    refetchInterval: isFocusedSession && busy ? 3500 : false
  })

  const rpcSt = useQuery({
    queryKey: ['hermes-context', 'rpc', focusedRuntime, sid],
    queryFn: () => host.request('session.context_breakdown', { session_id: focusedRuntime }),
    enabled: Boolean(isFocusedSession && focusedRuntime),
    staleTime: 2000,
    refetchOnWindowFocus: false,
    retry: false,
    refetchInterval: busy ? 3500 : false
  })

  // refetch once when a turn finishes
  const prevBusy = useRef(busy)
  useEffect(() => {
    if (prevBusy.current && !busy) {
      snapSt.refetch()
      if (isFocusedSession && focusedRuntime) rpcSt.refetch()
    }
    prevBusy.current = busy
  }, [busy])

  const snap = snapSt.data
  const rpc = isFocusedSession && rpcSt.data ? rpcSt.data : null

  const view = useMemo(() => {
    if (!snap) return null
    const estTotal = Number(snap.estimated_total) || 0
    let gauge = { ...(snap.gauge || {}) }
    if (rpc && Number(rpc.context_max) > 0) {
      gauge = {
        used: Number(rpc.context_used) || 0,
        limit: Number(rpc.context_max) || 0,
        percent: Number(rpc.context_percent) || 0,
        estimated: Boolean(rpc.context_estimated),
        source: rpc.context_source || 'provider_usage',
        compaction_trigger: gauge.compaction_trigger,
        threshold: gauge.threshold
      }
    }
    const used = Number(gauge.used) || estTotal
    const scale = estTotal > 0 && used > 0 ? used / estTotal : 1
    const mkBucket = (b, group) => {
      const items = (b.items || []).map(i => ({
        ...i,
        disp: Math.max(1, Math.round(i.tokens * scale))
      }))
      const tokens = items.reduce((a, i) => a + i.disp, 0)
      return { id: b.id, label: b.label, group, tokens, items, rawTokens: (b.items || []).reduce((a, i) => a + i.tokens, 0) }
    }
    const sessionBuckets = (snap.session_buckets || []).map(b => mkBucket(b, 'session'))
    const setupBuckets = (snap.setup || []).map(b => mkBucket(b, 'setup'))
    let buckets = [...setupBuckets, ...sessionBuckets]
    const accounted = buckets.reduce((a, b) => a + b.tokens, 0)
    const unattributed = Math.max(0, used - accounted)
    if (unattributed / Math.max(1, used) >= 0.005) {
      buckets.push({
        id: 'unattributed',
        label: 'Unattributed',
        group: 'setup',
        tokens: unattributed,
        items: []
      })
    }
    const total = Math.max(1, used)
    const forMap = buckets.map(b => ({ ...b, share: b.tokens / total }))
    // steps (scale to the same gauge)
    const steps = (snap.steps || []).map(st => ({
      index: st.index,
      prompt: Math.round(st.prompt * scale),
      delta: Math.max(1, Math.round(st.delta * scale)),
      primaryCat: st.primaryCat || 'chat',
      label: '#' + st.index
    }))
    return {
      gauge,
      buckets,
      forMap,
      used,
      scale,
      steps,
      cache: snap.cache || {},
      clock: snap.cache_clock || null,
      session: snap.session || {},
      contextFiles: (rpc && rpc.context_files) || []
    }
  }, [snap, rpc])

  // buckets under 1.8% fold into the Setup/Other tile (opencode computeSmallSet)
  const smalls = useMemo(
    () => new Set(view ? view.forMap.filter(b => b.tokens / Math.max(1, view.used) < 0.018).map(b => b.id) : []),
    [view]
  )
  const focusKey = hov || sel
  const catHit = (focusId, catId) => {
    if (!focusId) return false
    if (focusId === SMALL_KEY) return catId === SMALL_KEY || smalls.has(catId)
    return focusId === catId || (catId === SMALL_KEY && smalls.has(focusId))
  }
  // dim tier: 0 focused/neutral · 1 selection-dim · 2 hover-dim (hover wins)
  const dimOf = id => (focusKey && !catHit(focusKey, id) ? (hov ? 2 : 1) : 0)

  if (!sid) {
    return h(
      'div',
      { className: 'hc-scroll' },
      h('style', null, CSS),
      h(
        'div',
        { className: 'hc-root' },
        h('h2', { className: 'hc-title', style: { marginBottom: 12 } }, 'Context'),
        h(
          'div',
          { className: 'hc-status' },
          h('div', { className: 't' }, sessionsSt.isLoading ? 'Loading sessions…' : 'No session selected'),
          h('div', { className: 'd' }, 'Open a chat, then come back — or pick one from the list once sessions load.')
        )
      )
    )
  }

  if (snapSt.isError) {
    return h(
      'div',
      { className: 'hc-scroll' },
      h('style', null, CSS),
      h(
        'div',
        { className: 'hc-root' },
        h('h2', { className: 'hc-title', style: { marginBottom: 12 } }, 'Context'),
        h(
          'div',
          { className: 'hc-status' },
          h('div', { className: 't' }, 'Could not load breakdown'),
          h('div', { className: 'd' }, errText(snapSt.error)),
          h(
            'button',
            { type: 'button', className: 'hc-btn', style: { border: '1px solid var(--hc-line)' }, onClick: () => snapSt.refetch() },
            'Retry'
          )
        )
      )
    )
  }

  const loading = snapSt.isLoading || !view
  const rootHead = h(
    'div',
    { className: 'hc-topbar' },
    h('h2', { className: 'hc-title' }, 'Context'),
    h(
      'select',
      {
        className: 'hc-sel',
        value: sid,
        'aria-label': 'Session',
        onChange: e => {
          setPickedSid(e.target.value === focusedStored ? null : e.target.value)
          setSel(null)
          resetHov()
        }
      },
      sessionList.length === 0 ? h('option', { value: sid }, snap ? snap.session.title : sid) : null,
      sessionList.map(s =>
        h(
          'option',
          { key: s.id, value: s.id },
          `${(s.title || '(untitled)').slice(0, 42)} · ${s.source || 'local'}`
        )
      ),
      sessionList.length && !sessionList.some(s => s.id === sid)
        ? h('option', { key: 'cur', value: sid }, (snap && snap.session.title) || sid)
        : null
    ),
    view
      ? h(
          'span',
          { className: 'hc-meta', title: view.session.cwd || '' },
          [view.session.model, view.session.provider, view.session.source].filter(Boolean).join(' · ') +
            (view.session.profile && view.session.profile !== 'default' ? ' · profile ' + view.session.profile : '')
        )
      : null
  )

  // ── header numbers ───────────────────────────────────────────────────────
  let header = null
  if (view) {
    const g = view.gauge
    const pct = g.limit > 0 ? Math.round((view.used / g.limit) * 100) : Number(g.percent) || 0
    const pctShown = Math.max(0, Math.min(999, pct))
    const prefix = g.estimated ? '~' : ''
    const cache = view.cache || {}
    const cachePct = cache.pct
    const cacheWarn = cachePct != null && cachePct < 50
    const cacheActive = mode === 'cache'
    const comp = g.compaction_trigger && g.limit ? Math.min(100, (g.compaction_trigger / g.limit) * 100) : null
    const railSegs = view.forMap.filter(b => b.tokens / Math.max(1, view.used) >= 0.0025)
    const cacheTitle = cachePct != null
      ? `Cache hit ${cachePct.toFixed(2).replace(/\.?0+$/, '')}% — click to ${cacheActive ? 'leave' : 'show'} cache mode` +
        (cache.read != null ? ` · read ${fmtInt(cache.read)}` : '') +
        (cache.fresh != null ? ` · fresh ${fmtInt(cache.fresh)}` : '') +
        (cache.write ? ` · write ${fmtInt(cache.write)}` : '') +
        (cache.requests != null ? ` · ${fmtInt(cache.requests)} requests` : '')
      : 'Prompt-cache hits for this session'
    header = h(
      'div',
      null,
      h(
        'div',
        { className: 'hc-head' },
        h(
          'div',
          {
            className: 'hc-head-l',
            title: `${prefix}${pct}% context used · ${g.limit ? `${fmtNum(view.used)} / ${fmtNum(g.limit)} tokens` : `${fmtNum(view.used)} tokens`}`
          },
          h(Ring, { pct: pctShown, size: 18, stroke: 2 }),
          h('span', { className: 'hc-hero hc-num' }, `${prefix}${pct}%`),
          h('span', { className: 'hc-dot' }),
          h(
            'span',
            { className: 'hc-num', style: { fontSize: 13, color: 'var(--hc-text2)' } },
            g.limit ? `${prefix}${fmtNum(view.used)} / ${fmtNum(g.limit)}` : `${prefix}${fmtNum(view.used)}`
          ),
          cachePct != null
            ? h(
                'span',
                { className: 'hc-dot' },
              )
            : null,
          cachePct != null
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'hc-cache' + (cacheActive ? ' on' : '') + (cacheWarn ? ' warn' : ''),
                  onClick: () => setMode(m => (m === 'cache' ? 'added' : 'cache')),
                  title: cacheTitle
                },
                'Cache hit ' + cachePct.toFixed(2).replace(/\.?0+$/, '') + '%'
              )
            : null,
          g.limit && view.used > g.limit
            ? h('span', { style: { fontSize: 11, color: 'var(--hc-danger)', marginLeft: 4 } }, 'Over limit')
            : null
        ),
        h(
          'div',
          { className: 'hc-head-r' },
          h(
            'button',
            {
              type: 'button',
              className: 'hc-btn' + (raw ? ' on' : ''),
              onClick: () => setRaw({ sid, profile, initialId: null }),
              title: 'Show every injected block and message verbatim'
            },
            h('span', { style: { opacity: rawBusy ? 0.45 : 1 } }, 'Raw')
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'hc-btn icon',
              title: 'Export session JSON',
              'aria-label': 'Export session JSON',
              onClick: () => {
                try {
                  const blob = new Blob([JSON.stringify({ ...snap, gauge: view.gauge, exported_at: new Date().toISOString() }, null, 2)], {
                    type: 'application/json'
                  })
                  const url = URL.createObjectURL(blob)
                  const a = document.createElement('a')
                  const name = String(view.session.title || sid).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 60) || 'context'
                  a.href = url
                  a.download = name + '.context.json'
                  document.body.appendChild(a)
                  a.click()
                  a.remove()
                  setTimeout(() => URL.revokeObjectURL(url), 2000)
                } catch (e) {
                  /* ignore */
                }
              }
            },
            h(Icon, { name: 'download', size: 13 })
          )
        )
      ),
      h(
        'div',
        { className: 'hc-rail', title: g.compaction_trigger ? `Tick marks auto-compact trigger (${fmtTok(g.compaction_trigger)} · ${Math.round((g.threshold || 0) * 100)}% of window)` : undefined },
        h('div', { className: 'hc-rail-track' }),
        h(
          'div',
          { className: 'hc-rail-segs' },
          railSegs.map(b => {
            const dim = dimOf(b.id)
            const hit = focusKey ? catHit(focusKey, b.id) : false
            return h('span', {
              key: b.id,
              className: 'hc-rail-seg',
              style: {
                flexGrow: Math.max(1, b.tokens),
                flexBasis: 0,
                background: hit ? 'var(--hc-text)' : b.id === 'unattributed' ? 'var(--hc-card2)' : hueOf(b.id),
                opacity: dim === 2 ? 0.36 : dim === 1 ? 0.28 : hit ? 1 : 0.9
              }
            })
          })
        ),
        comp != null ? h('div', { className: 'hc-rail-notch', style: { left: `calc(${comp}% - .75px)` } }) : null
      )
    )
  }

  // ── map ──────────────────────────────────────────────────────────────────
  let mapNode = null
  if (view) {
    const map = mapW > 0 ? buildMap(view.forMap, mapW, { used: view.used }) : null
    mapNode = h(
      'div',
      { className: 'hc-sec', key: 'map' },
      h('div', { className: 'hc-sec-h' }, h('span', { className: 'hc-sec-t' }, 'Context used')),
      h(
        'div',
        { className: 'hc-map-tray', ref: mapNodeRef },
        h(
          'div',
          { className: 'hc-map-inner', style: { height: mapW >= 500 ? 96 : 88 } },
          map
          ? map.tiles.map(t => {
              const hue = hueOf(t.cat)
              const isUnattr = t.cat === 'unattributed'
              const dim = dimOf(t.cat)
              const dimA = dim === 2 ? 0.62 : dim === 1 ? 0.42 : 1
              const fillMix = dim === 2 ? 10.5 : dim === 1 ? 7 : 17
              const isSel = sel && (sel === t.cat || (sel === SMALL_KEY && t.cat === SMALL_KEY))
              const foc = focusKey ? catHit(focusKey, t.cat) : false
              const bAlpha = isSel ? 80 : foc ? 55 : 24
              const baseFill = `color-mix(in srgb, ${hue} ${fillMix}%, var(--hc-card))`
              const bg = isUnattr
                ? `repeating-linear-gradient(45deg, ${hue} 0 1px, transparent 1px 5px), ${baseFill}`
                : `linear-gradient(rgba(255,255,255,.05), rgba(255,255,255,0) 60%), ${baseFill}`
              return h(
                'button',
                {
                  key: t.id,
                  type: 'button',
                  className: 'hc-tile' + (t.tall ? ' tall' : '') + (isSel ? ' sel' : ''),
                  style: {
                    left: t.x + 2,
                    top: t.y + 2,
                    width: t.w - 2,
                    height: t.h - 2
                  },
                  title: `${t.label} · ${fmtTok(t.value)} tokens (${fmtPct(t.share)}) — click to ${isSel ? 'clear filter' : 'filter'}`,
                  'aria-pressed': isSel ? 'true' : 'false',
                  onMouseEnter: () => enterHov(t.cat),
                  onMouseLeave: () => leaveHov(t.cat),
                  onClick: () => {
                    setSel(v => (v === t.cat || (v === SMALL_KEY && t.cat === SMALL_KEY) ? null : t.cat))
                    if (t.cat !== SMALL_KEY) {
                      setExpanded(v => ({ ...v, [t.cat]: !v[t.cat] }))
                    }
                  }
                },
                h(
                  'span',
                  {
                    className: 'hc-tile-in',
                    style: {
                      background: bg,
                      borderColor: `color-mix(in srgb, ${hue} ${bAlpha}%, transparent)`
                    }
                  },
                  t.showName
                    ? [
                        h(
                          'span',
                          { key: 'name', className: 'hc-tile-name' },
                          h(Icon, { name: catOf(t.cat).icon, size: 12, color: hue, opacity: dimA }),
                          h('span', { style: { opacity: dimA } }, t.label)
                        ),
                        t.showVal
                          ? h(
                              'span',
                              { key: 'val', className: 'hc-tile-val', style: { opacity: dimA } },
                              h('span', { className: 'hc-tile-pct hc-num' }, fmtPct(t.share)),
                              t.tall ? h('span', { className: 'hc-tile-tok hc-num' }, fmtTok(t.value)) : null
                            )
                          : null
                      ]
                    : t.mini
                      ? t.rw >= 46 && t.rh >= 58
                        ? [
                            h('span', { key: 'i', className: 'hc-tile-ico', style: { position: 'static', alignItems: 'flex-start', justifyContent: 'flex-start' } }, h(Icon, { name: catOf(t.cat).icon, size: 13, color: hue, opacity: dimA })),
                            h('span', { key: 'p', className: 'hc-tile-pct hc-num', style: { position: 'static', fontSize: 12, fontWeight: 500, color: 'var(--hc-text)' } }, fmtPct(t.share))
                          ]
                        : h('span', { className: 'hc-tile-ico' }, h(Icon, { name: catOf(t.cat).icon, size: 14, color: hue, opacity: dimA }))
                      : null
                )
              )
            })
          : null
        )
      )
    )
  }

  // ── temporal strip ───────────────────────────────────────────────────────
  let temporal = null
  if (view) {
    const steps = view.steps || []
    const cardW = Math.max(160, mapW - 20)
    const maxCols = mapW >= 520 ? 48 : mapW >= 380 ? 36 : 26
    const cols = Math.max(1, Math.min(maxCols, steps.length))
    const bins = []
    if (steps.length) {
      const per = Math.ceil(steps.length / cols)
      for (let b = 0; b < steps.length; b += per) {
        const group = steps.slice(b, b + per)
        let delta = 0
        let prompt = 0
        let best = group[0]
        for (const st of group) {
          delta += st.delta
          prompt = Math.max(prompt, st.prompt)
          if (st.delta > best.delta) best = st
        }
        bins.push({ delta, prompt, primaryCat: best.primaryCat, first: group[0], last: group[group.length - 1] })
      }
    }
    const maxDelta = Math.max(1, ...bins.map(b => b.delta))
    const maxPrompt = Math.max(1, ...bins.map(b => b.prompt))
    const cache = view.cache || {}
    const cacheMode = mode === 'cache'
    const btn = (k, label) =>
      h(
        'button',
        { key: k, type: 'button', className: 'hc-mode' + (mode === k ? ' on' : ''), onClick: () => setMode(k) },
        label
      )
    let cardBody
    if (cacheMode) {
      const pct = cache.pct != null ? cache.pct : null
      cardBody = h(
        'div',
        { className: 'hc-card hc-cache-card hc-dotgrid' },
        pct == null
          ? h('div', { className: 'hc-muted', style: { fontSize: 12 } }, 'No prompt-cache reads recorded for this session.')
          : [
              h('div', { key: 'b', style: { display: 'flex', alignItems: 'baseline', gap: 10 } }, h('span', { className: 'hc-cache-big hc-num' }, pct.toFixed(2).replace(/\.?0+$/, '') + '%'), h('span', { className: 'hc-muted', style: { fontSize: 11 } }, `share of prompt tokens served from cache · ${fmtInt(cache.requests)} requests`)),
              h('div', { key: 'bar', className: 'hc-cache-bar' }, h('div', { className: 'hc-cache-fill', style: { width: Math.min(100, pct) + '%' } })),
              h(
                'div',
                { key: 'm', className: 'hc-cache-meta' },
                h('span', null, `${fmtInt(cache.read)} read`),
                h('span', null, `${fmtInt(cache.fresh)} fresh`),
                h('span', null, `${fmtInt(cache.write)} write`),
                view.clock && view.clock.read != null ? h('span', null, `last request ${fmtInt(view.clock.read)} read`) : null
              )
            ]
      )
    } else if (!steps.length) {
      cardBody = h('div', { className: 'hc-card', style: { minHeight: 44, display: 'flex', alignItems: 'center' } }, h('span', { className: 'hc-muted', style: { fontSize: 12 } }, 'No assistant turns yet — send a message to see growth.'))
    } else {
      const totalMode = mode === 'total'
      const bars = bins.map((bin, i) => {
        const val = totalMode ? bin.prompt : bin.delta
        const maxRef = totalMode ? maxPrompt : maxDelta
        const hpx = Math.max(2, Math.round((val / maxRef) * 40))
        const isPeak = !totalMode && val === maxDelta && bins.length > 1
        const hit = focusKey ? catHit(focusKey, bin.primaryCat) : false
        const dim = focusKey && !hit
        // opencode states: highlighted bar flips to the inverse ink (.96),
        // dimmed drop to .30, the peak sits at .96, the rest at .80
        const fill = hit ? 'var(--hc-text)' : totalMode ? 'var(--hc-text3)' : hueOf(bin.primaryCat)
        const op = dim ? 0.3 : hit || isPeak ? 0.96 : totalMode ? 0.62 : 0.8
        return h('div', {
          key: i,
          className: 'hc-bar',
          style: { height: hpx + 'px', background: fill, opacity: op },
          title: `#${bin.first.index}${bin.last.index !== bin.first.index ? '–' + bin.last.index : ''} · ${totalMode ? 'prompt ' + fmtTok(bin.prompt) : 'added +' + fmtTok(bin.delta)} · ${catOf(bin.primaryCat).label}`
        })
      })
      const compactLabel = view.gauge.compaction_trigger ? `compact ${fmtTok(view.gauge.compaction_trigger)}` : ''
      const left = `#${steps[0].index} · ${fmtTok(steps[0].prompt)}`
      const right = `#${steps[steps.length - 1].index} · ${fmtTok(steps[steps.length - 1].prompt)}`
      const mid = totalMode
        ? compactLabel
        : steps.length > 1
          ? `peak +${fmtTok(maxDelta)}`
          : ''
      cardBody = h(
        'div',
        { className: 'hc-card' },
        h('div', { className: 'hc-chart hc-dotgrid', role: 'img', 'aria-label': `Prompt size across ${steps.length} assistant turns` }, bars),
        h('div', { className: 'hc-axis hc-num' }, h('span', null, left), h('span', null, mid), h('span', { className: 'r' }, right))
      )
    }
    temporal = h(
      'div',
      { className: 'hc-sec', key: 'time' },
      h(
        'div',
        { className: 'hc-sec-h' },
        h('span', { className: 'hc-sec-t' }, mode === 'added' ? 'Added over time' : mode === 'total' ? 'Cumulative growth' : 'Cache hit rate'),
        h('div', { className: 'hc-modes' }, btn('added', 'Added'), btn('total', 'Total'), btn('cache', 'Cache'))
      ),
      cardBody
    )
  }

  // ── ledger ───────────────────────────────────────────────────────────────
  const ledgerGroup = (label, list, keyPrefix) => {
    if (!list.length) return null
    const total = list.reduce((a, b) => a + b.tokens, 0)
    return h(
      'div',
      { className: 'hc-group', key: keyPrefix },
      h(
        'div',
        { className: 'hc-group-h' },
        h('span', null, label),
        h('span', { className: 'hc-num' }, fmtTok(total))
      ),
      h(
        'div',
        { className: 'hc-rows' },
        list.map(b => {
          const hue = hueOf(b.id)
          const share = b.tokens / Math.max(1, view.used)
          const hit = focusKey ? catHit(focusKey, b.id) : false
          const dim = dimOf(b.id)
          const isSel = sel === b.id
          const isOpen = b.id === 'unattributed' ? sel === 'unattributed' : Boolean(expanded[b.id])
          const items = b.items || []
          const allShown = Boolean(expanded[b.id + ':all'])
          const visible = allShown ? items : items.slice(0, 8)
          const canOpen = b.id === 'unattributed' ? true : items.length > 0
          const row = h(
            'button',
            {
              key: 'r-' + b.id,
              type: 'button',
              className: 'hc-row' + (dim === 1 ? ' dim1' : dim === 2 ? ' dim2' : '') + (hov === b.id ? ' hov' : '') + (isSel ? ' sel' : ''),
              onMouseEnter: () => enterHov(b.id),
              onMouseLeave: () => leaveHov(b.id),
              onClick: () => {
                if (!canOpen) return
                if (b.id === 'unattributed') {
                  setSel(v => (v === 'unattributed' ? null : 'unattributed'))
                  return
                }
                setSel(v => (v === b.id ? null : b.id))
                setExpanded(v => ({ ...v, [b.id]: !v[b.id] }))
              },
              'aria-expanded': canOpen ? isOpen : undefined
            },
            h(Icon, { name: catOf(b.id).icon, size: 13, color: hue, opacity: dim ? (dim === 2 ? 0.7 : 0.54) : hit ? 1 : 0.9 }),
            h('span', { className: 'hc-row-lbl' }, b.label),
            h(
              'span',
              { className: 'hc-row-bar', style: { opacity: dim === 2 ? 0.5 : dim === 1 ? 0.4 : 1 } },
              h('i', {
                style: {
                  width: Math.max(2, Math.min(100, share * 100)) + '%',
                  background: hit ? 'var(--hc-text)' : hue,
                  opacity: dim ? (dim === 2 ? 0.62 : 0.42) : 0.9,
                  ...(b.id === 'unattributed'
                    ? { backgroundImage: `repeating-linear-gradient(45deg, ${hue} 0 1px, transparent 1px 4px)` }
                    : {})
                }
              })
            ),
            h('span', { className: 'hc-row-tok hc-num' }, fmtTok(b.tokens)),
            h('span', { className: 'hc-row-pct hc-num' }, fmtPct(share)),
            canOpen ? h('span', { className: 'hc-row-chev' + (isOpen ? ' open' : '') }, h(Icon, { name: 'chev', size: 11 })) : null
          )
          const sub = isOpen
            ? b.id === 'unattributed'
              ? h(
                  'div',
                  { key: 'x-' + b.id, className: 'hc-sub' },
                  h(
                    'div',
                    { className: 'hc-sub-note' },
                    'Residual between the provider prompt total and the per-part estimate (system prompt, tool schemas and messages are measured independently, then scaled to the provider gauge). No verbatim source exists for this share.'
                  )
                )
              : h(
                  'div',
                  { key: 'x-' + b.id, className: 'hc-sub' },
                  visible.map((it, i) =>
                    h(
                      'button',
                      {
                        key: b.id + i,
                        type: 'button',
                        className: 'hc-sub-row',
                        onClick: () => setRaw({ sid, profile, initialId: it.partId || null, focus: it.partId ? null : it.label }),
                        title: `${it.label} · ${fmtInt(it.chars)} chars · click to view raw`
                      },
                      h('i', { className: 'hc-sub-dot', style: { background: hue, opacity: 0.85 } }),
                      h('span', { className: 'hc-sub-lbl' }, it.label),
                      h('span', { className: 'hc-sub-chev' }, h(Icon, { name: 'chev', size: 10 })),
                      h('span', { className: 'hc-sub-tok hc-num' }, fmtTok(it.disp != null ? it.disp : it.tokens))
                    )
                  ),
                  items.length > 8 && !allShown
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'hc-sub-footrow',
                          onClick: () => setExpanded(v => ({ ...v, [b.id + ':all']: true }))
                        },
                        `Show ${items.length - 8} more`
                      )
                    : null,
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'hc-sub-footrow',
                      onClick: () => setRaw({ sid, profile, initialId: null, bucket: b.id })
                    },
                    `Largest ${visible.length} of ${items.length} · click to view all in Raw`
                  )
                )
            : null
          return [row, sub]
        })
      )
    )
  }

  let ledger = null
  if (view) {
    const setupList = view.buckets.filter(b => b.group === 'setup').sort((a, b) => b.tokens - a.tokens)
    const sessionListB = view.buckets.filter(b => b.group === 'session').sort((a, b) => b.tokens - a.tokens)
    ledger = h(
      'div',
      { key: 'ledger' },
      sessionListB.length ? ledgerGroup('Session', sessionListB, 'session') : null,
      setupList.length ? ledgerGroup('Setup & rules', setupList, 'setup') : null
    )
  }

  return h(
    'div',
    { className: 'hc-scroll' },
    h('style', null, CSS),
    h(
      'div',
      { className: 'hc-root' },
      rootHead,
      loading
        ? h(
            'div',
            { key: 'sk' },
            h('div', { className: 'hc-skel', style: { height: 26, width: '60%', marginBottom: 10 } }),
            h('div', { className: 'hc-skel', style: { height: 8, marginBottom: 14 } }),
            h('div', { className: 'hc-skel', style: { height: 104, marginBottom: 14 } }),
            h('div', { className: 'hc-skel', style: { height: 70, marginBottom: 14 } }),
            h('div', { className: 'hc-skel', style: { height: 160 } })
          )
        : view
          ? [
              header,
              mapNode,
              temporal,
              ledger,
              view.session.has_prompt === false
                ? h('div', { key: 'noprompt', className: 'hc-warn' }, 'No stored system prompt for this session — setup buckets show only the tool pin (if any).')
                : null,
              h(
                'div',
                { key: 'foot', className: 'hc-muted', style: { fontSize: 10, marginTop: 18, display: 'flex', gap: 12, flexWrap: 'wrap' } },
                h('span', null, `gauge: ${view.gauge.source || 'estimate'}${view.gauge.estimated ? ' · estimated tokens' : ''}`),
                h('span', null, `estimator: Hermes rough (bytes/4)`),
                h('span', null, `prompt + ${view.session.tool_count || 0} tool schemas + ${view.session.message_count || 0} messages`),
                view.scale !== 1 ? h('span', null, `rows scaled ×${view.scale.toFixed(3)} to the provider total`) : null
              )
            ]
          : null
    ),
    raw
      ? h(RawModal, {
          sid: raw.sid,
          profile: raw.profile,
          initialId: raw.initialId,
          initialQuery: raw.focus || null,
          initialBucket: raw.bucket || null,
          onBusy: setRawBusy,
          onClose: () => {
            setRaw(null)
            setRawBusy(false)
          }
        })
      : null
  )
}

// ── registration ─────────────────────────────────────────────────────────
export default {
  id: 'hermes-context',
  name: 'Context',
  description: 'OpenCode-style context window breakdown for Hermes chats: system prompt tiers, tools, memory, rules and messages.',
  register(ctx) {
    rest = ctx.rest
    ctx.registerMany([
      {
        id: 'page',
        area: ROUTES_AREA,
        data: { path: '/hermes-context' },
        render: () => h(ContextPage)
      },
      {
        id: 'nav',
        area: SIDEBAR_NAV_AREA,
        order: 61,
        data: { path: '/hermes-context', label: 'Context', codicon: 'pie-chart' }
      },
      {
        id: 'open',
        area: PALETTE_AREA,
        data: {
          id: 'hermes-context.open',
          label: 'Open Context',
          keywords: ['context', 'window', 'tokens', 'prompt', 'breakdown', 'memory', 'skills'],
          run: () => host.navigate('/hermes-context')
        }
      }
    ])
  }
}

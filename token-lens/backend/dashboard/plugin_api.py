"""Token Lens — original read-only backend for the Token Lens Webapp page.

Reads ``$HERMES_HOME/token_lens.db`` (the recorder's SQLite database) with a
read-only connection and serves everything the page renders: windowed
summaries, the calibrated category decomposition, stacked time series,
per-model totals, per-session drilldowns and deterministic reduction findings.

There is no LLM here and there are no writes: the AI-evaluated suggestion
engine, the suggestion lifecycle (mark-done / dismiss / acted-on measuring)
and the transcript backfill are deliberately not part of this backend.

Billing semantics (measured against the recorder's own rows):

* ``actual_input`` excludes cached prompt tokens; ``actual_cache_read`` is the
  cached share. Billed tokens for a call are
  ``input + output + cache_read + cache_write``.
* ``buckets_json`` holds the per-call category decomposition, calibrated so
  the buckets sum to ``input + output + cache_read + cache_write + reasoning``.
* A call counts as *exact* when the recorder calibrated its section estimates
  against provider usage (``est_section_total > 0`` and ``calib_scale > 0``);
  everything else (backfill rows, calls recorded without usage) is treated as
  *estimated*.
"""

from __future__ import annotations

import json
import os
import sqlite3
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from fastapi import APIRouter, HTTPException, Query

router = APIRouter()

_DAY = 86_400
_RECORDER_STALE_S = 2 * 3_600
_REQUIRED_TABLES = ("api_calls", "session_rollups")

# Top-level categories the recorder writes. Longer dotted keys are children of
# the longest matching prefix (e.g. ``tool_schemas.mcp.context7`` is a child of
# ``tool_schemas.mcp``).
KNOWN_TOP = (
    "history.user",
    "history.assistant",
    "tool_results",
    "tool_schemas.mcp",
    "tool_schemas.builtin",
    "system_prompt",
    "skill_loading",
    "memory",
    "output",
    "reasoning",
    "unattributed",
    "other",
)


# ── connection ───────────────────────────────────────────────────────────────

def _root() -> Path:
    return Path(os.environ.get("HERMES_HOME") or (Path.home() / ".hermes")).expanduser()


def _connect() -> sqlite3.Connection:
    path = _root() / "token_lens.db"
    if not path.exists():
        raise HTTPException(status_code=404, detail="token_lens.db not found — is the recorder installed?")
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=5)
    conn.row_factory = sqlite3.Row
    names = {r["name"] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if not set(_REQUIRED_TABLES).issubset(names):
        conn.close()
        raise HTTPException(status_code=409, detail="token_lens.db schema not recognised — recorder too old or too new")
    return conn


# ── windows ──────────────────────────────────────────────────────────────────

def _window_span(window: str) -> Optional[float]:
    if window == "24h":
        return time.time() - _DAY
    if window in ("7d", "week"):
        return time.time() - 7 * _DAY
    return None  # 'session' and anything unknown: scoped below


def _scope_sql(window: str, params: List[Any]) -> str:
    span = _window_span(window)
    if span is not None:
        params.append(span)
        return " AND ts >= ?"
    if window == "session":
        return " AND session_id = (SELECT session_id FROM api_calls ORDER BY ts DESC LIMIT 1)"
    return ""


# ── aggregation helpers ──────────────────────────────────────────────────────

_BILLED = (
    "COALESCE(actual_input,0) + COALESCE(actual_output,0)"
    " + COALESCE(actual_cache_read,0) + COALESCE(actual_cache_write,0)"
)
_EXACT = "COALESCE(est_section_total,0) > 0 AND COALESCE(calib_scale,0) > 0"


def _split_bucket_key(key: str) -> Tuple[str, Optional[str]]:
    """('tool_schemas.mcp.context7') -> ('tool_schemas.mcp', 'context7')"""
    if key in KNOWN_TOP:
        return key, None
    for top in sorted(KNOWN_TOP, key=len, reverse=True):
        if key.startswith(top + "."):
            return top, key[len(top) + 1:]
    return key, None


def _bucket_rows(conn: sqlite3.Connection, window: str) -> List[sqlite3.Row]:
    params: List[Any] = []
    sql = (
        "SELECT buckets_json, CASE WHEN " + _EXACT + " THEN 0 ELSE 1 END AS estimated"
        " FROM api_calls WHERE 1=1" + _scope_sql(window, params)
    )
    return list(conn.execute(sql, params))


def _aggregate_buckets(rows: List[sqlite3.Row]) -> Dict[str, Any]:
    cats: Dict[str, float] = {}
    children: Dict[str, Dict[str, float]] = {}
    total = 0.0
    estimated_tokens = 0.0
    for r in rows:
        try:
            buckets = json.loads(r["buckets_json"] or "{}")
        except (TypeError, ValueError):
            buckets = {}
        weight = float(r["estimated"] or 0)
        for k, v in buckets.items():
            fv = float(v or 0)
            top, child = _split_bucket_key(k)
            cats[top] = cats.get(top, 0.0) + fv
            total += fv
            if child:
                ch = children.setdefault(top, {})
                ch[child] = ch.get(child, 0.0) + fv
            estimated_tokens += fv * weight
    cats_i = {k: int(round(v)) for k, v in cats.items() if v >= 0.5}
    children_i = {
        p: {c: int(round(v)) for c, v in ch.items() if v >= 0.5}
        for p, ch in children.items()
    }
    return {
        "categories": dict(sorted(cats_i.items(), key=lambda kv: -kv[1])),
        "children": {p: dict(sorted(ch.items(), key=lambda kv: -kv[1])) for p, ch in children_i.items()},
        "total": int(round(total)),
        "estimated_tokens": int(round(estimated_tokens)),
    }


def _summary_row(conn: sqlite3.Connection, window: str) -> Dict[str, Any]:
    params: List[Any] = []
    sql = (
        "SELECT"
        f" SUM({_BILLED}) AS billed,"
        " SUM(CASE WHEN " + _EXACT + " THEN 0 ELSE " + _BILLED + " END) AS est_billed,"
        " COUNT(*) AS calls,"
        " COUNT(DISTINCT session_id) AS sessions,"
        " SUM(COALESCE(actual_input,0)) AS input,"
        " SUM(COALESCE(actual_cache_read,0)) AS cache_read,"
        " SUM(COALESCE(actual_cache_write,0)) AS cache_write"
        " FROM api_calls WHERE 1=1" + _scope_sql(window, params)
    )
    r = dict(conn.execute(sql, params).fetchone())
    billed = int(r["billed"] or 0)
    est_billed = int(r["est_billed"] or 0)
    denom = (r["input"] or 0) + (r["cache_read"] or 0) + (r["cache_write"] or 0)
    return {
        "total_tokens": billed,
        "estimated_billed": est_billed,
        "estimated_share_pct": round(est_billed / billed * 100, 1) if billed else 0.0,
        "cache_hit_rate": (r["cache_read"] or 0) / denom if denom else None,
        "prompt_tokens": int(denom),
        "api_calls": int(r["calls"] or 0),
        "sessions": int(r["sessions"] or 0),
    }


# ── deterministic findings ───────────────────────────────────────────────────

def _pct(x: float) -> str:
    return f"{round(x * 100)}%"


def _findings(conn: sqlite3.Connection, window: str) -> List[Dict[str, Any]]:
    params: List[Any] = []
    span = _window_span(window) or (time.time() - 7 * _DAY)
    params.append(span)
    agg = conn.execute("SELECT COUNT(*) AS calls FROM api_calls WHERE ts >= ?", params).fetchone()
    calls = int(agg["calls"] or 0)
    s = _summary_row(conn, window)
    b = _aggregate_buckets(_bucket_rows(conn, window))
    cats = b["categories"]
    total = max(1, b["total"])

    def share(key_prefix: str) -> float:
        return sum(v for k, v in cats.items() if k == key_prefix or k.startswith(key_prefix)) / total

    out: List[Dict[str, Any]] = []

    rate = s["cache_hit_rate"]
    if rate is not None and rate < 0.5 and s["api_calls"] >= 10:
        est = min(40, round((0.5 - rate) * 100))
        out.append({
            "id": "cache-hit-low",
            "title": "Cache hit rate is low — most prompt tokens bill as fresh input",
            "category": None,
            "est_savings_pct": est,
            "risk": "low",
            "evidence": (
                f"Cache hit {_pct(rate)} over this window ({s['api_calls']} calls).\n"
                f"{fmt_int((1 - rate) * (s.get('prompt_tokens') or 0))} prompt tokens were served cold."
            ),
            "plan_md": (
                "1. Keep session starts stable: avoid editing the system prompt, tool list or\n"
                "   project rules mid-session — every edit invalidates the cached prefix.\n"
                "2. Prefer one long session over many short ones for related work.\n"
                "3. Check platform config for anything that injects a per-turn timestamp or\n"
                "   rotating banner into the prompt and turn it off."
            ),
        })

    tr = share("tool_results")
    if tr > 0.40:
        est = min(50, round((tr - 0.40) * 100))
        out.append({
            "id": "tool-results-heavy",
            "title": "Tool results dominate your token spend",
            "category": "tool_results",
            "est_savings_pct": est,
            "risk": "medium",
            "evidence": (
                f"Tool results are {_pct(tr)} of this window's tokens "
                f"({fmt_int(cats.get('tool_results', 0))} of {fmt_int(total)}).\n"
                "Whole-file and whole-page reads are the usual driver."
            ),
            "plan_md": (
                "1. Ask for targeted reads: offsets/limits and search-first queries instead of\n"
                "   whole files or full pages.\n"
                "2. Summarise or tail large outputs instead of pasting them back into chat.\n"
                "3. Move repetitive multi-step shell work into a single script call."
            ),
        })

    sch = share("tool_schemas")
    if sch > 0.08:
        est = min(30, round((sch - 0.08) * 100))
        mcp = share("tool_schemas.mcp")
        out.append({
            "id": "schemas-heavy",
            "title": "Tool schemas cost more than they return",
            "category": "tool_schemas.builtin",
            "est_savings_pct": est,
            "risk": "low",
            "evidence": (
                f"Tool schemas are {_pct(sch)} of this window's tokens "
                f"({_pct(mcp)} of it from MCP servers).\n"
                "Schemas are re-sent with every call until the server set changes."
            ),
            "plan_md": (
                "1. `hermes mcp list` — disable servers you have not used this week.\n"
                "2. Trim rarely-used tools from plugins that let you select a toolset.\n"
                "3. Re-check after a session: the schema cost disappears from every call."
            ),
        })

    sp = share("system_prompt")
    if sp > 0.06:
        est = min(20, round((sp - 0.06) * 100))
        out.append({
            "id": "system-prompt-heavy",
            "title": "System prompt is oversized for what it returns",
            "category": "system_prompt",
            "est_savings_pct": est,
            "risk": "low",
            "evidence": (
                f"System prompt blocks are {_pct(sp)} of this window's tokens "
                f"({fmt_int(cats.get('system_prompt', 0))})."
            ),
            "plan_md": (
                "1. Trim project rules (.hermes.md) that restate what the model already does.\n"
                "2. Move long reference material into skills that load on demand.\n"
                "3. Drop prompt blocks you never saw influence an answer."
            ),
        })

    top = conn.execute(
        "SELECT session_id, COUNT(*) c FROM api_calls WHERE ts >= ? GROUP BY session_id ORDER BY c DESC LIMIT 1",
        params,
    ).fetchone()
    if top and int(top["c"]) > 150:
        c = int(top["c"])
        est = min(40, round((c - 150) / c * 100 * 0.5))
        out.append({
            "id": "runaway-sessions",
            "title": "One session ran very long — late turns are the most expensive",
            "category": "history.assistant",
            "est_savings_pct": est,
            "risk": "medium",
            "evidence": (
                f"Session …{top['session_id'][-12:]} made {fmt_int(c)} calls in this window.\n"
                "Every call re-reads the whole history, so cost per turn grows all session."
            ),
            "plan_md": (
                "1. Split long-running work: start a fresh session per subtask.\n"
                "2. `/new` (or a topic switch) after a big milestone — history restarts at zero.\n"
                "3. Keep exploratory detours out of the main working session."
            ),
        })

    out.sort(key=lambda f: -f["est_savings_pct"])
    return out


def fmt_int(n: Any) -> str:
    if isinstance(n, float):
        n = int(round(n))
    return f"{int(n or 0):,}"


# ── endpoints ────────────────────────────────────────────────────────────────

@router.get("/health")
def health() -> Dict[str, Any]:
    conn = _connect()
    try:
        row = conn.execute("SELECT MAX(ts) AS newest, COUNT(*) AS n FROM api_calls").fetchone()
        newest = row["newest"]
        n = int(row["n"] or 0)
        stale = bool(n) and (time.time() - float(newest)) > _RECORDER_STALE_S
        return {
            "recorder_warning": stale,
            "recorder_detail": "no recorded calls in over 2 hours" if stale else None,
            "calls_recorded": n,
        }
    finally:
        conn.close()


@router.get("/meta")
def meta() -> Dict[str, Any]:
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT analyzer_version, rules_version FROM session_rollups ORDER BY analyzed_at DESC LIMIT 1"
        ).fetchone()
        return {
            "overhead_tokens_week": None,
            "analyzer_version": int(row["analyzer_version"]) if row and row["analyzer_version"] is not None else None,
            "rules_version": int(row["rules_version"]) if row and row["rules_version"] is not None else None,
        }
    finally:
        conn.close()


@router.get("/summary")
def summary(window: str = Query("7d")) -> Dict[str, Any]:
    conn = _connect()
    try:
        s = _summary_row(conn, window)
        has_any = conn.execute("SELECT COUNT(*) AS n FROM api_calls").fetchone()["n"]
        s["has_any_data"] = bool(has_any)
        s["precision"] = "exact" if s["estimated_share_pct"] <= 0 else "estimated"
        return s
    finally:
        conn.close()


@router.get("/categories")
def categories(window: str = Query("7d")) -> Dict[str, Any]:
    conn = _connect()
    try:
        agg = _aggregate_buckets(_bucket_rows(conn, window))
        total = max(1, agg["total"])
        est_share = agg["estimated_tokens"] / total
        return {
            "window": window,
            "categories": agg["categories"],
            "children": agg["children"],
            "total": agg["total"],
            "estimated_share_pct": round(est_share * 100, 1),
            "unattributed_share_pct": 0.0,
        }
    finally:
        conn.close()


@router.get("/timeseries")
def timeseries(window: str = Query("7d")) -> Dict[str, Any]:
    conn = _connect()
    try:
        span = _window_span(window)
        if window == "session":
            span = time.time() - _DAY
        params: List[Any] = [span if span is not None else time.time() - 7 * _DAY]
        rows = list(conn.execute(
            "SELECT ts, session_id, buckets_json,"
            " CASE WHEN " + _EXACT + " THEN 0 ELSE 1 END AS estimated"
            " FROM api_calls WHERE ts >= ? ORDER BY ts",
            params,
        ))

        use_sessions = window == "24h"
        groups: "dict[Any, dict]" = {}
        for r in rows:
            if use_sessions:
                key = r["session_id"]
            else:
                key = time.strftime("%Y-%m-%d", time.localtime(float(r["ts"])))
            g = groups.setdefault(key, {"segments": {}, "estimated": 0, "order": float(r["ts"])})
            try:
                buckets = json.loads(r["buckets_json"] or "{}")
            except (TypeError, ValueError):
                buckets = {}
            for k, v in buckets.items():
                top, _child = _split_bucket_key(k)
                g["segments"][top] = g["segments"].get(top, 0.0) + float(v or 0)
            g["estimated"] = max(g["estimated"], int(r["estimated"] or 0))

        keys = sorted(groups, key=lambda k: groups[k]["order"])
        totals_by_cat: Dict[str, float] = {}
        for k in keys:
            for c, v in groups[k]["segments"].items():
                totals_by_cat[c] = totals_by_cat.get(c, 0.0) + v
        top_cats = [c for c, _ in sorted(totals_by_cat.items(), key=lambda kv: -kv[1])[:5]]
        stack = top_cats + (["other"] if len(totals_by_cat) > 5 else [])

        bars = []
        for k in keys:
            g = groups[k]
            segs: Dict[str, int] = {}
            other = 0.0
            for c, v in g["segments"].items():
                if c in top_cats:
                    segs[c] = int(round(v))
                else:
                    other += v
            if other >= 0.5 and "other" in stack:
                segs["other"] = int(round(other))
            bars.append({
                "label": str(k),
                "segments": {c: segs[c] for c in stack if c in segs},
                "estimated": bool(g["estimated"]),
            })
        return {"window": "24h" if use_sessions else (window if window in ("24h", "7d") else "7d"),
                "bars": bars, "stack_categories": stack}
    finally:
        conn.close()


@router.get("/by-model")
def by_model(window: str = Query("7d")) -> Dict[str, Any]:
    conn = _connect()
    try:
        params: List[Any] = []
        sql = (
            "SELECT model,"
            f" SUM(COALESCE(actual_input,0)) AS input,"
            " SUM(COALESCE(actual_output,0)) AS output,"
            " COUNT(*) AS calls,"
            " SUM(CASE WHEN " + _EXACT + " THEN 0 ELSE 1 END) AS est_calls"
            " FROM api_calls WHERE 1=1" + _scope_sql(window, params) +
            " GROUP BY model ORDER BY input DESC"
        )
        rows = list(conn.execute(sql, params))
        return {
            "models": [
                {"model": r["model"], "input": int(r["input"] or 0),
                 "output": int(r["output"] or 0), "calls": int(r["calls"] or 0)}
                for r in rows
            ],
            "estimated": any(int(r["est_calls"] or 0) > 0 for r in rows),
        }
    finally:
        conn.close()


@router.get("/sessions/{session_id}")
def session_detail(session_id: str) -> Dict[str, Any]:
    conn = _connect()
    try:
        row = conn.execute(
            "SELECT * FROM session_rollups WHERE session_id = ?", (session_id,)
        ).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="no rollup recorded for this session")
        totals = json.loads(row["totals_json"] or "{}")
        buckets = json.loads(row["buckets_json"] or "{}")
        cats: Dict[str, float] = {}
        children: Dict[str, Dict[str, float]] = {}
        for k, v in buckets.items():
            top, child = _split_bucket_key(k)
            cats[top] = cats.get(top, 0.0) + float(v or 0)
            if child:
                ch = children.setdefault(top, {})
                ch[child] = ch.get(child, 0.0) + float(v or 0)
        return {
            "session_id": row["session_id"],
            "started_ts": row["started_ts"],
            "ended_ts": row["ended_ts"],
            "api_calls": int(row["api_calls"] or 0),
            "turns": int(row["turns"] or 0),
            "precision": row["precision"],
            "provenance": row["provenance"],
            "totals": {
                "input": int(totals.get("input", 0)),
                "output": int(totals.get("output", 0)),
                "cache_read": int(totals.get("cache_read", 0)),
                "cache_write": int(totals.get("cache_write", 0)),
                "reasoning": int(totals.get("reasoning", 0)),
                "billed": int(totals.get("billed", 0)),
            },
            "categories": {k: int(round(v)) for k, v in sorted(cats.items(), key=lambda kv: -kv[1])},
            "children": {
                p: {c: int(round(v)) for c, v in sorted(ch.items(), key=lambda kv: -kv[1])}
                for p, ch in children.items()
            },
        }
    finally:
        conn.close()


@router.get("/suggestions")
def suggestions(window: str = Query("7d")) -> Dict[str, Any]:
    conn = _connect()
    try:
        observed = int(conn.execute("SELECT COUNT(DISTINCT session_id) AS n FROM api_calls").fetchone()["n"] or 0)
        detector_open = observed >= 3
        findings = _findings(conn, window) if detector_open else []
        return {
            "suggestions": findings,
            "gates": {
                "observed_sessions": observed,
                "detector": {"open": detector_open, "min_sessions": 3},
                "llm": {"open": False, "disabled": True, "min_sessions": 10,
                        "reason": "AI evaluation is not part of this backend"},
            },
            "acted_on": [],
            "refresh": {"status": "disabled"},
            "hidden_count": 0,
        }
    finally:
        conn.close()

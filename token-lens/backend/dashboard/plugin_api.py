"""Token Lens — analytics over Hermes' own session database.

Reads ``$HERMES_HOME/state.db`` read-only and serves everything the page
renders: windowed summaries, the per-session category decomposition, stacked
time series, per-model totals, per-session drilldowns and deterministic
reduction findings. There is no recorder, no hooks, no LLM and no billing
pipeline: every usage figure comes from Hermes itself.

Data sources (all provider-reported, persisted by Hermes):

* ``sessions``            — per session: input / output / cache_read /
  cache_write / reasoning tokens, api_call_count, message_count, model,
  timestamps, title, platform.
* ``session_model_usage`` — per session × model × task aggregates (by-model).
* ``messages``            — the transcript, walked with the same rough
  ``ceil(bytes/4)`` estimator the Context plugin uses, to decompose the
  prompt side into history / tool results / system prompt.
* ``system_prompts``      — prompt text by hash, for the system-prompt bucket.

The prompt-side categories are text estimates scaled so the session's
categories sum to its real provider-reported prompt tokens; whatever the
estimate misses lands in ``unattributed`` (tool schemas, skills, memory and
estimator error). Output and reasoning buckets are the real figures.

Windows: ``session`` (latest only), ``24h``, ``7d``, ``30d``, ``all``. Every
windowed endpoint accepts them; the decomposition walks transcripts newest-first
and is bounded by ``_DECOMPOSE_LIMIT`` (``decomposed_sessions`` vs
``sessions_in_window`` says when a window was truncated). The time series bins
per session (24h), per day (up to ~45 days), per week, then per month.
"""

from __future__ import annotations

import os
import re
import sqlite3
import threading
import time
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Dict, List, Literal, Optional, Tuple

from fastapi import APIRouter, HTTPException, Query

router = APIRouter()

_DAY = 86_400
_LONG_SESSION_PROMPT = 1_500_000
# transcript walks per windowed decomposition, newest first. Cost is linear in
# transcript volume (~4 ms per session cold on this box's state.db), so this is
# a latency bound for the 'all' window, not a sample size.
_DECOMPOSE_LIMIT = 1200
_DECOMP_LOCK = threading.Lock()

_SESSIONS_WHERE = "COALESCE(api_call_count,0) > 0 AND COALESCE(hidden,0) = 0"
Window = Literal["session", "24h", "7d", "30d", "all"]

# top-level categories this backend emits (token-lens D14 palette keys)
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

_DECOMP_CACHE: Dict[str, Tuple[int, Dict[str, Any]]] = {}


# ── connection ───────────────────────────────────────────────────────────────

def _root() -> Path:
    return Path(os.environ.get("HERMES_HOME") or (Path.home() / ".hermes")).expanduser()


def _connect() -> sqlite3.Connection:
    path = _root() / "state.db"
    if not path.exists():
        raise HTTPException(status_code=404, detail="state.db not found")
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=5)
    conn.row_factory = sqlite3.Row
    return conn


# ── windows ──────────────────────────────────────────────────────────────────

def _since(window: str) -> Optional[float]:
    """Window start as a unix timestamp; None means 'latest session only'."""
    if window == "24h":
        return time.time() - _DAY
    if window in ("7d", "week", "30d"):
        return time.time() - (30 * _DAY if window == "30d" else 7 * _DAY)
    if window == "all":
        return 0.0
    return None  # 'session' → latest session only


def _session_rows(conn: sqlite3.Connection, window: str, limit: Optional[int] = None) -> List[sqlite3.Row]:
    params: List[Any] = []
    sql = f"SELECT * FROM sessions WHERE {_SESSIONS_WHERE}"
    since = _since(window)
    if since is not None:
        sql += " AND COALESCE(started_at,0) >= ?"
        params.append(since)
    else:
        sid = conn.execute(
            f"SELECT id FROM sessions WHERE {_SESSIONS_WHERE} ORDER BY COALESCE(started_at,0) DESC LIMIT 1"
        ).fetchone()
        if sid is None:
            return []
        sql += " AND id = ?"
        params.append(sid["id"])
    sql += " ORDER BY COALESCE(started_at,0) DESC"
    if limit:
        sql += " LIMIT ?"
        params.append(limit)
    return list(conn.execute(sql, params))


def _count_sessions(conn: sqlite3.Connection, window: str) -> int:
    """Sessions in the window, independent of the decomposition limit."""
    since = _since(window)
    if since is None:
        return len(_session_rows(conn, window))
    row = conn.execute(
        f"SELECT COUNT(*) FROM sessions WHERE {_SESSIONS_WHERE} AND COALESCE(started_at,0) >= ?", (since,)
    ).fetchone()
    return int(row[0] or 0)


# ── token estimate (same formula as Hermes' estimate_tokens_rough) ───────────

_CHARS_PER_TOKEN = 4
_CJK_DENSE_RE = re.compile("[\u1100-\u11ff\u2e80-\u9fff\ua960-\ua97f\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]")


def est_tokens(text: Any) -> int:
    if not text:
        return 0
    text = str(text)
    if text.isascii():
        return (len(text) + 3) // _CHARS_PER_TOKEN
    stripped = _CJK_DENSE_RE.sub("", text)
    dense = len(text) - len(stripped)
    return dense + ((len(stripped.encode("utf-8", "replace")) + 3) // _CHARS_PER_TOKEN)


# UTF-8 lead bytes of the CJK-dense block (U+1100+, U+3000+): a bytes.translate()
# keep-mask spots them at memcpy speed, so the regex only runs on text that has
# one. The U+2E80–U+2FFF radical rows share E2 with everyday punctuation and
# fall through to the plain byte estimate.
_CJK_LEAD_DELETE = bytes(b for b in range(256) if not (b == 0xE1 or 0xE3 <= b <= 0xEF))


def _est_bytes(data: Optional[bytes]) -> int:
    """est_tokens over UTF-8 bytes without decoding the common no-CJK case."""
    if not data:
        return 0
    if not data.translate(None, _CJK_LEAD_DELETE):
        return (len(data) + 3) // _CHARS_PER_TOKEN
    return est_tokens(data.decode("utf-8", "replace"))


# ── per-session decomposition ────────────────────────────────────────────────

def _message_rows(conn: sqlite3.Connection, sid: str) -> List[tuple]:
    """(role, content, tool_calls, tool_name) as UTF-8 bytes for the session's live messages."""
    cols = {r[1] for r in conn.execute("PRAGMA table_info(messages)")}
    where = ["session_id = ?"]
    if "active" in cols:
        where.append("COALESCE(active, 1) = 1")
    if "compacted" in cols:
        where.append("COALESCE(compacted, 0) = 0")
    sel = ", ".join(
        f"CAST({c} AS BLOB)" if c in cols else f"NULL AS {c}" for c in ("role", "content", "tool_calls", "tool_name")
    )
    cur = conn.cursor()
    cur.row_factory = None
    cur.execute(f"SELECT {sel} FROM messages WHERE {' AND '.join(where)} ORDER BY id ASC", (sid,))
    return [r for r in cur.fetchall() if (r[0] or b"") != b"session_meta"]


def _system_prompt(conn: sqlite3.Connection, sess: sqlite3.Row) -> str:
    keys = set(sess.keys())
    key = sess["system_prompt_hash"] if "system_prompt_hash" in keys else None
    text = sess["system_prompt"] if "system_prompt" in keys else None
    if key and isinstance(key, str) and re.fullmatch(r"[0-9a-f]{64}", key):
        r = conn.execute("SELECT prompt FROM system_prompts WHERE hash = ?", (key,)).fetchone()
        if r and r[0]:
            return str(r[0])
    return str(text) if text else ""


_SYS_EST_CACHE: Dict[str, int] = {}


def _system_prompt_tokens(conn: sqlite3.Connection, sess: sqlite3.Row) -> int:
    """Estimated size of the session's stored system prompt, cached by prompt hash."""
    key = sess["system_prompt_hash"] if "system_prompt_hash" in sess.keys() else None
    hit = _SYS_EST_CACHE.get(key) if key else None
    if hit is None:
        hit = est_tokens(_system_prompt(conn, sess))
        if key:
            _SYS_EST_CACHE[key] = hit
    return hit


def _decompose(conn: sqlite3.Connection, sess: sqlite3.Row) -> Dict[str, Any]:
    """Category split for one session, calibrated to its real provider totals."""
    sid = sess["id"]
    rev = int(sess["transcript_revision"] or 0) if "transcript_revision" in sess.keys() else 0
    hit = _DECOMP_CACHE.get(sid)
    if hit and hit[0] == rev:
        return hit[1]

    est: Dict[str, float] = {"history.user": 0.0, "history.assistant": 0.0, "tool_results": 0.0}
    est["system_prompt"] = float(_system_prompt_tokens(conn, sess))

    for role, content, tool_calls, tool_name in _message_rows(conn, sid):
        if role == b"user":
            est["history.user"] += _est_bytes(content)
        elif role == b"assistant":
            est["history.assistant"] += _est_bytes(content)
            # the stored JSON is what the provider re-reads each turn; estimating it
            # verbatim skips a parse/re-serialise round trip for the same figure
            if tool_calls:
                est["history.assistant"] += _est_bytes(tool_calls)
        elif role == b"tool":
            payload = (tool_name + b"\n" + content) if tool_name and content else (tool_name or content)
            est["tool_results"] += _est_bytes(payload)

    input_t = int(sess["input_tokens"] or 0)
    read_t = int(sess["cache_read_tokens"] or 0)
    write_t = int(sess["cache_write_tokens"] or 0)
    output_t = int(sess["output_tokens"] or 0)
    reason_t = int(sess["reasoning_tokens"] or 0)
    real_prompt = input_t + read_t + write_t

    est_prompt = sum(est.values())
    scale = (real_prompt / est_prompt) if est_prompt > 0 else 0.0
    cats: Dict[str, float] = {k: v * scale for k, v in est.items()}
    cats["output"] = float(output_t)
    cats["reasoning"] = float(reason_t)
    assigned = real_prompt + output_t + reason_t
    residual = assigned - sum(cats.values())
    cats["unattributed"] = cats.get("unattributed", 0.0) + max(0.0, residual)

    out = {
        "id": sid,
        "started_at": sess["started_at"],
        "model": sess["model"],
        "categories": {k: int(round(v)) for k, v in sorted(cats.items(), key=lambda kv: -kv[1]) if v >= 0.5},
        "total": int(round(assigned)),
        "prompt_tokens": real_prompt,
        "api_calls": int(sess["api_call_count"] or 0),
    }
    _DECOMP_CACHE[sid] = (rev, out)
    return out


def _decompose_many(conn: sqlite3.Connection, rows: List[sqlite3.Row]) -> List[Dict[str, Any]]:
    # one cold transcript walk at a time: the page fires /categories and
    # /timeseries together, and two unlocked walks would decompose the same
    # sessions twice under the GIL. Warm cache hits cost nothing, so the second
    # caller just waits for the first and reads the cache.
    with _DECOMP_LOCK:
        return [_decompose(conn, r) for r in rows]


def _window_decomposition(conn: sqlite3.Connection, window: str) -> Tuple[List[Dict[str, Any]], int]:
    """Decompositions for the window (newest first, bounded) and the true session count."""
    rows = _session_rows(conn, window, limit=_DECOMPOSE_LIMIT)
    return _decompose_many(conn, rows), _count_sessions(conn, window)


def _sum_categories(decos: List[Dict[str, Any]]) -> Dict[str, Any]:
    cats: Dict[str, float] = {}
    total = 0
    for d in decos:
        for k, v in d["categories"].items():
            cats[k] = cats.get(k, 0.0) + float(v)
        total += d["total"]
    return {
        "categories": {k: int(round(v)) for k, v in sorted(cats.items(), key=lambda kv: -kv[1]) if v >= 0.5},
        "total": total,
    }


def _cache_rate(conn: sqlite3.Connection, window: str) -> Tuple[Optional[float], int]:
    """(cache hit rate, sessions) over the window's own sessions — 'session' means the latest one."""
    rows = _session_rows(conn, window)
    inp = sum(int(r["input_tokens"] or 0) for r in rows)
    read = sum(int(r["cache_read_tokens"] or 0) for r in rows)
    write = sum(int(r["cache_write_tokens"] or 0) for r in rows)
    denom = inp + read + write
    return ((read / denom) if denom else None), len(rows)


# ── deterministic findings ───────────────────────────────────────────────────

def _pct(x: float) -> str:
    return f"{round(x * 100)}%"


def fmt_int(n: Any) -> str:
    if isinstance(n, float):
        n = int(round(n))
    return f"{int(n or 0):,}"


def _findings(conn: sqlite3.Connection, window: str) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    rate, calls = _cache_rate(conn, window)
    if rate is not None and rate < 0.5 and calls >= 10:
        out.append({
            "id": "cache-hit-low",
            "title": "Cache hit rate is low — most prompt tokens are served cold",
            "category": None,
            "est_savings_pct": min(40, round((0.5 - rate) * 100)),
            "risk": "low",
            "evidence": f"Cache hit {_pct(rate)} over this window ({fmt_int(calls)} calls).",
            "plan_md": (
                "1. Keep session starts stable: avoid editing the system prompt, tool list or\n"
                "   project rules mid-session — every edit invalidates the cached prefix.\n"
                "2. Prefer one long session over many short ones for related work."
            ),
        })

    sessions = _session_rows(conn, window)
    longest = max(
        sessions,
        key=lambda s: (s["input_tokens"] or 0) + (s["cache_read_tokens"] or 0),
        default=None,
    )
    if longest is not None:
        prompt = (longest["input_tokens"] or 0) + (longest["cache_read_tokens"] or 0)
        if prompt > _LONG_SESSION_PROMPT:
            est = min(40, round((prompt - _LONG_SESSION_PROMPT) / prompt * 100 * 0.5))
            title = (longest["title"] if "title" in longest.keys() else None) or "untitled"
            out.append({
                "id": "runaway-sessions",
                "title": "One session processed a very large prompt — late turns are the most expensive",
                "category": "history.assistant",
                "est_savings_pct": est,
                "risk": "medium",
                "evidence": (
                    f"Session {str(title)[:48]!r} processed {fmt_int(prompt)} prompt tokens.\n"
                    "Every turn re-reads the whole history, so cost per turn grows all session."
                ),
                "plan_md": (
                    "1. Split long-running work: start a fresh session per subtask.\n"
                    "2. `/new` (or a topic switch) after a big milestone — history restarts at zero."
                ),
            })

    latest = _session_rows(conn, "session")
    if latest:
        dec = _decompose(conn, latest[0])
        cats = dec["categories"]
        total = max(1, dec["total"])
        tr_share = cats.get("tool_results", 0) / total
        if tr_share > 0.40:
            out.append({
                "id": "tool-results-heavy",
                "title": "Tool results dominate your context",
                "category": "tool_results",
                "est_savings_pct": min(50, round((tr_share - 0.40) * 100)),
                "risk": "medium",
                "evidence": (
                    f"Tool results are {_pct(tr_share)} of the latest session's tokens "
                    f"({fmt_int(cats.get('tool_results', 0))} of {fmt_int(total)}).\n"
                    "Whole-file and whole-page reads are the usual driver."
                ),
                "plan_md": (
                    "1. Ask for targeted reads: offsets/limits and search-first queries instead of\n"
                    "   whole files or full pages.\n"
                    "2. Summarise or tail large outputs instead of pasting them back into chat."
                ),
            })
        sp_share = cats.get("system_prompt", 0) / total
        if sp_share > 0.06:
            out.append({
                "id": "system-prompt-heavy",
                "title": "System prompt is oversized for what it returns",
                "category": "system_prompt",
                "est_savings_pct": min(20, round((sp_share - 0.06) * 100)),
                "risk": "low",
                "evidence": f"System prompt blocks are {_pct(sp_share)} of the latest session's tokens.",
                "plan_md": (
                    "1. Trim project rules (.hermes.md) that restate what the model already does.\n"
                    "2. Move long reference material into skills that load on demand."
                ),
            })

    out.sort(key=lambda f: -f["est_savings_pct"])
    return out


# ── endpoints ────────────────────────────────────────────────────────────────

@router.get("/health")
def health() -> Dict[str, Any]:
    conn = _connect()
    try:
        row = conn.execute(
            f"SELECT COUNT(*) AS n, MAX(COALESCE(last_activity_at, started_at)) AS newest"
            f" FROM sessions WHERE {_SESSIONS_WHERE}"
        ).fetchone()
        newest = row["newest"]
        return {
            "sessions": int(row["n"] or 0),
            "newest_activity": newest,
            "stale": bool(newest) and (time.time() - float(newest)) > 48 * 3_600,
        }
    finally:
        conn.close()


@router.get("/meta")
def meta() -> Dict[str, Any]:
    return {"overhead_tokens_week": None, "analyzer_version": None, "rules_version": None}


@router.get("/summary")
def summary(window: Window = Query("7d")) -> Dict[str, Any]:
    conn = _connect()
    try:
        rows = _session_rows(conn, window)
        totals = {
            "input": sum(int(r["input_tokens"] or 0) for r in rows),
            "output": sum(int(r["output_tokens"] or 0) for r in rows),
            "cache_read": sum(int(r["cache_read_tokens"] or 0) for r in rows),
            "cache_write": sum(int(r["cache_write_tokens"] or 0) for r in rows),
            "reasoning": sum(int(r["reasoning_tokens"] or 0) for r in rows),
        }
        total = sum(totals.values())
        denom = totals["input"] + totals["cache_read"] + totals["cache_write"]
        has_any = conn.execute(f"SELECT COUNT(*) AS n FROM sessions WHERE {_SESSIONS_WHERE}").fetchone()["n"]
        return {
            "window": window,
            "total_tokens": total,
            "prompt_tokens": denom,
            "cache_hit_rate": (totals["cache_read"] / denom) if denom else None,
            "api_calls": sum(int(r["api_call_count"] or 0) for r in rows),
            "sessions": len(rows),
            "has_any_data": bool(has_any),
        }
    finally:
        conn.close()


@router.get("/categories")
def categories(window: Window = Query("7d")) -> Dict[str, Any]:
    conn = _connect()
    try:
        decos, n_sessions = _window_decomposition(conn, window)
        agg = _sum_categories(decos)
        return {
            "window": window,
            "categories": agg["categories"],
            "children": {},
            "total": agg["total"] or 1,
            "decomposed_sessions": len(decos),
            "sessions_in_window": n_sessions,
            "partial": len(decos) < n_sessions,
        }
    finally:
        conn.close()


def _bin_for(span_days: float) -> str:
    """Day bars up to ~45 columns, then weeks, then months — keeps bars legible on 'all'."""
    if span_days <= 45:
        return "day"
    return "week" if span_days <= 730 else "month"


def _bucket(ts: float, bin_: str) -> Tuple[str, int, str, str]:
    """(key, sort order, tooltip label, axis label) for a session start under the binning."""
    d = datetime.fromtimestamp(ts).date()
    if bin_ == "week":
        start = d - timedelta(days=d.weekday())
        short = f"{start.strftime('%b')} {start.day}"
        return start.isoformat(), start.toordinal(), f"Week of {short}", short
    if bin_ == "month":
        start = d.replace(day=1)
        label = start.strftime("%b %Y")
        return start.isoformat(), start.toordinal(), label, label
    short = f"{d.strftime('%b')} {d.day}"
    return d.isoformat(), d.toordinal(), d.isoformat(), short


@router.get("/timeseries")
def timeseries(window: Window = Query("24h")) -> Dict[str, Any]:
    conn = _connect()
    try:
        per_session = window == "24h"
        decos: Dict[str, Dict[str, Any]] = {}
        bin_ = "session"
        if per_session:
            for d in _decompose_many(conn, _session_rows(conn, "24h", limit=40)):
                d["_order"] = float(d["started_at"] or 0)
                decos[d["id"]] = d
        else:
            since = _since(window)
            if since is None:  # 'session' is mapped to 24h by the page; keep a sane fallback
                since = time.time() - 7 * _DAY
            rows = list(conn.execute(
                f"SELECT * FROM sessions WHERE {_SESSIONS_WHERE} AND COALESCE(started_at,0) >= ?"
                " ORDER BY started_at ASC", (since,)))
            starts = [float(r["started_at"] or 0) for r in rows]
            if since <= 0:
                span_days = ((time.time() - min(starts)) / _DAY) if starts else 0.0
            else:
                span_days = (time.time() - since) / _DAY
            bin_ = _bin_for(span_days)
            bins: Dict[str, List[sqlite3.Row]] = {}
            for r in rows:
                bins.setdefault(_bucket(float(r["started_at"] or 0), bin_)[0], []).append(r)
            for key, srows in bins.items():
                _, order, label, short = _bucket(float(srows[0]["started_at"] or 0), bin_)
                agg = _sum_categories(_decompose_many(conn, srows))
                agg["_order"], agg["_label"], agg["_short"] = order, label, short
                decos[key] = agg

        totals_by_cat: Dict[str, float] = {}
        for d in decos.values():
            for k, v in d["categories"].items():
                totals_by_cat[k] = totals_by_cat.get(k, 0.0) + float(v)
        top = [c for c, _ in sorted(totals_by_cat.items(), key=lambda kv: -kv[1])[:5]]
        stack = top + (["other"] if len(totals_by_cat) > 5 else [])

        bars = []
        for key in sorted(decos, key=lambda k: decos[k]["_order"]):
            d = decos[key]
            segs: Dict[str, int] = {}
            other = 0.0
            for k, v in d["categories"].items():
                if k in top:
                    segs[k] = int(v)
                else:
                    other += v
            if other >= 0.5 and "other" in stack:
                segs["other"] = int(round(other))
            bar: Dict[str, Any] = {
                "label": d.get("_label", str(key)),
                "segments": {c: segs[c] for c in stack if c in segs},
                "estimated": False,
            }
            if per_session:
                bar["session_id"] = str(key)
            elif d.get("_short"):
                bar["label_short"] = d["_short"]
            bars.append(bar)
        return {"window": "24h" if per_session else window, "bin": bin_, "bars": bars, "stack_categories": stack}
    finally:
        conn.close()


def _by_model_where(window: str, conn: sqlite3.Connection) -> Tuple[str, List[Any]]:
    """(SQL predicate over session_model_usage, params) for the window; '' means every row."""
    if window == "session":
        latest = _session_rows(conn, "session")
        return ("session_id = ?", [latest[0]["id"]]) if latest else ("0", [])
    if window == "all":
        return "", []
    days = {"24h": 1, "30d": 30}.get(window, 7)
    return "COALESCE(last_seen,0) >= ?", [time.time() - days * _DAY]


@router.get("/by-model")
def by_model(window: Window = Query("7d")) -> Dict[str, Any]:
    conn = _connect()
    try:
        sql = (
            "SELECT model, SUM(api_call_count) AS calls, SUM(input_tokens) AS input,"
            " SUM(output_tokens) AS output FROM session_model_usage"
        )
        where, params = _by_model_where(window, conn)
        if where:
            sql += " WHERE " + where
        sql += " GROUP BY model ORDER BY input DESC"
        models = [
            {"model": r["model"], "input": int(r["input"] or 0),
             "output": int(r["output"] or 0), "calls": int(r["calls"] or 0)}
            for r in conn.execute(sql, params)
        ]
        # sessions behind each model total, same window filter as the totals above
        sess_sql = (
            "SELECT u.model, s.id, s.title, SUM(u.input_tokens) AS input, SUM(u.api_call_count) AS calls,"
            " MAX(COALESCE(u.last_seen,0)) AS last_seen"
            " FROM session_model_usage u JOIN sessions s ON s.id = u.session_id"
        )
        sess_where, sess_params = _by_model_where(window, conn)
        if sess_where:
            sess_sql += " WHERE " + sess_where
        sess_sql += " GROUP BY u.model, s.id ORDER BY u.model, last_seen DESC"
        by_model: Dict[str, List[Dict[str, Any]]] = {}
        for r in conn.execute(sess_sql, sess_params):
            by_model.setdefault(r["model"], []).append({
                "id": r["id"], "title": r["title"],
                "input": int(r["input"] or 0), "calls": int(r["calls"] or 0),
            })
        for m in models:
            sl = by_model.get(m["model"], [])
            m["session_count"] = len(sl)
            m["sessions"] = sl[:8]
        return {"models": models}
    finally:
        conn.close()


@router.get("/sessions/{session_id}")
def session_detail(session_id: str) -> Dict[str, Any]:
    conn = _connect()
    try:
        sess = conn.execute(
            "SELECT * FROM sessions WHERE id = ? OR chat_id = ? ORDER BY started_at DESC LIMIT 1",
            (session_id, session_id),
        ).fetchone()
        if sess is None:
            raise HTTPException(status_code=404, detail="no session with this id")
        dec = _decompose(conn, sess)
        models = list(conn.execute(
            "SELECT model, api_call_count AS calls, input_tokens AS input, output_tokens AS output"
            " FROM session_model_usage WHERE session_id = ? ORDER BY input DESC", (sess["id"],)))
        return {
            "session_id": sess["id"],
            "title": sess["title"] if "title" in sess.keys() else None,
            "started_ts": sess["started_at"],
            "ended_ts": sess["ended_at"],
            "api_calls": int(sess["api_call_count"] or 0),
            "turns": int(sess["message_count"] or 0),
            "precision": "usage",
            "totals": {
                "input": int(sess["input_tokens"] or 0),
                "output": int(sess["output_tokens"] or 0),
                "cache_read": int(sess["cache_read_tokens"] or 0),
                "cache_write": int(sess["cache_write_tokens"] or 0),
                "reasoning": int(sess["reasoning_tokens"] or 0),
                "billed": int(dec["total"]),
            },
            "categories": dec["categories"],
            "children": {},
            "models": [
                {"model": m["model"], "calls": int(m["calls"] or 0),
                 "input": int(m["input"] or 0), "output": int(m["output"] or 0)}
                for m in models
            ],
        }
    finally:
        conn.close()


@router.get("/suggestions")
def suggestions(window: Window = Query("7d")) -> Dict[str, Any]:
    conn = _connect()
    try:
        observed = int(conn.execute(
            f"SELECT COUNT(*) AS n FROM sessions WHERE {_SESSIONS_WHERE}").fetchone()["n"] or 0)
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

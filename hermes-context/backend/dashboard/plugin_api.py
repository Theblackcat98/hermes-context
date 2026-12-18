"""Hermes Context — backend for the Context page (Desktop / Webapp).

Reads the active profile's ``state.db`` read-only and reconstructs what Hermes
injects into a chat, in the shape the OpenCode Desktop Context tab uses:

  * setup buckets  — system prompt tiers (SOUL, runtime guidance, project rules,
    skills index, memory blocks, environment) and tool schemas
  * session buckets — messages, thinking, shell / files / code mode / web /
    subagents / other tool traffic
  * steps          — per-assistant-turn prompt growth (for the temporal strip)
  * cache          — session prompt-cache counters from session_model_usage

Token counts use Hermes' own ``estimate_tokens_rough`` formula (ceil(bytes/4),
CJK codepoints = 1) so the numbers line up with Hermes' ``/context`` breakdown.
Nothing here calls a provider; it is a read-only pass over stored rows.
"""
from __future__ import annotations

import json
import os
import re
import sqlite3
import time
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

from fastapi import APIRouter, HTTPException, Query

router = APIRouter()

# ── paths ────────────────────────────────────────────────────────────────────

MAX_TEXT = 120_000
MAX_RAW_BYTES = 3_000_000
MAX_SESSIONS = 40
MAX_ITEMS = 200


def _root() -> Path:
    return Path(os.environ.get("HERMES_HOME") or (Path.home() / ".hermes")).expanduser()


_PROFILE_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")


def _db_path(profile: Optional[str]) -> Path:
    root = _root()
    if profile and profile != "default" and _PROFILE_RE.match(profile):
        cand = root / "profiles" / profile / "state.db"
        if cand.exists():
            return cand
    return root / "state.db"


def _connect(profile: Optional[str]) -> sqlite3.Connection:
    path = _db_path(profile)
    if not path.exists():
        raise HTTPException(status_code=404, detail="state.db not found")
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=5)
    conn.row_factory = sqlite3.Row
    return conn


# ── token estimate (same formula as agent/model_metadata.estimate_tokens_rough) ──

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


def _fmt_ts(ts: Any) -> Optional[float]:
    try:
        return float(ts) if ts is not None else None
    except (TypeError, ValueError):
        return None


def _snippet(text: str, n: int = 60) -> str:
    s = re.sub(r"\s+", " ", str(text or "")).strip()
    return s[: n - 1] + "…" if len(s) > n else s


# ── compression threshold (config.yaml) ─────────────────────────────────────

def _compaction_threshold() -> float:
    """compression.threshold from the profile's config.yaml (Hermes default 0.50)."""
    cfg = _root() / "config.yaml"
    try:
        import yaml  # type: ignore

        data = yaml.safe_load(cfg.read_text(encoding="utf-8")) or {}
        comp = data.get("compression") if isinstance(data, dict) else None
        if isinstance(comp, dict) and comp.get("threshold") is not None:
            val = float(comp.get("threshold"))
            if 0 < val <= 1:
                return val
    except Exception:
        pass
    try:
        m = re.search(r"^compression:\s*\n(?:[ \t]+.*\n)*?[ \t]+threshold:\s*([0-9.]+)", cfg.read_text(encoding="utf-8"), re.M)
        if m:
            val = float(m.group(1))
            if 0 < val <= 1:
                return val
    except Exception:
        pass
    return 0.50


# ── system prompt parsing ────────────────────────────────────────────────────

_BOUNDARIES: List[Tuple[str, re.Pattern[str]]] = [
    ("guidance", re.compile(r"^(?:# (?:Finishing the job|Parallel tool calls|Tool-use enforcement|Execution discipline)\b|## Mid-turn user steering\b|<tool_persistence>)", re.M)),
    ("rules", re.compile(r"^# Project Context\b", re.M)),
    ("skills", re.compile(r"^## Skills\b", re.M)),
    ("userprofile", re.compile(r"^USER PROFILE \(who the user is\)", re.M)),
    ("memory", re.compile(r"^MEMORY \(your personal notes\)", re.M)),
    ("hindsight", re.compile(r"^# Hindsight Memory\b", re.M)),
    ("profile_session", re.compile(r"^Active Hermes profile:", re.M)),
    ("runtime_env", re.compile(r"^# Hermes runtime environment\b", re.M)),
]

_SKILLS_TAG_RE = re.compile(r"<available_skills>(.*?)</available_skills>", re.S)
_SKILL_LINE_RE = re.compile(r"^\s*-\s+([A-Za-z0-9_.-]+):\s*(.*)$")
_GROUP_LINE_RE = re.compile(r"^\s{2,4}[A-Za-z0-9_ -]+:\s*$")


def _mk_item(label: str, text: str, ref: Optional[dict] = None, include_text: bool = False, part_id: Optional[str] = None) -> Dict[str, Any]:
    chars = len(text or "")
    item: Dict[str, Any] = {"label": label, "tokens": est_tokens(text), "chars": chars, "ref": ref or {}}
    if part_id:
        item["partId"] = part_id
    if include_text:
        item["text"] = text or ""
    return item


def _split_by_heading(text: str, pattern: re.Pattern[str]) -> List[Tuple[str, str]]:
    """Split a chunk on heading matches: [(heading_text, chunk_text)]."""
    matches = list(pattern.finditer(text))
    if not matches:
        return [("", text)]
    out: List[Tuple[str, str]] = []
    if matches[0].start() > 0:
        out.append(("", text[: matches[0].start()]))
    for i, m in enumerate(matches):
        end = matches[i + 1].start() if i + 1 < len(matches) else len(text)
        head = next((g for g in (m.groups() or ()) if g), None) or m.group(0)
        out.append((head.strip(), text[m.start():end]))
    return out


def _parse_rules(chunk: str, include_text: bool = False) -> List[Dict[str, Any]]:
    """Project-context chunk -> one item per file / H1 block (fenced code ignored as headings)."""
    lines = chunk.splitlines(keepends=True)
    items: List[Dict[str, Any]] = []
    file_re = re.compile(r"^##\s+(\.hermes\.md|HERMES\.md|AGENTS\.md|CLAUDE\.md|\.cursorrules)\s*$")
    h1_re = re.compile(r"^#\s+(.+?)\s*$")

    state = {"buf": [], "label": None, "pending": None, "fence": False}

    def flush() -> None:
        text = "".join(state["buf"])
        label = state["label"] or state["pending"] or "Project context"
        # body = text without its leading heading lines
        body_lines = [ln for ln in text.splitlines() if not (ln.startswith("# ") or (ln.startswith("## ") and file_re.match(ln)))]
        body = "\n".join(body_lines).strip()
        if body and est_tokens(body) >= 6:
            if label == "Project context" and est_tokens(body) < 40:
                state["buf"] = []
                state["label"] = None
                return
            items.append(_mk_item(label, text, {"kind": "system", "source": "project-context", "label": label}, include_text))
        state["buf"] = []
        state["label"] = None

    for ln in lines:
        stripped = ln.rstrip("\n")
        if stripped.strip().startswith("```"):
            state["fence"] = not state["fence"]
            state["buf"].append(ln)
            continue
        if not state["fence"]:
            fm = file_re.match(stripped)
            if fm:
                flush()
                state["pending"] = fm.group(1)
                state["buf"].append(ln)
                continue
            hm = h1_re.match(stripped)
            if hm:
                title = hm.group(1).strip()
                if title == "Project Context":
                    state["buf"].append(ln)
                    continue
                flush()
                pending = state["pending"]
                state["pending"] = None
                state["label"] = f"{title} ({pending})" if pending else title
                state["buf"].append(ln)
                continue
        state["buf"].append(ln)
    flush()
    return [i for i in items if i["tokens"] > 0]


def _parse_skills(chunk: str, include_text: bool = False) -> List[Dict[str, Any]]:
    items: List[Dict[str, Any]] = []
    m = _SKILLS_TAG_RE.search(chunk)
    if not m:
        if est_tokens(chunk) > 0:
            items.append(_mk_item("Skills guidance", chunk, {"kind": "system", "source": "skills"}, include_text))
        return items
    before = chunk[: m.start()]
    inner = m.group(1)
    after = chunk[m.end():]
    guidance = before + after
    if est_tokens(guidance) > 0:
        items.append(_mk_item("Skills guidance", guidance, {"kind": "system", "source": "skills-guidance"}, include_text))
    other: List[str] = []
    for ln in inner.splitlines():
        sm = _SKILL_LINE_RE.match(ln)
        if sm:
            if other:
                joined = "\n".join(other)
                if est_tokens(joined) > 0:
                    items.append(_mk_item("Skill categories", joined, {"kind": "system", "source": "skills-index"}, include_text))
                other = []
            name, desc = sm.group(1), sm.group(2).strip()
            items.append(_mk_item(name, ln, {"kind": "system", "source": "skills-index", "name": name, "desc": desc}, include_text))
        elif ln.strip() and not _GROUP_LINE_RE.match(ln):
            other.append(ln)
    if other:
        joined = "\n".join(other)
        if est_tokens(joined) > 0:
            items.append(_mk_item("Skill categories", joined, {"kind": "system", "source": "skills-index"}, include_text))
    return items


def parse_system_prompt(text: str, include_text: bool = False) -> List[Dict[str, Any]]:
    """Return [{id,label,group,items:[{label,tokens,chars,ref}]}] setup buckets from the system prompt."""
    setup: Dict[str, Dict[str, Any]] = {}

    def add(bucket_id: str, label: str, items: List[Dict[str, Any]]) -> None:
        items = [i for i in items if i.get("tokens", 0) > 0]
        if not items:
            return
        b = setup.setdefault(bucket_id, {"id": bucket_id, "label": label, "group": "setup", "items": []})
        b["items"].extend(items)

    if not text:
        return []

    # locate boundaries
    starts: List[Tuple[int, str]] = []
    has_skills_tag = "<available_skills>" in text
    for kind, rx in _BOUNDARIES:
        m = rx.search(text)
        if not m:
            continue
        if kind == "skills" and not has_skills_tag:
            continue
        if kind == "skills":
            tag = text.find("<available_skills>", m.start())
            if tag < 0:
                continue
        starts.append((m.start(), kind))
    starts.sort()
    # dedupe overlapping starts (keep first)
    uniq: List[Tuple[int, str]] = []
    for pos, kind in starts:
        if uniq and pos <= uniq[-1][0]:
            continue
        uniq.append((pos, kind))
    starts = uniq

    # leading baseline chunk
    first = starts[0][0] if starts else len(text)
    baseline = text[:first].strip()
    if est_tokens(baseline) > 0:
        add("baseline", "System", [_mk_item("System prompt", baseline, {"kind": "system", "source": "baseline"}, include_text)])

    for i, (pos, kind) in enumerate(starts):
        end = starts[i + 1][0] if i + 1 < len(starts) else len(text)
        chunk = text[pos:end]
        if kind == "guidance":
            parts = _split_by_heading(chunk, re.compile(r"^(?:#\s+(.+?)|##\s+(.+?)|(<tool_persistence>))\s*$", re.M))
            items = []
            for head, body in parts:
                if head == "<tool_persistence>":
                    head = "Tool persistence"
                items.append(_mk_item(head or "Runtime guidance", body, {"kind": "system", "source": "guidance", "label": head}, include_text))
            add("guidance", "Runtime guidance", items)
        elif kind == "rules":
            add("rules", "Project rules", _parse_rules(chunk, include_text))
        elif kind == "skills":
            add("skills", "Skills", _parse_skills(chunk, include_text))
        elif kind == "userprofile":
            first_line = chunk.splitlines()[0] if chunk else "USER PROFILE"
            label = "USER PROFILE (USER.md)"
            if "chars]" in first_line:
                label = "USER PROFILE (USER.md) — " + first_line.split("[", 1)[-1].rstrip("]")
            add("memory", "Memory", [_mk_item(label, chunk, {"kind": "system", "source": "user_profile"}, include_text)])
        elif kind == "memory":
            add("memory", "Memory", [_mk_item("MEMORY (personal notes)", chunk, {"kind": "system", "source": "memory"}, include_text)])
        elif kind == "hindsight":
            add("memory", "Memory", [_mk_item("Hindsight Memory", chunk, {"kind": "system", "source": "hindsight"}, include_text)])
        elif kind == "profile_session":
            add("env", "Environment", [_mk_item("Profile & session", chunk, {"kind": "system", "source": "session-info"}, include_text)])
        elif kind == "runtime_env":
            add("env", "Environment", [_mk_item("Runtime environment", chunk, {"kind": "system", "source": "runtime-env"}, include_text)])
    out = list(setup.values())
    for b in out:
        for i, item in enumerate(b["items"]):
            item.setdefault("partId", f"s:{b['id']}:{i}")
    return out


# ── tools ────────────────────────────────────────────────────────────────────

def parse_tools(raw_tools: Any) -> Tuple[List[Dict[str, Any]], int]:
    """Return (setup buckets [catalog, mcp], tool_count)."""
    tools: List[dict] = []
    if isinstance(raw_tools, dict):
        tools = raw_tools.get("tools") or []
    elif isinstance(raw_tools, list):
        tools = raw_tools
    catalog: List[Dict[str, Any]] = []
    mcp: List[Dict[str, Any]] = []
    for t in tools:
        if not isinstance(t, dict):
            continue
        fn = t.get("function") if isinstance(t.get("function"), dict) else t
        name = str(fn.get("name") or "tool")
        text = json.dumps(t, ensure_ascii=False)
        item = _mk_item(name, text, {"kind": "tools", "name": name}, part_id=f"t:{name}")
        if name.startswith("mcp_"):
            mcp.append(item)
        else:
            catalog.append(item)
    buckets = []
    if catalog:
        buckets.append({"id": "catalog", "label": "Tool catalog", "group": "setup", "items": catalog})
    if mcp:
        buckets.append({"id": "mcp", "label": "MCP instructions", "group": "setup", "items": mcp})
    return buckets, len(tools)


# ── messages ─────────────────────────────────────────────────────────────────

TOOL_BUCKET: Dict[str, Tuple[str, str]] = {
    "terminal": ("shell", "Shell"),
    "execute_code": ("codemode", "Code Mode"),
    "read_file": ("files", "Files"),
    "write_file": ("files", "Files"),
    "patch": ("files", "Files"),
    "search_files": ("files", "Files"),
    "delegate_task": ("subagents", "Subagents"),
    "web_search": ("web", "Web"),
    "web_extract": ("web", "Web"),
    "browser_exec": ("web", "Web"),
}
OTHER_TOOLS = ("tools", "Other tools")


def _classify(tool_name: str) -> Tuple[str, str]:
    return TOOL_BUCKET.get(tool_name or "", OTHER_TOOLS)


def _message_rows(conn: sqlite3.Connection, sid: str) -> List[sqlite3.Row]:
    cols = {r[1] for r in conn.execute("PRAGMA table_info(messages)")}
    where = ["session_id = ?"]
    if "active" in cols:
        where.append("COALESCE(active, 1) = 1")
    if "compacted" in cols:
        where.append("COALESCE(compacted, 0) = 0")
    sql = f"SELECT * FROM messages WHERE {' AND '.join(where)} ORDER BY id ASC"
    rows = conn.execute(sql, (sid,)).fetchall()
    return [r for r in rows if (r['role'] if 'role' in r.keys() else '') != 'session_meta']


def _parse_tool_calls(raw: Any) -> List[dict]:
    if not raw:
        return []
    try:
        val = json.loads(raw) if isinstance(raw, str) else raw
    except (ValueError, TypeError):
        return []
    return [c for c in val if isinstance(c, dict)] if isinstance(val, list) else []


def _walk_messages(rows: List[sqlite3.Row], setup_tokens: int) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]], List[Dict[str, Any]]]:
    """Single accurate pass: builds buckets, per-assistant-turn steps, and raw parts."""
    buckets: Dict[str, Dict[str, Any]] = {}
    raw_parts: List[Dict[str, Any]] = []
    steps: List[Dict[str, Any]] = []
    label_map = {"shell": "Shell", "codemode": "Code Mode", "files": "Files", "subagents": "Subagents",
                 "web": "Web", "chat": "Messages", "reasoning": "Thinking", "tools": "Other tools"}

    def add_part(bucket_id: str, label: str, text: str, ref: dict, msg_id: Any) -> int:
        if not text:
            return 0
        tok = est_tokens(text)
        if tok <= 0:
            return 0
        b = buckets.setdefault(bucket_id, {"id": bucket_id, "label": label_map.get(bucket_id, bucket_id), "group": "session", "items": []})
        pid = f"m:{msg_id}:{len(raw_parts)}"
        b["items"].append({"label": label, "tokens": tok, "chars": len(text), "ref": ref, "partId": pid})
        raw_parts.append({"id": pid, "bucket": bucket_id, "label": label, "tokens": tok, "chars": len(text), "msg_id": msg_id, "_text": text})
        return tok

    def keys_of(r: sqlite3.Row) -> set:
        return set(r.keys())

    cursor = int(setup_tokens)
    prev_prompt: Optional[int] = None
    running: Dict[str, int] = {}

    for r in rows:
        role = str(r["role"] or "")
        k = keys_of(r)
        msg_id = r["id"]
        content = (r["content"] if "content" in k else None) or ""
        reasoning = (r["reasoning"] if "reasoning" in k else None) or (r["reasoning_content"] if "reasoning_content" in k else None) or ""

        parts_here: List[Tuple[str, str, str, dict]] = []
        if role == "user":
            if content.strip():
                parts_here.append(("chat", "User · " + _snippet(content, 56), content, {"kind": "message", "role": "user", "id": msg_id}))
        elif role == "assistant":
            if content.strip():
                parts_here.append(("chat", "Assistant · " + _snippet(content, 56), content, {"kind": "message", "role": "assistant", "id": msg_id}))
            if reasoning.strip():
                parts_here.append(("reasoning", "Thinking · " + _snippet(reasoning, 56), reasoning, {"kind": "reasoning", "id": msg_id}))
            for call in _parse_tool_calls(r["tool_calls"] if "tool_calls" in k else None):
                fn = call.get("function") if isinstance(call.get("function"), dict) else {}
                name = str(fn.get("name") or call.get("name") or "tool")
                args = fn.get("arguments") if fn.get("arguments") is not None else call.get("arguments")
                args_s = args if isinstance(args, str) else json.dumps(args, ensure_ascii=False) if args is not None else ""
                text = json.dumps(call, ensure_ascii=False)
                bucket_id, _ = _classify(name)
                parts_here.append((bucket_id, f"{name} · {_snippet(args_s, 52)}", text, {"kind": "tool_call", "name": name, "id": msg_id, "call_id": call.get("id") or call.get("call_id")}))
        elif role == "tool":
            name = (r["tool_name"] if "tool_name" in k else None) or "tool"
            bucket_id, _ = _classify(name)
            parts_here.append((bucket_id, f"{name} · {_snippet(content, 52)}", content, {"kind": "tool_result", "name": name, "id": msg_id}))
        elif role == "system":
            if content.strip():
                parts_here.append(("chat", "System note · " + _snippet(content, 48), content, {"kind": "message", "role": "system", "id": msg_id}))

        if role == "assistant":
            delta = cursor - prev_prompt if prev_prompt is not None else cursor
            primary = max(running.items(), key=lambda kv: kv[1])[0] if running else "chat"
            steps.append({"index": len(steps) + 1, "prompt": cursor, "delta": delta, "primaryCat": primary, "label": f"#{len(steps) + 1}"})
            prev_prompt = cursor
            running = {}

        for bucket_id, label, text, ref in parts_here:
            tok = add_part(bucket_id, label, text, ref, msg_id)
            if tok:
                cursor += tok
                running[bucket_id] = running.get(bucket_id, 0) + tok

    # strip internal text for the light payload
    return list(buckets.values()), steps, raw_parts


# ── snapshot ─────────────────────────────────────────────────────────────────

def _resolve_session(conn: sqlite3.Connection, sid: str) -> Optional[sqlite3.Row]:
    row = conn.execute("SELECT * FROM sessions WHERE id = ?", (sid,)).fetchone()
    if row is not None:
        return row
    row = conn.execute("SELECT * FROM sessions WHERE chat_id = ? OR session_key = ? ORDER BY last_activity_at DESC LIMIT 1", (sid, sid)).fetchone()
    return row


def _prompt_store(conn: sqlite3.Connection, key: Any) -> Optional[str]:
    if not key or not isinstance(key, str):
        return None
    if re.fullmatch(r"[0-9a-f]{64}", key):
        r = conn.execute("SELECT prompt FROM system_prompts WHERE hash = ?", (key,)).fetchone()
        return r[0] if r else None
    return key


def _load_tools(conn: sqlite3.Connection, row: sqlite3.Row) -> Any:
    raw = row["tool_names"] if "tool_names" in row.keys() else None
    if not raw:
        return []
    if isinstance(raw, str) and raw[:1] in "[{":
        try:
            return json.loads(raw)
        except ValueError:
            return []
    resolved = _prompt_store(conn, raw if isinstance(raw, str) else None)
    if resolved:
        try:
            return json.loads(resolved)
        except ValueError:
            return []
    return []


def _compaction_trigger(limit: int) -> Optional[int]:
    if limit <= 0:
        return None
    return int(round(limit * _compaction_threshold()))


def build_snapshot(conn: sqlite3.Connection, sid: str, profile: Optional[str]) -> Dict[str, Any]:
    row = _resolve_session(conn, sid)
    if row is None:
        raise HTTPException(status_code=404, detail="session not found")
    sid = row["id"]

    prompt_text = None
    if "system_prompt" in row.keys() and row["system_prompt"]:
        prompt_text = row["system_prompt"]
    else:
        prompt_text = _prompt_store(conn, row["system_prompt_hash"] if "system_prompt_hash" in row.keys() else None)

    setup_buckets: List[Dict[str, Any]] = []
    if prompt_text:
        setup_buckets.extend(parse_system_prompt(prompt_text))
    tools_raw = _load_tools(conn, row)
    tool_buckets, tool_count = parse_tools(tools_raw)
    setup_buckets.extend(tool_buckets)

    for attempt_bucket in setup_buckets:
        attempt_bucket["items"].sort(key=lambda i: -i["tokens"])

    setup_total = sum(i["tokens"] for b in setup_buckets for i in b["items"])
    rows = _message_rows(conn, sid)
    session_buckets, steps, raw_parts = _walk_messages(rows, setup_total)
    session_buckets.sort(key=lambda b: -sum(i["tokens"] for i in b["items"]))
    for b in session_buckets:
        b["items"].sort(key=lambda i: -i["tokens"])
    setup_buckets.sort(key=lambda b: -sum(i["tokens"] for i in b["items"]))

    session_total = sum(i["tokens"] for b in session_buckets for i in b["items"])
    estimated_total = setup_total + session_total

    # model config / limit
    model_config: dict = {}
    try:
        if "model_config" in row.keys() and row["model_config"]:
            model_config = json.loads(row["model_config"]) if isinstance(row["model_config"], str) else dict(row["model_config"])
    except (ValueError, TypeError):
        model_config = {}
    limit = 0
    for path in (("_context_route", "context_length"), ("context_length",), ("_context_route", "contextLength")):
        cur: Any = model_config
        for key in path:
            cur = cur.get(key) if isinstance(cur, dict) else None
        if isinstance(cur, (int, float)) and cur > 0:
            limit = int(cur)
            break
    provider = ""
    base_url = ""
    route = model_config.get("gateway_runtime") or model_config.get("_context_route") or {}
    if isinstance(route, dict):
        provider = str(route.get("provider") or "")
        base_url = str(route.get("base_url") or "")

    measured = 0
    anchor = model_config.get("_usage_anchor")
    if isinstance(anchor, dict) and isinstance(anchor.get("prompt_tokens"), (int, float)) and anchor["prompt_tokens"] > 0:
        measured = int(anchor["prompt_tokens"])
    if limit and measured > limit:
        measured = limit

    # cache counters (main task rows only: task = '' / NULL)
    cache = {"read": 0, "fresh": 0, "write": 0, "requests": 0, "pct": None, "reasoning": 0, "output": 0}
    try:
        usage_cols = {r[1] for r in conn.execute("PRAGMA table_info(session_model_usage)")}
        if usage_cols:
            q = """SELECT model, task, api_call_count, input_tokens, output_tokens, cache_read_tokens,
                          cache_write_tokens, reasoning_tokens
                     FROM session_model_usage WHERE session_id = ?"""
            for u in conn.execute(q, (sid,)):
                task = (u["task"] or "").strip()
                if task not in ("",):
                    continue
                cache["requests"] += int(u["api_call_count"] or 0)
                cache["fresh"] += int(u["input_tokens"] or 0)
                cache["read"] += int(u["cache_read_tokens"] or 0)
                cache["write"] += int(u["cache_write_tokens"] or 0)
                cache["reasoning"] += int(u["reasoning_tokens"] or 0)
                cache["output"] += int(u["output_tokens"] or 0)
    except sqlite3.Error:
        pass
    prompt_total = cache["fresh"] + cache["read"] + cache["write"]
    if cache["read"] > 0 and prompt_total > 0:
        cache["pct"] = round(cache["read"] / prompt_total * 100, 2)
        cache["prompt_total"] = prompt_total

    clock = None
    try:
        clk = row["prompt_cache_clock"] if "prompt_cache_clock" in row.keys() else None
        if clk:
            d = json.loads(clk) if isinstance(clk, str) else clk
            if isinstance(d, dict):
                clock = {
                    "read": d.get("read_tokens"),
                    "write": d.get("write_tokens"),
                    "sent_at": d.get("sent_at"),
                    "guaranteed_until": d.get("guaranteed_until"),
                    "ttl": d.get("tier"),
                    "confidence": d.get("confidence"),
                }
    except (ValueError, TypeError):
        clock = None

    meta = {
        "id": sid,
        "title": (row["title"] if "title" in row.keys() else None) or "(untitled)",
        "source": row["source"] if "source" in row.keys() else "",
        "model": (row["model"] if "model" in row.keys() else "") or "",
        "provider": provider,
        "base_url": base_url,
        "cwd": (row["cwd"] if "cwd" in row.keys() else None) or "",
        "started_at": _fmt_ts(row["started_at"] if "started_at" in row.keys() else None),
        "last_activity_at": _fmt_ts(row["last_activity_at"] if "last_activity_at" in row.keys() else None),
        "message_count": int(row["message_count"] or 0) if "message_count" in row.keys() else 0,
        "tool_call_count": int(row["tool_call_count"] or 0) if "tool_call_count" in row.keys() else 0,
        "api_call_count": int(row["api_call_count"] or 0) if "api_call_count" in row.keys() else cache["requests"],
        "compacted": bool(row["compacted"] if "compacted" in row.keys() else False),
        "has_prompt": bool(prompt_text),
        "tool_count": tool_count,
        "profile": profile or "default",
        "has_agent_measured": measured > 0,
    }

    return {
        "session": meta,
        "setup": setup_buckets,
        "session_buckets": session_buckets,
        "steps": steps,
        "cache": cache,
        "cache_clock": clock,
        "estimated_total": estimated_total,
        "setup_total": setup_total,
        "session_total": session_total,
        "measured_hint": measured,
        "gauge": {
            "used": measured or estimated_total,
            "limit": limit,
            "percent": (round((measured or estimated_total) / limit * 100) if limit else 0),
            "estimated": True,
            "source": "stored_anchor" if measured else "local_estimate",
            "compaction_trigger": _compaction_trigger(limit),
            "threshold": _compaction_threshold(),
        },
        "generated_at": time.time(),
    }


# ── routes ───────────────────────────────────────────────────────────────────

@router.get("/health")
def health() -> Dict[str, Any]:
    return {"ok": True, "db": str(_db_path(None)), "time": time.time()}


@router.get("/sessions")
def sessions(profile: Optional[str] = None, q: Optional[str] = None, include_subagents: bool = False, limit: int = Query(default=25, ge=1, le=MAX_SESSIONS)) -> Dict[str, Any]:
    conn = _connect(profile)
    try:
        extra = "" if include_subagents else " AND COALESCE(source, '') != 'subagent'"
        if q:
            rows = conn.execute(
                f"""SELECT id, title, source, model, cwd, message_count, tool_call_count,
                          started_at, last_activity_at
                     FROM sessions
                    WHERE (title LIKE ? OR id LIKE ?) AND COALESCE(message_count, 0) > 0{extra}
                    ORDER BY last_activity_at DESC LIMIT ?""",
                (f"%{q}%", f"%{q}%", limit),
            ).fetchall()
        else:
            rows = conn.execute(
                f"""SELECT id, title, source, model, cwd, message_count, tool_call_count,
                          started_at, last_activity_at
                     FROM sessions WHERE COALESCE(message_count, 0) > 0{extra}
                    ORDER BY last_activity_at DESC LIMIT ?""",
                (limit,),
            ).fetchall()
        return {
            "sessions": [
                {
                    "id": r["id"],
                    "title": r["title"] or "(untitled)",
                    "source": r["source"] or "",
                    "model": r["model"] or "",
                    "cwd": r["cwd"] or "",
                    "message_count": int(r["message_count"] or 0),
                    "tool_call_count": int(r["tool_call_count"] or 0),
                    "started_at": _fmt_ts(r["started_at"]),
                    "last_activity_at": _fmt_ts(r["last_activity_at"]),
                }
                for r in rows
            ]
        }
    finally:
        conn.close()


@router.get("/session/{sid}")
def snapshot(sid: str, profile: Optional[str] = None) -> Dict[str, Any]:
    conn = _connect(profile)
    try:
        return build_snapshot(conn, sid, profile)
    finally:
        conn.close()


@router.get("/session/{sid}/raw")
def raw(sid: str, profile: Optional[str] = None, bucket: Optional[str] = None, group: Optional[str] = None) -> Dict[str, Any]:
    conn = _connect(profile)
    try:
        row = _resolve_session(conn, sid)
        if row is None:
            raise HTTPException(status_code=404, detail="session not found")
        sid = row["id"]
        parts: List[Dict[str, Any]] = []
        prompt_text = (row["system_prompt"] if "system_prompt" in row.keys() and row["system_prompt"] else None) or _prompt_store(
            conn, row["system_prompt_hash"] if "system_prompt_hash" in row.keys() else None
        )
        if prompt_text:
            for b in parse_system_prompt(prompt_text, include_text=True):
                for i, item in enumerate(b["items"]):
                    parts.append({
                        "id": f"s:{b['id']}:{i}", "bucket": b["id"], "group": "setup", "label": item["label"],
                        "tokens": item["tokens"], "chars": item["chars"], "text": item.pop("text", ""),
                    })
        for p in _tools_raw_parts(_load_tools(conn, row)):
            p["group"] = "setup"
            parts.append(p)
        rows = _message_rows(conn, sid)
        _sb, _st, raw_parts = _walk_messages(rows, 0)
        for p in raw_parts:
            parts.append({
                "id": p["id"], "bucket": p["bucket"], "group": "session", "label": p["label"],
                "tokens": p["tokens"], "chars": p["chars"], "text": p.pop("_text", ""),
            })
        if group in ("setup", "session"):
            parts = [p for p in parts if p.get("group") == group]
        if bucket:
            parts = [p for p in parts if p.get("bucket") == bucket]
        total = 0
        out: List[Dict[str, Any]] = []
        for p in parts:
            text = p.get("text") or ""
            if len(text) > MAX_TEXT:
                text = text[:MAX_TEXT] + "\n\n… (truncated)"
                p["truncated"] = True
            if total + len(text) > MAX_RAW_BYTES:
                p["text"] = "… (raw payload cap reached; open this item alone via ?bucket=)"
                p["truncated"] = True
            else:
                total += len(text)
                p["text"] = text
            out.append(p)
        title = (row["title"] if "title" in row.keys() else None) or "(untitled)"
        return {"session": {"id": sid, "title": title}, "parts": out, "count": len(out),
                "truncated_total": total >= MAX_RAW_BYTES}
    finally:
        conn.close()


def _tools_raw_parts(raw_tools: Any) -> List[Dict[str, Any]]:
    tools = raw_tools.get("tools") if isinstance(raw_tools, dict) else raw_tools if isinstance(raw_tools, list) else []
    out: List[Dict[str, Any]] = []
    for t in tools:
        if not isinstance(t, dict):
            continue
        fn = t.get("function") if isinstance(t.get("function"), dict) else t
        name = str(fn.get("name") or "tool")
        text = json.dumps(t, ensure_ascii=False, indent=2)
        out.append({
            "id": f"t:{name}", "bucket": "mcp" if name.startswith("mcp_") else "catalog",
            "label": name, "tokens": est_tokens(text), "chars": len(text), "text": text,
        })
    return out


@router.get("/session/{sid}/export")
def export(sid: str, profile: Optional[str] = None) -> Dict[str, Any]:
    conn = _connect(profile)
    try:
        return build_snapshot(conn, sid, profile)
    finally:
        conn.close()


# ── usage history (provider-reported figures Hermes itself stores) ───────────
# No recorder plugin involved: sessions / session_model_usage carry the real
# per-call aggregates, so cross-session token and cache-rate analytics can be
# served read-only from the same database.

_USAGE_SESSION_WHERE = "COALESCE(api_call_count,0) > 0 AND COALESCE(hidden,0) = 0"
_USAGE_WINDOWS = {"24h": 1, "7d": 7, "30d": 30, "90d": 90}


def _usage_days(window: str) -> int:
    return _USAGE_WINDOWS.get(window, 30)


def _usage_row(r: sqlite3.Row) -> Dict[str, Any]:
    input_t = int(r["input_tokens"] or 0)
    read_t = int(r["cache_read_tokens"] or 0)
    write_t = int(r["cache_write_tokens"] or 0)
    denom = input_t + read_t + write_t
    title = (r["title"] if "title" in r.keys() else None) or "(untitled)"
    return {
        "id": r["id"],
        "title": title,
        "source": r["source"],
        "model": r["model"],
        "started_at": r["started_at"],
        "ended_at": r["ended_at"],
        "api_calls": int(r["api_call_count"] or 0),
        "messages": int(r["message_count"] or 0),
        "input": input_t,
        "output": int(r["output_tokens"] or 0),
        "cache_read": read_t,
        "cache_write": write_t,
        "reasoning": int(r["reasoning_tokens"] or 0),
        "cache_rate": (read_t / denom) if denom else None,
    }


def _usage_agg(items: List[Dict[str, Any]]) -> Dict[str, Any]:
    input_t = sum(i["input"] for i in items)
    read_t = sum(i["cache_read"] for i in items)
    write_t = sum(i["cache_write"] for i in items)
    denom = input_t + read_t + write_t
    return {
        "tokens": sum(i["input"] + i["output"] + i["cache_read"] + i["cache_write"] + i["reasoning"] for i in items),
        "prompt_tokens": denom,
        "cache_read": read_t,
        "cache_write": write_t,
        "output": sum(i["output"] for i in items),
        "reasoning": sum(i["reasoning"] for i in items),
        "api_calls": sum(i["api_calls"] for i in items),
        "sessions": len(items),
        "cache_rate": (read_t / denom) if denom else None,
    }


@router.get("/usage/summary")
def usage_summary(profile: Optional[str] = None, window: str = Query("30d")) -> Dict[str, Any]:
    since = time.time() - _usage_days(window) * 86400
    conn = _connect(profile)
    try:
        rows = list(conn.execute(
            f"SELECT * FROM sessions WHERE {_USAGE_SESSION_WHERE} AND COALESCE(started_at,0) >= ?"
            " ORDER BY started_at DESC", (since,)))
        sess = [_usage_row(r) for r in rows]
        days_map: Dict[str, List[Dict[str, Any]]] = {}
        for s in sess:
            day = time.strftime("%Y-%m-%d", time.localtime(s["started_at"] or 0))
            days_map.setdefault(day, []).append(s)
        daily = [{"label": d, **_usage_agg(items)} for d, items in sorted(days_map.items())]
        return {"window": window, "totals": _usage_agg(sess), "daily": daily, "sessions": sess}
    finally:
        conn.close()


@router.get("/usage/by-model")
def usage_by_model(profile: Optional[str] = None, window: str = Query("30d")) -> Dict[str, Any]:
    since = time.time() - _usage_days(window) * 86400
    conn = _connect(profile)
    try:
        rows = list(conn.execute(
            "SELECT model, SUM(api_call_count) AS calls, SUM(input_tokens) AS input,"
            " SUM(output_tokens) AS output, SUM(cache_read_tokens) AS read_t,"
            " SUM(cache_write_tokens) AS write_t, SUM(reasoning_tokens) AS reasoning"
            " FROM session_model_usage WHERE COALESCE(last_seen,0) >= ?"
            " GROUP BY model ORDER BY input DESC", (since,)))
        models = []
        for r in rows:
            read_t = int(r["read_t"] or 0)
            write_t = int(r["write_t"] or 0)
            input_t = int(r["input"] or 0)
            denom = input_t + read_t + write_t
            models.append({
                "model": r["model"], "calls": int(r["calls"] or 0), "input": input_t,
                "output": int(r["output"] or 0), "reasoning": int(r["reasoning"] or 0),
                "cache_rate": (read_t / denom) if denom else None,
            })
        return {"window": window, "models": models}
    finally:
        conn.close()

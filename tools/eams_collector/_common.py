"""Shared read-only helpers for SUEP EAMS intranet collection scripts."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

DEFAULT_RAW_DIR = Path(__file__).resolve().parent / "output_raw"
DEFAULT_BUNDLE_DIR = Path(__file__).resolve().parent / "handoff_bundle"

SENSITIVE_KEY_RE = re.compile(
    r"(cookie|set-cookie|token|password|passwd|secret|authorization|jsessionid|gsessionid|castgc|mod_auth_cas|idcard|id_no|sfzh|phone|mobile|email|stdno|studentno|stdcode|realname)",
    re.IGNORECASE,
)
COOKIE_VALUE_RE = re.compile(
    r"(JSESSIONID|GSESSIONID|CASTGC|MOD_AUTH_CAS|iPlanetDirectoryPro|TGC)\s*=\s*[^;\s\"']+",
    re.IGNORECASE,
)
ID_CARD_RE = re.compile(r"(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)")
PHONE_RE = re.compile(r"(?<!\d)1[3-9]\d{9}(?!\d)")
EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")


def ensure_dir(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    return path


def write_json(path: Path, data: Any) -> None:
    ensure_dir(path.parent)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def write_text(path: Path, text: str) -> None:
    ensure_dir(path.parent)
    path.write_text(text, encoding="utf-8")


def parse_cookie_string(raw: str) -> dict[str, str]:
    cookies: dict[str, str] = {}
    for part in (raw or "").replace("\n", ";").split(";"):
        if "=" not in part:
            continue
        k, v = part.split("=", 1)
        k = k.strip()
        if k:
            cookies[k] = v.strip()
    return cookies


def _js_literal_to_json(snippet: str) -> str:
    """Best-effort converter from JS object/array literals to strict JSON.

    Handles single-quoted strings, unquoted identifier keys, JS line/block
    comments, and trailing commas without executing any code.
    """
    out: list[str] = []
    n = len(snippet)
    i = 0
    in_str: str | None = None

    while i < n:
        ch = snippet[i]
        if in_str is not None:
            if ch == "\\" and i + 1 < n:
                nxt = snippet[i + 1]
                if in_str == "'" and nxt == "'":
                    out.append("'")
                elif in_str == "'" and nxt == '"':
                    out.append('\\"')
                else:
                    out.append(ch)
                    out.append(nxt)
                i += 2
                continue
            if ch == in_str:
                out.append('"')
                in_str = None
                i += 1
                continue
            if in_str == "'" and ch == '"':
                out.append('\\"')
                i += 1
                continue
            if ch == "\n":
                out.append("\\n")
                i += 1
                continue
            if ch == "\r":
                out.append("\\r")
                i += 1
                continue
            if ch == "\t":
                out.append("\\t")
                i += 1
                continue
            out.append(ch)
            i += 1
            continue

        # Skip comments
        if ch == "/" and i + 1 < n:
            nxt = snippet[i + 1]
            if nxt == "/":
                i += 2
                while i < n and snippet[i] not in ("\n", "\r"):
                    i += 1
                continue
            if nxt == "*":
                i += 2
                while i + 1 < n and not (snippet[i] == "*" and snippet[i + 1] == "/"):
                    i += 1
                i += 2
                continue

        if ch in ('"', "'"):
            in_str = ch
            out.append('"')
            i += 1
            continue

        # Unquoted JS identifier key (e.g. `{id: 1, arrangeInfo: [...]}`)
        if ch.isalpha() or ch in ("_", "$"):
            start = i
            while i < n and (snippet[i].isalnum() or snippet[i] in ("_", "$")):
                i += 1
            ident = snippet[start:i]
            j = i
            while j < n and snippet[j].isspace():
                j += 1
            if j < n and snippet[j] == ":":
                prev = ""
                for k in range(len(out) - 1, -1, -1):
                    if not out[k].isspace():
                        prev = out[k]
                        break
                if prev in ("{", ",", ""):
                    out.append(f'"{ident}"')
                    continue
            if ident == "undefined":
                out.append("null")
            else:
                out.append(ident)
            continue

        out.append(ch)
        i += 1

    text = "".join(out)
    # Remove trailing commas before } or ]
    text = re.sub(r",\s*([}\]])", r"\1", text)
    return text


def parse_eams_js_literal(text: str, open_char: str, close_char: str) -> Any:
    """Extract and parse a JS array/object literal from EAMS response text."""
    if not isinstance(text, str):
        raise ValueError("Input must be string")
    start = text.find(open_char)
    end = text.rfind(close_char)
    if start < 0 or end < start:
        raise ValueError(f"Could not locate {open_char}...{close_char} literal")
    snippet = text[start : end + 1]

    try:
        import _jsonnet  # type: ignore

        evaluated = _jsonnet.evaluate_snippet("eams", snippet)
        return json.loads(evaluated)
    except Exception:
        pass

    try:
        return json.loads(snippet)
    except json.JSONDecodeError:
        converted = _js_literal_to_json(snippet)
        return json.loads(converted)


def scrub_text(text: str, extra_secrets: list[str] | None = None) -> str:
    result = text
    for secret in extra_secrets or []:
        s = (secret or "").strip()
        if s:
            result = result.replace(s, "[REDACTED]")
    result = COOKIE_VALUE_RE.sub(r"\1=[REDACTED]", result)
    result = ID_CARD_RE.sub("[REDACTED_IDCARD]", result)
    result = PHONE_RE.sub("[REDACTED_PHONE]", result)
    result = EMAIL_RE.sub("[REDACTED_EMAIL]", result)
    return result


def scrub_value(obj: Any, extra_secrets: list[str] | None = None) -> Any:
    if isinstance(obj, dict):
        cleaned: dict[str, Any] = {}
        for k, v in obj.items():
            key_str = str(k)
            if SENSITIVE_KEY_RE.search(key_str):
                cleaned[key_str] = "[REDACTED]"
            else:
                cleaned[key_str] = scrub_value(v, extra_secrets)
        return cleaned
    if isinstance(obj, list):
        return [scrub_value(item, extra_secrets) for item in obj]
    if isinstance(obj, str):
        return scrub_text(obj, extra_secrets)
    return obj


def extract_qr_params(html: str) -> dict[str, str]:
    match = re.search(r'id=["\']qr_script["\'][^>]*src=["\']([^"\']+)["\']', html or "")
    if not match:
        match = re.search(r'src=["\']([^"\']*queryStdCount[^"\']*)["\']', html or "")
    if not match:
        return {}
    src = match.group(1)
    if "?" not in src:
        return {}
    params: dict[str, str] = {}
    for part in src.split("?", 1)[1].split("&"):
        if "=" in part:
            k, v = part.split("=", 1)
            params[k] = v
    return params


def extract_default_page_hints(html: str) -> dict[str, Any]:
    """Extract non-PII JS metadata and structural hints from EAMS HTML."""
    text = html or ""
    hints: dict[str, Any] = {
        "has_elected_ids": False,
        "elected_ids": [],
        "has_lesson_jsons": "lessonJSONs" in text,
        "has_course_units": False,
        "course_units_snippet": "",
        "action_endpoints": [],
        "js_var_names": [],
        "table_headers": [],
    }

    # electedIds = { 'l12345': true, ... } or bare { '12345': true } or [...]
    m_obj = re.search(r"(?:var\s+)?electedIds\s*=\s*(\{[\s\S]*?\})\s*;", text)
    if m_obj:
        hints["has_elected_ids"] = True
        body = m_obj.group(1)
        ids = re.findall(r"""['"]?l(\d+)['"]?\s*:\s*true""", body, re.IGNORECASE)
        ids += re.findall(r"""(?:^|[{,\s])['"]?(\d{3,})['"]?\s*:\s*true""", body)
        hints["elected_ids"] = sorted(set(ids))
    else:
        m_arr = re.search(r"(?:var\s+)?electedIds\s*=\s*(\[[\s\S]*?\])\s*;", text)
        if m_arr:
            hints["has_elected_ids"] = True
            ids = re.findall(r"""['"]?l?(\d{3,})['"]?""", m_arr.group(1))
            hints["elected_ids"] = sorted(set(ids))

    # Count embedded takedLessonsStr if backend parser is importable
    try:
        from backend.schedule import extract_taked_lessons_from_html

        hints["taked_lessons_count"] = len(extract_taked_lessons_from_html(text))
    except Exception:
        hints["taked_lessons_count"] = 0

    # Look for unit / time table JS definitions (e.g. courseUnits / unitTime / timeTable)
    m_units = re.search(
        r"((?:var\s+)?(?:courseUnits|unitTimes|timeTable|periodTimes)\s*=\s*[\[{][\s\S]{0,1200}?[\]}]\s*;)",
        text,
    )
    if m_units:
        hints["has_course_units"] = True
        hints["course_units_snippet"] = m_units.group(1)[:1200]

    # Collect clock time strings (HH:MM) appearing in script blocks (non-PII)
    time_pairs = sorted(set(re.findall(r"\b(?:0[7-9]|1\d|2[0-3]):[0-5]\d\b", text)))
    hints["clock_times_found"] = time_pairs[:40]

    # Collect EAMS action paths referenced in page
    endpoints = sorted(set(re.findall(r"/eams/[A-Za-z0-9_!]+(?:\.action)?", text)))
    hints["action_endpoints"] = endpoints[:40]

    # Collect JS variable declarations mentioning lesson/course/elect/unit/week/table
    vars_found = sorted(
        set(
            re.findall(
                r"\bvar\s+([A-Za-z_][A-Za-z0-9_]*(?:lesson|course|elect|unit|week|time|arrange|table)[A-Za-z0-9_]*)\b",
                text,
                re.IGNORECASE,
            )
        )
    )
    hints["js_var_names"] = vars_found[:40]

    # Extract <th> headers cleanly
    th_matches = re.findall(r"<th[^>]*>([\s\S]*?)</th>", text, re.IGNORECASE)
    cleaned_headers: list[str] = []
    for raw_th in th_matches:
        stripped = re.sub(r"<[^>]+>", " ", raw_th)
        stripped = re.sub(r"\s+", " ", stripped).strip()
        if stripped and len(stripped) <= 30 and stripped not in cleaned_headers:
            cleaned_headers.append(stripped)
    hints["table_headers"] = cleaned_headers[:30]

    return hints

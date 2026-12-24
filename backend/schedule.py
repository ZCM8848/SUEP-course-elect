"""Schedule normalization helpers for SUEP EAMS course data.

Pure Python standard-library module so it can be imported by both the FastAPI
backend and the standalone read-only collector scripts under
``tools/eams_collector/``.
"""

from __future__ import annotations

import json
import re
from typing import Any

WEEKDAY_NAMES: dict[int, str] = {
    1: "周一",
    2: "周二",
    3: "周三",
    4: "周四",
    5: "周五",
    6: "周六",
    7: "周日",
}


def parse_week_state(week_state: Any) -> list[int]:
    """Parse an EAMS binary ``weekState`` bitmask string into sorted weeks.

    EAMS normally emits a 53-character string where index 0 is ``'0'`` and
    ``week_state[w] == '1'`` means week ``w`` (1-indexed). For rare shorter
    strings (length <= 30) that start with ``'1'`` at index 0, treat the string
    as 0-indexed and shift by +1.
    """
    if not isinstance(week_state, str):
        return []
    s = week_state.strip()
    if not s:
        return []
    if len(s) <= 30 and s[0] == "1":
        return [idx + 1 for idx, ch in enumerate(s) if ch == "1"]
    return [idx for idx, ch in enumerate(s) if idx > 0 and ch == "1"]


def format_weeks(weeks: list[int]) -> str:
    """Format a list of week numbers into compact Chinese notation."""
    unique = sorted({int(w) for w in weeks if isinstance(w, int) and w > 0})
    if not unique:
        return ""
    if len(unique) == 1:
        return f"第{unique[0]}周"

    # Uniform odd / even span (e.g. 1-15周(单), 2-16周(双))
    if len(unique) >= 2 and all(
        unique[i + 1] - unique[i] == 2 for i in range(len(unique) - 1)
    ):
        parity = "单" if unique[0] % 2 == 1 else "双"
        return f"{unique[0]}-{unique[-1]}周({parity})"

    # Collapse contiguous runs (e.g. 1-8,10-16周)
    parts: list[str] = []
    start = prev = unique[0]
    for w in unique[1:]:
        if w == prev + 1:
            prev = w
            continue
        parts.append(f"{start}-{prev}" if start != prev else str(start))
        start = prev = w
    parts.append(f"{start}-{prev}" if start != prev else str(start))
    return ",".join(parts) + "周"


def _to_int(value: Any) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, str):
        s = value.strip()
        if s.lstrip("-").isdigit():
            try:
                return int(s)
            except ValueError:
                return None
    return None


def _extract_room(raw: Any) -> str:
    if raw is None:
        return ""
    if isinstance(raw, str):
        return raw.strip()
    if isinstance(raw, dict):
        for key in ("name", "roomName", "classroom", "code"):
            val = raw.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
        return ""
    if isinstance(raw, list):
        names = [_extract_room(item) for item in raw]
        return "、".join(n for n in names if n)
    return str(raw).strip()


def _extract_weeks(item: dict[str, Any]) -> list[int]:
    raw_weeks = item.get("weeks")
    if isinstance(raw_weeks, list) and raw_weeks:
        parsed = [_to_int(w) for w in raw_weeks]
        weeks = sorted({w for w in parsed if w is not None and w > 0})
        if weeks:
            return weeks

    week_indexes = item.get("weekIndexes")
    if isinstance(week_indexes, list) and week_indexes:
        parsed = [_to_int(w) for w in week_indexes]
        weeks = sorted({w for w in parsed if w is not None and w > 0})
        if weeks:
            return weeks

    week_state = item.get("weekState")
    if isinstance(week_state, str) and week_state.strip():
        return parse_week_state(week_state)

    return []


def parse_arrange_info(items: Any) -> list[dict[str, Any]]:
    """Parse EAMS ``arrangeInfo`` or normalized ``schedules`` list."""
    if not isinstance(items, list):
        return []

    seen: set[tuple[int, int, int, str, str]] = set()
    slots: list[dict[str, Any]] = []

    for item in items:
        if not isinstance(item, dict):
            continue

        weekday = _to_int(
            item.get("weekday")
            if item.get("weekday") is not None
            else (
                item.get("weekDay")
                if item.get("weekDay") is not None
                else item.get("dayOfWeek")
            )
        )
        if weekday is None or weekday < 1 or weekday > 7:
            continue

        start_unit = _to_int(
            item.get("start_unit")
            if item.get("start_unit") is not None
            else item.get("startUnit")
        )
        end_unit = _to_int(
            item.get("end_unit")
            if item.get("end_unit") is not None
            else item.get("endUnit")
        )
        if start_unit is None and end_unit is None:
            continue
        if start_unit is None:
            start_unit = end_unit
        if end_unit is None:
            end_unit = start_unit
        if start_unit is None or end_unit is None or start_unit <= 0 or end_unit <= 0:
            continue
        if end_unit < start_unit:
            start_unit, end_unit = end_unit, start_unit

        weeks = _extract_weeks(item)
        raw_week_text = item.get("week_text")
        if isinstance(raw_week_text, str) and raw_week_text.strip():
            week_text = raw_week_text.strip()
        elif weeks:
            week_text = format_weeks(weeks)
        else:
            digest = item.get("weekStateDigest")
            if isinstance(digest, str) and digest.strip():
                d_str = digest.strip()
                week_text = d_str if d_str.endswith("周") else f"{d_str}周"
            else:
                fallback = item.get("weekInfo") or item.get("weeksStr") or ""
                week_text = fallback.strip() if isinstance(fallback, str) else ""

        room = ""
        for key in ("room", "rooms", "roomName", "classroom"):
            val = _extract_room(item.get(key))
            if val:
                room = val
                break

        dedup_key = (weekday, start_unit, end_unit, week_text, room)
        if dedup_key in seen:
            continue
        seen.add(dedup_key)

        slots.append(
            {
                "weekday": weekday,
                "start_unit": start_unit,
                "end_unit": end_unit,
                "weeks": weeks,
                "week_text": week_text,
                "room": room,
            }
        )

    slots.sort(
        key=lambda s: (
            s["weekday"],
            s["start_unit"],
            s["end_unit"],
            s["week_text"],
        )
    )
    return slots


def format_schedule_summary(schedules: list[dict[str, Any]]) -> str:
    """Format normalized schedule slots into a concise summary string."""
    parts: list[str] = []
    for slot in schedules or []:
        day = WEEKDAY_NAMES.get(slot.get("weekday"), f"周{slot.get('weekday')}")
        start = slot.get("start_unit")
        end = slot.get("end_unit")
        unit_str = f"第{start}节" if start == end else f"{start}-{end}节"
        week_text = slot.get("week_text") or ""
        if week_text:
            parts.append(f"{day} {unit_str}({week_text})")
        else:
            parts.append(f"{day} {unit_str}")
    return " · ".join(parts)


def normalize_course_schedules(course: dict[str, Any]) -> dict[str, Any]:
    """Attach normalized ``schedules`` and ``schedule_text`` to a course dict."""
    if not isinstance(course, dict):
        return course
    raw_schedules = course.get("schedules")
    if isinstance(raw_schedules, list) and len(raw_schedules) > 0:
        source = raw_schedules
    else:
        source = course.get("arrangeInfo") or course.get("arrangeInfos") or []
    normalized = parse_arrange_info(source)
    course["schedules"] = normalized
    course["schedule_text"] = format_schedule_summary(normalized)
    return course


def _js_literal_to_json(snippet: str) -> str:
    """Best-effort converter from JS object/array literals to strict JSON."""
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

        if ch == "/" and i + 1 < n:
            nxt = snippet[i + 1]
            if nxt == "/":
                i += 2
                while i < n and snippet[i] not in ("\n", "\r"):
                    i += 1
                continue
            if nxt == "*":
                i += 2
                while i + 1 < n and not (
                    snippet[i] == "*" and snippet[i + 1] == "/"
                ):
                    i += 1
                i += 2
                continue

        if ch in ('"', "'"):
            in_str = ch
            out.append('"')
            i += 1
            continue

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
    return re.sub(r",\s*([}\]])", r"\1", text)


def parse_js_literal(snippet: str) -> Any:
    """Parse a JS array/object literal safely without executing code."""
    if not isinstance(snippet, str) or not snippet.strip():
        raise ValueError("Empty JS literal")
    try:
        import _jsonnet  # type: ignore

        return json.loads(_jsonnet.evaluate_snippet("eams", snippet))
    except Exception:
        pass
    try:
        return json.loads(snippet)
    except json.JSONDecodeError:
        return json.loads(_js_literal_to_json(snippet))


def _scan_balanced(text: str, start: int, open_ch: str, close_ch: str) -> str | None:
    """Extract a balanced bracket/brace substring starting at ``start``."""
    n = len(text)
    if start >= n or text[start] != open_ch:
        return None
    depth = 0
    in_str: str | None = None
    i = start
    while i < n:
        ch = text[i]
        if in_str is not None:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == in_str:
                in_str = None
            i += 1
            continue
        if ch in ('"', "'"):
            in_str = ch
            i += 1
            continue
        if ch == open_ch:
            depth += 1
        elif ch == close_ch:
            depth -= 1
            if depth == 0:
                return text[start : i + 1]
        i += 1
    return None


def _decode_js_string(text: str, start: int) -> str | None:
    """Decode a single- or double-quoted JS string literal starting at ``start``."""
    n = len(text)
    if start >= n or text[start] not in ('"', "'"):
        return None
    quote = text[start]
    out: list[str] = []
    i = start + 1
    while i < n:
        ch = text[i]
        if ch == "\\" and i + 1 < n:
            nxt = text[i + 1]
            if nxt == "n":
                out.append("\n")
            elif nxt == "r":
                out.append("\r")
            elif nxt == "t":
                out.append("\t")
            else:
                out.append(nxt)
            i += 2
            continue
        if ch == quote:
            return "".join(out)
        out.append(ch)
        i += 1
    return None


def extract_taked_lessons_from_html(html: str) -> list[dict[str, Any]]:
    """Extract and normalize ``takedLessonsStr`` from EAMS defaultPage HTML.

    Handles direct JS array literals, quoted JS strings wrapping arrays, and
    empty/null values defensively. Never raises on unexpected HTML.
    """
    if not isinstance(html, str) or not html:
        return []
    match = re.search(r"(?:var\s+)?takedLessonsStr\s*=\s*", html)
    if not match:
        return []
    idx = match.end()
    n = len(html)
    while idx < n and html[idx].isspace():
        idx += 1
    if idx >= n:
        return []

    raw_array_text: str | None = None
    ch = html[idx]
    if ch == "[":
        raw_array_text = _scan_balanced(html, idx, "[", "]")
    elif ch in ('"', "'"):
        decoded = _decode_js_string(html, idx)
        if decoded:
            s_idx = decoded.find("[")
            if s_idx >= 0:
                raw_array_text = _scan_balanced(decoded, s_idx, "[", "]")
    else:
        return []

    if not raw_array_text or raw_array_text.strip() == "[]":
        return []

    try:
        parsed = parse_js_literal(raw_array_text)
    except Exception:
        return []

    if not isinstance(parsed, list):
        return []

    lessons: list[dict[str, Any]] = []
    for item in parsed:
        if not isinstance(item, dict):
            continue
        lesson = dict(item)
        lesson["elected"] = True
        normalize_course_schedules(lesson)
        lessons.append(lesson)
    return lessons


def parse_default_page_elected(html: str) -> tuple[set[str], list[dict[str, Any]]]:
    """Extract already-elected lesson IDs and taken lessons from defaultPage HTML.

    EAMS stores ``electedIds`` keyed by ``"l" + lessonId`` (e.g.
    ``electedIds = {'l748012': true}``) and embeds already-taken courses in
    ``takedLessonsStr``.
    """
    elected_ids: set[str] = set()
    if not isinstance(html, str) or not html:
        return elected_ids, []

    try:
        m_obj = re.search(r"(?:var\s+)?electedIds\s*=\s*", html)
        if m_obj:
            idx = m_obj.end()
            while idx < len(html) and html[idx].isspace():
                idx += 1
            if idx < len(html) and html[idx] == "{":
                body = _scan_balanced(html, idx, "{", "}") or ""
                for lid in re.findall(
                    r"""['"]?l(\d+)['"]?\s*:\s*true""", body, re.IGNORECASE
                ):
                    elected_ids.add(lid)
                for lid in re.findall(
                    r"""(?:^|[{,\s])['"]?(\d{3,})['"]?\s*:\s*true""", body
                ):
                    elected_ids.add(lid)
            elif idx < len(html) and html[idx] == "[":
                body = _scan_balanced(html, idx, "[", "]") or ""
                for lid in re.findall(r"""['"]?l?(\d{3,})['"]?""", body):
                    elected_ids.add(lid)
    except Exception:
        pass

    try:
        taked_lessons = extract_taked_lessons_from_html(html)
    except Exception:
        taked_lessons = []

    for lesson in taked_lessons:
        cid = lesson.get("id")
        if cid is not None and str(cid).strip():
            elected_ids.add(str(cid).strip())

    return elected_ids, taked_lessons

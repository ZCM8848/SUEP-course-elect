"""Sanitizer, schema analyzer, and PII auditor for collected EAMS outputs.

Reads ``tools/eams_collector/output_raw/`` and writes ONLY sanitized handoff
artifacts to ``tools/eams_collector/handoff_bundle/``. Exits non-zero if
``pii_audit.json`` fails.
"""

from __future__ import annotations

import argparse
import copy
import json
import os
import re
import sys
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
import _common  # noqa: E402
from backend.schedule import normalize_course_schedules  # noqa: E402


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Analyze EAMS schemas, sample diverse courses, scrub PII, and audit bundle."
    )
    parser.add_argument(
        "--input-dir",
        default=str(_common.DEFAULT_RAW_DIR),
        help="Input directory produced by 02_collect_eams.py or 02b_import_browser_files.py.",
    )
    parser.add_argument(
        "--output-dir",
        default=str(_common.DEFAULT_BUNDLE_DIR),
        help="Output bundle directory (default: tools/eams_collector/handoff_bundle).",
    )
    parser.add_argument(
        "--max-samples",
        type=int,
        default=25,
        help="Max stratified course samples per election (default: 25).",
    )
    parser.add_argument(
        "--redact-student-id",
        default=os.environ.get("REDACT_STUDENT_ID", ""),
        help="Optional student ID string to force-redact and audit.",
    )
    parser.add_argument(
        "--redact-name",
        default=os.environ.get("REDACT_NAME", ""),
        help="Optional real name string to force-redact and audit.",
    )
    return parser.parse_args()


def _type_name(val: Any) -> str:
    if val is None:
        return "null"
    if isinstance(val, bool):
        return "bool"
    if isinstance(val, int):
        return "int"
    if isinstance(val, float):
        return "float"
    if isinstance(val, str):
        return "str"
    if isinstance(val, list):
        return "list"
    if isinstance(val, dict):
        return "dict"
    return type(val).__name__


def _classify_course_tags(
    course: dict[str, Any],
    status_map: dict[str, Any],
    elected_set: set[str],
) -> set[str]:
    tags: set[str] = set()
    cid = str(course.get("id", ""))
    if cid in elected_set:
        tags.add("elected")
    else:
        tags.add("not_elected")

    st = status_map.get(cid)
    if isinstance(st, dict) and "sc" in st and "lc" in st:
        if st["sc"] >= st["lc"]:
            tags.add("full")
        else:
            tags.add("available")

    arrange = course.get("arrangeInfo") or course.get("arrangeInfos") or []
    if not isinstance(arrange, list) or len(arrange) == 0:
        tags.add("empty_arrange")
        return tags

    if len(arrange) >= 2:
        tags.add("multi_slot")

    for slot in arrange:
        if not isinstance(slot, dict):
            continue
        wd = slot.get("weekDay") or slot.get("weekday") or slot.get("dayOfWeek")
        if isinstance(wd, int) and wd >= 6:
            tags.add("weekend")
        eu = slot.get("endUnit") or slot.get("end_unit")
        if isinstance(eu, int) and eu > 10:
            tags.add("evening")
        ws = slot.get("weekState")
        if isinstance(ws, str) and ws:
            active_weeks = [i for i, ch in enumerate(ws) if i > 0 and ch == "1"]
            if active_weeks:
                if len(active_weeks) >= 2 and all(w % 2 == 1 for w in active_weeks):
                    tags.add("odd_weeks")
                elif len(active_weeks) >= 2 and all(w % 2 == 0 for w in active_weeks):
                    tags.add("even_weeks")
                if max(active_weeks) <= 9 or min(active_weeks) >= 9:
                    tags.add("half_semester")
    return tags


def stratified_sample(
    courses: list[dict[str, Any]],
    status_map: dict[str, Any],
    elected_set: set[str],
    max_samples: int,
) -> list[dict[str, Any]]:
    if len(courses) <= max_samples:
        return list(courses)

    priority_tags = [
        "odd_weeks",
        "even_weeks",
        "half_semester",
        "weekend",
        "evening",
        "multi_slot",
        "empty_arrange",
        "full",
        "available",
        "elected",
        "not_elected",
    ]
    selected_indices: list[int] = []
    used: set[int] = set()
    tagged = [
        _classify_course_tags(c, status_map, elected_set) for c in courses
    ]

    # Pick up to 2 examples for each interesting tag
    for tag in priority_tags:
        picked_for_tag = 0
        for idx, tags in enumerate(tagged):
            if idx in used:
                continue
            if tag in tags:
                selected_indices.append(idx)
                used.add(idx)
                picked_for_tag += 1
                if picked_for_tag >= 2 or len(selected_indices) >= max_samples:
                    break
        if len(selected_indices) >= max_samples:
            break

    # Fill remainder evenly
    if len(selected_indices) < max_samples:
        for idx in range(len(courses)):
            if idx not in used:
                selected_indices.append(idx)
                used.add(idx)
                if len(selected_indices) >= max_samples:
                    break

    return [courses[i] for i in selected_indices]


def analyze_election(
    eid: str,
    ename: str,
    ed: Path,
    max_samples: int,
    extra_secrets: list[str],
) -> dict[str, Any]:
    result: dict[str, Any] = {
        "election_id": eid,
        "election_name": ename,
        "course_count": 0,
        "course_fields": {},
        "arrange_fields": {},
        "weekdays": [],
        "start_units": [],
        "end_units": [],
        "week_state_lengths": {},
        "week_state_idx0": {},
        "rooms_shapes": {},
        "teachers_shapes": {},
        "empty_arrange_count": 0,
        "schedule_dry_run": {
            "total": 0,
            "with_slots": 0,
            "without_slots": 0,
            "error_count": 0,
        },
        "status_count": 0,
        "status_keys": {},
        "hints": {},
        "samples": [],
        "sample_status": {},
        "elected_summary": {"has_elected_ids": False, "count": 0, "sample_matches": []},
    }

    default_html_path = ed / "default_page.html"
    elected_set: set[str] = set()
    if default_html_path.exists():
        default_html = default_html_path.read_text(encoding="utf-8", errors="replace")
        hints = _common.extract_default_page_hints(default_html)
        raw_elected_ids = hints.pop("elected_ids", [])
        elected_set = {str(x) for x in raw_elected_ids}
        result["hints"] = _common.scrub_value(hints, extra_secrets)
        result["elected_summary"] = {
            "has_elected_ids": hints.get("has_elected_ids", False),
            "count": len(elected_set),
            "sample_matches": [],
        }

    status_map: dict[str, Any] = {}
    status_path = ed / "status_parsed.json"
    if status_path.exists():
        loaded_status = json.loads(status_path.read_text(encoding="utf-8"))
        if isinstance(loaded_status, dict):
            status_map = loaded_status
            result["status_count"] = len(status_map)
            sk: Counter[str] = Counter()
            for v in status_map.values():
                if isinstance(v, dict):
                    for k, fv in v.items():
                        sk[f"{k}:{_type_name(fv)}"] += 1
            result["status_keys"] = dict(sk.most_common())
            sample_keys = list(status_map.keys())[:15]
            result["sample_status"] = _common.scrub_value(
                {k: status_map[k] for k in sample_keys}, extra_secrets
            )

    data_path = ed / "data_parsed.json"
    if not data_path.exists():
        return result

    courses = json.loads(data_path.read_text(encoding="utf-8"))
    if not isinstance(courses, list):
        return result

    result["course_count"] = len(courses)
    cf: Counter[str] = Counter()
    af: Counter[str] = Counter()
    wd_set: set[int] = set()
    su_set: set[int] = set()
    eu_set: set[int] = set()
    ws_len: Counter[int] = Counter()
    ws_idx0: Counter[str] = Counter()
    room_shapes: Counter[str] = Counter()
    teacher_shapes: Counter[str] = Counter()
    dry = result["schedule_dry_run"]

    for c in courses:
        if not isinstance(c, dict):
            continue
        for k, v in c.items():
            cf[f"{k}:{_type_name(v)}"] += 1
        if "teachers" in c:
            teacher_shapes[_type_name(c["teachers"])] += 1

        arrange = c.get("arrangeInfo") or c.get("arrangeInfos")
        if not isinstance(arrange, list) or len(arrange) == 0:
            result["empty_arrange_count"] += 1
        else:
            for slot in arrange:
                if not isinstance(slot, dict):
                    continue
                for k, v in slot.items():
                    af[f"{k}:{_type_name(v)}"] += 1
                wd = slot.get("weekDay") or slot.get("weekday") or slot.get("dayOfWeek")
                if isinstance(wd, int):
                    wd_set.add(wd)
                su = slot.get("startUnit") or slot.get("start_unit")
                if isinstance(su, int):
                    su_set.add(su)
                eu = slot.get("endUnit") or slot.get("end_unit")
                if isinstance(eu, int):
                    eu_set.add(eu)
                ws = slot.get("weekState")
                if isinstance(ws, str):
                    ws_len[len(ws)] += 1
                    ws_idx0[ws[0] if ws else "<empty>"] += 1
                for rk in ("rooms", "room", "roomName", "classroom"):
                    if rk in slot:
                        room_shapes[f"{rk}:{_type_name(slot[rk])}"] += 1

        dry["total"] += 1
        try:
            normalized = normalize_course_schedules(copy.deepcopy(c))
            if normalized.get("schedules"):
                dry["with_slots"] += 1
            else:
                dry["without_slots"] += 1
        except Exception:
            dry["error_count"] += 1

    result["course_fields"] = dict(cf.most_common())
    result["arrange_fields"] = dict(af.most_common())
    result["weekdays"] = sorted(wd_set)
    result["start_units"] = sorted(su_set)
    result["end_units"] = sorted(eu_set)
    result["week_state_lengths"] = dict(ws_len.most_common())
    result["week_state_idx0"] = dict(ws_idx0.most_common())
    result["rooms_shapes"] = dict(room_shapes.most_common())
    result["teachers_shapes"] = dict(teacher_shapes.most_common())

    # Stratified sample
    sampled = stratified_sample(courses, status_map, elected_set, max_samples)
    cleaned_samples: list[dict[str, Any]] = []
    for c in sampled:
        c_copy = _common.scrub_value(c, extra_secrets)
        tags = sorted(_classify_course_tags(c, status_map, elected_set))
        c_copy["_sample_tags"] = tags
        try:
            norm = normalize_course_schedules(copy.deepcopy(c))
            c_copy["_dry_run_schedules"] = norm.get("schedules", [])
            c_copy["_dry_run_schedule_text"] = norm.get("schedule_text", "")
        except Exception as e:
            c_copy["_dry_run_error"] = str(e)
        cleaned_samples.append(c_copy)
    result["samples"] = cleaned_samples

    # Sample elected matches (sanitized metadata only)
    if elected_set:
        matches = []
        for c in courses:
            cid = str(c.get("id", ""))
            if cid in elected_set:
                matches.append(
                    _common.scrub_value(
                        {
                            "id": cid,
                            "no": c.get("no", ""),
                            "name": c.get("name", ""),
                            "has_arrange": bool(c.get("arrangeInfo") or c.get("arrangeInfos")),
                        },
                        extra_secrets,
                    )
                )
                if len(matches) >= 10:
                    break
        result["elected_summary"]["sample_matches"] = matches

    return result


def build_schema_report_md(
    analyses: list[dict[str, Any]],
    course_table_probe: dict[str, Any],
) -> str:
    lines: list[str] = [
        "# SUEP EAMS Schema Calibration Report",
        "",
        f"- Generated at: `{datetime.now(timezone.utc).isoformat()}`",
        f"- Elections analyzed: `{len(analyses)}`",
        f"- `courseTableForStd.action` probe ok: `{course_table_probe.get('ok', False)}`",
        "",
    ]

    for a in analyses:
        lines.extend(
            [
                f"## {a['election_name']} (`{a['election_id']}`)",
                "",
                f"- Total courses: **{a['course_count']}** (empty `arrangeInfo`: {a['empty_arrange_count']})",
                f"- Status entries (`queryStdCount`): **{a['status_count']}**",
                f"- `electedIds` found in `defaultPage`: `{a['elected_summary']['has_elected_ids']}` (count: {a['elected_summary']['count']})",
                "",
                "### `backend/schedule.py` Dry-Run Compatibility",
                f"- Total: `{a['schedule_dry_run']['total']}` | With parsed slots: `{a['schedule_dry_run']['with_slots']}` | Without slots: `{a['schedule_dry_run']['without_slots']}` | Errors: `{a['schedule_dry_run']['error_count']}`",
                "",
                "### Time Field Distributions",
                f"- `weekDay` values: `{a['weekdays']}`",
                f"- `startUnit` values: `{a['start_units']}`",
                f"- `endUnit` values: `{a['end_units']}`",
                f"- `weekState` string lengths: `{a['week_state_lengths']}`",
                f"- `weekState[0]` distribution: `{a['week_state_idx0']}`",
                f"- `rooms` field shapes: `{a['rooms_shapes']}`",
                f"- `teachers` field shapes: `{a['teachers_shapes']}`",
                "",
                "### Course Object Fields (`name:type` -> count)",
                "```json",
                json.dumps(a["course_fields"], ensure_ascii=False, indent=2),
                "```",
                "",
                "### `arrangeInfo[]` Subfields (`name:type` -> count)",
                "```json",
                json.dumps(a["arrange_fields"], ensure_ascii=False, indent=2),
                "```",
                "",
                "### `queryStdCount` Fields",
                "```json",
                json.dumps(a["status_keys"], ensure_ascii=False, indent=2),
                "```",
                "",
                "### `defaultPage.action` JS Hints",
                "```json",
                json.dumps(a["hints"], ensure_ascii=False, indent=2),
                "```",
                "",
            ]
        )

    if course_table_probe:
        lines.extend(
            [
                "## `courseTableForStd.action` Probe",
                "```json",
                json.dumps(course_table_probe, ensure_ascii=False, indent=2),
                "```",
                "",
            ]
        )
    return "\n".join(lines)


def run_pii_audit(bundle_dir: Path, extra_secrets: list[str]) -> dict[str, Any]:
    findings: list[dict[str, str]] = []
    scanned_files: list[str] = []

    for path in sorted(bundle_dir.iterdir()):
        if not path.is_file() or path.name == "pii_audit.json":
            continue
        scanned_files.append(path.name)
        text = path.read_text(encoding="utf-8", errors="replace")

        for secret in extra_secrets:
            s = (secret or "").strip()
            if s and s in text:
                findings.append({"file": path.name, "rule": "explicit_secret_match"})

        if _common.COOKIE_VALUE_RE.search(text):
            findings.append({"file": path.name, "rule": "cookie_token_pattern"})
        if _common.ID_CARD_RE.search(text):
            findings.append({"file": path.name, "rule": "id_card_pattern"})
        if _common.PHONE_RE.search(text):
            findings.append({"file": path.name, "rule": "phone_number_pattern"})
        if _common.EMAIL_RE.search(text):
            findings.append({"file": path.name, "rule": "email_pattern"})

    return {
        "audited_at": datetime.now(timezone.utc).isoformat(),
        "scanned_files": scanned_files,
        "findings": findings,
        "passed": len(findings) == 0,
    }


def main() -> int:
    args = parse_args()
    in_dir = Path(args.input_dir)
    out_dir = _common.ensure_dir(Path(args.output_dir))

    if not in_dir.exists():
        raise SystemExit(f"输入目录不存在: {in_dir}")

    extra_secrets = [
        s.strip() for s in (args.redact_student_id, args.redact_name) if s and s.strip()
    ]

    meta_path = in_dir / "meta.json"
    meta = (
        json.loads(meta_path.read_text(encoding="utf-8"))
        if meta_path.exists()
        else {}
    )
    elections_dir = in_dir / "elections"
    analyses: list[dict[str, Any]] = []

    meta_map = {
        str(item.get("id")): item.get("name", f"election_{item.get('id')}")
        for item in meta.get("elections", [])
        if item.get("id") is not None
    }

    if elections_dir.exists():
        for ed in sorted(elections_dir.iterdir()):
            if not ed.is_dir():
                continue
            eid = ed.name
            ename = meta_map.get(eid, f"election_{eid}")
            analyses.append(
                analyze_election(eid, ename, ed, max(1, args.max_samples), extra_secrets)
            )

    ct_probe_path = in_dir / "course_table_probe.json"
    course_table_probe = (
        _common.scrub_value(
            json.loads(ct_probe_path.read_text(encoding="utf-8")), extra_secrets
        )
        if ct_probe_path.exists()
        else {}
    )

    sample_courses = {
        a["election_id"]: {
            "election_name": a["election_name"],
            "total_courses": a["course_count"],
            "samples": a["samples"],
        }
        for a in analyses
    }
    sample_status = {
        a["election_id"]: {
            "election_name": a["election_name"],
            "total_status": a["status_count"],
            "samples": a["sample_status"],
        }
        for a in analyses
    }
    default_page_hints = {
        "elections": {a["election_id"]: a["hints"] for a in analyses},
        "course_table_probe": course_table_probe,
    }
    sample_elected = {
        a["election_id"]: a["elected_summary"] for a in analyses
    }

    _common.write_text(
        out_dir / "schema_report.md",
        build_schema_report_md(analyses, course_table_probe),
    )
    _common.write_json(out_dir / "sample_courses.json", sample_courses)
    _common.write_json(out_dir / "sample_status.json", sample_status)
    _common.write_json(out_dir / "default_page_hints.json", default_page_hints)
    _common.write_json(out_dir / "sample_elected.json", sample_elected)

    audit = run_pii_audit(out_dir, extra_secrets)
    _common.write_json(out_dir / "pii_audit.json", audit)

    print(f"脱敏交接包已生成: {out_dir}")
    print(f"PII 审计结果: {'PASS' if audit['passed'] else 'FAIL'}")
    if not audit["passed"]:
        print(f"发现敏感项: {audit['findings']}")
        return 1
    print("请仅将 handoff_bundle/ 目录回传开发机，切勿回传 output_raw/！")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

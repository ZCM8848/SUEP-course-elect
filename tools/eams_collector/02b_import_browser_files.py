"""Offline fallback importer converting browser HAR or saved EAMS responses.

Use this when IDS CAPTCHA or EasyConnect interferes with direct Python HTTP.
All request headers, cookies, and authentication tokens are stripped immediately.
"""

from __future__ import annotations

import argparse
import base64
import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, str(Path(__file__).resolve().parent))
import _common  # noqa: E402


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Import browser-captured HAR or saved EAMS files into output_raw layout."
    )
    parser.add_argument("--har", default="", help="Path to browser-exported .har file.")
    parser.add_argument("--election-id", default="manual", help="Election profile ID for manual file mode.")
    parser.add_argument("--election-name", default="", help="Optional election name for manual file mode.")
    parser.add_argument("--inner-index-file", default="", help="Saved innerIndex.action HTML file.")
    parser.add_argument("--default-page", default="", help="Saved defaultPage.action HTML file.")
    parser.add_argument("--data-file", default="", help="Saved data.action JS/JSON response file.")
    parser.add_argument("--status-file", default="", help="Saved queryStdCount.action JS/JSON response file.")
    parser.add_argument("--course-table-file", default="", help="Saved courseTableForStd.action HTML file.")
    parser.add_argument(
        "--output-dir",
        default=str(_common.DEFAULT_RAW_DIR),
        help="Output directory (default: tools/eams_collector/output_raw).",
    )
    return parser.parse_args()


def decode_har_content(content: dict) -> str:
    text = content.get("text") or ""
    if content.get("encoding") == "base64":
        try:
            return base64.b64decode(text).decode("utf-8", errors="replace")
        except Exception:
            return ""
    return str(text)


def import_har(har_path: Path, out_dir: Path) -> dict:
    har = json.loads(har_path.read_text(encoding="utf-8", errors="replace"))
    entries = har.get("log", {}).get("entries", [])
    elections: dict[str, str] = {}
    election_stats: dict[str, dict] = {}
    last_profile_id: str | None = None
    found_course_table = False

    def get_rec(eid: str) -> dict:
        if eid not in election_stats:
            election_stats[eid] = {
                "id": eid,
                "name": f"election_{eid}",
                "default_page_ok": False,
                "data_ok": False,
                "course_count": 0,
                "status_ok": False,
                "status_count": 0,
                "errors": [],
            }
        return election_stats[eid]

    for entry in entries:
        req = entry.get("request") or {}
        resp = entry.get("response") or {}
        url = req.get("url") or ""
        content = resp.get("content") or {}
        body = decode_har_content(content)
        if not body:
            continue

        parsed_url = urlparse(url)
        qs = parse_qs(parsed_url.query)
        path = parsed_url.path or ""

        if "stdElectCourse!innerIndex.action" in path:
            _common.write_text(out_dir / "inner_index.html", body)
            try:
                from lxml import etree

                doc = etree.HTML(body)
                if doc is not None:
                    names = doc.xpath('//body/div[@class="ajax_container"]/div/h2/text()')
                    urls = doc.xpath('//body/div[@class="ajax_container"]/div/div/a/@href')
                    ids = []
                    for href in urls:
                        hq = parse_qs(urlparse(href).query)
                        if hq.get("electionProfile.id"):
                            ids.append(hq["electionProfile.id"][0])
                    if len(names) == len(ids):
                        elections.update(dict(zip([n.strip() for n in names], ids)))
            except Exception:
                pass
            continue

        if "stdElectCourse!defaultPage.action" in path:
            eid = (qs.get("electionProfile.id") or [None])[0] or "unknown"
            last_profile_id = eid
            ed = _common.ensure_dir(out_dir / "elections" / eid)
            _common.write_text(ed / "default_page.html", body)
            qr_params = _common.extract_qr_params(body)
            _common.write_json(ed / "qr_params.json", qr_params)
            get_rec(eid)["default_page_ok"] = True
            continue

        if "stdElectCourse!data.action" in path:
            eid = (qs.get("profileId") or [None])[0] or last_profile_id or "unknown"
            ed = _common.ensure_dir(out_dir / "elections" / eid)
            _common.write_text(ed / "data_raw.js", body)
            rec = get_rec(eid)
            try:
                parsed = _common.parse_eams_js_literal(body, "[", "]")
                if isinstance(parsed, list):
                    _common.write_json(ed / "data_parsed.json", parsed)
                    rec["data_ok"] = True
                    rec["course_count"] = len(parsed)
            except Exception as e:
                rec["errors"].append(f"data parse error: {e}")
            continue

        if "stdElectCourse!queryStdCount.action" in path:
            eid = (qs.get("profileId") or [None])[0] or last_profile_id or "unknown"
            ed = _common.ensure_dir(out_dir / "elections" / eid)
            _common.write_text(ed / "status_raw.js", body)
            rec = get_rec(eid)
            try:
                parsed = _common.parse_eams_js_literal(body, "{", "}")
                if isinstance(parsed, dict):
                    _common.write_json(ed / "status_parsed.json", parsed)
                    rec["status_ok"] = True
                    rec["status_count"] = len(parsed)
            except Exception as e:
                rec["errors"].append(f"status parse error: {e}")
            continue

        if "courseTableForStd.action" in path:
            _common.write_text(out_dir / "course_table_page.html", body)
            _common.write_json(
                out_dir / "course_table_probe.json",
                {
                    "ok": True,
                    "length": len(body),
                    "hints": _common.extract_default_page_hints(body),
                },
            )
            found_course_table = True

    id_to_name = {v: k for k, v in elections.items()}
    for eid, rec in election_stats.items():
        if eid in id_to_name:
            rec["name"] = id_to_name[eid]
    if not elections:
        elections = {rec["name"]: eid for eid, rec in election_stats.items()}
    _common.write_json(out_dir / "elections.json", elections)

    return {
        "collected_at": datetime.now(timezone.utc).isoformat(),
        "source": "02b_import_browser_files.py (har)",
        "read_only": True,
        "elections": list(election_stats.values()),
        "course_table_probe_ok": found_course_table,
    }


def import_manual_files(args: argparse.Namespace, out_dir: Path) -> dict:
    eid = str(args.election_id or "manual").strip()
    ename = (args.election_name or f"election_{eid}").strip()
    ed = _common.ensure_dir(out_dir / "elections" / eid)
    rec = {
        "id": eid,
        "name": ename,
        "default_page_ok": False,
        "data_ok": False,
        "course_count": 0,
        "status_ok": False,
        "status_count": 0,
        "errors": [],
    }
    found_course_table = False

    if args.inner_index_file:
        text = Path(args.inner_index_file).read_text(encoding="utf-8", errors="replace")
        _common.write_text(out_dir / "inner_index.html", text)

    if args.default_page:
        text = Path(args.default_page).read_text(encoding="utf-8", errors="replace")
        _common.write_text(ed / "default_page.html", text)
        _common.write_json(ed / "qr_params.json", _common.extract_qr_params(text))
        rec["default_page_ok"] = True

    if args.data_file:
        text = Path(args.data_file).read_text(encoding="utf-8", errors="replace")
        _common.write_text(ed / "data_raw.js", text)
        try:
            parsed = _common.parse_eams_js_literal(text, "[", "]")
            if isinstance(parsed, list):
                _common.write_json(ed / "data_parsed.json", parsed)
                rec["data_ok"] = True
                rec["course_count"] = len(parsed)
        except Exception as e:
            rec["errors"].append(f"data parse error: {e}")

    if args.status_file:
        text = Path(args.status_file).read_text(encoding="utf-8", errors="replace")
        _common.write_text(ed / "status_raw.js", text)
        try:
            parsed = _common.parse_eams_js_literal(text, "{", "}")
            if isinstance(parsed, dict):
                _common.write_json(ed / "status_parsed.json", parsed)
                rec["status_ok"] = True
                rec["status_count"] = len(parsed)
        except Exception as e:
            rec["errors"].append(f"status parse error: {e}")

    if args.course_table_file:
        text = Path(args.course_table_file).read_text(encoding="utf-8", errors="replace")
        _common.write_text(out_dir / "course_table_page.html", text)
        _common.write_json(
            out_dir / "course_table_probe.json",
            {
                "ok": True,
                "length": len(text),
                "hints": _common.extract_default_page_hints(text),
            },
        )
        found_course_table = True

    _common.write_json(out_dir / "elections.json", {ename: eid})
    return {
        "collected_at": datetime.now(timezone.utc).isoformat(),
        "source": "02b_import_browser_files.py (manual)",
        "read_only": True,
        "elections": [rec],
        "course_table_probe_ok": found_course_table,
    }


def main() -> int:
    args = parse_args()
    out_dir = _common.ensure_dir(Path(args.output_dir))

    if args.har:
        har_path = Path(args.har)
        if not har_path.exists():
            raise FileNotFoundError(f"HAR 文件不存在: {har_path}")
        meta = import_har(har_path, out_dir)
    elif any(
        [
            args.inner_index_file,
            args.default_page,
            args.data_file,
            args.status_file,
            args.course_table_file,
        ]
    ):
        meta = import_manual_files(args, out_dir)
    else:
        raise SystemExit(
            "请提供 --har <file.har> 或至少一个手动文件参数 (--data-file / --default-page / --status-file)。"
        )

    _common.write_json(out_dir / "meta.json", meta)
    print(f"导入完成（已丢弃全部请求头与 Cookie），写入目录: {out_dir}")
    print(f"发现批次: {len(meta.get('elections', []))}")
    print("下一步请运行脱敏与结构分析脚本:")
    print(
        f'  python tools/eams_collector/03_sanitize_and_analyze.py --input-dir "{out_dir}"'
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

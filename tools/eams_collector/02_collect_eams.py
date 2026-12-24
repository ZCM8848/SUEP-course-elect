"""Strictly READ-ONLY collector for SUEP EAMS course schema calibration.

Safety guarantees:
- Only issues HTTP GET requests to EAMS (never calls batchOperator.action or
  any course selection/drop mutation endpoint).
- Never writes passwords, cookies, or session tokens to disk.
- The only optional POST request is IDS login when ``--login`` is explicitly
  supplied (against ``ids.shiep.edu.cn``).
"""

from __future__ import annotations

import argparse
import getpass
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, str(Path(__file__).resolve().parent))
import _common  # noqa: E402

HOST = "https://jw.shiep.edu.cn"
SERVICE = "http://jw.shiep.edu.cn/eams/login.action"


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Read-only GET collector for SUEP EAMS election metadata."
    )
    parser.add_argument(
        "--cookie-env",
        default="",
        help="Environment variable name holding Cookie header string (e.g. EAMS_COOKIE).",
    )
    parser.add_argument(
        "--cookie-file",
        default="",
        help="Path to a local file containing raw Cookie header string or JSON dict.",
    )
    parser.add_argument(
        "--login",
        action="store_true",
        help="Perform in-memory IDS login (reads IDS_USERNAME/IDS_PASSWORD or prompts).",
    )
    parser.add_argument(
        "--no-verify-ssl",
        action="store_true",
        help="Disable TLS certificate verification (use only if 01_check_env reported SSLError).",
    )
    parser.add_argument(
        "--election-id",
        action="append",
        default=[],
        help="Optional election profile ID(s) to collect (repeatable or comma-separated).",
    )
    parser.add_argument(
        "--output-dir",
        default=str(_common.DEFAULT_RAW_DIR),
        help="Directory for raw local outputs (default: tools/eams_collector/output_raw).",
    )
    return parser.parse_args()


def load_cookies_from_file(path_str: str) -> dict[str, str]:
    path = Path(path_str)
    text = path.read_text(encoding="utf-8").strip()
    if text.startswith("{"):
        data = json.loads(text)
        if isinstance(data, dict):
            return {str(k): str(v) for k, v in data.items()}
    return _common.parse_cookie_string(text)


def build_authenticated_client(args: argparse.Namespace):
    from backend.client import CourseElectClient
    from ids import IdsAuth

    IdsAuth.rVerify = not args.no_verify_ssl
    if args.no_verify_ssl:
        try:
            import urllib3

            urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)
        except Exception:
            pass

    if args.cookie_env:
        raw = os.environ.get(args.cookie_env, "")
        cookies = _common.parse_cookie_string(raw)
        if not cookies:
            raise RuntimeError(f"环境变量 {args.cookie_env} 为空或未包含有效 Cookie")
        auth = IdsAuth(cookies)
        if not auth.ok:
            raise RuntimeError("通过环境变量提供的 Cookie 已过期或无效")
        return CourseElectClient(auth)

    if args.cookie_file:
        cookies = load_cookies_from_file(args.cookie_file)
        if not cookies:
            raise RuntimeError(f"Cookie 文件 {args.cookie_file} 未包含有效 Cookie")
        auth = IdsAuth(cookies)
        if not auth.ok:
            raise RuntimeError("通过文件提供的 Cookie 已过期或无效")
        return CourseElectClient(auth)

    if args.login:
        username = os.environ.get("IDS_USERNAME", "").strip()
        if not username:
            username = input("请输入学号 (IDS_USERNAME): ").strip()
        password = os.environ.get("IDS_PASSWORD", "")
        if not password:
            password = getpass.getpass("请输入 IDS 密码 (输入不回显，不落盘): ")
        auth = IdsAuth()
        auth.login(username, password, SERVICE)
        if not auth.ok:
            raise RuntimeError(f"IDS 登录失败: {auth.error or '未知原因'}")
        return CourseElectClient(auth)

    client = CourseElectClient()
    if client.load_cookies() and client.is_logged_in:
        return client
    raise RuntimeError(
        "未找到有效会话。请指定 --cookie-env EAMS_COOKIE、--cookie-file 或 --login。"
    )


def eams_get(client, path: str, params: dict | None = None):
    resp = client._eams_request("GET", path, params=params)
    if resp.status_code != 200:
        raise RuntimeError(f"GET {path} returned HTTP {resp.status_code}")
    if client._is_login_page(resp.text):
        raise RuntimeError(f"GET {path} redirected to login page (session expired)")
    return resp.text


def parse_elections_from_html(html: str) -> dict[str, str]:
    from lxml import etree

    e = etree.HTML(html)
    if e is None:
        return {}
    names = e.xpath('//body/div[@class="ajax_container"]/div/h2/text()')
    urls = e.xpath('//body/div[@class="ajax_container"]/div/div/a/@href')
    ids: list[str] = []
    for href in urls:
        query = parse_qs(urlparse(href).query)
        vals = query.get("electionProfile.id")
        if vals and vals[0]:
            ids.append(vals[0])
    if len(names) == len(ids):
        return dict(zip([n.strip() for n in names], ids))
    return {f"election_{eid}": eid for eid in ids}


def main() -> int:
    args = parse_args()
    out_dir = _common.ensure_dir(Path(args.output_dir))

    print("[1/4] 校验登录态 (只读模式，不保存密码或 Cookie)...")
    client = build_authenticated_client(args)

    print("[2/4] 拉取选课批次列表 (GET stdElectCourse!innerIndex.action)...")
    inner_html = eams_get(
        client,
        "/eams/stdElectCourse!innerIndex.action",
        params={"projectId": "1"},
    )
    _common.write_text(out_dir / "inner_index.html", inner_html)
    discovered = parse_elections_from_html(inner_html)
    _common.write_json(out_dir / "elections.json", discovered)
    print(f"      发现 {len(discovered)} 个批次: {list(discovered.keys())}")

    requested_ids: list[str] = []
    for item in args.election_id:
        for part in item.split(","):
            pid = part.strip()
            if pid and pid not in requested_ids:
                requested_ids.append(pid)

    target_elections: list[tuple[str, str]]
    if requested_ids:
        id_to_name = {v: k for k, v in discovered.items()}
        target_elections = [
            (id_to_name.get(eid, f"election_{eid}"), eid) for eid in requested_ids
        ]
    else:
        target_elections = list(discovered.items())

    meta_elections: list[dict] = []
    print(f"[3/4] 开始只读采集 {len(target_elections)} 个选课批次...")
    for name, eid in target_elections:
        ed = _common.ensure_dir(out_dir / "elections" / str(eid))
        rec: dict = {
            "id": str(eid),
            "name": name,
            "default_page_ok": False,
            "data_ok": False,
            "course_count": 0,
            "status_ok": False,
            "status_count": 0,
            "errors": [],
        }

        qr_params: dict[str, str] = {}
        try:
            default_html = eams_get(
                client,
                "/eams/stdElectCourse!defaultPage.action",
                params={"electionProfile.id": eid},
            )
            _common.write_text(ed / "default_page.html", default_html)
            qr_params = _common.extract_qr_params(default_html)
            _common.write_json(ed / "qr_params.json", qr_params)
            rec["default_page_ok"] = True
        except Exception as e:
            rec["errors"].append(f"defaultPage: {e}")

        try:
            data_raw = eams_get(
                client,
                "/eams/stdElectCourse!data.action",
                params={"profileId": eid},
            )
            _common.write_text(ed / "data_raw.js", data_raw)
            try:
                parsed = _common.parse_eams_js_literal(data_raw, "[", "]")
                if isinstance(parsed, list):
                    _common.write_json(ed / "data_parsed.json", parsed)
                    rec["data_ok"] = True
                    rec["course_count"] = len(parsed)
                else:
                    rec["errors"].append("data.action parsed result is not a list")
            except Exception as pe:
                rec["errors"].append(f"data.action parse error: {pe}")
        except Exception as e:
            rec["errors"].append(f"data.action: {e}")

        if qr_params:
            try:
                status_raw = eams_get(
                    client,
                    "/eams/stdElectCourse!queryStdCount.action",
                    params=qr_params,
                )
                _common.write_text(ed / "status_raw.js", status_raw)
                try:
                    status_parsed = _common.parse_eams_js_literal(status_raw, "{", "}")
                    if isinstance(status_parsed, dict):
                        _common.write_json(ed / "status_parsed.json", status_parsed)
                        rec["status_ok"] = True
                        rec["status_count"] = len(status_parsed)
                except Exception as pe:
                    rec["errors"].append(f"queryStdCount parse error: {pe}")
            except Exception as e:
                rec["errors"].append(f"queryStdCount: {e}")
        else:
            rec["errors"].append("queryStdCount skipped (no qr_script params)")

        print(
            f"      - {name} ({eid}): courses={rec['course_count']}, "
            f"status={rec['status_count']}, errors={len(rec['errors'])}"
        )
        meta_elections.append(rec)

    print("[4/4] 可选探测已选课表页 (GET courseTableForStd.action)...")
    table_probe: dict = {"ok": False}
    try:
        table_html = eams_get(client, "/eams/courseTableForStd.action")
        _common.write_text(out_dir / "course_table_page.html", table_html)
        table_probe = {
            "ok": True,
            "length": len(table_html),
            "hints": _common.extract_default_page_hints(table_html),
        }
    except Exception as e:
        table_probe = {"ok": False, "error": str(e)}
    _common.write_json(out_dir / "course_table_probe.json", table_probe)

    meta = {
        "collected_at": datetime.now(timezone.utc).isoformat(),
        "source": "02_collect_eams.py",
        "read_only": True,
        "host": HOST,
        "elections": meta_elections,
        "course_table_probe_ok": table_probe.get("ok", False),
    }
    _common.write_json(out_dir / "meta.json", meta)

    print("\n采集完成（原始文件仅留在本地 output_raw，切勿直接回传）！")
    print("下一步请运行脱敏与结构分析脚本:")
    print(
        f'  python tools/eams_collector/03_sanitize_and_analyze.py --input-dir "{out_dir}"'
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

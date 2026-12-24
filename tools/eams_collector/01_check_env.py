"""Preflight environment checker for intranet SUEP EAMS read-only collection."""

from __future__ import annotations

import importlib.util
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import _common  # noqa: E402, F401  (ensures repo root on sys.path)

IDS_URL = "https://ids.shiep.edu.cn/authserver/login"
EAMS_HOME_URL = "https://jw.shiep.edu.cn/eams/home.action"


def has_module(name: str) -> bool:
    return importlib.util.find_spec(name) is not None


def probe_url(url: str, requests_mod) -> dict:
    for verify in (True, False):
        try:
            resp = requests_mod.head(
                url,
                allow_redirects=False,
                timeout=(8, 12),
                verify=verify,
            )
            return {
                "reachable": True,
                "status_code": resp.status_code,
                "verify_ssl_ok": verify,
                "needs_no_verify_ssl": not verify,
            }
        except requests_mod.exceptions.SSLError as e:
            if verify:
                continue
            return {
                "reachable": False,
                "error": f"SSLError: {e}",
                "verify_ssl_ok": False,
                "needs_no_verify_ssl": True,
            }
        except Exception as e:
            return {
                "reachable": False,
                "error": f"{type(e).__name__}: {e}",
                "verify_ssl_ok": None,
                "needs_no_verify_ssl": False,
            }
    return {"reachable": False, "error": "Unknown SSL probe failure"}


def check_existing_auth(verify_ssl: bool) -> dict:
    result = {
        "env_eams_cookie_present": bool(os.environ.get("EAMS_COOKIE", "").strip()),
        "saved_cookie_found": False,
        "saved_cookie_valid": False,
    }
    try:
        from backend.client import CourseElectClient
        from ids import IdsAuth

        IdsAuth.rVerify = verify_ssl
        client = CourseElectClient()
        data_txt, data_json = client._cookie_paths()
        legacy_txt, legacy_json = client._legacy_cookie_paths()
        result["saved_cookie_found"] = any(
            p.exists() for p in (data_txt, data_json, legacy_txt, legacy_json)
        )
        if result["saved_cookie_found"]:
            result["saved_cookie_valid"] = bool(client.load_cookies())
    except Exception as e:
        result["saved_cookie_check_error"] = f"{type(e).__name__}: {e}"
    return result


def main() -> int:
    deps = {
        "requests": has_module("requests"),
        "lxml": has_module("lxml"),
        "_jsonnet": has_module("_jsonnet"),
    }
    report: dict = {
        "python_version": sys.version.split()[0],
        "python_executable": sys.executable,
        "dependencies": deps,
        "network": {},
        "auth": {},
        "next_step": "",
    }

    if not deps["requests"]:
        report["next_step"] = (
            "缺少 requests，请先安装依赖: pip install requests lxml (可选 jsonnet)，"
            "或改用浏览器 F12/HAR 导出配合 02b_import_browser_files.py"
        )
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 1

    import requests

    ids_probe = probe_url(IDS_URL, requests)
    eams_probe = probe_url(EAMS_HOME_URL, requests)
    report["network"] = {
        "ids": ids_probe,
        "eams": eams_probe,
    }

    verify_ssl = not (
        ids_probe.get("needs_no_verify_ssl") or eams_probe.get("needs_no_verify_ssl")
    )
    report["auth"] = check_existing_auth(verify_ssl)

    if not eams_probe.get("reachable"):
        report["next_step"] = (
            "当前无法访问 jw.shiep.edu.cn，请确认已开启 EasyConnect 且处于学校 VPN/内网。"
        )
    elif report["auth"].get("saved_cookie_valid"):
        flag = " --no-verify-ssl" if not verify_ssl else ""
        report["next_step"] = (
            f"检测到有效已保存会话！可直接运行只读采集: "
            f"python tools/eams_collector/02_collect_eams.py{flag}"
        )
    elif report["auth"].get("env_eams_cookie_present"):
        flag = " --no-verify-ssl" if not verify_ssl else ""
        report["next_step"] = (
            f"检测到 EAMS_COOKIE 环境变量！可运行只读采集: "
            f"python tools/eams_collector/02_collect_eams.py --cookie-env EAMS_COOKIE{flag}"
        )
    else:
        flag = " --no-verify-ssl" if not verify_ssl else ""
        report["next_step"] = (
            "网络可达但尚未检测到有效会话。请选择其一：\n"
            f"  1) 设置 EAMS_COOKIE 后运行 02_collect_eams.py{flag}\n"
            f"  2) 运行 02_collect_eams.py --login{flag}（仅内存登录，不落盘密码/Cookie）\n"
            "  3) 若遇到验证码，在浏览器导出 HAR 或响应文件后运行 02b_import_browser_files.py"
        )

    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

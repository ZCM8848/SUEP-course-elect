import copy
import json
import random
from pathlib import Path
from time import sleep
from urllib.parse import parse_qs, urlparse

import _jsonnet
import pandas as pd
from lxml import etree

from backend.schedule import parse_default_page_elected
from backend.storage import atomic_write_text, get_data_dir
from ids import IdsAuth, SessionExpiredError

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/131.0.0.0 Safari/537.36"
    ),
}

HOST = "https://jw.shiep.edu.cn"
# IDS only accepts this exact registered service identifier (http scheme);
# changing it to https causes "应用未注册". The login POST and all EAMS API
# requests themselves still go over HTTPS.
SERVICE = "http://jw.shiep.edu.cn/eams/login.action"


class CourseElectClient:
    def __init__(self, ids_auth: IdsAuth | None = None):
        self.ids = ids_auth or IdsAuth()
        self.headers = HEADERS.copy()
        self.demo = False
        self._election_context: dict[str, dict] = {}

    @staticmethod
    def _cookie_paths() -> tuple[Path, Path]:
        base = get_data_dir()
        return base / "cookies.txt", base / "cookies.json"

    @staticmethod
    def _legacy_cookie_paths() -> tuple[Path, Path]:
        return Path.cwd() / "cookies.txt", Path.cwd() / "cookies.json"

    def _read_cookie_candidates(self) -> list[Path]:
        data_txt, data_json = self._cookie_paths()
        legacy_txt, legacy_json = self._legacy_cookie_paths()
        candidates = [data_txt, legacy_txt, data_json, legacy_json]
        unique: list[Path] = []
        seen = set()
        for path in candidates:
            try:
                key = str(path.resolve())
            except OSError:
                key = str(path)
            if key not in seen:
                seen.add(key)
                unique.append(path)
        return unique

    def load_cookies(self) -> bool:
        """Try to restore session from the user data directory."""
        cookies = None
        for path in self._read_cookie_candidates():
            if not path.exists():
                continue
            try:
                if path.suffix == ".txt":
                    raw = path.read_text(encoding="utf-8")
                    parsed = {}
                    for part in raw.split(";"):
                        if "=" in part:
                            key, value = part.split("=", 1)
                            key = key.strip()
                            if key:
                                parsed[key] = value.strip()
                    if parsed:
                        cookies = parsed
                        break
                else:
                    loaded = json.loads(path.read_text(encoding="utf-8"))
                    if isinstance(loaded, dict) and loaded:
                        cookies = loaded
                        break
            except (OSError, ValueError):
                continue

        if cookies:
            self.ids = IdsAuth(cookies)
        return self.ids.ok

    def save_cookies(self):
        cookies = self.ids.cookies
        cookies_txt, cookies_json = self._cookie_paths()
        atomic_write_text(
            cookies_txt,
            ";".join([f"{k}={v}" for k, v in cookies.items()]),
        )
        atomic_write_text(cookies_json, json.dumps(cookies))

    def login(self, username: str, password: str) -> bool:
        self.ids.login(username, password, SERVICE)
        if self.ids.ok:
            self.save_cookies()
        return self.ids.ok

    def logout(self):
        self.ids = IdsAuth()
        data_txt, data_json = self._cookie_paths()
        legacy_txt, legacy_json = self._legacy_cookie_paths()
        for path in (data_txt, data_json, legacy_txt, legacy_json):
            if path.exists():
                path.unlink()

    @property
    def is_logged_in(self) -> bool:
        return self.ids.ok

    @staticmethod
    def _is_login_page(text: str) -> bool:
        return "casLoginForm" in text or "authserver/login" in text

    def _mark_session_expired(self):
        self.ids.ok = False
        raise SessionExpiredError("会话已过期，请重新登录")

    def _eams_request(self, method: str, path: str, **kwargs):
        resp = self.ids.request(
            method,
            f"{HOST}{path}",
            headers=kwargs.pop("headers", self.headers),
            allow_redirects=False,
            **kwargs,
        )
        if resp.status_code in (301, 302, 303, 307, 308):
            location = resp.headers.get("Location", "") or ""
            if "authserver/login" in location or "ids.shiep" in location:
                self._mark_session_expired()
        if resp.status_code == 401:
            self._mark_session_expired()
        return resp

    def get_elections(self) -> dict[str, str]:
        """Find all available election profile {names:ids}."""
        if self.demo:
            return {
                "2026-2027-1 专业必修课": "demo-major-required",
                "2026-2027-1 通识选修课": "demo-general-elective",
                "2026-2027-1 交叉融合课": "demo-cross-disciplinary",
            }
        resp = self._eams_request(
            "GET",
            "/eams/stdElectCourse!innerIndex.action",
            params={"projectId": "1"},
        )
        if resp.status_code != 200:
            raise Exception("Failed to get election profile ids.")
        if self._is_login_page(resp.text):
            self._mark_session_expired()
        e = etree.HTML(resp.text)
        election_names = (
            e.xpath('//body/div[@class="ajax_container"]/div/h2/text()')
            if e is not None
            else []
        )
        election_urls = (
            e.xpath('//body/div[@class="ajax_container"]/div/div/a/@href')
            if e is not None
            else []
        )
        election_ids = []
        for href in election_urls:
            query = parse_qs(urlparse(href).query)
            values = query.get("electionProfile.id")
            if not values or not values[0]:
                raise Exception(
                    f"Failed to parse election id from href: {href}"
                )
            election_ids.append(values[0])
        if len(election_names) != len(election_ids):
            raise Exception(
                "Election names and ids do not match: "
                f"{election_names} != {election_ids}"
            )
        return dict(zip(election_names, election_ids))

    _DEMO_ELECTED_COURSES = [
        {
            "id": 9001,
            "no": "EN201.01",
            "name": "大学英语(3)",
            "teachers": "林老师",
            "credits": 3.0,
            "courseTypeName": "通识必修课程",
            "campusName": "临港校区",
            "scheduled": True,
            "elected": True,
            "schedules": [
                {"weekday": 1, "start_unit": 3, "end_unit": 4, "weeks": list(range(1, 17)), "week_text": "1-16周", "room": "二教108"},
            ],
        },
        {
            "id": 9002,
            "no": "TH101.02",
            "name": "思想道德与法治",
            "teachers": "周教授",
            "credits": 3.0,
            "courseTypeName": "通识必修课程",
            "campusName": "临港校区",
            "scheduled": True,
            "elected": True,
            "schedules": [
                {"weekday": 4, "start_unit": 3, "end_unit": 4, "weeks": list(range(1, 17)), "week_text": "1-16周", "room": "一教201"},
            ],
        },
    ]

    _DEMO_COURSES = {
        "demo-major-required": [
            {
                "id": 1001,
                "no": "MA101",
                "name": "高等数学 A",
                "teachers": "张教授",
                "credits": 5.0,
                "courseTypeName": "专业必修课程",
                "campusName": "临港校区",
                "scheduled": True,
                "available": True,
                "sc": 52,
                "lc": 60,
                "schedules": [
                    {"weekday": 1, "start_unit": 1, "end_unit": 2, "weeks": list(range(1, 17)), "week_text": "1-16周", "room": "二教201"},
                    {"weekday": 3, "start_unit": 1, "end_unit": 2, "weeks": list(range(1, 17)), "week_text": "1-16周", "room": "二教201"},
                ],
            },
            {
                "id": 1002,
                "no": "MA102",
                "name": "线性代数",
                "teachers": "李教授",
                "credits": 3.0,
                "courseTypeName": "专业必修课程",
                "campusName": "临港校区",
                "scheduled": True,
                "available": True,
                "sc": 48,
                "lc": 55,
                "schedules": [
                    {"weekday": 2, "start_unit": 3, "end_unit": 5, "weeks": list(range(1, 17)), "week_text": "1-16周", "room": "一教105"},
                    {"weekday": 4, "start_unit": 3, "end_unit": 4, "weeks": list(range(1, 17)), "week_text": "1-16周", "room": "一教105"},
                ],
            },
            {
                "id": 1003,
                "no": "PH101",
                "name": "大学物理",
                "teachers": "王教授",
                "credits": 4.0,
                "courseTypeName": "专业必修课程",
                "campusName": "临港校区",
                "scheduled": True,
                "available": False,
                "sc": 60,
                "lc": 60,
                "schedules": [
                    {"weekday": 1, "start_unit": 1, "end_unit": 2, "weeks": list(range(1, 17)), "week_text": "1-16周", "room": "一教301"},
                ],
            },
            {
                "id": 1004,
                "no": "CS101",
                "name": "程序设计基础",
                "teachers": "赵老师",
                "credits": 3.0,
                "courseTypeName": "专业选修课",
                "campusName": "临港校区",
                "scheduled": True,
                "available": True,
                "sc": 35,
                "lc": 50,
                "schedules": [
                    {"weekday": 3, "start_unit": 6, "end_unit": 7, "weeks": list(range(1, 17)), "week_text": "1-16周", "room": "实验楼302"},
                    {"weekday": 5, "start_unit": 3, "end_unit": 4, "weeks": list(range(1, 17)), "week_text": "1-16周", "room": "实验楼302"},
                ],
            },
            {
                "id": 1005,
                "no": "3800007.21",
                "name": "大学生就业与创业实务",
                "teachers": "任老师",
                "credits": 0.5,
                "courseTypeName": "通识必修课程",
                "campusName": "临港校区",
                "scheduled": False,
                "available": True,
                "sc": 40,
                "lc": 132,
                "schedules": [],
            },
        ],
        "demo-general-elective": [
            {
                "id": 2001,
                "no": "PE101",
                "name": "篮球",
                "teachers": "张教练",
                "credits": 1.0,
                "courseTypeName": "通识选修课",
                "campusName": "临港校区",
                "scheduled": True,
                "available": True,
                "sc": 22,
                "lc": 30,
                "schedules": [
                    {"weekday": 2, "start_unit": 6, "end_unit": 7, "weeks": list(range(1, 17)), "week_text": "1-16周", "room": "体育馆A"},
                ],
            },
            {
                "id": 2002,
                "no": "PE102",
                "name": "羽毛球",
                "teachers": "李教练",
                "credits": 1.0,
                "courseTypeName": "通识选修课",
                "campusName": "临港校区",
                "scheduled": True,
                "available": True,
                "sc": 28,
                "lc": 30,
                "schedules": [
                    {"weekday": 2, "start_unit": 6, "end_unit": 7, "weeks": list(range(1, 17)), "week_text": "1-16周", "room": "体育馆B"},
                ],
            },
            {
                "id": 2003,
                "no": "AR101",
                "name": "电影赏析",
                "teachers": "王老师",
                "credits": 2.0,
                "courseTypeName": "通识选修课",
                "campusName": "临港校区",
                "scheduled": True,
                "available": False,
                "sc": 80,
                "lc": 80,
                "schedules": [
                    {"weekday": 4, "start_unit": 10, "end_unit": 11, "weeks": list(range(1, 9)), "week_text": "1-8周", "room": "礼堂"},
                ],
            },
            {
                "id": 2004,
                "no": "MU101",
                "name": "音乐鉴赏",
                "teachers": "刘老师",
                "credits": 2.0,
                "courseTypeName": "通识选修课",
                "campusName": "临港校区",
                "scheduled": True,
                "available": True,
                "sc": 41,
                "lc": 60,
                "schedules": [
                    {"weekday": 4, "start_unit": 10, "end_unit": 11, "weeks": list(range(9, 17)), "week_text": "9-16周", "room": "艺术楼102"},
                ],
            },
        ],
        "demo-cross-disciplinary": [
            {
                "id": 3001,
                "no": "AI101",
                "name": "人工智能导论",
                "teachers": "陈教授",
                "credits": 2.0,
                "courseTypeName": "交叉融合课",
                "campusName": "临港校区",
                "scheduled": True,
                "available": True,
                "sc": 44,
                "lc": 60,
                "schedules": [
                    {"weekday": 1, "start_unit": 6, "end_unit": 7, "weeks": list(range(1, 17)), "week_text": "1-16周", "room": "信息楼401"},
                ],
            },
            {
                "id": 3002,
                "no": "DS101",
                "name": "数据科学基础",
                "teachers": "周老师",
                "credits": 2.0,
                "courseTypeName": "交叉融合课",
                "campusName": "临港校区",
                "scheduled": True,
                "available": True,
                "sc": 38,
                "lc": 45,
                "schedules": [
                    {"weekday": 3, "start_unit": 6, "end_unit": 7, "weeks": list(range(1, 16, 2)), "week_text": "1-15周(单)", "room": "信息楼203"},
                ],
            },
            {
                "id": 3003,
                "no": "RO101",
                "name": "机器人入门",
                "teachers": "吴老师",
                "credits": 2.0,
                "courseTypeName": "交叉融合课",
                "campusName": "临港校区",
                "scheduled": True,
                "available": False,
                "sc": 40,
                "lc": 40,
                "schedules": [
                    {"weekday": 5, "start_unit": 8, "end_unit": 9, "weeks": list(range(1, 17)), "week_text": "1-16周", "room": "工程中心101"},
                ],
            },
            {
                "id": 3004,
                "no": "CY101",
                "name": "网络安全基础",
                "teachers": "郑老师",
                "credits": 2.0,
                "courseTypeName": "交叉融合课",
                "campusName": "临港校区",
                "scheduled": True,
                "available": True,
                "sc": 29,
                "lc": 50,
                "schedules": [
                    {"weekday": 5, "start_unit": 3, "end_unit": 4, "weeks": list(range(2, 17, 2)), "week_text": "2-16周(双)", "room": "信息楼305"},
                ],
            },
        ],
    }

    def get_courses(
        self, e_id: str, semester_info: dict | None = None
    ) -> list[dict]:
        """Get the course list.

        EAMS requires the election profile page to be visited in the same
        session before data.action is requested for that profile.
        """
        if self.demo:
            return [copy.deepcopy(c) for c in self._DEMO_COURSES.get(e_id, [])]
        if semester_info is None:
            semester_info = self.get_semester_info(e_id)
        resp = self._eams_request(
            "GET",
            "/eams/stdElectCourse!data.action",
            params={"profileId": e_id},
        )
        if resp.status_code != 200:
            raise Exception("Failed to get course list.")
        dat = resp.text  # format: javascript code
        if self._is_login_page(dat):
            self._mark_session_expired()
        start = dat.find("[")
        end = dat.rfind("]")
        if start < 0 or end < start:
            raise Exception("Failed to parse course list.")
        try:
            return json.loads(_jsonnet.evaluate_snippet("snippet", dat[start : end + 1]))
        except Exception as e:
            raise Exception(f"Failed to parse course list: {e}") from e

    def get_semester_info(self, e_id: str) -> dict:
        """Get semester info and establish the election profile session."""
        if self.demo:
            return {}
        resp = self._eams_request(
            "GET",
            "/eams/stdElectCourse!defaultPage.action",
            params={"electionProfile.id": e_id},
        )
        if resp.status_code != 200:
            raise Exception("Failed to get semester info.")
        if self._is_login_page(resp.text):
            self._mark_session_expired()
        e = etree.HTML(resp.text)
        qr_script_url = (
            e.xpath('//*[@id="qr_script"]/@src') if e is not None else []
        )
        if len(qr_script_url) == 0:
            raise Exception("Failed to get semester info.")
        params = {}
        for part in qr_script_url[0].split("?")[-1].split("&"):
            if "=" in part:
                key, value = part.split("=", 1)
                params[key] = value
        if not params:
            raise Exception("Failed to get semester info.")
        elected_ids, taked_lessons = parse_default_page_elected(resp.text)
        self._election_context[e_id] = {
            "elected_ids": elected_ids,
            "taked_lessons": taked_lessons,
        }
        return params

    def get_elected_ids(self, e_id: str) -> set[str]:
        """Return already-elected lesson IDs cached from defaultPage.action."""
        if self.demo:
            return {str(c["id"]) for c in self._DEMO_ELECTED_COURSES}
        ctx = self._election_context.get(e_id)
        if not ctx:
            return set()
        return set(ctx.get("elected_ids", ()))

    def get_elected_courses(self, e_id: str) -> list[dict]:
        """Return already-elected courses from defaultPage.action."""
        if self.demo:
            return [copy.deepcopy(c) for c in self._DEMO_ELECTED_COURSES]
        if e_id not in self._election_context:
            self.get_semester_info(e_id)
        ctx = self._election_context.get(e_id, {})
        return [copy.deepcopy(c) for c in ctx.get("taked_lessons", [])]

    def get_courses_status(self, params: dict) -> dict:
        """Get courses status."""
        resp = self._eams_request(
            "GET",
            "/eams/stdElectCourse!queryStdCount.action",
            params=params,
        )
        if resp.status_code != 200:
            raise Exception("Failed to get course status.")
        dat = resp.text  # format: javascript code
        if self._is_login_page(dat):
            self._mark_session_expired()
        start = dat.find("{")
        end = dat.rfind("}")
        if start < 0 or end < start:
            raise Exception("Failed to parse course status.")
        try:
            return json.loads(_jsonnet.evaluate_snippet("snippet", dat[start : end + 1]))
        except Exception as e:
            raise Exception(f"Failed to parse course status: {e}") from e

    def head_election(self, e_id: str):
        if self.demo:
            return
        resp = self._eams_request(
            "HEAD",
            "/eams/stdElectCourse!innerIndex.action",
            params={"projectId": "1"},
        )
        if resp.status_code != 200:
            raise Exception("Failed to warm election session.")
        resp = self._eams_request(
            "HEAD",
            "/eams/stdElectCourse!defaultPage.action",
            params={"electionProfile.id": e_id},
        )
        if resp.status_code != 200:
            raise Exception("Failed to warm election session.")

    def keepalive(self):
        """Lightweight request to keep the EAMS session alive while waiting."""
        if self.demo:
            return
        resp = self._eams_request(
            "HEAD",
            "/eams/stdElectCourse!innerIndex.action",
            params={"projectId": "1"},
        )
        if resp.status_code != 200:
            raise Exception("Failed to keep session alive.")

    def elect_course(self, course_id: str, e_id: str) -> list:
        """Elect a course.

        return: [course_id, message, succeeded?, retry?]
        """
        if self.demo:
            sleep(0.3)
            r = random.random()
            if r < 0.45:
                return [course_id, "成功选中", True, False]
            elif r < 0.75:
                return [course_id, "人数已满", False, False]
            elif r < 0.90:
                return [course_id, "服务器繁忙，继续重试", False, True]
            else:
                return [course_id, "请不要过快点击", False, True]
        request_headers = self.headers.copy()
        request_headers["X-Requested-With"] = "XMLHttpRequest"
        resp = self.ids.post(
            f"{HOST}/eams/stdElectCourse!batchOperator.action",
            params={"profileId": e_id},
            headers=request_headers,
            data={"optype": "true", "operator0": f"{course_id}:true:0"},
            allow_redirects=False,
        )

        if resp.status_code in (301, 302, 303, 307, 308):
            location = resp.headers.get("Location", "") or ""
            if "authserver/login" in location or "ids.shiep" in location:
                self._mark_session_expired()
        if "会话已经被过期" in resp.text:
            self._mark_session_expired()
        if self._is_login_page(resp.text):
            self._mark_session_expired()

        if resp.status_code != 200:
            if resp.status_code == 401:
                self._mark_session_expired()
            if resp.status_code in (408, 429):
                return [course_id, f"HTTP {resp.status_code}", False, True]
            if str(resp.status_code).startswith("4"):
                raise Exception("Failed to elect course.", resp.status_code)
            else:
                return [course_id, str(resp.status_code), False, True]

        e = etree.HTML(resp.text)
        msgs = e.xpath("//table/tr[1]/td/div/text()") if e is not None else []
        msg = msgs[0].strip() if len(msgs) > 0 else resp.text.strip()
        if not msg:
            return [course_id, "空响应", False, True]
        simplified_msgs = [
            "请不要过快点击",
            "服务器内部错误",
        ]
        for simplified_msg in simplified_msgs:
            if simplified_msg in msg:
                msg = simplified_msg
        if "已经选过" in msg:
            return [course_id, msg, True, False]
        not_open_words = (
            "不开放",
            "未开放",
            "尚未开放",
            "未开始",
            "尚未开始",
            "不在选课时间",
            "非选课时间",
        )
        failed_words = ["上限", "已满", "已达", "已经达到", "冲突"]
        error_words = (
            ["失败", "错误", "fail", "error", "503", "过快点击"]
            + list(not_open_words)
            + failed_words
        )
        succeeded = not any(i in msg for i in error_words)
        retry = not (any(i in msg for i in failed_words) or succeeded)
        return [course_id, msg, succeeded, retry]

    def export_courses_sheet(
        self, election_id: str, data: list[dict], sheet_format: str
    ) -> str | None:
        """Export course list to a file and return the filename."""
        if sheet_format not in ("tsv", "xlsx"):
            return None
        df = pd.DataFrame(data)
        if sheet_format == "tsv":
            filename = f"{election_id}.tsv"
            df.to_csv(filename, sep="\t", index=False)
        elif sheet_format == "xlsx":
            filename = f"{election_id}.xlsx"
            df.to_excel(filename, index=False)
        return filename

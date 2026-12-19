import threading

import requests
from lxml import etree

DEFAULT_TIMEOUT = (10, 30)
POOL_MAXSIZE = 32


class SessionExpiredError(Exception):
    """Raised when the EAMS session has expired or been invalidated."""


class IdsAuth:
    rVerify = True  # or 'mitm.pem'

    headers = {
        'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
        'AppleWebKit/537.36 (KHTML, like Gecko) '
        'Chrome/106.0.0.0 Safari/537.36',
    }

    def __init__(self, cookies=None):
        self._local = threading.local()
        self._cookie_lock = threading.RLock()
        self.cookies = {}
        self.ok = False
        self.error = ""
        if cookies:
            self._set_shared_cookies(cookies)
            self.s.cookies = requests.utils.cookiejar_from_dict(cookies)
            self._set_shared_cookies(self.s.cookies.get_dict())
            self.check()

    def _new_session(self) -> requests.Session:
        session = requests.Session()
        adapter = requests.adapters.HTTPAdapter(
            pool_connections=2,
            pool_maxsize=POOL_MAXSIZE,
            pool_block=False,
        )
        session.mount("http://", adapter)
        session.mount("https://", adapter)
        return session

    @property
    def s(self) -> requests.Session:
        session = getattr(self._local, "session", None)
        if session is None:
            session = self._new_session()
            with self._cookie_lock:
                snapshot = dict(self.cookies)
            if snapshot:
                session.cookies = requests.utils.cookiejar_from_dict(snapshot)
            self._local.session = session
        return session

    def _set_shared_cookies(self, cookies: dict):
        with self._cookie_lock:
            self.cookies = dict(cookies)

    def _sync_cookies_from_session(self, session: requests.Session, before: dict):
        after = session.cookies.get_dict()
        with self._cookie_lock:
            for key, value in after.items():
                if before.get(key) != value:
                    self.cookies[key] = value
            for key in list(before):
                if key not in after:
                    self.cookies.pop(key, None)

    def request(self, method: str, url: str, **kwargs):
        session = self.s
        before = session.cookies.get_dict()
        kwargs.setdefault("verify", self.rVerify)
        kwargs.setdefault("timeout", DEFAULT_TIMEOUT)
        resp = session.request(method, url, **kwargs)
        self._sync_cookies_from_session(session, before)
        return resp

    def login(self, username: str, password: str, service: str):
        url = 'https://ids.shiep.edu.cn/authserver/login'

        # Always start from a clean session so a previous account/session
        # cannot leak into the new login attempt.
        self._set_shared_cookies({})
        session = self.s
        session.cookies.clear()
        self.ok = False
        self.error = ""

        resp = self.request(
            'GET',
            url,
            params={'service': service},
            headers=self.headers,
        )
        if resp.status_code != 200:
            self.error = f"统一身份认证页面访问失败 (HTTP {resp.status_code})"
            return
        if "应用未注册" in resp.text or "不允许使用认证服务" in resp.text:
            self.error = "统一身份认证提示应用未注册，service 回调地址未被 IDS 接受"
            return

        e = etree.HTML(resp.text)
        if e is None:
            self.error = "统一身份认证页面解析失败"
            return
        form = {
            i.get('name'): i.get('value')
            for i in e.xpath('//form//input')
            if i.get('name')
        }
        if not form or 'execution' not in form:
            self.error = "统一身份认证页面结构异常，无法提交登录表单"
            return
        form['username'] = username
        form['password'] = password

        resp = self.request(
            'POST',
            url,
            params={'service': service},
            data=form,
            headers=self.headers,
        )
        self.check()
        self._set_shared_cookies(self.s.cookies.get_dict())
        if not self.ok:
            self.error = self._extract_login_error(resp.text)

    @staticmethod
    def _extract_login_error(html: str) -> str:
        text = html or ""
        lower = text.lower()
        if "captcha" in lower or "验证码" in text:
            return "登录需要验证码，请稍后重试或先在浏览器完成登录"

        try:
            e = etree.HTML(text)
            msgs = e.xpath(
                '//*[@id="showErrorTip"]//text()'
                ' | //*[@id="msg"]//text()'
                ' | //*[contains(@class,"auth_error")]//text()'
            )
            msg = " ".join(m.strip() for m in msgs if m.strip())
            if msg:
                return msg
        except Exception:
            pass

        if "用户名或密码" in text or "密码错误" in text or "密码有误" in text:
            return "用户名或密码错误"
        if "锁定" in text or "冻结" in text:
            return "账号可能已被临时锁定或冻结，请稍后再试"
        return "登录失败，请检查账号密码或是否需要验证码"

    def check(self):
        url = 'https://jw.shiep.edu.cn/eams/home.action'
        try:
            resp = self.request(
                'GET',
                url,
                headers=self.headers,
                allow_redirects=False,
            )
        except requests.RequestException:
            self.ok = False
            return
        location = resp.headers.get("Location", "") or ""
        text = resp.text or ""
        self.ok = (
            resp.status_code == 200
            and "authserver/login" not in location
            and "casLoginForm" not in text
            and "authserver/login" not in text
            and "会话已经被过期" not in text
        )
        if self.ok:
            self.error = ""

    def get(self, url: str, **kwargs):
        return self.request('GET', url, **kwargs)

    def post(self, url: str, **kwargs):
        return self.request('POST', url, **kwargs)

    def head(self, url: str, **kwargs):
        return self.request('HEAD', url, **kwargs)

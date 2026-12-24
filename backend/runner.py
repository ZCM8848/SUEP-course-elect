import threading
import time
from datetime import datetime
from typing import Callable

import requests

from backend.models import CourseNode, GroupNode
from ids import SessionExpiredError

MIN_INTERVAL = 0.5
MIN_THREADS_INTERVAL = 0.1
WARMUP_TTL = 30.0


def _default_log_callback(log: dict):
    print(f"[{log['time']}] [{log['level'].upper()}] {log['message']}")


class Runner:
    def __init__(self, client, log_callback: Callable[[dict], None] | None = None):
        self.client = client
        self.log_callback = log_callback or _default_log_callback
        self._lock = threading.RLock()
        self._status_lock = threading.RLock()
        self._stop = threading.Event()
        self._threads: list[threading.Thread] = []
        self._launcher: threading.Thread | None = None
        self._warmed_at: dict[str, float] = {}
        self.statuses: dict[str, str] = {}

    @staticmethod
    def collect_election_ids(tasks: list, default_election_id: str = "") -> set[str]:
        election_ids: set[str] = set()

        def collect(node):
            if node.type == "course":
                eid = node.election_id or default_election_id
                if eid:
                    election_ids.add(eid)
            elif node.type == "group":
                for child in node.children or []:
                    collect(child)

        for task in tasks:
            collect(task)
        return election_ids

    def _is_running_locked(self) -> bool:
        if self._launcher is not None and self._launcher.is_alive():
            return True
        return any(t.is_alive() for t in self._threads)

    def is_running(self) -> bool:
        with self._lock:
            return self._is_running_locked()

    def get_statuses(self) -> dict[str, str]:
        with self._status_lock:
            return dict(self.statuses)

    def clear_warmup(self):
        with self._lock:
            self._warmed_at.clear()

    def mark_session_expired(self, message: str, task_id: str | None = None):
        try:
            self.client.ids.ok = False
        except Exception:
            pass
        self.log(
            "error",
            message,
            task_id=task_id,
            status="failed" if task_id else None,
            event="session_expired",
        )

    def warm_up(self, election_id: str, tasks: list, force: bool = False) -> bool:
        election_ids = self.collect_election_ids(tasks, election_id)
        for eid in election_ids:
            with self._lock:
                warmed = self._warmed_at.get(eid)
            if (
                not force
                and warmed is not None
                and time.monotonic() - warmed < WARMUP_TTL
            ):
                continue
            try:
                self.client.head_election(eid)
                with self._lock:
                    self._warmed_at[eid] = time.monotonic()
            except SessionExpiredError as e:
                self.mark_session_expired(f"预热批次 {eid} 失败: {e}")
                return False
            except Exception as e:
                self.log("warn", f"预热批次 {eid} 失败: {e}")
        return True

    def start_async(
        self,
        election_id: str,
        tasks: list,
        interval: float,
        threads_interval: float,
        max_retries: int = 0,
    ) -> bool:
        interval = max(float(interval), MIN_INTERVAL)
        threads_interval = max(float(threads_interval), MIN_THREADS_INTERVAL)

        with self._lock:
            if self._is_running_locked():
                return False
            stop_event = threading.Event()
            self._stop = stop_event
            self._threads = []
            with self._status_lock:
                self.statuses.clear()
            self.log("info", f"准备执行 {len(tasks)} 个任务线程")
            launcher = threading.Thread(
                target=self._launch,
                args=(
                    stop_event,
                    election_id,
                    tasks,
                    interval,
                    threads_interval,
                    max_retries,
                ),
                daemon=True,
            )
            self._launcher = launcher
            launcher.start()
        return True

    def run(
        self,
        election_id: str,
        tasks: list,
        interval: float,
        threads_interval: float,
        max_retries: int = 0,
    ):
        if not self.start_async(
            election_id, tasks, interval, threads_interval, max_retries
        ):
            raise RuntimeError("Task already running")

    def run_blocking(
        self,
        election_id: str,
        tasks: list,
        interval: float,
        threads_interval: float,
        max_retries: int = 0,
    ):
        self.run(election_id, tasks, interval, threads_interval, max_retries)
        self.wait()

    def _launch(
        self,
        stop_event: threading.Event,
        default_election_id: str,
        tasks: list,
        interval: float,
        threads_interval: float,
        max_retries: int,
    ):
        try:
            if stop_event.is_set():
                return
            if not self.warm_up(default_election_id or "", tasks):
                stop_event.set()
                return
            if stop_event.is_set():
                return
            for task in tasks:
                if stop_event.is_set():
                    break
                with self._lock:
                    if stop_event.is_set():
                        break
                    t = threading.Thread(
                        target=self._run_node,
                        args=(
                            task,
                            default_election_id,
                            interval,
                            max_retries,
                            stop_event,
                        ),
                        daemon=True,
                    )
                    self._threads.append(t)
                    t.start()
                if stop_event.wait(threads_interval):
                    break
        except Exception as e:
            self.log("error", f"启动任务线程失败: {e}")

    def wait(self, timeout: float | None = None):
        deadline = None if timeout is None else time.monotonic() + timeout
        with self._lock:
            launcher = self._launcher
        if launcher is not None and launcher is not threading.current_thread():
            remaining = (
                None if deadline is None else max(0.0, deadline - time.monotonic())
            )
            launcher.join(remaining)
        with self._lock:
            threads = list(self._threads)
        for t in threads:
            if t is threading.current_thread():
                continue
            remaining = (
                None if deadline is None else max(0.0, deadline - time.monotonic())
            )
            if deadline is not None and remaining <= 0:
                break
            t.join(remaining)

    def stop(self, timeout: float = 2.0):
        with self._lock:
            stop_event = self._stop
        stop_event.set()
        self.wait(timeout=timeout)
        self.log("info", "任务已停止")

    def _run_node(
        self,
        node: CourseNode | GroupNode,
        default_election_id: str,
        interval: float,
        max_retries: int,
        stop_event: threading.Event,
    ):
        if stop_event.is_set():
            return {"succeeded": False}
        if node.type == "course":
            return self._elect_course(
                node, default_election_id, interval, max_retries, stop_event
            )
        elif node.type == "group":
            return self._run_group(
                node, default_election_id, interval, max_retries, stop_event
            )
        return {"succeeded": False}

    def _run_group(
        self,
        group: GroupNode,
        default_election_id: str,
        interval: float,
        max_retries: int,
        stop_event: threading.Event,
    ):
        task_id = group.task_id or None
        op_name = group.op.upper()

        if not group.children:
            if task_id:
                self._set_status(task_id, "failed")
            self.log(
                "warn",
                f"[{op_name}] 组合节点没有子任务，结果: 失败",
                task_id=task_id,
                status="failed",
            )
            return {"succeeded": False}

        if stop_event.is_set():
            if task_id:
                self._set_status(task_id, "failed")
            self.log(
                "warn",
                f"[{op_name}] 组合节点已停止，结果: 失败",
                task_id=task_id,
                status="failed",
            )
            return {"succeeded": False}

        if task_id:
            self._set_status(task_id, "running")
        self.log(
            "info",
            f"进入 [{op_name}] 组合节点",
            task_id=task_id,
            status="running",
        )

        group_succeeded = group.op != "any"
        stopped = False
        for child in group.children:
            if stop_event.is_set():
                stopped = True
                break
            result = self._run_child(
                child,
                default_election_id,
                interval,
                max_retries,
                stop_event,
            )
            if group.op == "all":
                if not result["succeeded"]:
                    group_succeeded = False
                    break
            elif group.op == "any":
                if result["succeeded"]:
                    group_succeeded = True
                    break
                group_succeeded = False
            elif group.op == "sequence":
                group_succeeded = result["succeeded"] and group_succeeded

        if stopped:
            group_succeeded = False

        status = "success" if group_succeeded else "failed"
        if task_id:
            self._set_status(task_id, status)
        self.log(
            "success" if group_succeeded else "warn",
            f"[{op_name}] 组合节点结束，结果: {'成功' if group_succeeded else '失败'}",
            task_id=task_id,
            status=status,
        )
        return {"succeeded": group_succeeded}

    def _run_child(
        self,
        child: CourseNode | GroupNode,
        default_election_id: str,
        interval: float,
        max_retries: int,
        stop_event: threading.Event,
    ):
        if child.type == "course":
            return self._elect_course(
                child, default_election_id, interval, max_retries, stop_event
            )
        return self._run_group(
            child, default_election_id, interval, max_retries, stop_event
        )

    def _elect_course(
        self,
        course_node: CourseNode,
        default_election_id: str,
        interval: float,
        max_retries: int,
        stop_event: threading.Event,
    ):
        if stop_event.is_set():
            return {"succeeded": False}

        course_id = course_node.id
        name = course_node.name or course_id
        task_id = course_node.task_id or course_id
        election_id = course_node.election_id or default_election_id
        attempt = 0

        self._set_status(task_id, "running")
        self.log(
            "info",
            f"{name} 开始抢课",
            task_id=task_id,
            status="running",
        )

        while not stop_event.is_set():
            if max_retries > 0 and attempt >= max_retries:
                self._set_status(task_id, "failed")
                self.log(
                    "warn",
                    f"{name} 达到最大重试次数 ({max_retries})，停止",
                    task_id=task_id,
                    status="failed",
                )
                return {"succeeded": False}
            attempt += 1
            try:
                _, msg, succeeded, retry = self.client.elect_course(
                    course_id, election_id
                )
            except SessionExpiredError as e:
                self._set_status(task_id, "failed")
                stop_event.set()
                self.mark_session_expired(
                    f"{name} 请求异常: {e}",
                    task_id=task_id,
                )
                return {"succeeded": False}
            except requests.RequestException as e:
                self._set_status(task_id, "retry")
                self.log(
                    "warn",
                    f"{name}: 网络异常 {type(e).__name__}，继续重试 (尝试 {attempt})",
                    task_id=task_id,
                    status="retry",
                )
                stop_event.wait(interval)
                continue
            except Exception as e:
                self._set_status(task_id, "failed")
                self.log(
                    "error",
                    f"{name} 请求异常: {e}",
                    task_id=task_id,
                    status="failed",
                )
                return {"succeeded": False}

            if succeeded:
                self._set_status(task_id, "success")
                self.log(
                    "success",
                    f"{name}: {msg} (尝试 {attempt})",
                    task_id=task_id,
                    status="success",
                )
                return {"succeeded": True}

            if retry:
                self._set_status(task_id, "retry")
                self.log(
                    "warn",
                    f"{name}: {msg} (尝试 {attempt})，继续重试",
                    task_id=task_id,
                    status="retry",
                )
                # Wait on the stop event so /stop does not block for the full interval.
                stop_event.wait(interval)
                continue

            # Non-retryable failure
            self._set_status(task_id, "failed")
            self.log(
                "error",
                f"{name}: {msg} (尝试 {attempt})",
                task_id=task_id,
                status="failed",
            )
            return {"succeeded": False}

        return {"succeeded": False}

    def _set_status(self, task_id: str, status: str):
        with self._status_lock:
            self.statuses[task_id] = status

    def log(
        self,
        level: str,
        message: str,
        task_id: str | None = None,
        status: str | None = None,
        event: str | None = None,
    ):
        entry = {
            "time": datetime.now().isoformat(timespec="milliseconds"),
            "level": level,
            "message": message,
        }
        if task_id:
            entry["task_id"] = task_id
        if status:
            entry["status"] = status
        if event:
            entry["event"] = event
        try:
            self.log_callback(entry)
        except Exception:
            pass

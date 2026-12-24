import asyncio
import queue
import threading
import time
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
import sys

from fastapi import FastAPI, HTTPException, Query, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from backend.client import CourseElectClient, SessionExpiredError
from backend.config import config
from backend.models import LoginRequest, StartRequest
from backend.runner import MIN_INTERVAL, MIN_THREADS_INTERVAL, Runner
from backend.schedule import normalize_course_schedules
from backend.scheduler import Scheduler
from backend.sync import sync_server_time
from ids import IdsAuth

# Shared application state
client = CourseElectClient()
runner = Runner(client)
scheduler = Scheduler()
sync_state: dict = {"offset_ms": 0.0}
task_lock = threading.Lock()
task_epoch = 0
scheduled_info: dict | None = None
KEEPALIVE_INTERVAL = 300.0
PREWARM_LEAD = 10.0
LOG_QUEUE_MAXSIZE = 1000

log_queue: queue.Queue = queue.Queue(maxsize=LOG_QUEUE_MAXSIZE)


class ConnectionManager:
    def __init__(self):
        self.active_connections: list[WebSocket] = []

    async def connect(self, websocket: WebSocket):
        await websocket.accept()
        self.active_connections.append(websocket)

    def disconnect(self, websocket: WebSocket):
        if websocket in self.active_connections:
            self.active_connections.remove(websocket)

    async def broadcast(self, message: dict):
        dead: list[WebSocket] = []
        for conn in list(self.active_connections):
            try:
                await conn.send_json(message)
            except Exception:
                dead.append(conn)
        for conn in dead:
            self.disconnect(conn)


manager = ConnectionManager()


def log_callback(log: dict):
    while True:
        try:
            log_queue.put_nowait(log)
            return
        except queue.Full:
            try:
                log_queue.get_nowait()
            except queue.Empty:
                pass


def _drain_logs(loop: asyncio.AbstractEventLoop, stop_event: threading.Event):
    while not stop_event.is_set():
        try:
            message = log_queue.get(timeout=0.1)
        except queue.Empty:
            continue
        if loop.is_closed():
            break
        try:
            asyncio.run_coroutine_threadsafe(manager.broadcast(message), loop)
        except RuntimeError:
            break


@asynccontextmanager
async def lifespan(app: FastAPI):
    loop = asyncio.get_running_loop()
    drain_stop = threading.Event()
    t = threading.Thread(
        target=_drain_logs, args=(loop, drain_stop), daemon=True
    )
    t.start()
    runner.log_callback = log_callback
    try:
        IdsAuth.rVerify = config.get("verify_ssl", True)
    except Exception:
        pass
    try:
        client.load_cookies()
    except Exception:
        pass
    try:
        yield
    finally:
        drain_stop.set()
        t.join(timeout=1.0)


if getattr(sys, "frozen", False):
    FRONTEND_DIR = Path(sys._MEIPASS) / "frontend"
else:
    FRONTEND_DIR = Path(__file__).resolve().parent.parent / "frontend"

app = FastAPI(title="Course Elect API", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.exception_handler(SessionExpiredError)
async def session_expired_handler(request, exc: SessionExpiredError):
    return JSONResponse(status_code=401, content={"detail": str(exc)})


@app.post("/login")
def login(req: LoginRequest):
    if req.remember_username:
        config.set("username", req.username)
    try:
        ok = client.login(req.username, req.password)
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"连接统一身份认证失败: {e}")
    if not ok:
        raise HTTPException(
            status_code=401,
            detail=client.ids.error or "Login failed",
        )
    runner.clear_warmup()
    runner.log_callback = log_callback
    return {"ok": True, "username": req.username}


@app.post("/logout")
def logout():
    client.logout()
    runner.clear_warmup()
    return {"ok": True}


@app.get("/me")
def me():
    return {
        "logged_in": client.is_logged_in,
        "username": config.get("username", ""),
    }


@app.get("/config")
def get_config():
    return config.snapshot()


@app.post("/config")
def set_config(payload: dict):
    config.set_many(payload)
    return {"ok": True}


@app.get("/verify-ssl")
def get_verify_ssl():
    return {"enabled": config.get("verify_ssl", True)}


@app.post("/verify-ssl")
def set_verify_ssl(payload: dict):
    enabled = payload.get("enabled", True)
    config.set("verify_ssl", enabled)
    IdsAuth.rVerify = enabled
    return {"enabled": enabled}


@app.get("/demo")
def get_demo():
    return {"enabled": client.demo}


@app.post("/demo")
def set_demo(payload: dict):
    global task_epoch, scheduled_info
    enabled = bool(payload.get("enabled", False))
    was_demo = client.demo
    if was_demo and not enabled:
        with task_lock:
            task_epoch += 1
            scheduled_info = None
            scheduler.stop()
            runner.stop()
    client.demo = enabled
    return {"enabled": client.demo}


@app.get("/elections")
def elections():
    try:
        return client.get_elections()
    except SessionExpiredError:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/courses")
def courses(election_id: str, check_availability: bool = False):
    try:
        semester_params = None
        if check_availability and not client.demo:
            # Visit defaultPage first to establish the profile session
            # context required by data.action.
            semester_params = client.get_semester_info(election_id)
        data = client.get_courses(election_id, semester_params)
    except SessionExpiredError:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    if check_availability and not client.demo:
        try:
            courses_status = client.get_courses_status(semester_params)
            for course in data:
                cid = str(course.get("id"))
                info = courses_status.get(cid)
                if info is not None and "sc" in info and "lc" in info:
                    course["sc"] = info["sc"]
                    course["lc"] = info["lc"]
                    course["available"] = info["sc"] < info["lc"]
        except SessionExpiredError:
            raise
        except Exception as e:
            raise HTTPException(status_code=500, detail=str(e))
    elected_ids = client.get_elected_ids(election_id)
    for course in data:
        course["elected"] = str(course.get("id")) in elected_ids
        normalize_course_schedules(course)
    return data


@app.get("/elected-courses")
def elected_courses(election_id: str):
    try:
        data = client.get_elected_courses(election_id)
    except SessionExpiredError:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    for course in data:
        course["elected"] = True
        normalize_course_schedules(course)
    return data


@app.post("/sync-time")
def sync_time():
    global sync_state
    if client.demo:
        result = {
            "server_time": datetime.now(timezone.utc).isoformat(),
            "local_time": datetime.now(timezone.utc).isoformat(),
            "offset_ms": 0.0,
            "rtt_ms": 0.0,
            "precision_ms": 0.0,
            "probes": 1,
            "boundary_detected": True,
        }
    else:
        try:
            result = sync_server_time(client)
        except Exception as e:
            raise HTTPException(status_code=500, detail=str(e))
    sync_state = result
    return result


@app.post("/start")
def start(req: StartRequest):
    if not req.tasks:
        raise HTTPException(status_code=400, detail="任务列表不能为空")
    if req.interval < MIN_INTERVAL:
        raise HTTPException(
            status_code=400,
            detail=f"请求间隔不能小于 {MIN_INTERVAL:g} 秒，以免触发教务系统风控",
        )
    if req.threads_interval < MIN_THREADS_INTERVAL:
        raise HTTPException(
            status_code=400,
            detail=f"线程间隔不能小于 {MIN_THREADS_INTERVAL:g} 秒",
        )
    if req.max_retries < 0:
        raise HTTPException(status_code=400, detail="最大重试次数不能为负数")

    server_target = None
    if req.target_server_time:
        try:
            iso_str = req.target_server_time.strip()
            if iso_str.endswith("Z"):
                iso_str = iso_str[:-1] + "+00:00"
            server_target = datetime.fromisoformat(iso_str)
        except ValueError:
            raise HTTPException(
                status_code=400, detail="Invalid target_server_time"
            )

    default_election_id = req.election_id
    # If no default election is provided, all course nodes must carry their own.
    if not default_election_id:
        for task in req.tasks:
            if not _task_has_election_id(task):
                raise HTTPException(
                    status_code=400,
                    detail="任务中存在未指定批次的课程节点，请选择默认批次或为每门课程设置批次",
                )

    global task_epoch, scheduled_info
    with task_lock:
        if runner.is_running() or scheduler.is_scheduled:
            raise HTTPException(status_code=409, detail="Task already running")

        task_epoch += 1
        epoch = task_epoch

        config.set_many(
            {
                "election_id": req.election_id,
                "tasks": [t.model_dump() for t in req.tasks],
                "interval": req.interval,
                "threads_interval": req.threads_interval,
                "max_retries": req.max_retries,
                "target_server_time": req.target_server_time,
            }
        )

        def do_start():
            global scheduled_info
            with task_lock:
                if epoch != task_epoch:
                    return
                scheduled_info = None
                if not runner.start_async(
                    default_election_id or "",
                    req.tasks,
                    req.interval,
                    req.threads_interval,
                    req.max_retries,
                ):
                    runner.log("warn", "任务已在运行，忽略重复的定时启动")

        if server_target is not None:
            offset_sec = sync_state.get("offset_ms", 0) / 1000
            local_target_wall = server_target.timestamp() - offset_sec
            target_monotonic = time.monotonic() + max(
                0, local_target_wall - time.time()
            )
            local_trigger_iso = datetime.fromtimestamp(
                local_target_wall, tz=timezone.utc
            ).isoformat()
            scheduled_info = {
                "target_server_time": req.target_server_time,
                "local_trigger": local_trigger_iso,
                "offset_ms": sync_state.get("offset_ms", 0.0),
            }

            def do_prewarm():
                return runner.warm_up(default_election_id or "", req.tasks)

            def do_keepalive():
                try:
                    client.keepalive()
                    return True
                except SessionExpiredError as e:
                    runner.mark_session_expired(
                        f"定时等待期间会话已过期，定时任务已取消: {e}"
                    )
                    return False
                except Exception as e:
                    runner.log(
                        "warn",
                        f"定时等待期间会话保活失败，将继续等待: {e}",
                    )
                    return True

            scheduler.schedule(
                target_monotonic,
                do_start,
                prewarm_callback=do_prewarm,
                prewarm_lead=PREWARM_LEAD,
                keepalive_callback=do_keepalive,
                keepalive_interval=KEEPALIVE_INTERVAL,
            )
            return {
                "ok": True,
                "scheduled": True,
                "local_trigger": local_trigger_iso,
            }

        scheduled_info = None
        if not runner.start_async(
            default_election_id or "",
            req.tasks,
            req.interval,
            req.threads_interval,
            req.max_retries,
        ):
            raise HTTPException(status_code=409, detail="Task already running")
        return {"ok": True, "scheduled": False}


def _task_has_election_id(task) -> bool:
    if task.type == "course":
        return bool(task.election_id)
    for child in task.children:
        if not _task_has_election_id(child):
            return False
    return True


@app.post("/stop")
def stop():
    global task_epoch, scheduled_info
    with task_lock:
        task_epoch += 1
        scheduled_info = None
        scheduler.stop()
        runner.stop()
    return {"ok": True}


@app.get("/status")
def status():
    global scheduled_info
    is_sched = scheduler.is_scheduled
    with task_lock:
        if is_sched and scheduled_info is not None:
            sched_meta = dict(scheduled_info)
        else:
            if not is_sched:
                scheduled_info = None
            sched_meta = None
    return {
        "running": runner.is_running(),
        "scheduled": is_sched,
        "statuses": runner.get_statuses(),
        "scheduled_info": sched_meta,
        "offset_ms": sync_state.get("offset_ms", 0.0),
    }


@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    await manager.connect(websocket)
    try:
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        manager.disconnect(websocket)


# Serve frontend static files (must be last so API routes take precedence)
app.mount("/", StaticFiles(directory=str(FRONTEND_DIR), html=True), name="frontend")

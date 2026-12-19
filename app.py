import socket
import threading
import time

import uvicorn
import webview

from backend.api import app


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start_server(port: int) -> uvicorn.Server:
    config = uvicorn.Config(
        app,
        host="127.0.0.1",
        port=port,
        log_level="warning",
    )
    server = uvicorn.Server(config)

    def run_server():
        try:
            server.run()
        except Exception as e:
            print(f"服务启动失败: {e}", flush=True)

    thread = threading.Thread(target=run_server, daemon=True)
    print(f"正在启动服务 (http://127.0.0.1:{port}) ...", flush=True)
    thread.start()

    deadline = time.monotonic() + 15
    while True:
        if not thread.is_alive():
            raise RuntimeError("服务进程已退出，无法启动界面")
        if time.monotonic() > deadline:
            raise RuntimeError("等待服务启动超时")
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                break
        except OSError:
            time.sleep(0.05)
    print("服务已就绪，正在打开界面...", flush=True)
    return server


def main():
    port = find_free_port()
    try:
        start_server(port)
    except RuntimeError as e:
        print(f"启动失败: {e}", flush=True)
        return
    window = webview.create_window(
        "Course Elect Terminal",
        f"http://127.0.0.1:{port}",
        width=1400,
        height=900,
        min_size=(1100, 700),
    )
    webview.start()


if __name__ == "__main__":
    main()

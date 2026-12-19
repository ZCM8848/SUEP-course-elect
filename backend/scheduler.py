import threading
import time


class Scheduler:
    def __init__(self):
        self._stop = threading.Event()
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None

    def schedule(
        self,
        target_monotonic: float,
        callback,
        *,
        prewarm_callback=None,
        prewarm_lead: float = 10.0,
        keepalive_callback=None,
        keepalive_interval: float = 300.0,
    ):
        """Wait until target_monotonic time, then call callback().

        Optional prewarm_callback runs once shortly before the target time.
        keepalive_callback runs periodically during long waits.
        """
        with self._lock:
            self._stop.set()
            old_thread = self._thread
        if old_thread is not None and old_thread.is_alive():
            old_thread.join(timeout=2.0)

        with self._lock:
            self._stop = threading.Event()
            stop_event = self._stop
            target = target_monotonic

            def run():
                prewarmed = False
                next_keepalive = time.monotonic() + keepalive_interval

                while not stop_event.is_set():
                    now = time.monotonic()
                    remaining = target - now
                    if remaining <= 0:
                        if not stop_event.is_set():
                            callback()
                        return

                    if (
                        prewarm_callback is not None
                        and not prewarmed
                        and remaining <= prewarm_lead
                    ):
                        prewarmed = True
                        if not stop_event.is_set():
                            try:
                                if prewarm_callback() is False:
                                    return
                            except Exception:
                                pass
                        continue

                    if (
                        not prewarmed
                        and keepalive_callback is not None
                        and now >= next_keepalive
                    ):
                        next_keepalive = now + keepalive_interval
                        if not stop_event.is_set():
                            try:
                                if keepalive_callback() is False:
                                    return
                            except Exception:
                                pass
                        continue

                    stop_event.wait(
                        min(max(target - time.monotonic(), 0.0), 0.05)
                    )

            self._thread = threading.Thread(target=run, daemon=True)
            self._thread.start()

    def stop(self):
        with self._lock:
            self._stop.set()
            thread = self._thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=1.0)

    @property
    def is_scheduled(self) -> bool:
        with self._lock:
            return self._thread is not None and self._thread.is_alive()

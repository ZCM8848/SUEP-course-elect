import copy
import json
import threading
from pathlib import Path

from backend.storage import atomic_write_text, get_data_dir


class Config:
    def __init__(self):
        self._lock = threading.RLock()
        self._data = {}
        self._load()

    @property
    def path(self) -> Path:
        return get_data_dir() / "config.json"

    def _load(self):
        path = self.path
        data = None
        if path.exists():
            try:
                loaded = json.loads(path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    data = loaded
            except Exception:
                data = None

        # One-time compatibility fallback for configs created next to the
        # program by older versions.
        if data is None:
            legacy = Path.cwd() / "config.json"
            try:
                same_file = legacy.exists() and legacy.resolve() == path.resolve()
                if legacy.exists() and not same_file:
                    loaded = json.loads(legacy.read_text(encoding="utf-8"))
                    if isinstance(loaded, dict):
                        self._data = loaded
                        self.save()
                        return
            except Exception:
                pass

        self._data = data if isinstance(data, dict) else {}

    def get(self, key, default=None):
        with self._lock:
            if key not in self._data:
                return default
            return copy.deepcopy(self._data[key])

    def set(self, key, value):
        with self._lock:
            self._data[key] = copy.deepcopy(value)
            self.save()

    def set_many(self, data: dict):
        with self._lock:
            self._data.update(copy.deepcopy(data))
            self.save()

    def snapshot(self) -> dict:
        with self._lock:
            return copy.deepcopy(self._data)

    def save(self):
        with self._lock:
            text = json.dumps(self._data, ensure_ascii=False, indent=2)
            atomic_write_text(self.path, text)


config = Config()

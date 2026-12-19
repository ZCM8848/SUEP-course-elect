import json
import os
import sys
import tempfile
from pathlib import Path

APP_DIR_NAME = "SUEP-course-elect"


def get_data_dir() -> Path:
    override = os.environ.get("SUEP_COURSE_ELECT_DATA_DIR")
    if override:
        base = Path(override).expanduser()
    elif os.name == "nt":
        appdata = os.environ.get("APPDATA")
        root = (
            Path(appdata)
            if appdata
            else Path.home() / "AppData" / "Roaming"
        )
        base = root / APP_DIR_NAME
    elif sys.platform == "darwin":
        base = Path.home() / "Library" / "Application Support" / APP_DIR_NAME
    else:
        root = Path(
            os.environ.get("XDG_CONFIG_HOME") or (Path.home() / ".config")
        )
        base = root / APP_DIR_NAME
    base.mkdir(parents=True, exist_ok=True)
    return base


def atomic_write_text(path: Path, text: str, encoding: str = "utf-8"):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{path.name}.",
        suffix=".tmp",
        dir=str(path.parent),
    )
    try:
        with os.fdopen(fd, "w", encoding=encoding, newline="") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def atomic_write_json(path: Path, data, **kwargs):
    atomic_write_text(
        path,
        json.dumps(data, ensure_ascii=False, **kwargs),
    )

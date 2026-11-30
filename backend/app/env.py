import os
from collections.abc import MutableMapping
from pathlib import Path

from backend.app.db import REPO_ROOT

ENV_PATH = REPO_ROOT / ".env"


def load_env_file(path: Path = ENV_PATH, environ: MutableMapping[str, str] = os.environ) -> None:
    """KEY=value lines into `environ`. A variable that is already set wins."""
    try:
        lines = Path(path).read_text(encoding="utf-8-sig").splitlines()
    except OSError:
        return
    for line in lines:
        line = line.strip().removeprefix("export ")
        key, sep, value = line.partition("=")
        key, value = key.strip(), value.strip()
        if not sep or not key or key.startswith("#"):
            continue
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        environ.setdefault(key, value)

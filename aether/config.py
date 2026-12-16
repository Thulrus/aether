"""Paths and external tool locations."""

import os
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = ROOT / "web"
# AETHER_DATA_DIR / AETHER_CAPTURES_DIR move them (e.g. onto a Docker volume); default: inside the repo
DATA_DIR = Path(os.environ.get("AETHER_DATA_DIR") or ROOT / "data").expanduser()
CAPTURES_DIR = Path(os.environ.get("AETHER_CAPTURES_DIR") or ROOT / "captures").expanduser()
IQ_DIR = CAPTURES_DIR / "iq"
DB_PATH = DATA_DIR / "aether.db"

for d in (DATA_DIR, CAPTURES_DIR, IQ_DIR):
    d.mkdir(parents=True, exist_ok=True)


def tool(name: str) -> str | None:
    """Find an external binary on PATH or in ~/go/bin."""
    found = shutil.which(name)
    if found:
        return found
    go_bin = Path(os.path.expanduser("~/go/bin")) / name
    return str(go_bin) if go_bin.exists() else None


# Ports used for rtl_tcp by the missions that need it (localhost only).
RTL_TCP_PORT_SPECTRUM = 12341
RTL_TCP_PORT_METERS = 12342

RECORD_LIMIT_BYTES = 500 * 1024 * 1024

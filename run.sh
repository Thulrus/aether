#!/usr/bin/env bash
# Start AETHER.  ./run.sh            -> http://localhost:8433
#                ./run.sh --host 0.0.0.0   (reachable from your LAN/Tailscale — no auth!)
cd "$(dirname "$0")" && exec .venv/bin/python -m aether "$@"

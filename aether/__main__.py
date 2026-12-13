"""Run AETHER:  python -m aether [--host 127.0.0.1] [--port 8433]"""

import argparse

import uvicorn


def main():
    ap = argparse.ArgumentParser(prog="aether", description="AETHER signals console")
    ap.add_argument("--host", default="127.0.0.1",
                    help="bind address (default 127.0.0.1; use 0.0.0.0 to allow your LAN — no auth!)")
    ap.add_argument("--port", type=int, default=8433)
    args = ap.parse_args()
    print(f"\n  AETHER  ▸  http://{'localhost' if args.host in ('127.0.0.1', '0.0.0.0') else args.host}:{args.port}\n")
    uvicorn.run("aether.server:api", host=args.host, port=args.port, log_level="warning",
                ws_max_size=1 << 20, timeout_graceful_shutdown=3)


if __name__ == "__main__":
    main()

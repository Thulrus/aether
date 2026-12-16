# AETHER in a container, for a server that reads the dongle over the network (radio.mode = remote).
# See docs/REMOTE-RADIO.md and deploy/compose.yaml. Build context: the repo root.

# ---- rtlamr (Go) ------------------------------------------------------------
FROM golang:1.25-trixie AS rtlamr
RUN CGO_ENABLED=0 GOBIN=/out go install github.com/bemasher/rtlamr@latest

# ---- dump1090-fa (GPL; a separate program): ADS-B from IQ on stdin, for the remote radio --------
# Built without any SDR drivers: AETHER feeds it rtl_tcp samples (1090 MHz, 2.4 Msps) on stdin.
FROM debian:trixie-slim AS dump1090
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    build-essential git ca-certificates pkg-config libncurses-dev zlib1g-dev
RUN git clone --depth 1 https://github.com/flightaware/dump1090.git /src && cd /src \
 && make -j4 RTLSDR=no BLADERF=no HACKRF=no LIMESDR=no SOAPYSDR=no dump1090

# ---- app --------------------------------------------------------------------
FROM python:3.13-slim-trixie
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends rtl-433 direwolf tzdata libncurses6 \
 && rm -rf /var/lib/apt/lists/*
# The meter protocols AETHER relies on must be there under the numbers and names the dev host's rtl_433 uses.
RUN rtl_433 -R help 2>&1 | grep -E '^\s*\[(149|154|160|161|228)\]' | tee /tmp/proto \
 && grep -q '\[149\]  ERT Standard Consumption Message (SCM)' /tmp/proto \
 && grep -q '\[154\]  Standard Consumption Message Plus (SCMplus)' /tmp/proto \
 && grep -q '\[160\]  ERT Interval Data Message (IDM)' /tmp/proto \
 && grep -q '\[161\]  ERT Interval Data Message (IDM) for Net Meters' /tmp/proto \
 && grep -q '\[228\]  Neptune R900 flow meters' /tmp/proto
COPY --from=rtlamr /out/rtlamr /usr/local/bin/rtlamr
COPY --from=dump1090 /src/dump1090 /usr/local/bin/dump1090
RUN dump1090 --help >/dev/null 2>&1

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY aether/ aether/
COPY web/ web/
# DEPLOYED: the commit deploy-app.sh shipped (the glob may match nothing on a plain build)
COPY requirements.txt DEPLOYED* ./

RUN useradd --uid 1000 --create-home aether && mkdir -p /data /captures && chown aether:aether /data /captures
USER aether
ENV AETHER_DATA_DIR=/data AETHER_CAPTURES_DIR=/captures PYTHONUNBUFFERED=1
EXPOSE 8433
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8433/api/status', timeout=4)"
CMD ["python", "-m", "aether", "--host", "0.0.0.0", "--port", "8433"]

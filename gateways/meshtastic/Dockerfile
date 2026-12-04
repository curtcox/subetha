# SubEtha <-> Meshtastic / LoRa gateway.
# Build from the repository root:
#   docker build -f gateways/meshtastic/Dockerfile -t subetha-meshtastic .
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /src
COPY sdk/python /src/sdk/python
COPY gateways/meshtastic /src/gateways/meshtastic
RUN pip install /src/sdk/python "/src/gateways/meshtastic[radio]" \
 && rm -rf /src

COPY gateways/meshtastic/docker/gateway.toml /config/gateway.toml

RUN useradd --system --home-dir /data --uid 10001 gateway \
 && mkdir -p /data \
 && chown -R gateway /data /config
USER gateway

VOLUME ["/data"]
EXPOSE 8080

ENTRYPOINT ["subetha-meshtastic"]
CMD ["--config", "/config/gateway.toml"]

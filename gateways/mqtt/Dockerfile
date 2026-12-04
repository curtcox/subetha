# SubEtha <-> MQTT gateway.
# Build from the repository root:
#   docker build -f gateways/mqtt/Dockerfile -t subetha-mqtt .
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /src
COPY sdk/python /src/sdk/python
COPY gateways/mqtt /src/gateways/mqtt
RUN pip install /src/sdk/python "/src/gateways/mqtt[mqtt]" \
 && rm -rf /src

COPY gateways/mqtt/docker/gateway.toml /config/gateway.toml

RUN useradd --system --home-dir /data --uid 10001 gateway \
 && mkdir -p /data \
 && chown -R gateway /data /config
USER gateway

VOLUME ["/data"]
EXPOSE 8080

ENTRYPOINT ["subetha-mqtt"]
CMD ["--config", "/config/gateway.toml"]

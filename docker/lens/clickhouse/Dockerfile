# ClickHouse for LiteLLM Lens: the release the Lens 0.15.0 Compose file pins, with
# the two configuration files that file mounts. Lens supports one ClickHouse
# server with its embedded Keeper. Move this pin only together with the Lens pin,
# to the release that Lens version names (docker/lens/Dockerfile).
FROM docker.io/clickhouse/clickhouse-server:26.9.6.6@sha256:eb4870e7ca7ed70c259eebfcfbee6cf797017f6b5436c2926bbbfe3d4d28486e
COPY config.d/lens-keeper.xml config.d/lens-logging.xml /etc/clickhouse-server/config.d/
# The Ubuntu packages of the base image that have a fixed High finding (Trivy,
# December 10, 2026). Only these are upgraded; ClickHouse itself is unchanged.
# Drop a package from the list when a newer base image carries its fix.
RUN apt-get update \
    && apt-get install -y --no-install-recommends --only-upgrade apt libc-bin libc6 libssl3 locales openssl \
    && rm -rf /var/lib/apt/lists/*
# The image's own user `clickhouse`. The entrypoint needs no root: the data
# directory already belongs to this user (a named volume, or the host directory
# the stack prepares).
USER 101:101

# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# Switchyard source and plugin are pinned together, at the v0.4.0 release
# commit. Keep the archive checksum and revision in sync when upgrading.
# Upstream sources retain Apache-2.0. Switchyard's rust-toolchain.toml selects
# the Rust 1.99 channel, and rustup installs it during the build whatever the
# image ships, so the builder image stays on 1.99 and not on a newer release.
FROM public.ecr.aws/docker/library/rust:1.100.1-slim-bookworm@sha256:e7e97f5b70b6b2ddad4aa07a235d2cf56863618ea254483aebf9e93fbac6f3bc AS switchyard-builder
RUN apt-get update \
    && apt-get install --yes --no-install-recommends patchelf python3 python3-pip python3-venv \
    && rm -rf /var/lib/apt/lists/*
RUN python3 -m venv /opt/maturin \
    && /opt/maturin/bin/pip install --no-cache-dir maturin==1.16.0
ADD --checksum=sha256:0abcbdadbd45fd5416b0548aae0a69767181d056151ceb289c846c6e890cc876 https://codeload.github.com/NVIDIA-NeMo/Switchyard/tar.gz/5386e20657a9a5e43bf6e4ba1895c1db5b68ea23 /tmp/switchyard.tar.gz
WORKDIR /src
# The upstream Cargo.lock pins crates that have published advisories. Move each
# one to its first fixed release before the --locked build, and delete a line
# once the pinned Switchyard lockfile has that version or later. rustls 0.23.46
# needs aws-lc-rs 1.18 or later; pinning the aws-lc versions keeps rebuilds
# identical. PyO3 stays on 0.28 because 0.29 needs upstream manifest changes.
RUN tar -xzf /tmp/switchyard.tar.gz --strip-components=1 \
    && cargo update --package rustls --precise 0.23.46 \
    && cargo update --package aws-lc-rs --precise 1.19.0 \
    && cargo update --package aws-lc-sys --precise 0.47.0 \
    && cargo update --package rustls-webpki --precise 0.103.16 \
    && cargo update --package quinn-proto --precise 0.11.18 \
    && cargo update --package h2 --precise 0.4.16 \
    && cargo update --package webpki-root-certs --precise 1.0.10 \
    && /opt/maturin/bin/maturin build --release --locked \
       --compatibility manylinux_2_34 --out /wheels --interpreter /usr/bin/python3
# uv comes from PyPI, checked against the hashes in requirements-uv.txt.
COPY requirements-uv.txt /tmp/requirements-uv.txt
RUN /opt/maturin/bin/pip install --no-cache-dir --require-hashes --only-binary :all: \
    -r /tmp/requirements-uv.txt

# Empty unless the build passes --build-context brand=<directory>.
FROM scratch AS brand

FROM ghcr.io/berriai/litellm:v1.113.1@sha256:e66ca4822ce39747f4e27137370bc426d49432d5f0097ea23dfc4aafa4980aab
# The 1.113.1 base ships every Wolfi package at or above the versions this
# file used to require, so there is no `apk add --upgrade` line. If a scan
# finds a fixed Wolfi package, add one with minimum versions (as root, then
# back to nonroot); a full `apk upgrade` would replace the rest of the base.
# Node.js and the openssl command stay: LiteLLM's Prisma CLI needs both to
# migrate and reach the PostgreSQL database behind the Admin UI, keys, teams,
# and spend. The base runs as `nonroot` (uid 65532), which owns /app; the
# steps below and the gateway run as that user.
RUN node --version && openssl version && test "$(id -u)" = 65532
# uv is mounted only for the install steps, so it does not ship in the runtime image.
# Replace vulnerable Python packages with the hashed wheels in
# requirements-cve-patches.txt and remove the optional Datadog tracer, which
# LiteLLM imports only when USE_DDTRACE is set. Then fail the build on any
# `uv pip check` conflict except the base image's own one (litellm-admin-mcp pins mcp 2.2.0, LiteLLM ships 2.3.0).
RUN --mount=type=bind,from=switchyard-builder,source=/opt/maturin/bin/uv,target=/usr/local/bin/uv \
    --mount=type=bind,source=requirements-cve-patches.txt,target=/tmp/requirements-cve-patches.txt \
    uv pip install --no-cache --python /app/.venv/bin/python --no-deps --require-hashes --no-build \
       -r /tmp/requirements-cve-patches.txt \
    && uv pip uninstall --python /app/.venv/bin/python ddtrace \
    && { uv pip check --python /app/.venv/bin/python > /tmp/pip-check.txt 2>&1 || true; } \
    && cat /tmp/pip-check.txt \
    && grep -Eq '^Checked [0-9]+ packages?' /tmp/pip-check.txt \
    && if grep '^The package' /tmp/pip-check.txt | grep -v '^The package `litellm-admin-mcp` requires `mcp=='; then \
         echo 'uv pip check reported a conflict other than litellm-admin-mcp/mcp' >&2; exit 1; \
       fi \
    && rm /tmp/pip-check.txt
RUN --mount=type=bind,from=switchyard-builder,source=/opt/maturin/bin/uv,target=/usr/local/bin/uv \
    --mount=type=bind,from=switchyard-builder,source=/wheels,target=/wheels \
    uv pip install --no-cache --python /app/.venv/bin/python --no-deps /wheels/*.whl
COPY --from=switchyard-builder /src/examples/litellm/src /app/switchyard-plugin/src
COPY --from=switchyard-builder /src/LICENSE /src/NOTICE /usr/share/licenses/switchyard/
# The gateway wrapper routes multi-model groups with Switchyard and passes
# single-model baseline groups through unchanged.
COPY switchyard_gateway /app/switchyard-gateway/switchyard_gateway
ENV PYTHONPATH=/app/switchyard-plugin/src:/app/switchyard-gateway
# Use the cost map bundled in the pinned image so routing and model limits
# don't change with a remote file, on every run path.
ENV LITELLM_LOCAL_MODEL_COST_MAP=True
# Fail the build if the pieces do not import together on LiteLLM 1.113.1. The
# Switchyard plugin declares litellm==1.102.0; its wheel is installed with
# --no-deps so the base image's LiteLLM stays, and the in-image tests and
# test/plugin_e2e.py are what prove the plugin works on this release.
RUN python -c "from importlib.metadata import version; from switchyard.libsy import algorithms; from switchyard_litellm import StageRoutingPlugin, SwitchyardRoutingPlugin; from switchyard_gateway import MultiCandidateRouting; assert version('litellm') == '1.113.1'; SwitchyardRoutingPlugin(algorithms.random()); MultiCandidateRouting(StageRoutingPlugin(picker='efficient_first', confidence_threshold=0.5))"
# Brand assets for the Admin UI. They live in assets/brand at the repository
# root and reach the build as the named context `brand`:
#   docker build --build-context brand=assets/brand -t afxm-llm-gateway:local docker/gateway
# Compose and the CDK stack pass it. Without it the stage below is used, the
# directory is empty, and the UI shows LiteLLM's default logo.
COPY --from=brand / /app/brand/
# Provider and model logos in the model list of the Chat page: one script, added
# to each page of the Admin UI (switchyard_gateway/ui_patch.py says why). The
# build fails when a UI directory or its Chat page is not where it was: the one in
# the package, and the copy LiteLLM serves as a non-root user.
COPY ui/chat-model-logos.js /app/switchyard-gateway/ui/chat-model-logos.js
RUN python /app/switchyard-gateway/switchyard_gateway/ui_patch.py /app/switchyard-gateway/ui/chat-model-logos.js \
      /app/.venv/lib/python3.13/site-packages/litellm/proxy/_experimental/out /var/lib/litellm/ui
COPY --chmod=755 start.sh /app/gateway-start.sh
# The base image already runs as this user; stating it keeps the image non-root
# if a later base forgets to, and lets scanners see it.
USER 65532:65532
EXPOSE 4000
ENTRYPOINT ["/app/gateway-start.sh"]

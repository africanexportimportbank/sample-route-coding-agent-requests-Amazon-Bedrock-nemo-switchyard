#!/usr/bin/env bash
# Render assets/brand/afrxm.svg to assets/brand/afrxm.png (10x, transparent).
#
# LiteLLM serves a local logo only when the file is PNG, JPEG, GIF, WebP, or
# ICO, checked by its first bytes, so the Admin UI cannot use the SVG itself.
# The PNG is the same artwork, generated here and committed; run this again
# when the SVG changes. Needs docker or podman; nothing is installed on the host.
set -euo pipefail

cd "$(dirname "$0")/.." || exit 1

cli="${CONTAINER_CLI:-}"
if [ -z "$cli" ]; then
  if command -v docker >/dev/null 2>&1; then cli=docker; else cli=podman; fi
fi
# CairoSVG is pinned by version; the result is committed, so the build never runs this.
image='public.ecr.aws/docker/library/python:3.13-slim'
"$cli" run --rm -v "$PWD/assets/brand:/brand" "$image" sh -c '
  apt-get -qq update >/dev/null && apt-get -qq install -y --no-install-recommends libcairo2 >/dev/null &&
  pip install --quiet --disable-pip-version-check --root-user-action=ignore cairosvg==2.8.2 &&
  python -c "import cairosvg; cairosvg.svg2png(url=\"/brand/afrxm.svg\", write_to=\"/brand/afrxm.png\", scale=10)"'
echo "Wrote assets/brand/afrxm.png"

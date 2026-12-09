#!/usr/bin/env bash
# Render assets/brand/afrxm.svg to assets/brand/afrxm.png (10x, transparent).
#
# LiteLLM serves a local logo only when the file is PNG, JPEG, GIF, WebP, or
# ICO, checked by its first bytes, so the Admin UI cannot use the SVG itself.
# The PNG is the same artwork, generated here and committed; run this again
# when the SVG changes. Needs docker or podman; nothing is installed on the host.
#
#   scripts/render-brand.sh
#
# Environment:
#   CONTAINER_CLI   docker or podman (default: docker when present, else podman)
set -euo pipefail

case "${1:-}" in
  "") ;;
  -h | --help)
    sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
  *)
    echo "Unknown option: $1 (try --help)" >&2
    exit 2
    ;;
esac

cd "$(dirname "$0")/.." || exit 1

cli="${CONTAINER_CLI:-}"
if [ -z "$cli" ]; then
  if command -v docker >/dev/null 2>&1; then cli=docker; else cli=podman; fi
fi
# CairoSVG is pinned by version; the result is committed, so the build never runs this.
image='public.ecr.aws/docker/library/python:3.13-slim@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7'
"$cli" run --rm -v "$PWD/assets/brand:/brand" "$image" sh -c '
  apt-get -qq update >/dev/null && apt-get -qq install -y --no-install-recommends libcairo2 >/dev/null &&
  pip install --quiet --disable-pip-version-check --root-user-action=ignore cairosvg==2.8.2 &&
  python -c "import cairosvg; cairosvg.svg2png(url=\"/brand/afrxm.svg\", write_to=\"/brand/afrxm.png\", scale=10)"'
echo "Wrote assets/brand/afrxm.png"

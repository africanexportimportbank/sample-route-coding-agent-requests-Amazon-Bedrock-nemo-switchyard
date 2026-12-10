#!/usr/bin/env bash
# Writes .env.lens: the secrets and addresses of the local `lens` Compose profile
# (LiteLLM Lens and its ClickHouse beside the gateway). The values are generated
# here, written to the file only, and never printed. Makes no AWS call.
#
#   scripts/lens-env.sh                 # create .env.lens; refuses to replace one
#   scripts/lens-env.sh --force         # replace it (the local Lens data must go too)
#   scripts/lens-env.sh --file PATH     # another file
#
# The file is gitignored (.env.*) and readable by you only. A new ClickHouse
# password does not open an existing volume: after --force, remove the volume
# `clickhouse-data` of the Compose project.
set -euo pipefail

cd "$(dirname "$0")/.." || exit 1

file=.env.lens
force=false
while [ $# -gt 0 ]; do
  case "$1" in
    --force) force=true; shift ;;
    --file)
      [ $# -ge 2 ] && [ -n "$2" ] || { echo "--file needs a value" >&2; exit 2; }
      file="$2"; shift 2 ;;
    -h | --help) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1 (try --help)" >&2; exit 2 ;;
  esac
done

command -v openssl >/dev/null || { echo "openssl is required" >&2; exit 1; }
if [ -e "$file" ] && ! "$force"; then
  echo "$file exists; it was not changed (use --force to replace it)" >&2
  exit 1
fi

umask 077
tmp="$(mktemp "${file}.XXXXXX")"
trap 'rm -f "$tmp"' EXIT
{
  printf '# Local LiteLLM Lens (scripts/lens-env.sh). Never commit this file.\n'
  # Shared by the gateway and Lens: the service credential and the signing key.
  printf 'LITELLM_LENS_SERVICE_TOKEN=%s\n' "$(openssl rand -hex 32)"
  printf 'LENS_GATEWAY_SECRET=%s\n' "$(openssl rand -hex 32)"
  # Lens only: its administrator token and the ClickHouse password.
  printf 'LENS_ADMIN_TOKEN=%s\n' "$(openssl rand -hex 32)"
  printf 'CLICKHOUSE_PASSWORD=%s\n' "$(openssl rand -hex 32)"
  # Setting the address is what turns Lens on in the gateway.
  printf 'LITELLM_LENS_URL=http://lens:4318\n'
  # Agent traces carry prompts and replies; the gateway refuses them unless this is true.
  printf 'LENS_STORE_CONTENT=false\n'
} >"$tmp"
mv "$tmp" "$file"
trap - EXIT
chmod 600 "$file"
echo "Wrote $file (six settings; the values are not shown)."

#!/usr/bin/env bash
# Move every dependency and pinned image in the repository to its newest
# release, then run the full sanity check.
#
#   scripts/bump-deps.sh                    # bump everything, then scripts/sanity-check.sh
#   scripts/bump-deps.sh --check            # report what would move; change nothing
#   scripts/bump-deps.sh --quick            # sanity check without the image
#   scripts/bump-deps.sh --skip-sanity      # bump only
#   scripts/bump-deps.sh --litellm v1.113.1 # also move the LiteLLM base image
#
# What moves:
#   npm packages     package.json and yarn.lock (the reject list of .ncurc.yml,
#                    typescript, eslint, @eslint/js and @types/node, stays on
#                    its major version, as in .github/dependabot.yml)
#   Yarn             the release in .yarn/releases, .yarnrc.yml, packageManager
#   Python pins      requirements-*.in to the newest PyPI release, then the
#                    hashed .txt files with uv; the maturin pin
#   Images           rust and Trivy tags and digests; digests of the Dockerfile
#                    frontend and of PostgreSQL (its major matches RDS)
#   CI               GitHub Actions commits and the gitleaks version
#
# What does not move on its own, because each needs a review of the wrapper or
# of the patch lists (CONTRIBUTING.md, "Bumping pinned images and packages"):
# the LiteLLM base image (use --litellm), the Switchyard commit, the
# `cargo update --precise` lines, and the `apk add` version floors.
#
# Nothing here deploys, commits, or calls AWS. Review `git diff` afterwards.
set -euo pipefail

cd "$(dirname "$0")/.." || exit 1

check=false
sanity=true
sanity_arguments=()
litellm=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --check) check=true ;;
    --skip-sanity) sanity=false ;;
    --quick) sanity_arguments+=(--quick) ;;
    --litellm)
      litellm="${2:?--litellm takes a tag such as v1.113.1}"
      shift
      ;;
    -h | --help)
      sed -n '2,27p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "Unknown option: $1 (try --help)" >&2
      exit 2
      ;;
  esac
  shift
done

cache="${SANITY_CACHE:-$HOME/.cache/afxm-llm-gateway}"
# The packages that stay on their major version: the reject list of .ncurc.yml.
held="$(sed -n "/^reject:/,/^[^ ]/s/^ *- *['\"]\\{0,1\\}\\([^'\"]*\\)['\"]\\{0,1\\} *$/\\1/p" .ncurc.yml | paste -sd, -)"
[ -n "$held" ] || {
  echo '.ncurc.yml has no reject list.' >&2
  exit 1
}
write=()
"$check" || write=(--write)
pins=(python3 scripts/bump_pins.py)

section() { printf '\n== %s\n' "$1"; }

ncu() {
  if command -v ncu >/dev/null 2>&1; then
    command ncu "$@"
  else
    yarn dlx --quiet npm-check-updates "$@"
  fi
}

section 'npm packages'
upgrade=()
"$check" || upgrade=(--upgrade)
# .ncurc.yml rejects the held packages; the second run lifts that to move them
# within their major version.
ncu ${upgrade[@]+"${upgrade[@]}"}
ncu ${upgrade[@]+"${upgrade[@]}"} --target minor --filter "$held" --reject ''

section 'Yarn'
current_yarn="$(yarn --version)"
latest_yarn="$(yarn npm info @yarnpkg/cli-dist --fields version --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["version"])')"
if [ "$current_yarn" = "$latest_yarn" ]; then
  echo "  yarn $current_yarn is current"
elif "$check"; then
  echo "  yarn $current_yarn -> $latest_yarn"
else
  yarn set version "$latest_yarn"
fi
if ! "$check"; then
  yarn install
  yarn dedupe
fi

section 'Python pins'
"${pins[@]}" python ${write[@]+"${write[@]}"}
if ! "$check"; then
  # uv at the version the image build uses, installed once outside the repository.
  uv_pin="$(grep -E '^uv==' docker/gateway/requirements-uv.in)"
  uv="$cache/${uv_pin/==/-}/bin/uv"
  if [ ! -x "$uv" ]; then
    python3 -m venv "$(dirname "$(dirname "$uv")")"
    "$(dirname "$uv")/pip" install --quiet "$uv_pin"
  fi
  (
    cd docker/gateway
    "$uv" pip compile requirements-cve-patches.in --no-deps --generate-hashes --universal \
      --python-version 3.13 --quiet -o requirements-cve-patches.txt
    "$uv" pip compile requirements-uv.in --no-deps --generate-hashes --universal \
      --python-version 3.11 --quiet -o requirements-uv.txt
  )
  echo '  compiled requirements-cve-patches.txt and requirements-uv.txt'
fi

section 'Images'
if [ -n "$litellm" ]; then
  "${pins[@]}" images ${write[@]+"${write[@]}"} --litellm "$litellm"
else
  "${pins[@]}" images ${write[@]+"${write[@]}"}
fi

section 'CI'
"${pins[@]}" ci ${write[@]+"${write[@]}"}

section 'By hand'
# The Dockerfile may have no `apk add` floor at all: no match is not an error.
floors="$({ grep -Eo "'[a-z0-9.+-]+>=[^']+'" docker/gateway/Dockerfile || true; } | tr '\n' ' ')"
printf '  apk floors: %s\n' "${floors:-none}"
grep -Eo 'cargo update --package [a-z0-9-]+ --precise [0-9.]+' docker/gateway/Dockerfile |
  sed 's/cargo update --package /  crate pin: /; s/ --precise / /'
echo '  Drop a floor or a crate pin once the base image or Cargo.lock ships that version.'

if "$check"; then
  exit 0
fi

section 'Changed files'
git status --short

if "$sanity"; then
  exec scripts/sanity-check.sh ${sanity_arguments[@]+"${sanity_arguments[@]}"}
fi

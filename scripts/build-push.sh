#!/usr/bin/env bash
# Build the gateway image, scan it, and push it to the Amazon ECR repository
# that the registry stack (AfxmLlmGatewayRegistry-<envName>) owns. Deploy the
# gateway stack afterwards with -c imageTag=<the tag this prints>.
#
#   scripts/build-push.sh            # build, scan, log in, push
#   scripts/build-push.sh --dry-run  # build and scan only: no AWS call, no login, no push
#   scripts/build-push.sh --image lens        # the mirrored Lens image (docker/lens)
#   scripts/build-push.sh --image clickhouse  # ClickHouse for Lens (docker/lens/clickhouse)
#
# The Lens images go to the repositories beside the gateway's (.../lens and
# .../clickhouse) under the same tag, so one tag names the three images of a
# deployment with enableLens=true.
#
# The image is pushed only when the Trivy scan finds no High or Critical
# vulnerability that has a fix. The script never creates the repository and
# never prints a credential.
#
# Environment:
#   AWS_PROFILE, AWS_REGION  credentials and Region (default eu-west-1)
#   REGISTRY          registry host (default <account>.dkr.ecr.<region>.amazonaws.com,
#                     the account read with `aws sts get-caller-identity`)
#   IMAGE_NAME        repository name (default afxm-llm-gateway/gateway, or
#                     afxm-llm-gateway/lens and afxm-llm-gateway/clickhouse with --image)
#   TAG               image tag (default: the short git SHA of HEAD); never `latest`
#   ALLOW_DIRTY=1     build from a working tree with uncommitted changes
#   PLATFORM          image platform (default linux/arm64)
#   CPU_ARCHITECTURE  arm64 or x86_64; x86_64 selects linux/amd64 unless PLATFORM is set
#   CONTAINER_CLI     docker or podman (default: docker when present, else podman)
#   SANITY_CACHE      where the image archive for the scan goes
#                     (default ~/.cache/afxm-llm-gateway; must be shared with the
#                     container VM on macOS, which the home directory is)
set -euo pipefail

cd "$(dirname "$0")/.."

fail() {
  echo "build-push: $*" >&2
  exit 1
}

dry_run=false
which_image=gateway
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) dry_run=true; shift ;;
    --image)
      [ $# -ge 2 ] || { echo "--image needs a value: gateway, lens, or clickhouse" >&2; exit 2; }
      which_image="$2"; shift 2 ;;
    -h | --help)
      sed -n '2,32p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "Unknown option: $1 (try --help)" >&2
      exit 2
      ;;
  esac
done
case "$which_image" in
  gateway) build_arguments=(--build-context brand=assets/brand docker/gateway) ;;
  lens) build_arguments=(docker/lens) ;;
  clickhouse) build_arguments=(docker/lens/clickhouse) ;;
  *) echo "--image must be gateway, lens, or clickhouse, got $which_image" >&2; exit 2 ;;
esac

trivy_image='public.ecr.aws/aquasecurity/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36'
cache="${SANITY_CACHE:-$HOME/.cache/afxm-llm-gateway}"
region="${AWS_REGION:-${AWS_DEFAULT_REGION:-eu-west-1}}"
image_name="${IMAGE_NAME:-afxm-llm-gateway/$which_image}"

cli="${CONTAINER_CLI:-}"
if [ -z "$cli" ]; then
  if command -v docker >/dev/null 2>&1; then
    cli=docker
  elif command -v podman >/dev/null 2>&1; then
    cli=podman
  else
    fail 'needs docker or podman on PATH (or CONTAINER_CLI)'
  fi
fi

case "${CPU_ARCHITECTURE:-arm64}" in
  arm64) default_platform=linux/arm64 ;;
  x86_64) default_platform=linux/amd64 ;;
  *) fail "CPU_ARCHITECTURE must be arm64 or x86_64, got ${CPU_ARCHITECTURE}" ;;
esac
platform="${PLATFORM:-$default_platform}"

# --- tag: one commit, one image --------------------------------------------------
if [ -n "$(git status --porcelain)" ] && [ "${ALLOW_DIRTY:-}" != 1 ]; then
  fail 'the working tree has uncommitted changes, so the commit SHA would not name this image. Commit them, or set ALLOW_DIRTY=1.'
fi
tag="${TAG:-$(git rev-parse --short HEAD)}"
if [ "$tag" = latest ] || ! [[ "$tag" =~ ^([0-9a-f]{7,40}|v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z][0-9A-Za-z.-]*)?)$ ]]; then
  fail "TAG \"$tag\" must be a git commit SHA (7 to 40 hex digits) or a version such as 1.2.3, and never latest"
fi

# --- registry ---------------------------------------------------------------------
registry="${REGISTRY:-}"
if [ -z "$registry" ]; then
  if "$dry_run"; then
    # A placeholder: a dry run makes no AWS call and pushes nothing.
    registry="000000000000.dkr.ecr.$region.amazonaws.com"
  else
    command -v aws >/dev/null 2>&1 || fail 'needs the aws CLI on PATH (or set REGISTRY)'
    account="$(aws sts get-caller-identity --query Account --output text)" ||
      fail 'could not read the AWS account. Check AWS_PROFILE and your credentials, or set REGISTRY.'
    registry="$account.dkr.ecr.$region.amazonaws.com"
  fi
fi
# Checked before the build, which takes minutes. A dry run pushes nowhere and takes any registry name.
if ! "$dry_run"; then
  [[ "$registry" =~ ^([0-9]{12})\.dkr\.ecr\.([a-z0-9-]+)\.amazonaws\.com$ ]] ||
    fail "REGISTRY \"$registry\" is not an Amazon ECR registry (<account>.dkr.ecr.<region>.amazonaws.com)"
  registry_account="${BASH_REMATCH[1]}"
  registry_region="${BASH_REMATCH[2]}"
fi
[[ "$image_name" =~ ^[a-z0-9]+([._/-][a-z0-9]+)*$ ]] || fail "IMAGE_NAME \"$image_name\" is not a repository name"
reference="$registry/$image_name:$tag"

# --- build ------------------------------------------------------------------------
printf '== Build %s (%s)\n' "$reference" "$platform"
"$cli" build --platform "$platform" -t "$reference" "${build_arguments[@]}"

# --- scan, before any push ----------------------------------------------------------
printf '\n== Trivy scan (High and Critical with a fix)\n'
mkdir -p "$cache"
# One archive per run: pushes of the three images may run side by side on one cache directory.
archive="$cache/push-image-$$.tar"
rm -f "$archive"
trap 'rm -f "$archive"' EXIT
"$cli" save -o "$archive" "$reference"
if ! "$cli" run --rm -v "$archive:/image.tar:ro" "$trivy_image" \
  image --input /image.tar --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 --quiet; then
  fail "the scan found a High or Critical vulnerability with a fix (or could not run). $reference was not pushed."
fi

if "$dry_run"; then
  printf '\nDry run: built and scanned %s; nothing was pushed.\n' "$reference"
  printf 'tag=%s\n' "$tag"
  exit 0
fi

# --- push -------------------------------------------------------------------------
command -v aws >/dev/null 2>&1 || fail 'needs the aws CLI on PATH to log in to Amazon ECR'

# The registry stack owns the repository; this script never creates it.
if ! aws ecr describe-repositories --region "$registry_region" --registry-id "$registry_account" \
  --repository-names "$image_name" --query 'repositories[0].repositoryName' --output text >/dev/null; then
  fail "the repository $image_name was not found in $registry (or the caller may not read it). Deploy the registry stack first: yarn cdk deploy AfxmLlmGatewayRegistry-<envName> ..."
fi

digest_of_tag() {
  aws ecr describe-images --region "$registry_region" --registry-id "$registry_account" \
    --repository-name "$image_name" --image-ids "imageTag=$tag" \
    --query 'imageDetails[0].imageDigest' --output text 2>/dev/null
}

# Tags are immutable: a tag that exists already names the image of this commit.
if digest="$(digest_of_tag)" && [[ "$digest" == sha256:* ]]; then
  printf '\n== %s is already in the repository; not pushed again\n' "$reference"
else
  printf '\n== Push %s\n' "$reference"
  # The password goes from one command to the other on standard input.
  aws ecr get-login-password --region "$registry_region" |
    "$cli" login --username AWS --password-stdin "$registry" >/dev/null
  "$cli" push "$reference"
  digest="$(digest_of_tag)" || fail "pushed $reference, but could not read its digest"
  [[ "$digest" == sha256:* ]] || fail "pushed $reference, but Amazon ECR returned no digest for it"
fi

printf '\ntag=%s\ndigest=%s\nimage=%s@%s\n' "$tag" "$digest" "$registry/$image_name" "$digest"
printf 'Next: yarn cdk deploy AfxmLlmGateway-<envName> ... -c imageTag=%s\n' "$tag"
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  printf 'tag=%s\ndigest=%s\n' "$tag" "$digest" >>"$GITHUB_OUTPUT"
fi

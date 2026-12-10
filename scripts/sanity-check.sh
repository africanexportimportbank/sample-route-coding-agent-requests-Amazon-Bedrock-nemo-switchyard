#!/usr/bin/env bash
# Every check CI runs, on this machine, with one summary at the end.
#
#   scripts/sanity-check.sh            # everything, including the image
#   scripts/sanity-check.sh --quick    # no image work: lint, types, tests, synth, cfn-lint, doc and workflow lint
#   scripts/sanity-check.sh --no-build # use the image that is already built
#
# It never deploys and makes no AWS call and no model call: synth runs offline
# against a placeholder account, and the image tests use a local mock provider.
#
# Environment:
#   CONTAINER_CLI   docker or podman (default: docker when present, else podman)
#   GATEWAY_IMAGE   image tag to build and test (default afxm-llm-gateway:local)
#   SANITY_CACHE    where helper tools and the image archive go
#                   (default ~/.cache/afxm-llm-gateway; must be shared with the
#                   container VM on macOS, which the home directory is)
set -uo pipefail

cd "$(dirname "$0")/.." || exit 1

quick=false
build=true
for argument in "$@"; do
  case "$argument" in
    --quick) quick=true ;;
    --no-build) build=false ;;
    -h | --help)
      sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "Unknown option: $argument (try --help)" >&2
      exit 2
      ;;
  esac
done

image="${GATEWAY_IMAGE:-afxm-llm-gateway:local}"
cache="${SANITY_CACHE:-$HOME/.cache/afxm-llm-gateway}"
trivy_image='public.ecr.aws/aquasecurity/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36'
shellcheck_image='docker.io/koalaman/shellcheck:v0.12.0@sha256:58f379f5dc85dd049c9795f66706745f7cf9c8638f5149f4a5b87c0d42de4149'
actionlint_image='docker.io/rhysd/actionlint:1.7.12@sha256:b1934ee5f1c509618f2508e6eb47ee0d3520686341fec936f3b79331f9315667'
markdownlint_image='docker.io/davidanson/markdownlint-cli2:v0.24.2@sha256:c768e94d8bb161c449bde28f60656929ca1f02c3010a405f65c9cac71563a889'
lychee_image='docker.io/lycheeverse/lychee:0.24.2@sha256:e2d19e57cf6ab037026f20b8e449a1f30d9d7f81eef4194763aab2eab20bd28d'
gitleaks_image='docker.io/zricethezav/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f'
certificate='arn:aws:acm:eu-west-1:123456789012:certificate/11111111-2222-3333-4444-555555555555'
mkdir -p "$cache"

cli="${CONTAINER_CLI:-}"
if [ -z "$cli" ]; then
  if command -v docker >/dev/null 2>&1; then
    cli=docker
  elif command -v podman >/dev/null 2>&1; then
    cli=podman
  fi
fi

passed=()
failed=()
skipped=()

# step <name> <command...>: run one check, keep going on failure.
step() {
  local name="$1"
  shift
  printf '\n== %s\n' "$name"
  if "$@"; then
    passed+=("$name")
  else
    failed+=("$name")
    printf '!! %s failed\n' "$name"
  fi
}

skip() {
  skipped+=("$1: $2")
  printf '\n== %s\n   skipped: %s\n' "$1" "$2"
}

# tool <name> <pip requirement>: path of a Python tool, installed once into the cache.
tool() {
  local name="$1" requirement="$2"
  if command -v "$name" >/dev/null 2>&1; then
    command -v "$name"
    return
  fi
  if [ ! -x "$cache/$name/bin/$name" ]; then
    python3 -m venv "$cache/$name" >&2 && "$cache/$name/bin/pip" install --quiet "$requirement" >&2 || return 1
  fi
  echo "$cache/$name/bin/$name"
}

synth_all() {
  local profile
  for profile in stage random capable-first; do
    yarn cdk synth --quiet -o "cdk.out-$profile-http" \
      -c allowedCidr=203.0.113.0/24 -c allowPlainHttp=true -c routingProfile="$profile" || return 1
    yarn cdk synth --quiet -o "cdk.out-$profile-https" \
      -c allowedCidr=203.0.113.0/24 -c adminCidr=203.0.113.16/28 \
      -c domainName=llm-gateway.example.com -c certificateArn="$certificate" \
      -c routingProfile="$profile" || return 1
  done
  # The private, low-cost shape: an existing VPC named by placeholder IDs, an
  # internal load balancer, an imported hosted zone, and the image from Amazon ECR.
  yarn cdk synth --quiet -o cdk.out-private \
    -c vpcId=vpc-0123456789abcdef0 -c vpcCidr=10.0.0.0/16 \
    -c privateSubnetIds=subnet-0123456789abcdef1,subnet-0123456789abcdef2 \
    -c privateSubnetAzs=eu-west-1a,eu-west-1b \
    -c dbSubnetIds=subnet-0123456789abcdef3,subnet-0123456789abcdef4 \
    -c dbSubnetAzs=eu-west-1a,eu-west-1b -c internal=true \
    -c allowedCidr=10.0.0.0/16,172.16.0.0/12 -c adminCidr=10.0.0.0/16,172.16.0.0/12 \
    -c domainName=llm-gateway.example.com -c additionalDomainNames=llm-dashboard.example.com \
    -c uiDomainName=llm-dashboard.example.com -c hostedZone=example.com \
    -c hostedZoneId=Z0123456789ABCDEFGHIJ -c certificateArn="$certificate" \
    -c dbInstanceSize=micro -c dbMultiAz=false -c dbMaxAllocatedGb=50 -c desiredCount=1 \
    -c maxCount=3 -c logRetentionDays=14 -c enableWaf=false -c imageTag=0000000 || return 1
  # LiteLLM Lens beside the gateway: its instance, task, listener, and repositories.
  yarn cdk synth --quiet -o cdk.out-lens \
    -c allowedCidr=203.0.113.0/24 -c adminCidr=203.0.113.16/28 \
    -c domainName=llm-gateway.example.com -c certificateArn="$certificate" \
    -c enableLens=true -c lensAmiId=ami-0123456789abcdef0 -c imageTag=0000000 || return 1
  # A VPC of its own behind a transit gateway (envs/poc2.sh): routes to the VPN
  # ranges, a private zone per name, the database from a snapshot, and Lens.
  yarn cdk synth --quiet -o cdk.out-own-vpc \
    -c vpcCidr=10.200.0.0/20 -c transitGatewayId=tgw-0123456789abcdef0 \
    -c transitGatewayCidrs=172.16.0.0/16,172.20.0.0/16 -c transitGatewayRoutes=true \
    -c internal=true -c vpcEndpoints=false -c privateDns=true \
    -c allowedCidr=172.16.0.0/16,172.20.0.0/16 -c adminCidr=172.16.0.0/16,172.20.0.0/16 \
    -c domainName=llm-gateway.example.com -c additionalDomainNames=llm-dashboard.example.com \
    -c uiDomainName=llm-dashboard.example.com -c certificateArn="$certificate" \
    -c dbSnapshotId=afxm-llm-gateway-example -c dbInstanceSize=micro -c dbMultiAz=false \
    -c desiredCount=1 -c maxCount=3 -c enableWaf=false \
    -c enableLens=true -c lensAmiId=ami-0123456789abcdef0 -c imageTag=0000000 || return 1
}

cfn_lint() {
  local binary
  binary="$(tool cfn-lint 'cfn-lint==1.*')" || return 1
  "$binary" --regions eu-west-1 --ignore-checks W3005 --template \
    cdk.out-stage-https/*.template.json cdk.out-random-http/*.template.json \
    cdk.out-private/*.template.json cdk.out-lens/*.template.json \
    cdk.out-own-vpc/*.template.json
}

shell_check() {
  if command -v shellcheck >/dev/null 2>&1; then
    shellcheck scripts/*.sh envs/*.sh docker/gateway/start.sh
  else
    "$cli" run --rm -v "$PWD:/mnt:ro" -w /mnt "$shellcheck_image" scripts/*.sh envs/*.sh docker/gateway/start.sh
  fi
}

python_compile() {
  find bench scripts test docker/gateway -name '*.py' -exec python3 -m py_compile {} +
}

# Rules and paths are in ruff.toml; CI installs the same version.
python_lint() {
  local binary
  binary="$(tool ruff 'ruff==0.15.0')" || return 1
  "$binary" check
}

# Paths and settings are in pyrightconfig.json; CI installs the same version.
python_types() {
  local binary
  binary="$(tool pyright 'pyright==1.1.414')" || return 1
  "$binary"
}

validate_profiles() {
  local profile
  for profile in stage random capable-first; do
    yarn validate:profile "$profile" >/dev/null || return 1
  done
}

image_build() {
  "$cli" build --build-context brand=assets/brand -t "$image" docker/gateway
}

image_tests() {
  "$cli" run --rm --network none --entrypoint python \
    -e REPO_ROOT=/repo -e AWS_REGION=eu-west-1 -e PYTHONDONTWRITEBYTECODE=1 \
    -v "$PWD:/repo:ro" "$image" -m unittest discover -s /repo/docker/gateway/tests
}

proxy_test() {
  GATEWAY_IMAGE="$image" E2E_CONTAINER_CLI="${E2E_CONTAINER_CLI:-$cli}" yarn test:proxy
}

# The two images of LiteLLM Lens (docker/lens): build each and scan it like the gateway image.
lens_images() {
  local name
  for name in lens clickhouse; do
    local directory=docker/lens
    [ "$name" = clickhouse ] && directory=docker/lens/clickhouse
    "$cli" build -t "afxm-llm-gateway-$name:local" "$directory" || return 1
    trivy_scan "afxm-llm-gateway-$name:local" || return 1
  done
}

# trivy_scan [image]: the gateway image unless another is named.
trivy_scan() {
  local scanned="${1:-$image}"
  rm -f "$cache/image.tar"
  "$cli" save -o "$cache/image.tar" "$scanned" || return 1
  "$cli" run --rm -v "$cache/image.tar:/image.tar:ro" "$trivy_image" \
    image --input /image.tar --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 --quiet
  local status=$?
  rm -f "$cache/image.tar"
  return "$status"
}

pip_audit() {
  local binary
  binary="$(tool pip-audit 'pip-audit==2.*')" || return 1
  "$cli" run --rm --entrypoint /app/.venv/bin/python "$image" -c \
    "import importlib.metadata as m; print('\n'.join(sorted(f'{d.metadata[\"Name\"]}=={d.version}' for d in m.distributions())))" \
    >"$cache/image-requirements.txt" || return 1
  # Every severity is reported, and none is ignored.
  "$binary" -r "$cache/image-requirements.txt" --no-deps --disable-pip
}

secret_scan() {
  if command -v gitleaks >/dev/null 2>&1; then
    gitleaks git --redact --no-banner .
  else
    "$cli" run --rm -v "$PWD:/repo:ro" -w /repo "$gitleaks_image" git --redact --no-banner .
  fi
}

workflow_lint() {
  "$cli" run --rm -v "$PWD:/repo:ro" -w /repo "$actionlint_image"
}

markdown_lint() {
  "$cli" run --rm -v "$PWD:/workdir:ro" -w /workdir "$markdownlint_image"
}

link_check() {
  "$cli" run --rm -v "$PWD:/workdir:ro" -w /workdir "$lychee_image" \
    --offline --include-fragments --no-progress \
    --exclude-path node_modules --exclude-path bench --exclude-path .yarn .
}

repository_scan() {
  "$cli" run --rm -v "$PWD:/repo:ro" "$trivy_image" fs --scanners vuln,secret,misconfig \
    --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 --quiet \
    --skip-dirs node_modules --skip-dirs .yarn --skip-dirs 'cdk.out*' /repo
}

export CDK_DEFAULT_ACCOUNT=123456789012

step 'yarn install --immutable' yarn install --immutable
step 'lint (eslint, prettier)' yarn lint
step 'type-check' yarn build
step 'jest with coverage (unit, stack, cdk-nag)' yarn test:coverage
step 'python tests' python3 -m unittest discover -s test/python
step 'python compile' python_compile
step 'python lint (ruff)' python_lint
step 'python types (pyright)' python_types
step 'validate every profile' validate_profiles
step 'synth every profile, HTTP and HTTPS, and the private shape' synth_all
step 'cfn-lint' cfn_lint
step 'yarn audit (high)' yarn npm audit --all --recursive --severity high

if command -v gitleaks >/dev/null 2>&1 || [ -n "$cli" ]; then
  step 'gitleaks (full history)' secret_scan
else
  skip 'gitleaks' 'needs gitleaks or a container CLI'
fi

# Small tool containers; they run in --quick mode too.
if [ -n "$cli" ]; then
  step 'actionlint' workflow_lint
  step 'markdownlint' markdown_lint
  step 'link check (lychee, offline)' link_check
  step 'Trivy repository scan' repository_scan
else
  for name in actionlint markdownlint 'link check' 'Trivy repository scan'; do
    skip "$name" 'no docker or podman on PATH'
  done
fi

if command -v shellcheck >/dev/null 2>&1 || [ -n "$cli" ]; then
  step 'shellcheck' shell_check
else
  skip 'shellcheck' 'needs shellcheck or a container CLI'
fi

image_steps=('image build' 'in-image tests' 'proxy test (mock provider)' 'Trivy (high, critical)' 'pip-audit' 'Lens images (build, Trivy)')
if "$quick"; then
  for name in "${image_steps[@]}"; do skip "$name" '--quick'; done
elif [ -z "$cli" ]; then
  for name in "${image_steps[@]}"; do skip "$name" 'no docker or podman on PATH'; done
else
  if "$build"; then
    step 'image build' image_build
  else
    skip 'image build' '--no-build'
  fi
  if "$cli" image inspect "$image" >/dev/null 2>&1; then
    step 'in-image tests' image_tests
    step 'proxy test (mock provider)' proxy_test
    step 'Trivy (high, critical)' trivy_scan
    step 'pip-audit' pip_audit
  else
    for name in "${image_steps[@]:1:4}"; do skip "$name" "image $image is not built"; done
  fi
  if "$build"; then
    step 'Lens images (build, Trivy)' lens_images
  else
    skip 'Lens images (build, Trivy)' '--no-build'
  fi
fi

printf '\n== Summary\n'
for name in ${passed[@]+"${passed[@]}"}; do printf '  pass  %s\n' "$name"; done
for name in ${skipped[@]+"${skipped[@]}"}; do printf '  skip  %s\n' "$name"; done
for name in ${failed[@]+"${failed[@]}"}; do printf '  FAIL  %s\n' "$name"; done
if [ "${#failed[@]}" -gt 0 ]; then
  printf '%d check(s) failed.\n' "${#failed[@]}"
  exit 1
fi
printf 'All %d checks passed (%d skipped).\n' "${#passed[@]}" "${#skipped[@]}"

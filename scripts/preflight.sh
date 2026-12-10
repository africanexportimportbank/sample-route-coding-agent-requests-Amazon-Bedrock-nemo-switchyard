#!/usr/bin/env bash
# Preflight checks before `cdk deploy`.
#
# Verifies the local toolchain, the AWS identity and Region, CDK bootstrap,
# the Docker build platform, and, for every model in the catalog
# (profiles/litellm.yaml, with any GATEWAY_MODEL_<CATALOG_ID> override applied),
# that the inference profile and its underlying model exist in the target
# Region and that this account is authorized to invoke it. That is the priced
# entries; CHECK_OPEN_MODELS=1 adds the bedrock/<ID> groups.
#
# Read-only: every AWS call is a describe/get/list.
#
# Usage:
#   scripts/preflight.sh                       # Region from AWS_REGION / CLI config
#   AWS_REGION=eu-west-1 scripts/preflight.sh
#   ROUTING_PROFILE=random scripts/preflight.sh    # match -c routingProfile=...
#   CPU_ARCHITECTURE=x86_64 scripts/preflight.sh   # match -c cpuArchitecture=...
#   CHECK_OPEN_MODELS=1 scripts/preflight.sh       # also check every bedrock/<ID> model (warnings)
#   CONTAINER_CLI=podman scripts/preflight.sh      # the container CLI to check (default docker)
#
# No errexit on purpose: every check runs, and the failures are counted.
set -uo pipefail

case "${1:-}" in
  "") ;;
  -h | --help)
    sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
  *)
    echo "Unknown option: $1 (try --help)" >&2
    exit 2
    ;;
esac

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROUTING_PROFILE="${ROUTING_PROFILE:-stage}"
if [[ ! "$ROUTING_PROFILE" =~ ^[a-z][a-z0-9-]*$ ]]; then
  echo "Invalid ROUTING_PROFILE: use a directory name under profiles/" >&2
  exit 2
fi
LITELLM_YAML="$ROOT/profiles/litellm.yaml"
# The manifest is the validated catalog: the same checks `cdk synth` runs.
if ! MANIFEST="$(cd "$ROOT" && node --import tsx scripts/validate-profile.ts "$ROUTING_PROFILE")"; then
  exit 2
fi
CPU_ARCHITECTURE="${CPU_ARCHITECTURE:-arm64}"

red()    { printf '\033[31m%s\033[0m\n' "$*"; }
green()  { printf '\033[32m%s\033[0m\n' "$*"; }
yellow() { printf '\033[33m%s\033[0m\n' "$*"; }
bold()   { printf '\033[1m%s\033[0m\n' "$*"; }

FAILURES=0
WARNINGS=0
ok()   { green "  ok    $*"; }
warn() { yellow "  warn  $*"; WARNINGS=$((WARNINGS + 1)); }
fail() { red "  FAIL  $*"; FAILURES=$((FAILURES + 1)); }

version_ge() { # version_ge <have> <want>  (numeric dotted compare)
  [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n1)" = "$2" ]
}

# --- 1. toolchain --------------------------------------------------------------
bold "1. Toolchain"
if command -v node >/dev/null; then
  NODE_VERSION="$(node -v | sed 's/^v//')"
  if version_ge "$NODE_VERSION" 22.0.0; then ok "node $NODE_VERSION"; else fail "node $NODE_VERSION (need >= 22)"; fi
else
  fail "node not found (need >= 22)"
fi
CONTAINER_CLI="${CONTAINER_CLI:-docker}"
if command -v "$CONTAINER_CLI" >/dev/null && "$CONTAINER_CLI" info >/dev/null 2>&1; then
  ok "$CONTAINER_CLI $("$CONTAINER_CLI" version --format '{{.Server.Version}}' 2>/dev/null) (daemon running)"
else
  fail "$CONTAINER_CLI not found or the daemon is not running (needed to build the gateway image)"
fi
if command -v aws >/dev/null; then ok "$(aws --version 2>&1 | cut -d' ' -f1)"; else fail "aws CLI not found"; fi
if [ -d "$ROOT/node_modules" ]; then
  ok "cdk $(cd "$ROOT" && yarn cdk --version 2>/dev/null | cut -d' ' -f1) (from node_modules)"
else
  warn "node_modules missing: run 'yarn install --immutable' first"
fi
if command -v python3 >/dev/null; then
  ok "python3 $(python3 --version 2>&1 | cut -d' ' -f2) (smoke test and bench)"
else
  warn "python3 not found (needed by scripts/smoke-test.sh and bench/run.py)"
fi

# --- 2. identity and region ------------------------------------------------------
bold "2. AWS identity and Region"
REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-$(aws configure get region 2>/dev/null || true)}}"
if [ -z "$REGION" ]; then
  fail "no Region configured. Export AWS_REGION (for example AWS_REGION=eu-west-1)"
  REGION="eu-west-1"
else
  ok "Region $REGION (the stack deploys to eu-west-1 unless you pass -c region=<EU Region>)"
fi
if [[ ! "$REGION" =~ ^eu-[a-z]+-[0-9]+$ ]]; then
  fail "Region $REGION is not an EU Region: the gateway calls Amazon Bedrock from the EU (eu.* profiles, global.* only for a model without one)"
fi
if IDENTITY="$(aws sts get-caller-identity --output json 2>/dev/null)"; then
  ACCOUNT="$(printf '%s' "$IDENTITY" | python3 -c 'import json,sys; print(json.load(sys.stdin)["Account"])')"
  ARN="$(printf '%s' "$IDENTITY" | python3 -c 'import json,sys; print(json.load(sys.stdin)["Arn"])')"
  ok "account ${ACCOUNT:0:4}******** as ${ARN#*:*:*:*:*:}"
  if grep -qiE 'prod' <<<"$ARN"; then
    warn "the caller ARN contains 'prod'. Deploy the gateway to a non-production account first."
  fi
else
  fail "aws sts get-caller-identity failed: configure credentials first"
  ACCOUNT=""
fi

# --- 3. CDK bootstrap -----------------------------------------------------------
bold "3. CDK bootstrap"
if [ -n "$ACCOUNT" ]; then
  if aws cloudformation describe-stacks --stack-name CDKToolkit --region "$REGION" >/dev/null 2>&1; then
    ok "CDKToolkit stack present in $REGION"
  else
    warn "no CDKToolkit stack in $REGION. Run: yarn cdk bootstrap aws://$ACCOUNT/$REGION"
  fi
fi

# --- 4. build platform ----------------------------------------------------------
bold "4. Container build platform"
HOST_ARCH="$(uname -m)"
case "$HOST_ARCH" in
  arm64|aarch64) HOST_ARCH=arm64 ;;
  x86_64|amd64)  HOST_ARCH=x86_64 ;;
esac
if [ "$HOST_ARCH" = "$CPU_ARCHITECTURE" ]; then
  ok "host is $HOST_ARCH and cpuArchitecture=$CPU_ARCHITECTURE: native image build"
else
  warn "host is $HOST_ARCH but cpuArchitecture=$CPU_ARCHITECTURE: the Rust build runs under emulation and takes much longer. Consider -c cpuArchitecture=$HOST_ARCH"
fi

# --- 5. model availability -------------------------------------------------------
bold "5. Amazon Bedrock model availability in $REGION"
# Models are the catalog entries of the manifest: one Bedrock ID per catalog ID.
MODELS="$(printf '%s' "$MANIFEST" | python3 -c '
import json, sys
print("\n".join(sorted({entry["bedrockId"] for entry in json.load(sys.stdin)["catalog"]})))' 2>/dev/null)"
if [ -z "$MODELS" ]; then
  fail "no models found in the catalog manifest of $LITELLM_YAML"
fi

availability() { # availability <base model id>  -> prints "AUTHORIZED|<status>" or error text
  aws bedrock get-foundation-model-availability --region "$REGION" --model-id "$1" --output json 2>&1 \
    | python3 -c '
import json, sys
raw = sys.stdin.read()
try:
    d = json.loads(raw)
except ValueError:
    print("ERROR " + raw.strip().splitlines()[-1][:120] if raw.strip() else "ERROR no response"); sys.exit(0)
print(" ".join([d.get("authorizationStatus", "?"), d.get("agreementAvailability", {}).get("status", "?"), d.get("entitlementAvailability", "?"), d.get("regionAvailability", "?")]))'
}

check_model() { # check_model <Bedrock ID> <fail|warn>: one table row, and a problem when the model cannot be invoked
  local model="$1" report="$2" first note="" base status result auth agreement entitlement regional
  first="${model%%.*}"
  base="$model"
  case "$first" in
    eu | global)
      # Resolve the inference profile to its underlying foundation model. The
      # catalog allows a global.* profile only for a model with no EU profile.
      if PROFILE="$(aws bedrock get-inference-profile --region "$REGION" --inference-profile-identifier "$model" --output json 2>/dev/null)"; then
        base="$(printf '%s' "$PROFILE" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["models"][0]["modelArn"].split("/")[-1])')"
        status="$(printf '%s' "$PROFILE" | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])')"
        note="profile $status -> $base"
      else
        printf '  %-48s ' "$model"; "$report" "inference profile not found in $REGION"
        return
      fi
      ;;
    us | apac | jp | au | us-gov)
      printf '  %-48s ' "$model"; "$report" "not an EU or global inference profile (eu.*, global.*)"
      return
      ;;
    *)
      note="in-Region model"
      ;;
  esac
  result="$(availability "$base")"
  case "$result" in
    AUTHORIZED*)
      read -r auth agreement entitlement regional <<<"$result"
      printf '  %-48s %-10s %-11s %-10s %-10s %s\n' "$model" "$auth" "$agreement" "$entitlement" "$regional" "$note"
      if [ "$agreement" != "AVAILABLE" ] || [ "$entitlement" != "AVAILABLE" ] || [ "$regional" != "AVAILABLE" ]; then
        "$report" "$model: not enabled for this account in $REGION. An administrator with AWS Marketplace permissions invokes it once, or creates the model agreement (docs/MODELS.md, \"Model access\")"
      fi
      ;;
    *)
      printf '  %-48s %s %s\n' "$model" "$result" "$note"
      "$report" "$model: not authorized or unavailable. Check model access for the account, or replace the model in profiles/litellm.yaml"
      ;;
  esac
}

printf '  %-48s %-10s %-11s %-10s %-10s %s\n' MODEL AUTH AGREEMENT ENTITLE REGION NOTE
while IFS= read -r model; do
  [ -z "$model" ] && continue
  check_model "$model" fail
done <<<"$MODELS"

# --- 6. open models (optional) ----------------------------------------------------
# The bedrock/<ID> groups: 60 or more models, two read-only calls each, so only
# on request. A model that is not enabled is a warning: the gateway starts
# without it, and a call to that model fails until an administrator enables it.
if [ "${CHECK_OPEN_MODELS:-}" = "1" ]; then
  bold "6. Open models (bedrock/<ID> groups) in $REGION"
  OPEN_MODELS="$(printf '%s' "$MANIFEST" | python3 -c '
import json, sys
print("\n".join(dict.fromkeys(entry["bedrockId"] for entry in json.load(sys.stdin)["openModels"])))' 2>/dev/null)"
  printf '  %-48s %-10s %-11s %-10s %-10s %s\n' MODEL AUTH AGREEMENT ENTITLE REGION NOTE
  while IFS= read -r model; do
    [ -z "$model" ] && continue
    check_model "$model" warn
  done <<<"$OPEN_MODELS"
fi

# --- summary --------------------------------------------------------------------
echo
if [ "$FAILURES" -eq 0 ]; then
  if [ "$WARNINGS" -eq 0 ]; then green "Preflight passed."; else yellow "Preflight passed with $WARNINGS warning(s)."; fi
  echo "Next: yarn cdk deploy AfxmLlmGateway-poc -c routingProfile=$ROUTING_PROFILE -c envName=poc -c allowedCidr=<client network> -c adminCidr=<admin network> -c domainName=<host> -c hostedZone=<zone>"
  echo "      (or -c certificateArn=<arn> in place of hostedZone; for a short plain-HTTP test, -c allowPlainHttp=true in place of both HTTPS settings)"
else
  red "Preflight found $FAILURES problem(s). Fix them before deploying."
  exit 1
fi

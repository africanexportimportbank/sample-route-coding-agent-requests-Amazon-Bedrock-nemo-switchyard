#!/usr/bin/env bash
# Environment "poc2": the private POC in a VPC of its own (DEPLOY_PLAN.md).
#
# The stack creates the VPC (two zones, private subnets, one NAT gateway, no
# public address on anything), attaches it to the transit gateway the VPN is
# behind, and runs the three services there: llm-gateway, llm-lens, and
# llm-clickhouse. It replaces the environment "poc", which lives in another
# team's VPC whose routes send part of the public address space to the transit
# gateway.
#
# No secret is here. The identifiers of the account and its network are not
# committed: they come from envs/poc2.private, which git ignores. Copy
# envs/poc2.private.example to it and fill it in. Three of its values are the
# state of the move, and change as it advances, one deployment each:
#
#   POC2_TGW_ATTACH   false for the first deployment: the stack then stands on
#                     its own, and a refused attachment cannot roll it back.
#                     Then true: the stack asks for the attachment.
#   POC2_TGW_ROUTES   false until the owner of the transit gateway has accepted
#                     the attachment, then true. Never back to false: that
#                     removes the routes to the VPN.
#   POC2_PUBLIC_DNS   false until the cutover, then true: the stack then owns
#                     the two public alias records. The old stack must have
#                     given them up first (DEPLOY_PLAN.md, "Cutover").
#
#   make diff ENV=poc2 TAG=<image tag>
#   make deploy ENV=poc2 CONFIRM=deploy TAG=<image tag>
# shellcheck disable=SC2034,SC2054  # the values are read by the shell that sources this file
# shellcheck disable=SC2317  # `exit` after `return`: reached when the file is executed, not sourced

_poc2_private="$(dirname "${BASH_SOURCE[0]}")/poc2.private"
if [ ! -f "$_poc2_private" ]; then
  echo "envs/poc2.sh: no envs/poc2.private. Copy envs/poc2.private.example to it and fill in the account and network identifiers." >&2
  return 1 2>/dev/null || exit 1
fi
# shellcheck source=/dev/null
source "$_poc2_private"

# _poc2_check NAME PATTERN: the value must be set, match, and not be a placeholder of the example.
_poc2_check() {
  local name="$1" pattern="$2" value="${!1:-}"
  if [[ ! "$value" =~ ^${pattern}$ ]]; then
    echo "envs/poc2.private: $name is missing or malformed." >&2
    return 1
  fi
  case "$value" in
    *123456789012* | *0123456789abcdef* | *EXAMPLE* | *203.0.113.* | *198.18.*)
      echo "envs/poc2.private: $name still holds a placeholder of envs/poc2.private.example." >&2
      return 1
      ;;
  esac
}
_poc2_cidr='[0-9]{1,3}(\.[0-9]{1,3}){3}/[0-9]{1,2}'
_poc2_ok=true
_poc2_check POC2_AWS_ACCOUNT '[0-9]{12}' || _poc2_ok=false
_poc2_check POC2_VPC_CIDR "$_poc2_cidr" || _poc2_ok=false
_poc2_check POC2_TRANSIT_GATEWAY_ID 'tgw-[0-9a-f]{8,17}' || _poc2_ok=false
_poc2_check POC2_VPN_CIDRS "$_poc2_cidr(,$_poc2_cidr)*" || _poc2_ok=false
_poc2_check POC2_TGW_ATTACH '(true|false)' || _poc2_ok=false
_poc2_check POC2_TGW_ROUTES '(true|false)' || _poc2_ok=false
if [ "${POC2_TGW_ROUTES:-}" = true ] && [ "${POC2_TGW_ATTACH:-}" != true ]; then
  echo "envs/poc2.private: POC2_TGW_ROUTES is true, so POC2_TGW_ATTACH must be true." >&2
  _poc2_ok=false
fi
_poc2_check POC2_PUBLIC_DNS '(true|false)' || _poc2_ok=false
_poc2_check POC2_HOSTED_ZONE_ID 'Z[A-Z0-9]{8,32}' || _poc2_ok=false
_poc2_check POC2_CERTIFICATE_ARN "arn:aws:acm:eu-[a-z]+-[0-9]:${POC2_AWS_ACCOUNT:-x}:certificate/[0-9a-f-]{36}" || _poc2_ok=false
# Optional: a snapshot to create the database from, and one for the ClickHouse volume.
if [ -n "${POC2_DB_SNAPSHOT_ID:-}" ]; then
  _poc2_check POC2_DB_SNAPSHOT_ID '[A-Za-z][A-Za-z0-9:-]*' || _poc2_ok=false
fi
if [ -n "${POC2_LENS_SNAPSHOT_ID:-}" ]; then
  _poc2_check POC2_LENS_SNAPSHOT_ID 'snap-[0-9a-f]{8,17}' || _poc2_ok=false
fi
if ! "$_poc2_ok"; then
  return 1 2>/dev/null || exit 1
fi

# The account and Region this environment lives in. `make` refuses to write
# to any other account.
ENV_AWS_ACCOUNT=$POC2_AWS_ACCOUNT
ENV_AWS_REGION=eu-west-1
# The AWS CLI profile to use when AWS_PROFILE is not set.
ENV_AWS_PROFILE=mayoub-poc
# Where `make health` looks. The names are those of "poc": they move at the cutover.
ENV_API_URL=https://llm-gateway.poc.afreximbank.net
ENV_UI_URL=https://llm-dashboard.poc.afreximbank.net
# The image repositories are those of the registry stack of "poc": this
# environment pushes to them and deploys no registry stack of its own.
ENV_SHARED_REGISTRY=poc

CDK_CONTEXT=(
  -c envName=poc2
  # A VPC the stack creates. Public addresses (Vertex AI, Auth0) leave through
  # the stack's NAT gateway.
  -c vpcCidr="$POC2_VPC_CIDR"
  -c internal=true
  # The NAT gateway carries the AWS traffic too; the interface endpoints cost
  # about USD 112 a month (DEPLOY_PLAN.md). The S3 gateway endpoint is always there.
  -c vpcEndpoints=false
  # Only the VPN may reach the load balancer.
  -c allowedCidr="$POC2_VPN_CIDRS"
  -c adminCidr="$POC2_VPN_CIDRS"
  # The names of "poc", on the existing wildcard certificate. Inside the VPC a
  # private zone per name points at this stack's load balancer.
  -c domainName=llm-gateway.poc.afreximbank.net
  -c additionalDomainNames=llm-dashboard.poc.afreximbank.net
  -c uiDomainName=llm-dashboard.poc.afreximbank.net
  -c certificateArn="$POC2_CERTIFICATE_ARN"
  -c privateDns=true
  # The Auth0 client of "poc": the same names, so the same callback URLs.
  -c auth0SecretName=afxm-llm-gateway/poc/auth0
  # Low cost.
  -c dbInstanceSize=micro
  -c dbMultiAz=false
  -c dbAllocatedGb=20
  -c dbMaxAllocatedGb=50
  -c taskCpu=512
  -c taskMemoryMiB=2048
  -c desiredCount=1
  -c maxCount=3
  -c logRetentionDays=14
  -c enableWaf=false
  -c enableRedis=true
  -c redisNodeType=cache.t4g.micro
  # LiteLLM Lens: llm-lens and llm-clickhouse on one EC2 instance. The image
  # is the Amazon ECS-optimized Amazon Linux 2023 arm64 image of December 7,
  # 2026. lensStoreContent stays off: no agent traces, so no prompts in Lens.
  -c enableLens=true
  -c lensAmiId=ami-051fd1540fdf7435e
)
# The attachment to the transit gateway of the VPN. Only the VPN ranges are
# routed there.
if [ "$POC2_TGW_ATTACH" = true ]; then
  CDK_CONTEXT+=(
    -c transitGatewayId="$POC2_TRANSIT_GATEWAY_ID"
    -c transitGatewayCidrs="$POC2_VPN_CIDRS"
    -c transitGatewayRoutes="$POC2_TGW_ROUTES"
  )
fi
# After the cutover the stack owns the two public alias records.
if [ "$POC2_PUBLIC_DNS" = true ]; then
  CDK_CONTEXT+=(-c hostedZone=poc.afreximbank.net -c hostedZoneId="$POC2_HOSTED_ZONE_ID")
fi
# The database of "poc", from a snapshot. Keep the value for the life of the
# database: the stack refuses an update that would replace it.
if [ -n "${POC2_DB_SNAPSHOT_ID:-}" ]; then
  CDK_CONTEXT+=(-c dbSnapshotId="$POC2_DB_SNAPSHOT_ID")
fi
# The ClickHouse volume of "poc", from a snapshot. Unset: Lens starts empty.
if [ -n "${POC2_LENS_SNAPSHOT_ID:-}" ]; then
  CDK_CONTEXT+=(-c lensDataSnapshotId="$POC2_LENS_SNAPSHOT_ID")
fi
unset -f _poc2_check
unset _poc2_private _poc2_cidr _poc2_ok

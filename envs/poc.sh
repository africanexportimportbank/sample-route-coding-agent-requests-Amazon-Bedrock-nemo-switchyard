#!/usr/bin/env bash
# Environment "poc": the private POC in an existing VPC.
# No secret is here. The identifiers of the account and its network (account ID,
# VPC, subnets, CIDR ranges, hosted zone, certificate) are not committed: they
# come from envs/poc.private, which git ignores. Copy envs/poc.private.example
# to it and fill it in.
#
# The Makefile sources the file of the environment it is given:
#
#   make diff ENV=poc
#   make release ENV=poc CONFIRM=deploy
#
# By hand:
#
#   source envs/poc.sh
#   yarn cdk diff --no-change-set "${CDK_CONTEXT[@]}" -c imageTag="$(git rev-parse --short HEAD)"
#
# An environment file sets the five ENV_* values and the CDK_CONTEXT array;
# envs/example.sh is the template. DEPLOY.md explains each context key.
# shellcheck disable=SC2034,SC2054  # the values are read by the shell that sources this file
# shellcheck disable=SC2317  # `exit` after `return`: reached when the file is executed, not sourced

_poc_private="$(dirname "${BASH_SOURCE[0]}")/poc.private"
if [ ! -f "$_poc_private" ]; then
  echo "envs/poc.sh: no envs/poc.private. Copy envs/poc.private.example to it and fill in the account and network identifiers." >&2
  return 1 2>/dev/null || exit 1
fi
# shellcheck source=/dev/null
source "$_poc_private"

# _poc_check NAME PATTERN: the value must be set, match, and not be a placeholder of the example.
_poc_check() {
  local name="$1" pattern="$2" value="${!1:-}"
  if [[ ! "$value" =~ ^${pattern}$ ]]; then
    echo "envs/poc.private: $name is missing or malformed." >&2
    return 1
  fi
  case "$value" in
    *123456789012* | *0123456789abcdef* | *EXAMPLE* | *203.0.113.*)
      echo "envs/poc.private: $name still holds a placeholder of envs/poc.private.example." >&2
      return 1
      ;;
  esac
}
_poc_cidr='[0-9]{1,3}(\.[0-9]{1,3}){3}/[0-9]{1,2}'
_poc_subnet='subnet-[0-9a-f]{8,17}'
_poc_ok=true
_poc_check POC_AWS_ACCOUNT '[0-9]{12}' || _poc_ok=false
_poc_check POC_VPC_ID 'vpc-[0-9a-f]{8,17}' || _poc_ok=false
_poc_check POC_VPC_CIDR "$_poc_cidr" || _poc_ok=false
_poc_check POC_PRIVATE_SUBNET_IDS "$_poc_subnet,$_poc_subnet" || _poc_ok=false
_poc_check POC_DB_SUBNET_IDS "$_poc_subnet,$_poc_subnet" || _poc_ok=false
_poc_check POC_ALLOWED_CIDR "$_poc_cidr(,$_poc_cidr)*" || _poc_ok=false
_poc_check POC_ADMIN_CIDR "$_poc_cidr(,$_poc_cidr)*" || _poc_ok=false
_poc_check POC_HOSTED_ZONE_ID 'Z[A-Z0-9]{8,32}' || _poc_ok=false
_poc_check POC_CERTIFICATE_ARN "arn:aws:acm:eu-[a-z]+-[0-9]:${POC_AWS_ACCOUNT:-x}:certificate/[0-9a-f-]{36}" || _poc_ok=false
if [ "${OWN_EGRESS:-0}" = 1 ]; then
  _poc_check POC_EGRESS_SUBNET_CIDRS "$_poc_cidr,$_poc_cidr" || _poc_ok=false
  _poc_check POC_EGRESS_PUBLIC_SUBNET_CIDR "$_poc_cidr" || _poc_ok=false
  _poc_check POC_INTERNET_GATEWAY_ID 'igw-[0-9a-f]{8,17}' || _poc_ok=false
fi
if ! "$_poc_ok"; then
  return 1 2>/dev/null || exit 1
fi

# The account and Region this environment lives in. `make` refuses to write
# to any other account.
ENV_AWS_ACCOUNT=$POC_AWS_ACCOUNT
ENV_AWS_REGION=eu-west-1
# The AWS CLI profile to use when AWS_PROFILE is not set.
ENV_AWS_PROFILE=mayoub-poc
# Where `make health` looks.
ENV_API_URL=https://llm-gateway.poc.afreximbank.net
ENV_UI_URL=https://llm-dashboard.poc.afreximbank.net
# This environment was deployed before the services were named llm-gateway
# (commit 6fdad28), and the environment "poc2" replaces it. `make` refuses to
# write to it from this tree: a deployment would rename its services, task
# definitions, and log groups while it still serves. The steps that do change
# it (giving up the DNS records at the cutover, the removal) are in
# DEPLOY_PLAN.md and run from that commit.
ENV_FROZEN="replaced by the environment poc2; DEPLOY_PLAN.md has the steps that change it, from commit 6fdad28."
ENV_SERVICE=afxm-llm-gateway-poc
ENV_LOG_GROUP=/afxm-llm-gateway/poc/litellm

CDK_CONTEXT=(
  -c envName=poc
  # Existing VPC: imported, never changed. The load balancer uses the private
  # subnets; the database and the cache use the DB subnets.
  -c vpcId="$POC_VPC_ID"
  -c vpcCidr="$POC_VPC_CIDR"
  -c privateSubnetIds="$POC_PRIVATE_SUBNET_IDS"
  -c privateSubnetAzs=eu-west-1a,eu-west-1b
  -c dbSubnetIds="$POC_DB_SUBNET_IDS"
  -c dbSubnetAzs=eu-west-1a,eu-west-1b
  -c internal=true
  # The VPC's NAT gateway carries the traffic, so no interface endpoints (cost).
  -c vpcEndpoints=false
  # The VPC, and the networks its route table sends to the transit gateway (VPN).
  -c allowedCidr="$POC_ALLOWED_CIDR"
  -c adminCidr="$POC_ADMIN_CIDR"
  # Names in the existing public zone, on the existing wildcard certificate.
  -c domainName=llm-gateway.poc.afreximbank.net
  -c additionalDomainNames=llm-dashboard.poc.afreximbank.net
  -c uiDomainName=llm-dashboard.poc.afreximbank.net
  -c hostedZone=poc.afreximbank.net
  -c hostedZoneId="$POC_HOSTED_ZONE_ID"
  -c certificateArn="$POC_CERTIFICATE_ARN"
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
  # One shared cache node, so limits and budgets hold across workers and tasks.
  -c enableRedis=true
  -c redisNodeType=cache.t4g.micro
  # LiteLLM Lens: one EC2 instance with Lens and ClickHouse (docs/deploy-plan-lens.md).
  # The image is the Amazon ECS-optimized Amazon Linux 2023 arm64 image of
  # December 7, 2026; a new ID replaces the instance (RUNBOOK.md, "LiteLLM Lens").
  # lensStoreContent stays off: no agent traces, so no prompts in Lens.
  -c enableLens=true
  -c lensAmiId=ami-051fd1540fdf7435e
)

# Own egress, off unless OWN_EGRESS=1 (make deploy ENV=poc OWN_EGRESS=1).
# Both route tables of the VPC, the private and the public one, send a range
# that holds public addresses (Vertex AI, one Auth0 address) to the transit
# gateway, so their packets never reach the internet, even after the VPC's NAT
# gateway. With OWN_EGRESS=1 the stack
# creates its own subnets in free blocks of the VPC: two private ones for the
# tasks and a public one for its own NAT gateway, each with a new route table
# that has no transit gateway route. The internet gateway is the VPC's existing
# one: the target of one new route, not changed. It needs one Elastic IP
# address, and the account uses 5 of its quota of 5: raise the quota or release
# an address first (DEPLOY.md, "Known issues", item 1). Not deployed.
if [ "${OWN_EGRESS:-0}" = 1 ]; then
  CDK_CONTEXT+=(
    -c egressSubnetCidrs="$POC_EGRESS_SUBNET_CIDRS"
    -c egressPublicSubnetCidr="$POC_EGRESS_PUBLIC_SUBNET_CIDR"
    -c internetGatewayId="$POC_INTERNET_GATEWAY_ID"
  )
fi
unset -f _poc_check
unset _poc_private _poc_cidr _poc_subnet _poc_ok

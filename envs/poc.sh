#!/usr/bin/env bash
# Environment "poc": the private POC in the existing VPC vpc-003ccb05c584ec782.
# No secret is here: every value is an identifier.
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

# The account and Region this environment lives in. `make` refuses to write
# to any other account.
ENV_AWS_ACCOUNT=897729139167
ENV_AWS_REGION=eu-west-1
# The AWS CLI profile to use when AWS_PROFILE is not set.
ENV_AWS_PROFILE=mayoub-poc
# Where `make health` looks.
ENV_API_URL=https://llm-gateway.poc.afreximbank.net
ENV_UI_URL=https://llm-dashboard.poc.afreximbank.net

CDK_CONTEXT=(
  -c envName=poc
  # Existing VPC: imported, never changed. The load balancer uses the private
  # subnets; the database and the cache use the DB subnets.
  -c vpcId=vpc-003ccb05c584ec782
  -c vpcCidr=10.166.0.0/16
  -c privateSubnetIds=subnet-0ebf82338e80b8c46,subnet-088fe1d38066f9267
  -c privateSubnetAzs=eu-west-1a,eu-west-1b
  -c dbSubnetIds=subnet-0d8c2c69502402cdf,subnet-0bc8aec6244eb8c7b
  -c dbSubnetAzs=eu-west-1a,eu-west-1b
  -c internal=true
  # The VPC's NAT gateway carries the traffic, so no interface endpoints (cost).
  -c vpcEndpoints=false
  # The VPC, and the networks its route table sends to the transit gateway (VPN).
  -c allowedCidr=10.166.0.0/16,172.0.0.0/8
  -c adminCidr=10.166.0.0/16,172.0.0.0/8
  # Names in the existing public zone, on the existing wildcard certificate.
  -c domainName=llm-gateway.poc.afreximbank.net
  -c additionalDomainNames=llm-dashboard.poc.afreximbank.net
  -c uiDomainName=llm-dashboard.poc.afreximbank.net
  -c hostedZone=poc.afreximbank.net
  -c hostedZoneId=Z02617685ASYHGT5XJGT
  -c certificateArn=arn:aws:acm:eu-west-1:897729139167:certificate/2cb2fe87-62d7-4f1f-bbea-e0399231bf0e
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
  # LiteLLM Lens: one EC2 instance with Lens and ClickHouse (DEPLOY_PLAN.md).
  # The image is the Amazon ECS-optimized Amazon Linux 2023 arm64 image of
  # December 7, 2026; a new ID replaces the instance (RUNBOOK.md, "LiteLLM Lens").
  # lensStoreContent stays off: no agent traces, so no prompts in Lens.
  -c enableLens=true
  -c lensAmiId=ami-051fd1540fdf7435e
)

# Own egress, off unless OWN_EGRESS=1 (make deploy ENV=poc OWN_EGRESS=1).
# Both route tables of the VPC, the private and the public one, send
# 172.0.0.0/8 to the transit gateway. That range holds public addresses (Vertex
# AI at 172.217.x.x, one Auth0 address), so their packets never reach the
# internet, even after the VPC's NAT gateway. With OWN_EGRESS=1 the stack
# creates its own subnets in free blocks of the VPC: two private ones for the
# tasks and a public one for its own NAT gateway, each with a new route table
# that has no transit gateway route. The internet gateway is the VPC's existing
# one: the target of one new route, not changed. It needs one Elastic IP
# address, and the account uses 5 of its quota of 5: raise the quota or release
# an address first (DEPLOY.md, "Known issues", item 1). Not deployed.
if [ "${OWN_EGRESS:-0}" = 1 ]; then
  CDK_CONTEXT+=(
    -c egressSubnetCidrs=10.166.192.0/24,10.166.193.0/24
    -c egressPublicSubnetCidr=10.166.194.0/28
    -c internetGatewayId=igw-0c657fafde47dfef7
  )
fi

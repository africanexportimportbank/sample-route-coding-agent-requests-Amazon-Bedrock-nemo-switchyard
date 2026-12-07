#!/usr/bin/env bash
# CDK context of the private POC deployment in the existing VPC
# vpc-003ccb05c584ec782 (account 897729139167, eu-west-1). No secret is here:
# every value is an identifier. Source it, then pass "${POC_CONTEXT[@]}":
#
#   source scripts/poc-context.sh
#   yarn cdk diff --no-change-set "${POC_CONTEXT[@]}" -c imageTag="$(git rev-parse --short HEAD)"
#
# DEPLOY.md explains each value and lists the commands of a deployment.
# shellcheck disable=SC2034,SC2054  # POC_CONTEXT is read by the shell that sources this file
POC_CONTEXT=(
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
  # Own egress. Both route tables of the VPC, the private and the public one,
  # send 172.0.0.0/8 to the transit gateway. That range holds public addresses
  # (Vertex AI at 172.217.x.x, one Auth0 address), so their packets never reach
  # the internet, even after the VPC's NAT gateway. The stack therefore creates
  # its own subnets in free blocks of the VPC: two private ones for the tasks
  # and a public one for its own NAT gateway, each with a new route table that
  # has no transit gateway route. The internet gateway is the VPC's existing
  # one: the target of one new route, not changed. Needs one Elastic IP address:
  # raise the quota or release an address before deploying (DEPLOY.md, "Known
  # issues", item 1).
  -c egressSubnetCidrs=10.166.192.0/24,10.166.193.0/24
  -c egressPublicSubnetCidr=10.166.194.0/28
  -c internetGatewayId=igw-0c657fafde47dfef7
  # The stack's NAT gateway carries the traffic, so no interface endpoints (cost).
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
)

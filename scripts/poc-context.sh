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
  # Existing VPC: imported, never changed. Tasks and the load balancer use the
  # private subnets; the database uses the DB subnets.
  -c vpcId=vpc-003ccb05c584ec782
  -c vpcCidr=10.166.0.0/16
  -c privateSubnetIds=subnet-0ebf82338e80b8c46,subnet-088fe1d38066f9267
  -c privateSubnetAzs=eu-west-1a,eu-west-1b
  -c dbSubnetIds=subnet-0d8c2c69502402cdf,subnet-0bc8aec6244eb8c7b
  -c dbSubnetAzs=eu-west-1a,eu-west-1b
  -c internal=true
  # The VPC has a NAT gateway, so no interface endpoints (cost).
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

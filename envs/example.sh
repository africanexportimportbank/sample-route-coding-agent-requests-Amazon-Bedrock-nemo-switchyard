#!/usr/bin/env bash
# Template of an environment file. Copy it to envs/<name>.sh, where <name> is
# the envName (2 to 15 lowercase letters, digits, or hyphens), fill it in, and
# use it with `make <target> ENV=<name>`. Never put a secret here: the file is
# committed. DEPLOY.md explains each context key; envs/poc.sh is a real one.
# shellcheck disable=SC2034,SC2054  # the values are read by the shell that sources this file

# The account and Region this environment lives in. `make` refuses to write
# to any other account.
ENV_AWS_ACCOUNT=123456789012
ENV_AWS_REGION=eu-west-1
# The AWS CLI profile to use when AWS_PROFILE is not set.
ENV_AWS_PROFILE=default
# Where `make health` looks.
ENV_API_URL=https://llm-gateway.example.com
ENV_UI_URL=https://llm-gateway.example.com
# Optional (envs/poc.sh and envs/poc2.sh use them):
#   ENV_SHARED_REGISTRY=<name>  the image repositories are those of that
#                               environment; no registry stack is deployed here
#   ENV_FROZEN="<reason>"       `make` refuses to write to this environment
#   ENV_SERVICE, ENV_LOG_GROUP  the gateway's ECS service and log group, when
#                               they are not llm-gateway and
#                               /afxm-llm-gateway/<name>/llm-gateway

CDK_CONTEXT=(
  # Must be the name of this file.
  -c envName=example
  # Networks that may call the API, and the ones that may open the Admin UI.
  -c allowedCidr=203.0.113.0/24
  -c adminCidr=203.0.113.16/28
  # The stack creates its own VPC (10.0.0.0/16 unless vpcCidr says otherwise).
  # envs/poc2.sh shows one attached to a transit gateway; envs/poc.sh an
  # existing VPC (vpcId).
  # The name of the gateway and an existing certificate for it.
  -c domainName=llm-gateway.example.com
  -c certificateArn=arn:aws:acm:eu-west-1:123456789012:certificate/11111111-2222-3333-4444-555555555555
)

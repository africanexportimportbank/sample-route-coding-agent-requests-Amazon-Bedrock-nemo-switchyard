# Deploying the gateway

Two shapes are supported. The stack creates its own VPC with a public load balancer (the default,
described in [README.md](README.md)), or it runs privately in an existing VPC behind an internal
load balancer. This file covers the second shape and the POC that uses it.

Status of the POC deployment: **not deployed yet**; [DEPLOY_PLAN.md](DEPLOY_PLAN.md) is waiting for
confirmation. The "Outputs" section is filled in after the deployment.

## Target

| Item        | Value                                                            |
| ----------- | ---------------------------------------------------------------- |
| AWS account | `897729139167` (from `aws sts get-caller-identity`)              |
| Profile     | `mayoub-poc`                                                     |
| Region      | `eu-west-1`                                                      |
| VPC         | `vpc-003ccb05c584ec782` (`10.166.0.0/16`), existing, not changed |
| Stacks      | `AfxmLlmGatewayRegistry-poc`, `AfxmLlmGateway-poc`               |
| API         | `https://llm-gateway.poc.afreximbank.net`                        |
| Admin UI    | `https://llm-dashboard.poc.afreximbank.net`                      |

## Parameters

All are CDK context keys (`-c key=value`). The POC values are in
[scripts/poc-context.sh](scripts/poc-context.sh).

### Network: existing VPC or new VPC

| Key                                    | Existing VPC                                                                | New VPC (default)                    |
| -------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------ |
| `vpcId`                                | Required. The VPC is imported and never changed                             | Leave unset; the stack creates a VPC |
| `vpcCidr`                              | Required                                                                    | Not used                             |
| `privateSubnetIds`, `privateSubnetAzs` | Required: two or more subnets in two or more zones, in the same order       | Not used                             |
| `dbSubnetIds`, `dbSubnetAzs`           | Optional; default is the private subnets                                    | Not used                             |
| `internal`                             | Must be `true`: internal load balancer in the private subnets               | Default `false` (internet-facing)    |
| `vpcEndpoints`                         | Default `false`; the VPC's NAT gateway carries the traffic                  | Default `true`                       |
| `allowedCidr`, `adminCidr`             | One network or a comma-separated list (at most 20 and 5); never `0.0.0.0/0` | The same                             |

With an existing VPC the stack creates no VPC, subnet, NAT gateway, route, internet gateway, flow
log, or S3 gateway endpoint. The private subnets need a route to the internet (a NAT gateway) for
Auth0 and Vertex AI. To find private subnets, list the route tables with no internet gateway route:

```bash
aws ec2 describe-route-tables --profile mayoub-poc --region eu-west-1 \
  --filters Name=vpc-id,Values=vpc-003ccb05c584ec782 \
  --query 'RouteTables[].{table:RouteTableId,subnets:Associations[].SubnetId,targets:Routes[].[DestinationCidrBlock,GatewayId,NatGatewayId,TransitGatewayId]}'
```

### Names and certificate

| Key                          | Meaning                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------ |
| `domainName`                 | Name of the API                                                                      |
| `additionalDomainNames`      | More names on the same load balancer, comma-separated                                |
| `uiDomainName`               | Name of the Admin UI (`PROXY_BASE_URL`); `domainName` or one of the additional names |
| `hostedZone`, `hostedZoneId` | Existing zone, imported by ID with no lookup. The stack adds alias records only      |
| `certificateArn`             | Existing certificate. Without it the stack creates one, validated in the zone        |

### Size and cost

| Key                                 | Default    | POC       |
| ----------------------------------- | ---------- | --------- |
| `dbInstanceSize`                    | `small`    | `micro`   |
| `dbMultiAz`                         | `false`    | `false`   |
| `dbAllocatedGb`, `dbMaxAllocatedGb` | 20, 100    | 20, 50    |
| `dbPerformanceInsights`             | `true`     | `true`    |
| `taskCpu`, `taskMemoryMiB`          | 1024, 2048 | 512, 2048 |
| `desiredCount`, `maxCount`          | 2, 4       | 1, 3      |
| `logRetentionDays`                  | 90         | 14        |
| `enableWaf`                         | `true`     | `false`   |
| `cpuArchitecture`                   | `arm64`    | `arm64`   |

### Image

| Key or variable            | Meaning                                                                                         |
| -------------------------- | ----------------------------------------------------------------------------------------------- |
| `imageTag`                 | Tag in the ECR repository; the git SHA. Never `latest`. Unset: CDK builds the image as an asset |
| `imageRepository`          | Repository name, default `afxm-llm-gateway/gateway`                                             |
| `REGISTRY` (build-push.sh) | Registry host; default `<account>.dkr.ecr.<region>.amazonaws.com`                               |

The one image holds LiteLLM (proxy and Admin UI) and the Switchyard plugin; there is no sidecar.
Its base image and every package are pinned by digest or hash in `docker/gateway/Dockerfile`. The
task pulls it from the account's ECR repository and from nowhere else.

## Commands

Run from the repository root. Steps 1, 2, 3, 4, and 6 write to AWS; step 5 writes to Auth0.

```bash
export AWS_PROFILE=mayoub-poc AWS_REGION=eu-west-1
aws sts get-caller-identity --query Account --output text   # 897729139167
source scripts/poc-context.sh
TAG="$(git rev-parse --short HEAD)"

# 0. Review. Read-only.
yarn cdk diff --no-change-set "${POC_CONTEXT[@]}" -c imageTag="$TAG"

# 1. Once per account and Region.
yarn cdk bootstrap aws://897729139167/eu-west-1 "${POC_CONTEXT[@]}" \
  --tags Project=afxm-llm-gateway --tags Env=poc

# 2. The ECR repository.
yarn cdk deploy AfxmLlmGatewayRegistry-poc "${POC_CONTEXT[@]}"

# 3. Build for linux/arm64, scan with Trivy, push with the git SHA as the tag.
scripts/build-push.sh

# 4 and 5. Auth0 application URLs, and the client ID and secret into Secrets Manager.
#    Nothing is printed. Needs `auth0 login` to the tenant first.
ENV_NAME=poc scripts/auth0-setup.sh \
  --base-url http://localhost:4000 \
  --base-url https://llm-dashboard.poc.afreximbank.net \
  --base-url https://llm-gateway.poc.afreximbank.net \
  --secret-name afxm-llm-gateway/poc/auth0

# 6. The gateway.
yarn cdk deploy AfxmLlmGateway-poc "${POC_CONTEXT[@]}" -c imageTag="$TAG"
```

To update, commit, then repeat steps 3 and 6. A change to `profiles/` or to a setting needs step 6
only, with the tag that is already running.

### Secrets and settings

| Name                                                                                                        | Store                         | Set by                                                                              |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------- |
| Master key suffix (`LITELLM_MASTER_KEY` is `sk-` and this value)                                            | Secrets Manager               | The stack; generated                                                                |
| Database user and password                                                                                  | Secrets Manager               | The stack; generated by RDS                                                         |
| `afxm-llm-gateway/poc/auth0` (client ID and secret)                                                         | Secrets Manager               | `scripts/auth0-setup.sh --secret-name`                                              |
| `afxm-llm-gateway/poc/google-credentials`                                                                   | Secrets Manager               | The stack creates it as `{}`; store a service-account key to turn Gemini and OCR on |
| `DISABLE_ADMIN_UI`, `NO_DOCS`, `NO_REDOC`, `NO_OPENAPI` (`False`), `PROXY_BASE_URL`, and the other settings | SSM, `/afxm-llm-gateway/poc/` | The stack                                                                           |

`DATABASE_URL` is not stored: `docker/gateway/start.sh` builds it in the container from the
database secret, so the URL with the password exists only in the task's memory. Read the master key
with the command in the `MasterKeyCommand` output; do not paste it into a ticket or a chat.

## Outputs

Filled in after the deployment: URLs, load balancer name, secret ARNs, cluster and service names,
repository URI, image tag and digest.

## Cost

About 70 to 80 USD a month without model usage; the table is in
[DEPLOY_PLAN.md](DEPLOY_PLAN.md#estimated-monthly-cost-eu-west-1-on-demand-usd-without-model-usage).

## Rollback

- **A bad image or setting.** The service has the deployment circuit breaker: tasks that fail the
  health check are replaced by the previous task definition, and `cdk deploy` reports the failure.
  To go back by hand, deploy the previous commit with its tag (image tags are immutable, and the
  last 10 images are kept):

  ```bash
  git checkout <previous commit>
  yarn cdk deploy AfxmLlmGateway-poc "${POC_CONTEXT[@]}" -c imageTag="$(git rev-parse --short HEAD)"
  ```

- **A failed stack update.** CloudFormation rolls it back by itself.
- **Auth0.** Run `scripts/auth0-setup.sh` again with the previous `--base-url` values.
- **Removing the deployment** is a decision for the owner and is not scripted here. The database
  has deletion protection and leaves a final snapshot; the KMS keys, the ECR repository, and the
  access-log bucket are retained.

[RUNBOOK.md](RUNBOOK.md) covers key rotation, sign-in problems, and `AccessDenied` errors.

# Deployment plan: private POC in the existing VPC

Status: **confirmed by the owner and carried out on December 7, 2026**. This file is the plan as it
was confirmed; [DEPLOY.md](DEPLOY.md) has the result. Added after the confirmation, at the owner's
request: resource names, the shared cache (about 10 USD a month more), the wider model catalog, the
`/ui/` redirect, and the logo.

| Item     | Value                                                           |
| -------- | --------------------------------------------------------------- |
| Account  | `897729139167` (caller `arn:aws:iam::897729139167:user/mayoub`) |
| Profile  | `mayoub-poc`                                                    |
| Region   | `eu-west-1`                                                     |
| Stacks   | `AfxmLlmGatewayRegistry-poc`, then `AfxmLlmGateway-poc`         |
| Tags     | `Project=afxm-llm-gateway`, `Env=poc`, `Environment=poc`        |
| Context  | [scripts/poc-context.sh](scripts/poc-context.sh)                |
| API name | `https://llm-gateway.poc.afreximbank.net`                       |
| Admin UI | `https://llm-dashboard.poc.afreximbank.net` (`PROXY_BASE_URL`)  |

## What the read-only discovery found

- **VPC** `vpc-003ccb05c584ec782` (`10.166.0.0/16`). Private subnets `subnet-0ebf82338e80b8c46`
  (eu-west-1a) and `subnet-088fe1d38066f9267` (eu-west-1b); DB subnets `subnet-0d8c2c69502402cdf`
  (eu-west-1a) and `subnet-0bc8aec6244eb8c7b` (eu-west-1b). Their route table has no internet
  gateway route. The two public subnets are not used.
- **Egress**: the private route table sends `0.0.0.0/0` to the NAT gateway `nat-0d908b90d85b40ce5`
  (available). Auth0 and Vertex AI are reachable through it, so the VPC endpoints flag is **off**.
  The VPC already has an S3 gateway endpoint.
- **VPN**: the route table sends `172.0.0.0/8` to the transit gateway `tgw-0279a2358fe9f1ba9`. This
  account has no Client VPN endpoint; the VPN ends in another account behind that transit gateway.
- **Pattern of the other VPN-only applications**: one internal load balancer in the two private
  subnets, HTTPS on 443 with the wildcard certificate, HTTP on 80 redirecting to HTTPS, and public
  DNS records in `poc.afreximbank.net` that point at the internal load balancer. Its security group
  allows 80 and 443 from `0.0.0.0/0`. This deployment is stricter: `10.166.0.0/16` and
  `172.0.0.0/8` only.
- **Hosted zone** `Z02617685ASYHGT5XJGT` (`poc.afreximbank.net`) is **public**. It holds no `llm-*`
  record today. The names resolve everywhere, to private addresses that only the VPC and the VPN
  reach.
- **Certificate**: `*.poc.afreximbank.net` is issued in eu-west-1
  (`arn:aws:acm:eu-west-1:897729139167:certificate/2cb2fe87-62d7-4f1f-bbea-e0399231bf0e`) and covers
  both names. It is reused; no certificate is created.
- **Not present yet**: the CDK bootstrap stack (`CDKToolkit`), any `afxm-llm-gateway/*` repository,
  secret, or parameter, and a GitHub OIDC provider (only needed for the workflow, not for this
  deployment).
- All five inference profiles of the catalog are active in eu-west-1.

## Steps after confirmation, in order

1. `cdk bootstrap aws://897729139167/eu-west-1` with the tags above. Creates the stack `CDKToolkit`:
   one S3 bucket, one ECR repository (unused here), five IAM roles, one SSM parameter.
2. `cdk deploy AfxmLlmGatewayRegistry-poc`: the ECR repository `afxm-llm-gateway/gateway` (immutable
   tags, scan on push, customer managed KMS key, keep the last 10 images).
3. `scripts/build-push.sh`: build the image for `linux/arm64` from `docker/gateway/Dockerfile`, scan
   it with Trivy (no High or Critical finding with a fix, or no push), push it tagged with the git
   SHA.
4. `scripts/auth0-setup.sh --base-url http://localhost:4000 --base-url https://llm-dashboard.poc.afreximbank.net --base-url https://llm-gateway.poc.afreximbank.net --secret-name afxm-llm-gateway/poc/auth0`:
   sets the callback, logout, and origin URLs of the Auth0 application `afxm-llm-gateway-admin`
   (that application only) and stores its client ID and secret in Secrets Manager. No value is
   printed.
5. `cdk deploy AfxmLlmGateway-poc` with the context and `-c imageTag=<git SHA>`.
6. Verification (see below), then the documentation.

No destroy command is part of this plan. Nothing that exists today is modified: the stack adds two
records to the hosted zone and attaches new security groups and network interfaces to the VPC, and
changes no subnet, route table, gateway, or existing security group.

## Resources of `AfxmLlmGateway-poc` (74)

From `cdk diff --no-change-set` against the account; every line is an addition.

| Area          | Resources                                                                                                                                                                            |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Load balancer | 1 internal Application Load Balancer in the private subnets, listeners 443 (HTTPS, default `404`) and 80 (redirect to 443), 3 listener rules, 1 target group, 1 access-log bucket    |
| Compute       | 1 ECS cluster, 1 Fargate service (1 task, autoscaling to 3, circuit breaker with rollback), 1 task definition (arm64, 0.5 vCPU, 2 GB, no public IP), 2 scaling policies, 2 IAM roles |
| Database      | 1 RDS PostgreSQL 17 instance `db.t4g.micro`, single-AZ, 20 GB gp3 growing to 50 GB, encrypted, 7-day backups, deletion protection, not public; 1 DB subnet group; 1 parameter group  |
| Security      | 3 security groups: load balancer (443 and 80 from the two networks), tasks (4000 from the load balancer), database (5432 from the tasks); 1 KMS key with rotation                    |
| Settings      | 25 SSM parameters under `/afxm-llm-gateway/poc/`; 3 secrets (master key suffix, database user, Google key holding `{}`)                                                              |
| DNS           | 2 alias A records in the existing zone: `llm-gateway` and `llm-dashboard`                                                                                                            |
| Observability | 2 log groups (14 days), 8 alarms, 1 SNS topic, 1 dashboard                                                                                                                           |

Not created: VPC, subnet, NAT gateway, route, internet gateway, flow log, VPC endpoint, certificate,
web ACL, Redis.

`AfxmLlmGatewayRegistry-poc` holds the ECR repository and its KMS key.

## Decisions taken, with the reason

- **Database: RDS `db.t4g.micro`, not Aurora Serverless v2.** LiteLLM needs PostgreSQL for keys,
  teams, users, budgets, and spend logs: small tables, a few connections. LiteLLM holds a
  connection pool and writes spend in the background, so an Aurora cluster with a minimum of 0 ACU
  would not pause; at its 0.5 ACU floor it costs about 50 USD a month before storage, against about
  16 USD for the RDS instance.
- **No Redis.** LiteLLM uses Redis to share rate-limit counters and routing state between many
  tasks and for response caching. The catalog enables neither, and one to three tasks work without
  it. Nothing to remove: the repository never had one.
- **Task size 0.5 vCPU and 2 GB.** The gateway uses about 600 MB idle (measured on the local
  stack), so the 0.25 vCPU sizes (at most 2 GB, and slow Prisma migrations at start) and 1 GB leave
  too little room.
- **One task.** A task failure is a short outage until ECS replaces it. Autoscaling goes to 3.
- **Secrets layout.** The stack keeps its existing layout rather than one `DATABASE_URL` secret:
  the database user and password are generated by RDS in Secrets Manager and `start.sh` builds
  `DATABASE_URL` in the container, so the URL with the password is stored nowhere. The master key
  is generated by Secrets Manager. `DISABLE_ADMIN_UI`, `NO_DOCS`, `NO_REDOC`, and `NO_OPENAPI` are
  SSM parameters with the value `False` (they are not secrets), injected the same way.
- **API docs.** `/docs` is on, as requested (`NO_DOCS=False`), and reachable only from the admin
  networks through the internal load balancer; the API name and the UI name serve the same
  listener, and the path rules decide what answers.

## Estimated monthly cost (eu-west-1, on-demand, USD, without model usage)

| Item                                                        | Estimate           |
| ----------------------------------------------------------- | ------------------ |
| Fargate, 1 task, arm64, 0.5 vCPU and 2 GB (each extra: +17) | 17                 |
| Application Load Balancer (hours and low traffic)           | 20                 |
| RDS `db.t4g.micro` single-AZ and 20 GB gp3                  | 16                 |
| CloudWatch: logs, 8 alarms, dashboard, custom metrics       | 10 to 20           |
| KMS, 2 keys                                                 | 2                  |
| Secrets Manager, 4 secrets                                  | 2                  |
| ECR, S3 access logs, Route 53 queries                       | 1                  |
| **Total**                                                   | **about 70 to 80** |

Estimates from list prices, not a quote. Not included: Amazon Bedrock and Vertex AI usage, and the
existing NAT gateway's data charge (0.048 USD per GB) for the model traffic that now passes through
it. Options not taken: AWS WAF (about +10), a second task (+17), Multi-AZ database (+16), interface
endpoints (7 endpoints in 2 zones, about +110).

## Open decisions

Defaults are in place; say so if you want another choice before the deployment.

1. **AWS WAF is off** (`enableWaf=false`) to save about 10 USD a month. The load balancer is
   internal and limited to two networks. Without it there is no per-IP rate limit and no 20 MB body
   limit at the edge (the OCR size limit still applies in the gateway).
2. **Client networks**: `10.166.0.0/16` and `172.0.0.0/8`, taken from the VPC and its transit
   gateway route. `172.0.0.0/8` is wider than the private range `172.16.0.0/12`; give the real VPN
   ranges to narrow it. Administrators use the same two networks (`adminCidr`).
3. **CDK bootstrap** creates account-level resources (`CDKToolkit`) that are not specific to this
   project, with `AdministratorAccess` for the CloudFormation execution role by default. It is
   needed once per account and Region.
4. **Alarm e-mail**: none set, so alarms reach the SNS topic with no subscriber. Give an address to
   add `-c alarmEmail=`.
5. **Vertex AI**: no Google service-account key is available, so the secret holds `{}`. Gemini is
   off and `POST /v1/ocr` answers `503` until the key is stored. The OCR check is skipped unless you
   provide the key.
6. **Verification needs the VPN.** This machine does not reach the VPC's internal load balancer at
   the moment (`10.166.157.199:443` times out). Connect the VPN before step 6, or the checks from
   inside the network cannot run from here.
7. **Auth0**: the script replaces the application's URL lists with `http://localhost:4000`, the UI
   name, and the API name. Connections stay as they are; switching off all but the staff identity
   provider and assigning the role `LLM_GATEWAY_ADMIN` to users remain manual steps.
8. **GitHub workflow**: `deploy.yml` now builds, scans, and pushes the image and deploys both
   stacks, but the account has no GitHub OIDC provider or deploy role. This deployment runs from
   this machine; the workflow is not triggered.

## Verification after the deployment

From the VPN: `GET /health/liveliness` returns 200 on both names over HTTPS; HTTP redirects to
HTTPS; the names do not answer from the internet; sign-in to the Admin UI through Auth0; one Amazon
Nova call and one Claude call through the `eu.*` profiles, checked with the `x-litellm-model-name`
header; the calls appear in the Admin UI and on the CloudWatch dashboard; `/docs` answers only from
the admin networks. A failure is fixed in the code and redeployed; no console edit.

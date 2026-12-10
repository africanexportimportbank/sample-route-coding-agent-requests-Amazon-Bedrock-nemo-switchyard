# Deploying the gateway

Three shapes are supported. The stack creates its own VPC with a public load balancer (the default,
described in [README.md](README.md)); it creates its own VPC with an internal load balancer,
reached through a transit gateway ("A VPC of its own behind a transit gateway" below); or it runs
privately in an existing VPC behind an internal load balancer. This file covers the last shape and
the POC that uses it, and sums up the second.

## The move to a VPC of its own: planned, not deployed

[DEPLOY_PLAN.md](DEPLOY_PLAN.md) is the plan to move the POC out of the shared VPC, whose routes
break Vertex AI and part of Auth0 ("Known issues", item 1), into a VPC the stack creates: the
environment `poc2` ([envs/poc2.sh](envs/poc2.sh)), stack `AfxmLlmGateway-poc2`, with the ECS
services named `llm-gateway`, `llm-lens`, and `llm-clickhouse`. The code is on branch
`feat/own-vpc-service-names`. **Nothing of it is deployed**, and it waits for the owner's yes. The
stack described in the rest of this file, `AfxmLlmGateway-poc`, still serves both names, with the
resource names of commit `6fdad28`. `envs/poc.sh` marks it frozen (`ENV_FROZEN`): `make` refuses
to write to it from the current tree, because a deployment would rename its services and log
groups while it serves.

Status of the POC deployment: **deployed on December 7, 2026**, after the owner confirmed the
deployment plan. "Verification" says what was checked, "Known issues" what is still open, and
"Decisions and cost" what the plan decided, with the reasons and the cost estimate.

A second plan, [docs/deploy-plan-lens.md](docs/deploy-plan-lens.md), for LiteLLM 1.113.1 and the optional LiteLLM Lens
(`enableLens`), was deployed on December 10, 2026: see "Update of December 10, 2026".

## Target

| Item        | Value                                               |
| ----------- | --------------------------------------------------- |
| AWS account | `<account ID>` (from `aws sts get-caller-identity`) |
| Profile     | `mayoub-poc`                                        |
| Region      | `eu-west-1`                                         |
| VPC         | `<VPC ID>` (`<VPC CIDR>`), existing, not changed    |
| Stacks      | `AfxmLlmGatewayRegistry-poc`, `AfxmLlmGateway-poc`  |
| API         | `https://llm-gateway.poc.afreximbank.net`           |
| Admin UI    | `https://llm-dashboard.poc.afreximbank.net`         |

## Parameters

All are CDK context keys (`-c key=value`). The POC values are in
[envs/poc.sh](envs/poc.sh).

### Network: existing VPC or new VPC

The repository is public, so `envs/poc.sh` holds no identifier of the account or its network. The
account ID, the VPC and subnet IDs, the CIDR ranges, the hosted zone ID, and the certificate ARN
come from `envs/poc.private`, which git ignores; `envs/poc.private.example` is the template, and
`envs/poc.sh` refuses a missing, malformed, or placeholder value. This file writes `<VPC ID>`,
`<VPC CIDR>`, `<VPN range>`, and the like where it used to name them.

| Key                                    | Existing VPC                                                                | New VPC (default)                    |
| -------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------ |
| `vpcId`                                | Required. The VPC is imported and never changed                             | Leave unset; the stack creates a VPC |
| `vpcCidr`                              | Required                                                                    | Not used                             |
| `privateSubnetIds`, `privateSubnetAzs` | Required: two or more subnets in two or more zones, in the same order       | Not used                             |
| `dbSubnetIds`, `dbSubnetAzs`           | Optional; default is the private subnets                                    | Not used                             |
| `internal`                             | Must be `true`: internal load balancer in the private subnets               | Default `false` (internet-facing)    |
| `vpcEndpoints`                         | Default `false`; the VPC's NAT gateway carries the traffic                  | Default `true`                       |
| `allowedCidr`, `adminCidr`             | One network or a comma-separated list (at most 20 and 5); never `0.0.0.0/0` | The same                             |
| `egressSubnetCidrs`                    | Optional. CIDRs of new private subnets for the tasks (own egress, below)    | Refused                              |
| `egressPublicSubnetCidr`               | Optional. CIDR of one new public subnet for the stack's own NAT gateway     | Refused                              |
| `internetGatewayId`                    | Optional. The VPC's existing internet gateway (`igw-...`)                   | Refused                              |

With an existing VPC the stack creates no VPC, subnet, NAT gateway, route, internet gateway, flow
log, or S3 gateway endpoint, unless own egress is set. The private subnets need a route to the
internet (a NAT gateway) for Auth0 and Vertex AI. To find private subnets, list the route tables
with no internet gateway route:

```bash
aws ec2 describe-route-tables --profile mayoub-poc --region eu-west-1 \
  --filters Name=vpc-id,Values=<VPC ID> \
  --query 'RouteTables[].{table:RouteTableId,subnets:Associations[].SubnetId,targets:Routes[].[DestinationCidrBlock,GatewayId,NatGatewayId,TransitGatewayId]}'
```

### A VPC of its own behind a transit gateway

Leave `vpcId` unset and pass `internal=true`: the stack creates the VPC (two zones; public,
private, and isolated subnets; one NAT gateway; a flow log of rejected traffic; the S3 gateway
endpoint) and an internal load balancer in the private subnets. Nothing in it has a public
address except the NAT gateway. These keys apply to a created VPC only, and are refused with
`vpcId`:

| Key                    | Default       | Meaning                                                                                                                                  |
| ---------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `vpcCidr`              | `10.0.0.0/16` | CIDR of the created VPC, `/16` to `/21`. It must not overlap any network behind the transit gateway                                      |
| `transitGatewayId`     | none          | Attaches the private subnets to this transit gateway (`tgw-...`)                                                                         |
| `transitGatewayCidrs`  | none          | The networks behind it (the VPN). Private ranges (RFC 1918) only, none overlapping the VPC; required with `transitGatewayId`             |
| `transitGatewayRoutes` | `false`       | Adds a route to each of those networks in the private route tables. Set it once the attachment is `available` (RUNBOOK.md has the steps) |
| `privateDns`           | `false`       | A Route 53 private zone for each served name, associated with the VPC, pointing at the load balancer. Needs `domainName`                 |

`vpcEndpoints` (default `true` for a created VPC) adds the interface endpoints: Bedrock Runtime,
Secrets Manager, SSM, CloudWatch Logs, ECR API and Docker, and STS. With `false` the NAT gateway
carries that traffic. `dbSnapshotId` (any shape) creates the database from a snapshot; it keeps
the snapshot's KMS key, and the value must stay in the environment file for the life of the
database.

One NAT gateway is a cost choice: when its Availability Zone fails, the tasks in the other zone
lose Auth0 and Vertex AI (and, with `vpcEndpoints=false`, Bedrock and the other AWS APIs) until it
is back.

### Own egress in an existing VPC

Use it when the VPC's route tables do not carry the tasks' traffic to the internet (see "Known
issues", item 1). Set the three keys together; they need `vpcId`.

| Key                      | Rule                                                                                                                   |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `egressSubnetCidrs`      | One CIDR per entry of `privateSubnetAzs`, in the same order; two or more; `/16` to `/28`; inside `vpcCidr`; no overlap |
| `egressPublicSubnetCidr` | One CIDR, `/16` to `/28`, inside `vpcCidr`, no overlap with the others. The subnet is in the first zone                |
| `internetGatewayId`      | The internet gateway attached to the VPC. It is the target of one new route. It is not changed or attached             |

The blocks must be free in the VPC. Synth cannot check that without a lookup; CloudFormation
refuses a block that is in use.

The stack then creates, and names `afxm-llm-gateway-<envName>-egress...`:

- the private subnets, with one route table whose default route is the new NAT gateway;
- the public subnet, with one route table whose default route is the given internet gateway;
- one Elastic IP address and one public NAT gateway in the public subnet.

No subnet gives a public address on launch. The new route tables have no route to a transit
gateway. The Fargate tasks move to the new private subnets, and so do the interface endpoints with
`vpcEndpoints=true`. The load balancer stays in `privateSubnetIds`, and the database and the cache
stay in the DB subnets. Nothing that exists is changed: no existing subnet, route table, route, or
VPC attribute.

### Names and certificate

| Key                          | Meaning                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------ |
| `domainName`                 | Name of the API                                                                      |
| `additionalDomainNames`      | More names on the same load balancer, comma-separated                                |
| `uiDomainName`               | Name of the Admin UI (`PROXY_BASE_URL`); `domainName` or one of the additional names |
| `hostedZone`, `hostedZoneId` | Existing zone, imported by ID with no lookup. The stack adds alias records only      |
| `certificateArn`             | Existing certificate. Without it the stack creates one, validated in the zone        |

### Size and cost

| Key                                 | Default                   | POC       |
| ----------------------------------- | ------------------------- | --------- |
| `dbInstanceSize`                    | `small`                   | `micro`   |
| `dbMultiAz`                         | `true`                    | `false`   |
| `dbAllocatedGb`, `dbMaxAllocatedGb` | 20, 100                   | 20, 50    |
| `dbPerformanceInsights`             | `true`                    | `true`    |
| `taskCpu`, `taskMemoryMiB`          | 1024, 2048                | 512, 2048 |
| `desiredCount`, `maxCount`          | 2, 6                      | 1, 3      |
| `logRetentionDays`                  | 90                        | 14        |
| `enableWaf`                         | `true`                    | `false`   |
| `cpuArchitecture`                   | `arm64`                   | `arm64`   |
| `enableRedis`, `redisNodeType`      | `true`, `cache.t4g.micro` | the same  |

`taskMemoryMiB` must be a Fargate size for the `taskCpu` value: 512, 1024, or 2048 for 256; 1024 to
4096 for 512; 2048 to 8192 for 1024; 4096 to 16384 for 2048; 8192 to 30720 for 4096, in steps of
1024 above 256. `maxCount` is never below `desiredCount`.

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

The short form, for any environment that has a file in `envs/` (`envs/example.sh` is the template):

```bash
make status ENV=poc                    # stack, tasks, and the image they run
make diff ENV=poc                      # read-only
make release ENV=poc CONFIRM=deploy    # build, scan, push, deploy, check health
make deploy ENV=poc TAG=fa041ee CONFIRM=deploy   # settings or catalog only, same image
```

`make` reads the account, Region, profile, URLs, and CDK context from `envs/<ENV>.sh`, and refuses
to write when the credentials belong to another account. The first deployment of an environment
also needs the bootstrap and the Auth0 step below.

The long form, step by step. Run from the repository root. Steps 1, 2, 3, 4, and 6 write to AWS; step 5 writes to Auth0.

```bash
export AWS_PROFILE=mayoub-poc AWS_REGION=eu-west-1
aws sts get-caller-identity --query Account --output text   # <account ID>
source envs/poc.sh   # OWN_EGRESS=1 before it adds own egress: see "Known issues", item 1
TAG="$(git rev-parse --short HEAD)"

# 0. Review. Read-only.
yarn cdk diff --no-change-set "${CDK_CONTEXT[@]}" -c imageTag="$TAG"

# 1. Once per account and Region.
yarn cdk bootstrap aws://<account ID>/eu-west-1 "${CDK_CONTEXT[@]}" \
  --tags Project=afxm-llm-gateway --tags Env=poc

# 2. The ECR repository.
yarn cdk deploy AfxmLlmGatewayRegistry-poc "${CDK_CONTEXT[@]}"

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
yarn cdk deploy AfxmLlmGateway-poc "${CDK_CONTEXT[@]}" -c imageTag="$TAG"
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

| Item                 | Value                                                                                                                                     |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| API                  | `https://llm-gateway.poc.afreximbank.net`                                                                                                 |
| Admin UI             | `https://llm-dashboard.poc.afreximbank.net` (`/` redirects to `/ui/`)                                                                     |
| Load balancer        | `<load balancer DNS name>` (internal)                                                                                                     |
| ECS cluster, service | `afxm-llm-gateway-poc`, `afxm-llm-gateway-poc`                                                                                            |
| Database, cache      | `afxm-llm-gateway-poc` (RDS PostgreSQL), `afxm-llm-gateway-poc` (ElastiCache Valkey)                                                      |
| Repository           | `<account ID>.dkr.ecr.eu-west-1.amazonaws.com/afxm-llm-gateway/gateway`                                                                   |
| Image                | tag `fa041ee`, digest `sha256:4d601d677b506ddd3625b6661762fa165a8334e196b9c3207835bd7884bf417e`                                           |
| Master key secret    | `arn:aws:secretsmanager:eu-west-1:<account ID>:secret:afxm-llm-gateway/poc/master-key-WW0Qbc`                                             |
| Google key secret    | `arn:aws:secretsmanager:eu-west-1:<account ID>:secret:afxm-llm-gateway/poc/google-credentials-vZ6zDn`                                     |
| Other secrets        | `afxm-llm-gateway/poc/auth0`, `afxm-llm-gateway/poc/cache`, and the database secret (generated name, description "LiteLLM database user") |
| Log group            | `/afxm-llm-gateway/poc/litellm` (14 days)                                                                                                 |
| Alarm topic          | `arn:aws:sns:eu-west-1:<account ID>:afxm-llm-gateway-poc-alarms` (no subscriber)                                                          |
| Dashboard            | CloudWatch dashboard `afxm-llm-gateway-poc`                                                                                               |
| Stacks               | `AfxmLlmGateway-poc`, `AfxmLlmGatewayRegistry-poc`, and `CDKToolkit` (bootstrap)                                                          |

## Verification

Checked on December 7, 2026 from a workstation on the VPN, with the master key read from Secrets
Manager into a shell variable.

| Check                                             | Result                                                                                                                                 |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health/liveliness` on both names over HTTPS | 200                                                                                                                                    |
| HTTP                                              | 301 to HTTPS                                                                                                                           |
| Reachable from the internet                       | No: both names resolve to addresses inside `<VPC CIDR>`, and the load balancer scheme is `internal`                                    |
| Admin UI                                          | `/` on the UI name answers 302 to `/ui/`; `/ui/` answers 200; the logo served is `afrxm.png`                                           |
| Auth0 sign-in                                     | The SSO path redirects to `id.uat.afreximbank.net` with the application's client ID; the owner used the Admin UI during the deployment |
| Amazon Nova and Claude through `eu.*` profiles    | `nova-micro`, `claude-haiku`, `claude-sonnet`, and `switchyard` answered 200; the header named the EU profile                          |
| `global.*` profile                                | `bedrock/global.amazon.ergo-1.0` answered 200                                                                                          |
| Every listed Bedrock model, one call each         | 58 of 59 answered 200; `global.openai.gpt-6.2-sol` answered 403 (see "Known issues")                                                   |
| Spend in the Admin UI, metrics in CloudWatch      | Spend rows recorded for the calls; the `AfxmLlmGateway` metrics exist                                                                  |
| API documentation                                 | `/`, `/redoc`, `/openapi.json` on the API name answer only from the admin networks; nothing is public                                  |
| Shared cache                                      | LiteLLM logs that it uses the cache; the "No Redis configured" banner is gone                                                          |
| CloudWatch logs after the last deployment         | No start-up warning or error apart from the known issues                                                                               |
| `POST /v1/ocr`, Gemini                            | **Failed**: time-out (see "Known issues")                                                                                              |

Not checked from here: a full sign-in in a browser (done by the owner), and the alarms (no
subscriber).

### Update of December 9, 2026

The owner asked for the deployment of `main` at commit `ff2807a`: LiteLLM 1.113.0, the embedding
and Responses API paths, and the code-quality fixes (`CHANGELOG.md`). `make diff ENV=poc` showed
changes in the gateway stack only: one new listener rule, two new SSM parameters, the task
definition, the two role policies, and the dashboard. The database, the cache, the key, and the
VPC were not in it. `make push` and `make deploy` ran from a workstation.

| Check                                                         | Result                                                                                   |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Stacks                                                        | `AfxmLlmGatewayRegistry-poc` no changes; `AfxmLlmGateway-poc` `UPDATE_COMPLETE` in 209 s |
| Service                                                       | One task running image `ff2807a`, rollout `COMPLETED`                                    |
| Database migration at the first start                         | `prisma migrate deploy` ran against the RDS instance; the proxy started                  |
| `GET /health/liveliness` on both names                        | 200                                                                                      |
| `GET /v1/models` with the master key                          | 200, 93 names                                                                            |
| `POST /v1/chat/completions`, `simple` and `switchyard`        | 200, answered by `eu.amazon.nova-micro-v1:0` and `eu.anthropic.claude-haiku-5-5`         |
| `POST /v1/embeddings`, `bedrock/amazon.titan-embed-text-v2:0` | 200, 1,024 dimensions                                                                    |
| `POST /v1/responses`, `simple`                                | 200                                                                                      |
| Start-up log                                                  | `catalog_validated` with the four optional features off; `ui_settings_applied`           |

One error line at start: a time-out on the first ping of the shared cache, once, with none after
it in the following minutes. No manual snapshot was taken before the migration; the instance
keeps 7 days of automated backups. Not checked in this update: the Admin UI and a sign-in in a
browser, the new dashboard table, a rollback to the earlier image, `scripts/smoke-test.sh`, and
the live tests. Gemini and OCR still wait for own egress (see "Known issues").

### Update of December 10, 2026

The owner asked for the deployment of branch `feat/lens-litellm-1.113.1`: LiteLLM 1.113.1, the
Chat model logos, and LiteLLM Lens 0.15.0 with `lensStoreContent` off. The images carry the tag
`4e6a241`; the stack was synthesized at commit `2432b05`, which changes one health-check setting
and no image.

| Step                                  | Result                                                                                                                                                                                                                    |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `make deploy-registry`                | Two repositories added, `afxm-llm-gateway/lens` and `afxm-llm-gateway/clickhouse`                                                                                                                                         |
| Three images built, scanned, pushed   | Tag `4e6a241` in the three repositories. Run side by side, each with its own `SANITY_CACHE`: `scripts/build-push.sh` keeps one scan archive per cache directory, and three runs on one directory overwrite each other's   |
| `make deploy`, first run              | **Failed and rolled back.** Amazon ECS refused the Lens task definition: 12 health-check retries on the ClickHouse container, where 10 is the limit. `UPDATE_ROLLBACK_COMPLETE`; the gateway kept running image `ff2807a` |
| After the rollback                    | The Lens log group stayed (its removal policy is retain), empty. It was deleted by hand so that the next run could create it. Fix: 10 retries, 12 seconds apart, and a test for the Amazon ECS limits                     |
| `make deploy TAG=4e6a241`, second run | `UPDATE_COMPLETE` in 318 s                                                                                                                                                                                                |
| Gateway service                       | One task on image `4e6a241`, rollout `COMPLETED`, target healthy. Log: `catalog_validated`, 269 migrations found and none to apply, "Agent tracing enabled (store=lens)", `ui_settings_applied`                           |
| Lens service                          | One task on the new instance, rollout `COMPLETED`, target healthy on `/health/ready` (so Lens reached its ClickHouse)                                                                                                     |
| Volumes                               | Two encrypted 30 GiB volumes; the data volume `/dev/xvdf` is not deleted with the instance                                                                                                                                |

Checked afterwards from a workstation on the VPN, with the master key:

| Check                                                  | Result                                                                                                                   |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `GET /health/liveliness` on both names                 | 200                                                                                                                      |
| `GET /lens/service`                                    | `connected: true`, storage ready, credentials ready, release 0.15.0                                                      |
| `GET /lens/admin/gateway`                              | Connected to `https://llm-dashboard.poc.afreximbank.net`, 87 models listed: Lens reaches the gateway from inside the VPC |
| The Lens model key                                     | Exists, with the default limits (budget 25 per 30 days, 60 requests and 200,000 tokens a minute, 10 parallel)            |
| `POST /v1/traces`, `POST /v1/logs`                     | `403` with the reason: agent traces are off                                                                              |
| `POST /v1/chat/completions`, `simple` and `switchyard` | 200, answered by `eu.amazon.nova-micro-v1:0` and `eu.anthropic.claude-haiku-5-5`; `x-litellm-version: 1.113.1`           |
| `GET /v1/models`                                       | 200, 93 names                                                                                                            |
| `GET /ui/lens/`, `GET /lens/ui/`                       | 200                                                                                                                      |
| The Chat page                                          | Carries the logo script; the script and a logo file answer 200 from the gateway                                          |

Not checked: a sign-in through Auth0 and the Lens and Chat pages in a browser (the checks above
are plain requests), that the spend record of a call shows in Lens, that ClickHouse writes to the
data volume (the user data mounts it; nobody opened a shell on the instance), the first snapshot,
a restore, Landlock on the instance's kernel, `scripts/smoke-test.sh`, and the live tests.

## Known issues

1. **Vertex AI is unreachable from this VPC, so Gemini and OCR time out.** Fix: **code ready, not
   deployed** ([DEPLOY_PLAN.md](DEPLOY_PLAN.md)).
   - **Root cause, confirmed on December 10, 2026.** Both route tables of the VPC, the private one
     (`<route table ID>`) and the public one, send `172.0.0.0/8` to the transit gateway. The VPN
     needs two `/16` ranges inside it (`<VPN ranges>`): the other VPC of the account routes only
     those two to the same transit gateway. The rest of `172.0.0.0/8` is public address space,
     and holds public addresses this gateway calls: the
     regional Vertex AI endpoints resolve to `172.217.112.4` to `172.217.119.4`, and one of the two
     Auth0 addresses is `172.64.153.85`. Their packets go to the transit gateway and never reach
     the internet, even after the VPC's NAT gateway. The route tables are not this project's, so
     they were not changed.
   - **Two more causes behind the same symptom**, found once egress was taken out of the picture
     (a local gateway with the POC's Google key; `docs/status.md` has the evidence). Each Gemini
     model exists in some Vertex AI locations only, and the catalog sent every one to
     `vertexLocation`: fixed in the catalog on the branch (each verified model is pinned with its
     location). And `mistral-ocr-2505` answers 404 in every location tried: the model is not
     enabled for the Google Cloud project, which a project owner does in the console.
   - **Fix chosen: a VPC of its own** (the environment `poc2`). It supersedes own egress below,
     which stays in the code as an option for an existing VPC and was never deployed.
   - **Own egress (superseded).** The gateway gets its own subnets and its own NAT gateway in the
     VPC ("Own egress in an existing VPC" above). `envs/poc.sh` adds the three keys only with
     `OWN_EGRESS=1` (`make deploy ENV=poc OWN_EGRESS=1 CONFIRM=deploy`), so a plain deploy matches
     what runs. The keys: private subnets `<egress subnet CIDR>` and `<egress subnet CIDR>`, public subnet
     `<egress public subnet CIDR>`, internet gateway `<internet gateway ID>`. Nothing that exists is changed.
   - **Cost.** About 35 USD a month more for the NAT gateway, plus its data charge (0.048 USD per
     GB). The public IPv4 address adds about 4 USD.
   - **Before it is deployed.** The NAT gateway needs one Elastic IP address. The account uses 5 of
     its quota of 5. The owner must raise the quota or release an address first, or the stack
     update fails and rolls back.
   - **On the deployment.** The update adds the network resources and updates the ECS service in
     place: new tasks start in the new subnets and the old ones stop. The load balancer, the
     database, the cache, and the security groups are not replaced.
   - **Still open in this stack.** `allowedCidr` and `adminCidr` name `172.0.0.0/8`, which is
     wider than the private range `172.16.0.0/12`. `envs/poc2.sh` admits the two VPN ranges only.
2. **`global.openai.gpt-6.2-sol` answers 403** until an account administrator completes its AWS
   Marketplace subscription in Amazon Bedrock. Noted and left for later at the owner's request. The
   task role has no Marketplace permission, on purpose.
3. **A leftover log group**, `/aws/ecs/containerinsights/AfxmLlmGateway-poc-GatewayCluster47699BCF-4WzXmp1DAU55/performance`:
   Amazon ECS created it for the first deployment's cluster, before the resources were named. It is
   empty after one day and was not deleted (no delete was run in this deployment).
4. **No alarm subscriber.** Pass `-c alarmEmail=<address>` to receive the alarms.

## Decisions and cost

This section keeps what the deployment plan of December 2026 decided and estimated. The plan's
step list, its discovery notes, and its verification list are in the sections above as what was
done.

### Decisions taken, with the reason

- **Database: RDS `db.t4g.micro`, not Aurora Serverless v2.** LiteLLM needs PostgreSQL for keys,
  teams, users, budgets, and spend logs: small tables, a few connections. LiteLLM holds a
  connection pool and writes spend in the background, so an Aurora cluster with a minimum of 0 ACU
  would not pause; at its 0.5 ACU floor it costs about 50 USD a month before storage, against about
  16 USD for the RDS instance.
- **Task size 0.5 vCPU and 2 GB.** The gateway uses about 600 MB idle (measured on the local
  stack), so the 0.25 vCPU sizes (at most 2 GB, and slow Prisma migrations at start) and 1 GB leave
  too little room.
- **One task.** A task failure is a short outage until ECS replaces it. Autoscaling goes to 3.
- **Shared cache: one Valkey node.** The plan had no cache, because one to three tasks work
  without it. The owner asked for it after the confirmation, so that rate limits and budgets hold
  across workers and tasks (`enableRedis=true`, `cache.t4g.micro`).
- **AWS WAF is off** (`enableWaf=false`) to save about 10 USD a month. The load balancer is
  internal and limited to two networks. Without it there is no per-IP rate limit and no 20 MB body
  limit at the edge (the OCR size limit still applies in the gateway).
- **No interface endpoints** (`vpcEndpoints=false`). The plan relied on the VPC's NAT gateway for
  all egress; seven endpoints in two zones would cost about 110 USD a month.
- **Client networks stricter than the VPC's other internal applications.** Their load balancers
  accept 80 and 443 from `0.0.0.0/0`; this one accepts `<VPC CIDR>` and `<VPN range>` only, for
  clients and administrators alike.
- **Secrets layout.** The stack keeps its layout rather than one `DATABASE_URL` secret (see
  "Secrets and settings"). `DISABLE_ADMIN_UI`, `NO_DOCS`, `NO_REDOC`, and `NO_OPENAPI` are SSM
  parameters, because they are not secrets.
- **API docs are on** (`NO_DOCS=False`), as requested, and reachable only from the admin networks.
  The API name and the UI name serve the same listener; the path rules decide what answers.
- **Deployed from a workstation, not from the workflow.** At the time of the plan the account had
  no GitHub OIDC provider and no deploy role, so `deploy.yml` was not triggered.

### Open decisions

- Own egress in this VPC, or a dedicated VPC: a dedicated VPC, by the owner's brief of December
  10, 2026. What still waits for the owner is in [DEPLOY_PLAN.md](DEPLOY_PLAN.md) and in
  `AUDIT.md`, "Open decisions".
- An alarm address ("Known issues", item 4).
- Auth0: connections were left as they are. Switching off all but the staff identity provider and
  assigning the role `LLM_GATEWAY_ADMIN` to users are manual steps
  ([SECURITY.md](SECURITY.md#known-limitations)).

### Estimated monthly cost

`eu-west-1`, on-demand, USD, without model usage. Estimates from list prices, not a quote.

| Item                                                                | Estimate           |
| ------------------------------------------------------------------- | ------------------ |
| Fargate, 1 task, arm64, 0.5 vCPU and 2 GB (each extra: +17)         | 17                 |
| Application Load Balancer (hours and low traffic)                   | 20                 |
| RDS `db.t4g.micro` single-AZ and 20 GB gp3                          | 16                 |
| CloudWatch: logs, 8 alarms, dashboard, custom metrics               | 10 to 20           |
| KMS, 2 keys                                                         | 2                  |
| Secrets Manager, 4 secrets                                          | 2                  |
| ECR, S3 access logs, Route 53 queries                               | 1                  |
| ElastiCache Valkey, 1 `cache.t4g.micro` node (added after the plan) | about 10           |
| **Total**                                                           | **about 80 to 90** |

The plan counted four secrets; the cache added a fifth. Not included: Amazon Bedrock and Vertex AI
usage, and the existing NAT gateway's data charge (0.048 USD per GB) for the model traffic that
passes through it. Options not taken: AWS WAF (about +10), a second task (+17), a Multi-AZ
database (+16), interface endpoints (about +110).

With own egress (not deployed yet): about 120 to 130 USD a month, plus 0.048 USD per GB through the
stack's NAT gateway.

## Rollback

The steps are in [RUNBOOK.md](RUNBOOK.md#rollback): a bad image, setting, or stack change (the
deployment circuit breaker, then the previous commit with its image tag), the Auth0 application
URLs, the database, and what stays behind when a deployment is removed. The runbook also covers
key rotation, sign-in problems, and `AccessDenied` errors.

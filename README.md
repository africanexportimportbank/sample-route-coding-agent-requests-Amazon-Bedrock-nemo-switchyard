# Afreximbank LLM gateway

An OpenAI- and Anthropic-compatible gateway in front of Amazon Bedrock, for coding agents and
internal applications. It runs [LiteLLM](https://github.com/BerriAI/litellm) on ECS Fargate with
the [NVIDIA Switchyard](https://github.com/NVIDIA-NeMo/Switchyard) routing plugin, and calls only
the **EU cross-Region inference profiles** (`eu.*`) of Claude and Amazon Nova from `eu-west-1`.

This repository started as a fork of the AWS sample
`sample-route-coding-agent-requests-Amazon-Bedrock-nemo-switchyard`. [AUDIT.md](AUDIT.md) records
what was changed to make it fit for a proof of concept run in production conditions, and what is
still open.

- [Architecture](#architecture)
- [Models](#models)
- [Run it locally](#run-it-locally)
- [Deploy](#deploy)
- [Configuration reference](#configuration-reference)
- [Use the gateway](#use-the-gateway)
- [Connect Claude Code](#connect-claude-code)
- [Admin UI and Auth0](#admin-ui-and-auth0)
- [Dashboard and alarms](#dashboard-and-alarms)
- [Development](#development)
- [More documentation](#more-documentation)

## Architecture

```mermaid
flowchart LR
  subgraph clients[Allowed networks]
    agent[Coding agents and apps<br/>allowedCidr]
    admin[Administrators<br/>adminCidr]
  end
  auth0[(Auth0<br/>OIDC sign-in)]

  subgraph aws[AWS eu-west-1]
    waf[AWS WAF<br/>reputation, rate limit, size limit]
    alb[Application Load Balancer<br/>HTTPS, path and source rules]
    subgraph vpc[VPC, two Availability Zones]
      subgraph private[Private subnets]
        tasks[Fargate tasks x2..6<br/>LiteLLM + Switchyard plugin]
      end
      subgraph data[Isolated subnets]
        rds[(RDS PostgreSQL<br/>keys, teams, spend)]
      end
      vpce[VPC endpoints<br/>Bedrock, Secrets Manager, SSM,<br/>Logs, ECR, S3]
    end
    sm[Secrets Manager + SSM<br/>keys and settings]
    cw[CloudWatch<br/>logs, metrics, dashboard, alarms]
    sns[SNS alarm topic]
    bedrock[Amazon Bedrock<br/>EU inference profiles]
  end

  agent -->|/v1/chat/completions, /v1/messages, /v1/models| waf
  admin -->|/ui, /sso, API docs, key management| waf
  waf --> alb --> tasks
  tasks --> rds
  tasks --> vpce --> bedrock
  vpce --> sm
  tasks -.->|token and userinfo, through NAT| auth0
  tasks --> cw --> sns
```

Request flow:

1. A client sends a request with a LiteLLM key and a model group name: a tier (`simple`,
   `standard`, `complex`), the routed group `switchyard`, or a pinned model (`claude-sonnet`).
2. The load balancer forwards the five API paths for every allowed network. Everything else
   LiteLLM serves (Admin UI, SSO callback, API docs, key management) is forwarded only for
   `adminCidr`; other sources get `404`.
3. LiteLLM checks the key. For a group with two models, the Switchyard plugin picks one from the
   request (profile `stage`) or at random by weight (profile `random`).
4. LiteLLM calls the chosen EU inference profile through the Bedrock Converse API. On a throttle or
   a server error it retries, then falls back to the next group.
5. The response header `x-litellm-model-name` names the model that answered. One JSON log line per
   call feeds the CloudWatch metrics.

## Models

One catalog, [`profiles/litellm.yaml`](profiles/litellm.yaml), defines every model, its tier, its
EU price, and the fallbacks. The stack derives the IAM policy and the dashboard price table from it.

| Group you request                                                      | Models (first is preferred)         | Falls back to         |
| ---------------------------------------------------------------------- | ----------------------------------- | --------------------- |
| `simple`                                                               | Nova Lite, Nova Micro               | `standard`            |
| `standard`                                                             | Claude Haiku 5.5, Nova Pro          | `complex`             |
| `complex`                                                              | Claude Sonnet 5.5                   | `standard`            |
| `switchyard`                                                           | Claude Sonnet 5.5, Claude Haiku 5.5 | `complex`, `standard` |
| `nova-micro`, `nova-lite`, `nova-pro`, `claude-haiku`, `claude-sonnet` | that one model                      | none                  |

| Catalog entry   | Bedrock inference profile        | Tier     | Input USD / 1M tokens | Output USD / 1M tokens |
| --------------- | -------------------------------- | -------- | --------------------- | ---------------------- |
| `nova-micro`    | `eu.amazon.nova-micro-v1:0`      | simple   | 0.040                 | 0.160                  |
| `nova-lite`     | `eu.amazon.nova-lite-v1:0`       | simple   | 0.069                 | 0.276                  |
| `nova-pro`      | `eu.amazon.nova-pro-v1:0`        | standard | 0.920                 | 3.680                  |
| `claude-haiku`  | `eu.anthropic.claude-haiku-5-5`  | standard | 0.110                 | 0.550                  |
| `claude-sonnet` | `eu.anthropic.claude-sonnet-5-5` | complex  | 2.200                 | 11.000                 |

Nova Premier has no EU inference profile, so it is not in the catalog. [docs/MODELS.md](docs/MODELS.md)
explains how the IDs and prices were verified, how to override a model with
`GATEWAY_MODEL_<CATALOG_ID>`, and how to add one.

## Run it locally

The local stack is the same image with PostgreSQL beside it. It calls Amazon Bedrock with your own
credentials, so requests are billed.

```bash
cp .env.example .env.local          # gitignored; fill in LITELLM_MASTER_KEY and POSTGRES_PASSWORD
scripts/auth0-setup.sh --base-url http://localhost:4000   # optional: Auth0 sign-in for the UI
eval "$(aws configure export-credentials --format env)"   # temporary AWS credentials
docker compose --env-file .env.local up --build --wait
```

- API: `http://localhost:4000/v1/chat/completions`
- Admin UI: `http://localhost:4000/ui/`
- Stop: `docker compose --env-file .env.local down` (add `-v` to delete the local database)

The first image build compiles Switchyard's Rust bindings and takes several minutes.

## Deploy

**Nothing in this repository has been deployed to AWS.** The stack synthesizes and lints clean; run
the steps below yourself. They create billable resources (NAT gateway, load balancer, RDS, Fargate,
VPC endpoints, WAF).

Prerequisites: Node.js 22 or later, Docker, AWS CLI v2 with credentials for the target account,
`jq`, and the `auth0` CLI logged in to the tenant.

1. Install and check.

   ```bash
   yarn install --immutable
   yarn lint && yarn build && yarn test
   AWS_REGION=eu-west-1 scripts/preflight.sh      # read-only: toolchain, identity, bootstrap, model access
   ```

2. Bootstrap CDK once per account and Region (the account has no `CDKToolkit` stack yet).

   ```bash
   yarn cdk bootstrap "aws://$(aws sts get-caller-identity --query Account --output text)/eu-west-1"
   ```

3. Create the Auth0 application and store its client in Secrets Manager. The script changes only
   the application `afxm-llm-gateway-admin` and the role `LLM_GATEWAY_ADMIN`, writes the client
   secret to `.env.local`, and prints the `aws secretsmanager create-secret` command for you to run.

   ```bash
   scripts/auth0-setup.sh --base-url https://llm-gateway.poc.afreximbank.net \
     --base-url http://localhost:4000
   # then run the printed command, with <env> replaced by poc:
   #   aws secretsmanager create-secret --region eu-west-1 --name afxm-llm-gateway/poc/auth0 ...
   ```

4. Deploy. `allowedCidr` and a listener choice are required; synth fails without them.

   ```bash
   yarn cdk deploy \
     -c envName=poc \
     -c allowedCidr=<network of the gateway's clients, e.g. 198.51.100.0/24> \
     -c adminCidr=<network of the administrators, e.g. 198.51.100.16/28> \
     -c domainName=llm-gateway.poc.afreximbank.net \
     -c hostedZone=poc.afreximbank.net \
     -c alarmEmail=<address that receives the alarms>
   ```

   With `hostedZone`, the stack creates the certificate and the DNS record. To reuse an existing
   certificate instead, pass `-c certificateArn=<ARN>` in place of `hostedZone` and point the name
   at the `LoadBalancerDnsName` output yourself.

5. After the deployment:
   - Confirm the SNS subscription e-mail.
   - In Auth0, under Applications > `afxm-llm-gateway-admin` > Connections, switch off every
     connection except the staff identity provider, then give administrators the role:
     `auth0 users roles assign <user-id> --roles <role-id>`.
   - Run the smoke test printed in the `SmokeTestCommand` output (it makes real model calls).

To update, run the same `cdk deploy` again. A change to `profiles/` or a setting rolls out as a new
task definition with no image rebuild. [RUNBOOK.md](RUNBOOK.md) covers rollback, key rotation,
sign-in problems, and `AccessDenied` errors.

## Configuration reference

### Deployment settings (CDK context, `-c key=value` or `cdk.json`)

| Key                                | Default                                      | Meaning                                                                              |
| ---------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------ |
| `allowedCidr`                      | required                                     | IPv4 network that may call the API paths. Never `0.0.0.0/0`.                         |
| `adminCidr`                        | `allowedCidr`                                | Network that may reach the Admin UI, SSO, API docs, and management API.              |
| `domainName` + `hostedZone`        | none                                         | HTTPS with a certificate and DNS record created by the stack.                        |
| `domainName` + `certificateArn`    | none                                         | HTTPS with an existing ACM certificate in the stack Region.                          |
| `allowPlainHttp`                   | `false`                                      | Plain HTTP for a short test. Cannot be combined with HTTPS settings or `uiAuth=sso`. |
| `envName`                          | `poc`                                        | Names the stack (`AfxmLlmGateway-<envName>`), the SSM path, and the secrets.         |
| `region`                           | `eu-west-1`                                  | Must be an EU Region.                                                                |
| `routingProfile`                   | `stage`                                      | `stage` or `random` (`profiles/<name>/switchyard.toml`).                             |
| `uiAuth`                           | `sso` with HTTPS, `password` with plain HTTP | Admin UI sign-in.                                                                    |
| `auth0Issuer`, `auth0TenantDomain` | set in `cdk.json`                            | Token issuer and canonical tenant domain.                                            |
| `auth0AdminRole`                   | `LLM_GATEWAY_ADMIN`                          | Auth0 role mapped to LiteLLM `proxy_admin`.                                          |
| `auth0SecretName`                  | `afxm-llm-gateway/<envName>/auth0`           | Secret with `client_id` and `client_secret`.                                         |
| `allowedEmailDomains`              | none                                         | Comma-separated e-mail domains allowed to sign in.                                   |
| `litellmLicenseSecretName`         | none                                         | Secret holding a LiteLLM licence key (more than five SSO users).                     |
| `uiLogoUrl`, `uiFaviconUrl`        | none                                         | HTTPS URLs of the Admin UI logo and favicon.                                         |
| `desiredCount`, `maxCount`         | `2`, `6`                                     | Task count range. The minimum is 2.                                                  |
| `dbMultiAz`                        | `true`                                       | Standby database instance in a second Availability Zone.                             |
| `alarmEmail`                       | none                                         | Address subscribed to the alarm topic.                                               |
| `dailyCostAlarmUsd`                | `50`                                         | Estimated spend per day that raises the cost alarm.                                  |
| `latencyAlarmSeconds`              | `60`                                         | p95 response time that raises the latency alarm.                                     |
| `cpuArchitecture`                  | `arm64`                                      | `arm64` or `x86_64`.                                                                 |

`GATEWAY_MODEL_<CATALOG_ID>` in the shell that runs `cdk` overrides a catalog entry's Bedrock ID,
for example `GATEWAY_MODEL_CLAUDE_SONNET=eu.anthropic.claude-sonnet-5`. The IAM policy and the
container follow it.

### Container settings

In AWS, each name below is an SSM parameter under `/afxm-llm-gateway/<envName>/` or a Secrets
Manager value, injected through the task definition's `secrets`. Locally they come from
`.env.local`. No value is hardcoded in the image.

| Variable                                                                                                 | Source in AWS                                                                              | Meaning                                                                         |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| `LITELLM_MASTER_KEY`                                                                                     | Secrets Manager (generated suffix; the key is `sk-<suffix>`)                               | Admin key. Use it to create per-user keys, not in clients.                      |
| `DATABASE_URL`                                                                                           | Composed at start from the RDS secret (`DB_HOST`, `DB_PORT`, `DB_USERNAME`, `DB_PASSWORD`) | PostgreSQL connection.                                                          |
| `PROXY_BASE_URL`                                                                                         | SSM                                                                                        | Public URL of the gateway; Auth0 calls back to `<url>/sso/callback`.            |
| `DISABLE_ADMIN_UI`, `NO_DOCS`, `NO_REDOC`, `NO_OPENAPI`                                                  | SSM, all `False`                                                                           | Admin UI and API docs are served; the load balancer limits them to `adminCidr`. |
| `LITELLM_CORS_ORIGINS`                                                                                   | SSM                                                                                        | Browser origins allowed to call the API (the gateway's own URL).                |
| `GENERIC_CLIENT_ID`, `GENERIC_CLIENT_SECRET`                                                             | Secrets Manager (`auth0SecretName`)                                                        | Auth0 application.                                                              |
| `GENERIC_AUTHORIZATION_ENDPOINT`, `GENERIC_TOKEN_ENDPOINT`, `GENERIC_USERINFO_ENDPOINT`, `GENERIC_SCOPE` | SSM                                                                                        | Auth0 OIDC endpoints; scope `openid email profile`.                             |
| `GENERIC_ROLE_MAPPINGS_GROUP_CLAIM`, `GENERIC_ROLE_MAPPINGS_ROLES`, `GENERIC_ROLE_MAPPINGS_DEFAULT_ROLE` | SSM                                                                                        | Auth0 role claim to LiteLLM role.                                               |
| `PROXY_LOGOUT_URL`, `ALLOWED_EMAIL_DOMAINS`                                                              | SSM                                                                                        | Auth0 logout URL; optional e-mail domain allowlist.                             |
| `UI_USERNAME`, `UI_PASSWORD`                                                                             | Secrets Manager (generated), only with `uiAuth=password`                                   | Fallback Admin UI login.                                                        |
| `UI_LOGO_PATH`, `LITELLM_FAVICON_URL`                                                                    | SSM (`unset` until configured)                                                             | Branding.                                                                       |
| `GATEWAY_MODEL_<CATALOG_ID>`                                                                             | Task environment, from the deploying shell                                                 | Model override.                                                                 |
| `AWS_REGION`, `JSON_LOGS`, `LITELLM_LOG`, `LITELLM_LOCAL_MODEL_COST_MAP`                                 | Task environment                                                                           | Region, JSON logs, log level, bundled cost map.                                 |

An SSM value of `unset` means "not set": the start script drops the variable. After changing a
parameter or a secret, force a new deployment of the service (see the runbook).

## Use the gateway

Create a key per user or application; keep the master key for administration.

```bash
GATEWAY=https://llm-gateway.poc.afreximbank.net
MASTER_KEY=$(eval "$(aws cloudformation describe-stacks --region eu-west-1 --stack-name AfxmLlmGateway-poc \
  --query "Stacks[0].Outputs[?OutputKey=='MasterKeyCommand'].OutputValue" --output text)")

# From the admin network: create a key limited to some groups, with a budget.
curl -sS "$GATEWAY/key/generate" -H "Authorization: Bearer $MASTER_KEY" -H 'Content-Type: application/json' \
  -d '{"key_alias": "alice-laptop", "models": ["switchyard", "simple", "standard", "complex"], "max_budget": 25, "budget_duration": "30d"}'

# From any allowed network:
curl -sS -D - "$GATEWAY/v1/chat/completions" -H "Authorization: Bearer <key>" -H 'Content-Type: application/json' \
  -d '{"model": "simple", "messages": [{"role": "user", "content": "Say hello."}], "max_tokens": 50}'
```

The same keys can be created in the Admin UI. `GET /v1/models` lists the groups a key may use.

## Connect Claude Code

Claude Code talks to the Anthropic-compatible `/v1/messages` path.

```bash
export ANTHROPIC_BASE_URL=https://llm-gateway.poc.afreximbank.net
export ANTHROPIC_AUTH_TOKEN=<your gateway key>
export ANTHROPIC_MODEL=switchyard                    # Switchyard picks Sonnet or Haiku per request
export ANTHROPIC_DEFAULT_SONNET_MODEL=claude-sonnet
export ANTHROPIC_DEFAULT_HAIKU_MODEL=claude-haiku
export ANTHROPIC_DEFAULT_OPUS_MODEL=claude-sonnet    # the catalog has no Opus model
claude
```

Or put the same names under `env` in `~/.claude/settings.json`. Use `ANTHROPIC_MODEL=claude-sonnet`
to pin the model. `/v1/messages` was verified locally with `switchyard` and `claude-sonnet`; a full
Claude Code session against a deployed gateway has not been run yet (see [AUDIT.md](AUDIT.md)).

## Admin UI and Auth0

- URL: `<gateway>/ui/`, reachable from `adminCidr` only.
- Sign-in: Auth0 through LiteLLM's generic OIDC SSO. Users with the Auth0 role `LLM_GATEWAY_ADMIN`
  become `proxy_admin`; everyone else is `internal_user_viewer`. The tenant's existing post-login
  Action already adds the roles claim, so no tenant setting was changed.
- LiteLLM allows SSO for up to five users without a licence. Beyond that, store a licence key in Secrets Manager and deploy with
  `-c litellmLicenseSecretName=<name>`, or
  deploy with `-c uiAuth=password`.
- Branding: set `uiLogoUrl` and `uiFaviconUrl` (or `UI_LOGO_PATH` and `LITELLM_FAVICON_URL` locally,
  with files under `assets/brand/`). The repository holds no Afreximbank logo yet; see the open
  decisions in [AUDIT.md](AUDIT.md). The Auth0 Universal Login page is tenant-wide and was not changed.

## Dashboard and alarms

The stack creates the CloudWatch dashboard `afxm-llm-gateway-<envName>` (output `DashboardUrl`):
requests, latency p50/p95/p99, input and output tokens, cost by model, key, and team, errors,
throttles, which model answered each group, and fallbacks, for both model families, plus load
balancer, task, and database health. The figures come from one JSON log line per model call
(CloudWatch embedded metric format, namespace `AfxmLlmGateway`), which carries the request ID and
never the prompt or the response. The Admin UI's Usage page shows the same spend from the database.

Alarms notify the SNS topic (output `AlarmTopicArn`): 5xx responses, p95 latency, Bedrock
throttles, failed fallbacks, estimated daily cost, unhealthy tasks, database CPU, and database
storage.

## Development

```bash
yarn lint                 # eslint + prettier --check
yarn build                # tsc --noEmit
yarn test                 # Jest: validators, stack synthesis, cdk-nag
yarn test:python          # host-side Python tests
yarn validate:profile stage
docker build -t afxm-llm-gateway:local docker/gateway
yarn test:proxy           # image against a local mock provider
RUN_LIVE_TESTS=1 python3 -m unittest discover -s test/live -v   # opt-in: real Nova and Claude calls
```

Offline synth, as CI runs it (no AWS credentials):

```bash
CDK_DEFAULT_ACCOUNT=123456789012 yarn cdk synth --quiet \
  -c allowedCidr=203.0.113.0/24 -c allowPlainHttp=true
```

CI (`.github/workflows/ci.yml`) runs lint, type-check, tests, synth and cfn-lint, shellcheck, the
image build, Trivy and pip-audit scans, the in-image and mock-provider tests, `yarn npm audit`, and
gitleaks. [CONTRIBUTING.md](CONTRIBUTING.md) has the details, including how to bump the pinned image.

## More documentation

- [AUDIT.md](AUDIT.md): findings, status, and open decisions.
- [RUNBOOK.md](RUNBOOK.md): rollback, key rotation, Auth0 problems, `AccessDenied`.
- [docs/MODELS.md](docs/MODELS.md): catalog, verification, overrides, adding a model.
- [docs/DECISIONS.md](docs/DECISIONS.md), [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md),
  [SECURITY.md](SECURITY.md).

## License

MIT-0, as the upstream sample. See [LICENSE](LICENSE) and [THIRD-PARTY-LICENSES](THIRD-PARTY-LICENSES).

# Audit: POC-production readiness

Audit of `afxm-llm-gateway` (LiteLLM proxy with the NVIDIA Switchyard routing plugin, forked from
the AWS sample) on 2026-12-07, branch `poc-production-readiness`.

**Nothing was deployed to AWS.** No `cdk deploy`, no AWS create, update, or delete call, and no
Secrets Manager or SSM write was made. AWS was used read-only (`bedrock list-inference-profiles`,
`pricing get-products`, `rds describe-db-engine-versions`, `route53`/`acm`/`cloudformation` list
calls) and for model inference from the local Compose stack and the opt-in live test.

One change was made outside this repository, in the Auth0 tenant `portal-uat`, by
`scripts/auth0-setup.sh`: the application `afxm-llm-gateway-admin` and the role
`LLM_GATEWAY_ADMIN` were created. No other application, connection, Action, or tenant setting was
changed, and no user was given the role.

## Final status

| Severity | Found | Fixed | Accepted (with reason) | Open |
| -------- | ----- | ----- | ---------------------- | ---- |
| Critical | 0     | 0     | 0                      | 0    |
| High     | 6     | 6     | 0                      | 0    |
| Medium   | 24    | 21    | 2                      | 1    |
| Low      | 13    | 5     | 8                      | 0    |

The one open Medium item (S9, Auth0 connections) needs a change in the Auth0 tenant that only you
can decide; see [Open decisions](#open-decisions).

### Checks

| Check                                                           | Command                                                      | Result (2026-12-07)                                              |
| --------------------------------------------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------- |
| Lint                                                            | `yarn lint`                                                  | pass                                                             |
| Type-check                                                      | `yarn build`                                                 | pass                                                             |
| Unit and stack tests, cdk-nag                                   | `yarn test`                                                  | 7 suites, 470 tests pass                                         |
| Host Python tests                                               | `yarn test:python`                                           | 188 pass, 3 skipped (need PyYAML; they pass in the image)        |
| In-image tests (catalog, routing, fallback, auth, start script) | see CLAUDE.md                                                | 57 pass                                                          |
| Image against a mock provider                                   | `yarn test:proxy`                                            | 7 pass                                                           |
| Live Nova + Claude (opt-in)                                     | `RUN_LIVE_TESTS=1 python3 -m unittest discover -s test/live` | skipped by default; 4 live cases pass against the local stack    |
| Catalog                                                         | `yarn validate:profile stage`, `random`                      | pass                                                             |
| Synth, eu-west-1, no credentials                                | `cdk synth` HTTP opt-in and HTTPS, both profiles             | clean                                                            |
| cfn-lint 1.61                                                   | on both templates                                            | clean (W3005, a CDK-generated redundant `DependsOn`, is ignored) |
| Node dependencies                                               | `yarn npm audit --all --recursive --severity high`           | no findings                                                      |
| Image, Trivy 0.77                                               | `--severity HIGH,CRITICAL --ignore-unfixed`                  | 0 High, 0 Critical                                               |
| Image Python packages, pip-audit                                | all 193 packages                                             | 2 Medium in `opentelemetry-api` (S13)                            |
| Shell                                                           | shellcheck 0.12 on `scripts/*.sh`, `start.sh`                | clean                                                            |
| Local stack                                                     | `docker compose --env-file .env.local up --build --wait`     | healthy; see "Verified locally"                                  |

### Verified locally, against Amazon Bedrock in eu-west-1

- All five EU models answer through every group, with EU-priced cost in the response headers.
- Streaming with usage on Nova and Claude; tool calls on Nova Micro, Nova Lite, Nova Pro, and
  Claude Haiku; a streamed tool call on Nova Pro; `/v1/messages` for `switchyard` and `claude-sonnet`.
- A request without a key gets `401`; `/health/liveliness` answers without one.
- One metric line per call with the request ID, group, model, family, tokens, and cost, and no
  prompt or response text in the container log.
- Database migrations run against PostgreSQL; the Admin UI is served.
- The SSO sign-in redirects to the Auth0 login page of `portal-uat` with the right client,
  callback, and audience.

### Not verified

- **An Auth0 login through to the Admin UI.** I had no user credentials. The redirect chain and the
  role mapping function are tested; the browser sign-in, the callback, and the resulting
  `proxy_admin` session are not.
- **Anything on deployed infrastructure**: load balancer rules, WAF, RDS, settings injection from
  SSM and Secrets Manager, the Bedrock policy under the task role, autoscaling, alarms, and how the
  dashboard renders with real data.
- **Branding.** No logo is in the repository, so the UI shows LiteLLM's default.
- **A full Claude Code session** through the gateway. Only `/v1/messages` calls were made.
- **The CI workflow.** It was edited, not run.

## Findings

Status: **Fixed**, **Accepted** (left as is, with the reason), or **Open** (needs your decision).

### Security

| ID  | Severity | Finding                                                                                                                                                                                                                                                       | Where                                                                                              | Status                                                                                                                                                                                                                   |
| --- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| S1  | High     | The task role could invoke any model whose ID started with a catalog prefix, in any Region, with no inference-profile condition, so also the base model directly.                                                                                             | `lib/bedrock-policy.ts:70`, `lib/gateway-stack.ts:133`, `lib/gateway-stack.ts:140`                 | Fixed: exact profile ARNs; foundation models by exact ID in `eu-*`, only with `bedrock:InferenceProfileArn` set to a catalog profile. ARNs match `list-inference-profiles`.                                              |
| S2  | High     | Models were global and US inference profiles; prompts could be processed outside the EU.                                                                                                                                                                      | `lib/routing-config.ts:31`, `docker/gateway/switchyard_gateway/catalog.py:41`, `lib/config.ts:148` | Fixed: only `eu.anthropic.claude-*` and `eu.amazon.nova-*`, EU Region only, checked at synth and at container start.                                                                                                     |
| S3  | High     | LiteLLM answers about 15 routes without a key (`/`, `/ui/`, `/sso/key/generate`, `/redoc`, `/openapi.json`, `/routes`, `/health/readiness`, `/fallback/login`, and others). Turning the Admin UI and docs on, as required, would expose them to every client. | `lib/gateway-service.ts:29`, `lib/gateway-service.ts:252`                                          | Fixed: the load balancer forwards five API paths to clients and everything else only to `adminCidr`; other sources get `404`. See decision 2.                                                                            |
| S4  | Medium   | No request size limit. LiteLLM's `max_request_size_mb` needs an enterprise licence.                                                                                                                                                                           | `lib/waf.ts:77`                                                                                    | Fixed for requests with a `Content-Length`: 20 MB or more gets `413`. Accepted for chunked uploads (no length header), which AWS WAF cannot measure behind a load balancer; sources are limited to the allowed networks. |
| S5  | Medium   | Prompt logging was not switched off explicitly; a later settings change could store prompts.                                                                                                                                                                  | `profiles/litellm.yaml:123`, `profiles/litellm.yaml:129`                                           | Fixed: `turn_off_message_logging: true`, `store_prompts_in_spend_logs: false`, and the validator rejects a catalog without them.                                                                                         |
| S6  | Medium   | Secrets and logs used AWS-managed keys; there was no customer managed key.                                                                                                                                                                                    | `lib/gateway-stack.ts:80`                                                                          | Fixed: one KMS key with rotation for secrets, database, log groups, and the alarm topic.                                                                                                                                 |
| S7  | Medium   | No VPC flow logs and no load balancer access logs.                                                                                                                                                                                                            | `lib/network.ts:49`, `lib/gateway-service.ts:307`                                                  | Fixed: rejected-traffic flow logs; access logs to an encrypted, private bucket kept 90 days.                                                                                                                             |
| S8  | Medium   | Calls to Secrets Manager, CloudWatch Logs, and ECR left the VPC through the NAT gateway.                                                                                                                                                                      | `lib/network.ts:54`                                                                                | Fixed: interface endpoints for Bedrock Runtime, Secrets Manager, SSM, Logs, ECR (api and dkr), and an S3 gateway endpoint. The NAT gateway stays for Auth0 only.                                                         |
| S9  | Medium   | Auth0 enables every connection for a new application, customer databases included. Anyone with an account in any connection could sign in to the Admin UI as a viewer.                                                                                        | `scripts/auth0-setup.sh:157`                                                                       | **Open** (decision 3). Limits in place: the UI is reachable from `adminCidr` only, unmapped users are read-only viewers, and `allowedEmailDomains` can restrict the e-mail domain.                                       |
| S10 | Medium   | The tenant's default audience is another team's API, so the sign-in failed with "client is not authorized to access resource server".                                                                                                                         | `scripts/auth0-setup.sh:127`, `lib/gateway-service.ts:361`                                         | Fixed: the authorization endpoint asks for the userinfo audience. No tenant setting was changed.                                                                                                                         |
| S11 | Medium   | Node.js and the `openssl` command are back in the image (LiteLLM's database migrations need both) and carried 6 High CVEs.                                                                                                                                    | `docker/gateway/Dockerfile:44`                                                                     | Fixed: version floors `nodejs-26>=26.13.1`, `openssl-4.0>=4.0.4`; Trivy reports no High or Critical.                                                                                                                     |
| S12 | Medium   | A request refused before routing (no key, unknown model) logged the caller's own `model` text as a CloudWatch metric dimension, so an unauthenticated caller could create metrics.                                                                            | `docker/gateway/switchyard_gateway/metrics.py:88`                                                  | Fixed: the dimension is `unknown` when no model group was resolved.                                                                                                                                                      |
| S13 | Medium   | Medium CVEs remain in the base image: glibc 2.44-r6 (8) and `opentelemetry-api` 1.28.0 (CVE-2026-114603, CVE-2026-126360).                                                                                                                                    | `.github/workflows/ci.yml:123`                                                                     | Accepted until the next LiteLLM base image: the fixes need a glibc replacement or the whole OpenTelemetry family moved, which LiteLLM 1.102.4 pins.                                                                      |
| S14 | Low      | CORS was not set; LiteLLM's default allows every origin.                                                                                                                                                                                                      | `lib/gateway-service.ts:329`                                                                       | Fixed: only the gateway's own URL.                                                                                                                                                                                       |
| S15 | Low      | Secrets, flags, and URLs for the Admin UI had no injection path; the sample hardcoded the flags as `True` in the template.                                                                                                                                    | `lib/gateway-service.ts:316`, `lib/gateway-service.ts:42`                                          | Fixed: per-environment SSM parameters and Secrets Manager values through the task's `secrets`.                                                                                                                           |
| S16 | Low      | Traffic from the load balancer to the tasks is HTTP inside the VPC.                                                                                                                                                                                           | `lib/gateway-service.ts:174`                                                                       | Accepted: private subnets, security group limited to the load balancer. TLS to clients and to the database (`lib/database.ts:82`).                                                                                       |
| S17 | Low      | No automatic secret rotation.                                                                                                                                                                                                                                 | `lib/nag-suppressions.ts`                                                                          | Accepted: LiteLLM reads secrets at start. Manual rotation is in RUNBOOK.md.                                                                                                                                              |
| S18 | Low      | `/fallback/login` accepts `admin` with the master key as the password, also when SSO is on.                                                                                                                                                                   | LiteLLM 1.102.4                                                                                    | Accepted as the break-glass path: reachable from `adminCidr` only.                                                                                                                                                       |
| S19 | Low      | The WAF rate limit (2,000 requests per 5 minutes) is per source address; users behind one NAT address share it.                                                                                                                                               | `lib/waf.ts:68`                                                                                    | Accepted; see decision 9.                                                                                                                                                                                                |
| S20 | Low      | With the master key, a catalog deployment's full model string (`bedrock/converse/eu...`) is accepted as a model name. Models outside the catalog get `400`.                                                                                                   | LiteLLM 1.102.4                                                                                    | Accepted: it reaches only catalog models, and issued keys are limited by their `models` list.                                                                                                                            |

No hardcoded secret or real account ID was found in the repository. The placeholder account
`123456789012` appears in tests and CI only. The Auth0 client secret exists only in the gitignored
`.env.local` (`scripts/auth0-setup.sh:61` refuses to write to a tracked file).

### Models

| ID  | Severity | Finding                                                                                                                                                                                                                                                | Where                                              | Status                                                                                                                      |
| --- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| M1  | High     | The shipped fallbacks did not work: a request falling back from a two-model group to a one-model group failed with "No deployments left after routing-plugin filtering", because LiteLLM kept the candidate list Switchyard chose for the first group. | `docker/gateway/switchyard_gateway/plugin.py:75`   | Fixed, with in-image tests for 429 and 5xx and a mock-provider test.                                                        |
| M2  | Medium   | Two per-profile model files with different inventories; no single catalog, no tiers, no Nova.                                                                                                                                                          | `profiles/litellm.yaml`                            | Fixed: one catalog with tiers `simple`, `standard`, `complex`, the routed group `switchyard`, and a pinned group per model. |
| M3  | Medium   | No fallback on a throttle or server error.                                                                                                                                                                                                             | `profiles/litellm.yaml:104`                        | Fixed: retries, cooldown, and a fallback group for each tier.                                                               |
| M4  | Medium   | LiteLLM drops a deployment whose `model_info` fails its schema and keeps starting; every request to that group then fails.                                                                                                                             | `docker/gateway/switchyard_gateway/catalog.py:179` | Fixed: the container validates the catalog against LiteLLM's own schema and stops on a problem.                             |
| M5  | Medium   | Model IDs could not be changed without editing files, and were not checked at start.                                                                                                                                                                   | `lib/routing-config.ts`, `docker/gateway/start.sh` | Fixed: `GATEWAY_MODEL_<CATALOG_ID>`, applied at synth (IAM follows) and at start, with the same checks.                     |
| M6  | Low      | Prices came from LiteLLM's bundled map, which has US prices.                                                                                                                                                                                           | `profiles/litellm.yaml`                            | Fixed: EU prices from the AWS Price List API in the catalog; the bench and the dashboard read them. See decision 12.        |
| M7  | Low      | Nova Premier was requested "if in EU". It has no EU inference profile.                                                                                                                                                                                 | `docs/MODELS.md:59`                                | Accepted: not added.                                                                                                        |

Behaviour to know: any group with two models is routed by Switchyard, so with the `stage` profile a
plain prompt to `simple` lands on Nova Micro and to `standard` on Nova Pro (the second, "efficient"
model); harder turns go to the first. A throttled call moves to the fallback group rather than to
the group's other model.

### Admin UI and Auth0

| ID  | Severity | Finding                                                                                                                | Where                                                                | Status                                                                                                                                                                                                                                   |
| --- | -------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | Medium   | The Admin UI and API docs were switched off, and there was no database for keys, teams, and spend.                     | `lib/gateway-service.ts:42`, `lib/database.ts:65`, `compose.yaml:10` | Fixed: flags `False` from SSM, RDS PostgreSQL in AWS, PostgreSQL in Compose.                                                                                                                                                             |
| A2  | Medium   | No sign-in for the UI other than the master key.                                                                       | `scripts/auth0-setup.sh`, `lib/gateway-service.ts:388`               | Fixed: Auth0 through generic OIDC; role `LLM_GATEWAY_ADMIN` maps to `proxy_admin`, everyone else to `internal_user_viewer`. The tenant's existing post-login Action already supplies the roles claim. `uiAuth=password` is the fallback. |
| A3  | Medium   | LiteLLM's default user ID claim is `preferred_username`, which Auth0 does not send, so SSO users had no ID.            | `lib/gateway-service.ts:380`                                         | Fixed: `GENERIC_USER_ID_ATTRIBUTE=sub`.                                                                                                                                                                                                  |
| A4  | Medium   | LiteLLM 1.102.4 allows SSO for five users without a licence.                                                           | `lib/gateway-service.ts:432`                                         | Accepted for the POC; `litellmLicenseSecretName` injects a licence. Decision 5.                                                                                                                                                          |
| A5  | Low      | Branding: the repository holds no Afreximbank logo or favicon, and the docs page title (`DOCS_TITLE`) needs a licence. | `lib/gateway-service.ts:333`                                         | Accepted: `uiLogoUrl` and `uiFaviconUrl` are wired; no asset was invented. Decision 4.                                                                                                                                                   |

### Dashboard and operations

| ID  | Severity | Finding                                                                                          | Where                                                                         | Status                                                                                                                                                                                                                       |
| --- | -------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Medium   | There was no dashboard and no metric source for model, key, team, cost, throttles, or fallbacks. | `docker/gateway/switchyard_gateway/metrics.py:79`, `lib/observability.ts:223` | Fixed: one embedded-metric log line per call; a CloudWatch dashboard with requests, latency p50/p95/p99, tokens, cost by model, key, and team, errors, throttles, routing, fallbacks, both families, and the EU price table. |
| D2  | Medium   | No alarms.                                                                                       | `lib/observability.ts:77`, `lib/observability.ts:132`                         | Fixed: 5xx, p95 latency, throttles, failed fallbacks, daily cost, unhealthy tasks, database CPU and storage, to an encrypted SNS topic.                                                                                      |
| D3  | Low      | Logs were plain text without a request ID.                                                       | `profiles/litellm.yaml:122`                                                   | Fixed: JSON logs; metric lines carry `request_id` (the `x-litellm-call-id` response header).                                                                                                                                 |

The `Errors` metric also counts requests the gateway refused (`401`, request-guard `400`). No alarm
uses it; the 5xx alarm reads the load balancer.

### Infrastructure

| ID  | Severity | Finding                                                                                                                             | Where                                             | Status                                                                                                                       |
| --- | -------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| I1  | High     | One Fargate task, no autoscaling: a task or zone failure was an outage.                                                             | `lib/config.ts:150`, `lib/gateway-service.ts:444` | Fixed: at least 2 tasks across two zones, scaling to `maxCount` on CPU and memory, deployment circuit breaker with rollback. |
| I2  | High     | `cdk synth` needed AWS credentials (zone lookup) and took the Region from the caller's profile, so it could target a non-EU Region. | `lib/gateway-stack.ts:57`, `bin/app.ts:19`        | Fixed: named zones, Region from configuration (default `eu-west-1`, EU only). Synth runs with no credentials.                |
| I3  | Medium   | Log retention was one month and not set on every group.                                                                             | `lib/gateway-stack.ts:26`                         | Fixed: three months on the task, database, and flow log groups, all encrypted.                                               |
| I4  | Medium   | Sample identifiers everywhere (`SwitchyardGateway`, `switchyard-litellm`, tag `switchyard-bedrock-gateway`, package name).          | `bin/app.ts:27`, `package.json`                   | Fixed: stack `AfxmLlmGateway-<env>`, image `afxm-llm-gateway`, tags `Project=afxm-llm-gateway` and `Environment`.            |
| I5  | Low      | One NAT gateway: if its zone fails, Auth0 sign-in stops. Model calls continue through the endpoints.                                | `lib/network.ts:35`                               | Accepted for the POC.                                                                                                        |

### Quality

| ID  | Severity | Finding                                                                                         | Where                                                         | Status                                                     |
| --- | -------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------- |
| Q1  | Medium   | Tests covered the old layout only; none for catalog, fallback, auth, metrics, or the new stack. | `test/`, `docker/gateway/tests/`                              | Fixed: see the checks table.                               |
| Q2  | Medium   | CI had no image scan, no Python audit, no template lint, and one synth variant.                 | `.github/workflows/ci.yml:56`, `.github/workflows/ci.yml:113` | Fixed in the workflow file; the workflow has not run yet.  |
| Q3  | Low      | No integration test against real models.                                                        | `test/live/test_live_bedrock.py:3`                            | Fixed: opt-in with `RUN_LIVE_TESTS=1`, skipped by default. |

## Open decisions

Each has a default in place so the work could continue.

1. **Hostname and certificate.** Default: `llm-gateway.poc.afreximbank.net`, already registered as
   a callback on the Auth0 application. The account has the public zone `poc.afreximbank.net` and
   an issued `*.poc.afreximbank.net` certificate; the documented deploy command lets the stack
   create its own certificate and record. Say if you prefer another name or the wildcard certificate.
2. **`allowedCidr` and `adminCidr`.** You must supply them. `adminCidr` defaults to `allowedCidr`,
   which makes the Admin UI, the API docs, and the unauthenticated LiteLLM routes (S3) reachable by
   every client network. Recommended: a narrow admin network or VPN range.
3. **Auth0 connections (S9).** I did not change connections, because that affects who can sign in
   tenant-wide. Recommended: keep only the staff identity provider on `afxm-llm-gateway-admin`, set
   `allowedEmailDomains`, and decide who receives `LLM_GATEWAY_ADMIN`.
4. **Branding.** Provide the logo and favicon (files under `assets/brand/` for local use, HTTPS
   URLs for `uiLogoUrl` and `uiFaviconUrl` in AWS). The Auth0 Universal Login page is branded
   tenant-wide on `portal-uat`; I did not change it. Decide whether the gateway sign-in should get
   its own look there.
5. **More than five SSO users.** Buy a LiteLLM licence (`litellmLicenseSecretName`) or use
   `uiAuth=password` with one shared admin login.
6. **Tier mapping.** `switchyard` is Claude Sonnet plus Claude Haiku (for coding agents); Opus and
   Nova 2 Lite exist in the EU but are not in the catalog. Confirm, or name the models you want.
7. **Auth0 tenant per environment.** The `poc` environment signs in through `portal-uat`. The
   application also allows `http://localhost:4000` for local use; remove it before production use.
8. **Alarm settings.** No `alarmEmail` by default; cost alarm at 50 USD per day; latency alarm at
   p95 of 60 s.
9. **Limits.** Request size 20 MB; rate limit 2,000 requests per 5 minutes per source address,
   which a shared corporate NAT address may reach.
10. **Database size and availability.** `db.t4g.small`, Multi-AZ on (`dbMultiAz=false` halves the
    cost for a POC), 7 days of backups, deletion protection on.
11. **Accepted Medium CVEs (S13)** until the LiteLLM base image is bumped.
12. **Claude Haiku 5.5 price.** The Price List API publishes 0.11 / 0.55 USD per million tokens for
    the EU, a twentieth of Sonnet's. The catalog uses it as published; check it against the first bill.
13. **`CODE_OF_CONDUCT.md`** is still the upstream Amazon text with an amazon.com contact. Replace
    it with the bank's policy or remove it.
14. **CDK bootstrap.** The account has no `CDKToolkit` stack in `eu-west-1`; the first deployment
    needs `cdk bootstrap` (README, step 2).

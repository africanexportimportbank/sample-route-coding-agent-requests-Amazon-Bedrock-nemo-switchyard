# Audit: POC-production readiness

Audit of `afxm-llm-gateway` (LiteLLM proxy with the NVIDIA Switchyard routing plugin, forked from
the AWS sample) on 2026-12-07, branch `poc-production-readiness`, with the record of what was run
afterwards. The parts, in the order they were written:

- [Final status](#final-status), [Findings](#findings), [Changes after the audit](#changes-after-the-audit),
  and the [Final completeness audit](#final-completeness-audit): the audit of December 7, 2026.
- [Private deployment into an existing VPC](#private-deployment-into-an-existing-vpc) and the
  [Validation record](#validation-record): what was run, when, with what result, and what was not
  verified.
- [Feature verification (December 8, 2026)](#feature-verification-december-8-2026): one row per
  feature.
- [LiteLLM upgrade and free features (December 9, 2026)](#litellm-upgrade-and-free-features-december-9-2026).
- [Open decisions](#open-decisions): one numbered list for all of the above.

**The audit itself deployed nothing to AWS.** No `cdk deploy`, no AWS create, update, or delete
call, and no Secrets Manager or SSM write was made during it. AWS was used read-only
(`bedrock list-inference-profiles`, `pricing get-products`, `rds describe-db-engine-versions`,
`route53`/`acm`/`cloudformation` list calls) and for model inference from the local Compose stack
and the opt-in live test. The private POC was deployed later the same day, after the owner
confirmed the plan; see [Private deployment into an existing VPC](#private-deployment-into-an-existing-vpc).

One change was made outside this repository, in the Auth0 tenant `portal-uat`, by
`scripts/auth0-setup.sh`: the application `afxm-llm-gateway-admin` and the role
`LLM_GATEWAY_ADMIN` were created. No other application, connection, Action, or tenant setting was
changed, and no user was given the role.

## Final status

| Severity | Found | Fixed | Accepted (with reason) | Open |
| -------- | ----- | ----- | ---------------------- | ---- |
| Critical | 0     | 0     | 0                      | 0    |
| High     | 6     | 6     | 0                      | 0    |
| Medium   | 24    | 22    | 1                      | 1    |
| Low      | 13    | 5     | 8                      | 0    |

The one open Medium item (S9, Auth0 connections) needs a change in the Auth0 tenant that only you
can decide; see [Open decisions](#open-decisions).

### Checks

The counts are those of December 7, 2026. Later counts are under
[Feature verification](#feature-verification-december-8-2026) and
[LiteLLM upgrade and free features](#litellm-upgrade-and-free-features-december-9-2026); the
suites have grown since, so run `scripts/sanity-check.sh` for the current ones.

| Check                                                           | Command                                                      | Result (2026-12-07)                                              |
| --------------------------------------------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------- |
| Lint                                                            | `yarn lint`                                                  | pass                                                             |
| Type-check                                                      | `yarn build`                                                 | pass                                                             |
| Unit and stack tests, cdk-nag                                   | `yarn test`                                                  | 7 suites, 665 tests pass                                         |
| Host Python tests                                               | `yarn test:python`                                           | 325 pass, 5 skipped (need PyYAML; they pass in the image)        |
| In-image tests (catalog, routing, fallback, auth, start script) | see CLAUDE.md                                                | 120 pass                                                         |
| Image against a mock provider                                   | `yarn test:proxy`                                            | 10 pass (chat, fallback, OCR by base64 and by upload)            |
| Live Nova + Claude (opt-in)                                     | `RUN_LIVE_TESTS=1 python3 -m unittest discover -s test/live` | skipped by default; 4 live cases pass against the local stack    |
| Catalog                                                         | `yarn validate:profile stage`, `random`                      | pass                                                             |
| Synth, eu-west-1, no credentials                                | `cdk synth` HTTP opt-in and HTTPS, both profiles             | clean                                                            |
| cfn-lint 1.61                                                   | on both templates                                            | clean (W3005, a CDK-generated redundant `DependsOn`, is ignored) |
| Node dependencies                                               | `yarn npm audit --all --recursive --severity high`           | no findings                                                      |
| Image, Trivy 0.77                                               | `--severity HIGH,CRITICAL --ignore-unfixed`                  | 0 High, 0 Critical                                               |
| Image Python packages, pip-audit                                | all 193 packages                                             | 2 Medium in `opentelemetry-api` (S13)                            |
| Shell                                                           | shellcheck 0.12 on `scripts/*.sh`, `start.sh`                | clean                                                            |
| Local stack                                                     | `docker compose --env-file .env.local up --build --wait`     | healthy; see "Verified locally"                                  |
| Everything above in one run                                     | `scripts/sanity-check.sh`                                    | 15 pass, gitleaks skipped (not installed here; CI runs it)       |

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

These are single observations of the provider integration through the local container, made with
temporary AWS credentials from the workstation. They are not a benchmark, and they say nothing
about load.

### Not verified

As of the audit, on December 7, 2026. The [Validation record](#validation-record) says which of
these the POC deployment exercised later.

- **An Auth0 login through to the Admin UI.** I had no user credentials. The redirect chain and the
  role mapping function are tested; the browser sign-in, the callback, the resulting
  `proxy_admin` session, the e-mail domain allowlist, and logout are not.
- **Anything on deployed infrastructure**: the load balancer rules (API paths for `allowedCidr`,
  everything else for `adminCidr`, the default `404`), AWS WAF (rate limit, the `413` size limit),
  RDS (TLS-only connections, Multi-AZ, backups), autoscaling, the alarms and their SNS
  notifications, and how the dashboard renders with real data. They exist only in the synthesized
  template and its tests.
- **The Bedrock IAM policy under the task role.** The local calls used temporary AWS credentials
  from the workstation, not the role the stack creates. The inference-profile and
  `bedrock:InferenceProfileArn` statements are checked by stack tests only.
- **Settings injection in ECS.** The SSM parameters and Secrets Manager values reach the container
  through the task definition only in a deployment. Locally they came from `.env.local`.
- **Load, failover, and rollback.** No load test, no Availability Zone or database failover, and
  no deployment rollback.
- **Branding in a browser.** The logo and favicon are served by the local gateway (`/get_image`, `/get_favicon`); how the pages look was not checked.
- **A full Claude Code session** through the gateway. Only single `/v1/messages` requests were sent.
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
| S13 | Medium   | Medium CVEs remain in the base image: glibc 2.44-r6 (8) and `opentelemetry-api` 1.28.0 (CVE-2026-114603, CVE-2026-126360).                                                                                                                                    | `.github/workflows/ci.yml:123`                                                                     | Fixed on December 9, 2026 by the LiteLLM 1.113.0 base (`opentelemetry-api` 1.45.2, glibc 2.44-r31); pip-audit ignores nothing. Not deployed.                                                                             |
| S14 | Low      | CORS was not set; LiteLLM's default allows every origin.                                                                                                                                                                                                      | `lib/gateway-service.ts:329`                                                                       | Fixed: only the gateway's own URL.                                                                                                                                                                                       |
| S15 | Low      | Secrets, flags, and URLs for the Admin UI had no injection path; the sample hardcoded the flags as `True` in the template.                                                                                                                                    | `lib/gateway-service.ts:316`, `lib/gateway-service.ts:42`                                          | Fixed: per-environment SSM parameters and Secrets Manager values through the task's `secrets`.                                                                                                                           |
| S16 | Low      | Traffic from the load balancer to the tasks is HTTP inside the VPC.                                                                                                                                                                                           | `lib/gateway-service.ts:174`                                                                       | Accepted: private subnets, security group limited to the load balancer. TLS to clients and to the database (`lib/database.ts:82`).                                                                                       |
| S17 | Low      | No automatic secret rotation.                                                                                                                                                                                                                                 | `lib/nag-suppressions.ts`                                                                          | Accepted: LiteLLM reads secrets at start. Manual rotation is in RUNBOOK.md.                                                                                                                                              |
| S18 | Low      | `/fallback/login` accepts `admin` with the master key as the password, also when SSO is on.                                                                                                                                                                   | LiteLLM 1.102.4                                                                                    | Fixed after the audit: `disable_env_credential_login: true` turns off password and master-key sign-in to the UI whenever an SSO client is configured (F1).                                                               |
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
| A4  | Medium   | LiteLLM allows SSO for five users without a licence (enforced since 1.109).                                            | `lib/gateway-service.ts:432`                                         | Accepted for the POC; `litellmLicenseSecretName` injects a licence. Decision 5.                                                                                                                                                          |
| A5  | Low      | Branding: the repository holds no Afreximbank logo or favicon, and the docs page title (`DOCS_TITLE`) needs a licence. | `lib/gateway-service.ts:333`                                         | Fixed after the audit for the logo and favicon (F4), from `assets/brand/afrxm-logo.png`. The docs page title still needs a licence.                                                                                                      |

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

## Changes after the audit

Requested after the audit was delivered, on the same day. They are not counted in the table above.

| ID  | Change                                                                                                                                                                                                                                                                                                                | Where                                                                                                                           | Status                                                                                                                                                                                              |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | Password and master-key sign-in to the Admin UI is off when SSO is configured (closes S18). Without an SSO client (`uiAuth=password`, or a local run without Auth0 settings) the container turns it back on, so the UI is never left without a way in.                                                                | `profiles/litellm.yaml` (`disable_env_credential_login`), `docker/gateway/switchyard_gateway/catalog.py` (`apply_login_policy`) | Done. Verified locally: `/login` with `admin` and the master key answers 401.                                                                                                                       |
| F2  | The login page redirects straight to Auth0 (`AUTO_REDIRECT_UI_LOGIN_TO_SSO=true`, context `ssoAutoRedirect`). LiteLLM applies it only when an SSO client is configured.                                                                                                                                               | `lib/gateway-service.ts`, `compose.yaml`                                                                                        | Done. The browser redirect itself was not exercised.                                                                                                                                                |
| F3  | The Chat page of the Admin UI is on. LiteLLM keeps this switch in the database and refuses to change it through its API while `store_model_in_db` is false, so the container writes it at start.                                                                                                                      | `docker/gateway/switchyard_gateway/ui_settings.py`, `GATEWAY_UI_SETTINGS`                                                       | Done. Verified locally through `/get/ui_settings`; the page was not opened in a browser.                                                                                                            |
| F4  | Afreximbank logo and favicon in the image, from `assets/brand/afrxm-logo.png`. LiteLLM serves PNG and JPEG only, so the SVG is unused.                                                                                                                                                                                | `docker/gateway/Dockerfile` (`brand` build context), `lib/gateway-service.ts`                                                   | Done. Verified locally. Since the deployment the logo is `assets/brand/afrxm.png`, rendered from the SVG by `scripts/render-brand.sh`.                                                              |
| F5  | Gemini on Vertex AI through one wildcard group, `gemini/<model>`, off until the secret `afxm-llm-gateway/<env>/google-credentials` holds a service-account key (created as `{}`).                                                                                                                                     | `profiles/litellm.yaml`, `catalog.py` (`apply_gemini`), `lib/gateway-service.ts`                                                | Done. **Not called**: no Google credentials. Decision 15.                                                                                                                                           |
| F6  | OCR on `POST /v1/ocr`, model `afxm-ocr`. See [OCR](#ocr).                                                                                                                                                                                                                                                             | `docker/gateway/switchyard_gateway/ocr_guard.py`, `ocr.py`, `catalog.py` (`apply_ocr`), `lib/routing-config.ts`                 | Done, **on by default** at your request; it answers once the Google key is stored. Exercised against a mock provider only. Decisions 15 to 18.                                                      |
| F7  | Region policy for every model: the EU first, `global` only where the EU does not offer the model. The validators now accept `eu.*` and `global.*` inference profiles (still not `us.*` or bare IDs) and an EU or `global` Vertex AI location; the IAM policy follows the profile. Every model shipped runs in the EU. | `lib/routing-config.ts`, `catalog.py`, `lib/bedrock-policy.ts`, README "Where each model runs"                                  | Done. This relaxes the audit's "EU inference profiles only" rule (S-series, `docs/DECISIONS.md`): a `global` entry can now pass validation, and the README table is the record of why. Decision 19. |
| F8  | One command for every CI check, and one that bumps every dependency and pinned image and then runs it. Six Claude Code skills for development.                                                                                                                                                                        | `scripts/sanity-check.sh`, `scripts/bump-deps.sh`, `scripts/bump_pins.py`, `.claude/skills/`                                    | Done.                                                                                                                                                                                               |

### Bedrock family wildcards

Requested: allow every model of the Bedrock families. Two wildcard groups,
`bedrock/eu.anthropic.claude-*` and `bedrock/eu.amazon.nova-*`, pass any EU inference profile ID of
Claude or Nova to the Converse API.

| ID  | Finding                                                                                                                                                                                                                                                              | Status                                                                                                                     |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| W1  | The task role could invoke only the five catalog profiles by exact ARN. It may now invoke every EU Claude and Nova profile (`inference-profile/eu.anthropic.claude-*`, `eu.amazon.nova-*`) and their foundation models in `eu-*`, still only through such a profile. | Accepted as the consequence of the request; the cdk-nag wildcard finding is acknowledged with this reason. Decision 20.    |
| W2  | The foundation-model statement compared `bedrock:InferenceProfileArn` with `StringEquals`, which never matches a pattern.                                                                                                                                            | Fixed: `StringLike`.                                                                                                       |
| W3  | The wildcard groups have no EU price. Cost comes from LiteLLM's bundled US list prices, and is 0 for a model the pinned LiteLLM does not know, so the cost alarm and budgets undercount such calls.                                                                  | Accepted. Decision 20.                                                                                                     |
| W4  | A wildcard must not widen geography.                                                                                                                                                                                                                                 | Fixed: both validators accept exactly these two wildcard entries; `global.*`, `us.*`, and other families have no wildcard. |

The table is the state on the day of the audit. The wider Bedrock catalog added during the
deployment replaced the two entries with one wildcard per allowed ID prefix (19, `BEDROCK_WILDCARDS`
in both validators), `global.` prefixes without an EU twin included; `us.*` still has none. The
consequences are decisions 19, 20, and 26.

### OCR

**Support in LiteLLM v1.102.4, the release pinned at the time.** `litellm/llms/*/ocr` has transformations for
`vertex_ai` (Mistral OCR and DeepSeek OCR), `mistral`, `azure_ai`, `cohere`, and `reducto`. There is
none for `bedrock`.

**Amazon Bedrock.** `aws bedrock list-foundation-models --region eu-west-1` and
`list-inference-profiles` (read-only) show no OCR model: the image-capable models are chat models
(Claude, Nova, Pixtral Large, Ministral, Qwen VL). With no LiteLLM OCR route either, Bedrock cannot
serve `/v1/ocr`.

**Chosen: Vertex AI, Mistral OCR, `mistral-ocr-2505`, in `europe-west4`.** Google's model page
lists the model ID `mistral-ocr-2505`, GA, in `us-central1` and `europe-west4`; `global` is not
listed. No `gcloud` was available and no Google credentials, so this comes from Google's
documentation and LiteLLM's model map, not from a call. DeepSeek OCR is listed for `us-central1`
only and was not configured. No Azure, Mistral, Cohere, or Reducto entry exists, and both
validators refuse any OCR model other than `vertex_ai/mistral-ocr-2505`.

| ID  | Finding                                                                                                                  | Status                                                                                                                                                                                                                                                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| O1  | LiteLLM lets a key with an empty model list call every model, OCR included.                                              | Fixed: the key or its team must list `afxm-ocr` by name (proxy admins excepted); otherwise `403`.                                                                                                                                                                                                                                    |
| O2  | LiteLLM forwards any parameter and any document type.                                                                    | Fixed: only `model`, `document`, `pages`, `include_image_base64`, `image_limit`, `image_min_size`; PDF, PNG, JPEG, TIFF, WebP by the file's first bytes; size and page limits; `400`, `413`, `415`.                                                                                                                                  |
| O3  | A document URL makes the gateway fetch it (server-side request forgery).                                                 | Fixed in two layers: the gateway accepts only `https` on port 443 with no credentials, refuses private, loopback, link-local, and metadata addresses after resolving the host, and downloads through LiteLLM's `async_safe_get`, which checks every redirect and connects to the address it checked.                                 |
| O4  | LiteLLM caches a fetched document by URL in memory and logs the URL on a rejected fetch.                                 | Fixed: the gateway downloads the document itself and passes it inline, so LiteLLM's fetch and its cache are not used.                                                                                                                                                                                                                |
| O5  | A fallback could answer an OCR request with a chat model.                                                                | Fixed: `afxm-ocr` and the Gemini group may not appear in `router_settings.fallbacks`, and `default_fallbacks` is refused. `context_window_fallbacks` and `content_policy_fallbacks` were refused too until December 9, 2026; they are now required and follow the same rule. A chat request naming `afxm-ocr` is refused with `400`. |
| O6  | No OCR figures on the dashboard.                                                                                         | Fixed: `ocr_request` log lines (request ID, model, region, key, team, type, size, pages, latency, cost, status; never the document or its text) and two dashboard rows.                                                                                                                                                              |
| O7  | The download of a document URL is read into memory before its size is checked when the server sends no `Content-Length`. | Accepted: bounded by a 20 s timeout; the size check then refuses it. Listed in SECURITY.md.                                                                                                                                                                                                                                          |
| O8  | The page count of a PDF is read from its page objects; a PDF with compressed object streams is counted low.              | Accepted: the provider bills and limits by its own count; `OCR_MAX_PAGES` is exact when the caller sends `pages`.                                                                                                                                                                                                                    |
| O9  | `ocr_cost_per_page_batches` was requested. LiteLLM v1.102.4 has no batch OCR route and no such price field.              | Not set. The per-page price (USD 0.0005) is set on the entry and verified in the mock-provider test through `x-litellm-response-cost`.                                                                                                                                                                                               |

## Final completeness audit

A second pass over the whole repository after all the changes above: every tracked file read, the
Markdown set cleaned up, and the workflows reworked. `scripts/sanity-check.sh` passed in full
afterwards: 21 checks at the time, none skipped.

### Earlier work, item by item

| Area           | Item                                                                                | Status                                                                                                                                                                                                                                                               |
| -------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Security       | No hardcoded secrets or account IDs                                                 | Done. gitleaks over the full history (15 commits): no leaks. Trivy repository scan: no secrets. The placeholder account `123456789012` appears in tests and CI only.                                                                                                 |
| Security       | Least-privilege IAM                                                                 | Done for the exact catalog entries. Widened on request for the wildcard groups: every EU Claude and Nova profile (W1, decision 20).                                                                                                                                  |
| Security       | A key on every route except health                                                  | Done. Every path the load balancer forwards for `allowedCidr` needs a key, except `/health/liveliness`; a test sends each one without a key. Other paths reach LiteLLM only from `adminCidr`. Decision 2 still applies: `adminCidr` defaults to `allowedCidr`.       |
| Security       | Limits and timeouts                                                                 | Done: WAF body limit and rate limit, `request_timeout`, per-call OCR timeout, OCR size, page, and type limits. Open: a chunked upload carries no `Content-Length`, so the WAF size rule does not see it, and LiteLLM's own size limit needs a licence (decision 21). |
| Security       | No prompt or document logging                                                       | Done. The settings are enforced by both validators, and the log lines were read again: request ID, model, sizes, and counts only.                                                                                                                                    |
| Models         | EU default, global only where the EU has no offer, region per model                 | Done (F7). All five catalog IDs are `ACTIVE` in `aws bedrock list-inference-profiles --region eu-west-1`, checked again in this pass.                                                                                                                                |
| Models         | Gemini and OCR on Vertex AI                                                         | Done in configuration; **not called** (no Google credentials). Decisions 15 and 16.                                                                                                                                                                                  |
| Models         | Tiers and fallbacks                                                                 | Done (M1 to M3).                                                                                                                                                                                                                                                     |
| Providers      | Bedrock and Vertex AI only                                                          | Done. No Azure, direct Mistral, Cohere, OpenAI, or Reducto entry exists; `openai/...` appears only as the local mock provider in tests.                                                                                                                              |
| Admin UI       | Surface flags `False` from SSM, docs not public                                     | Done. `/docs`, `/redoc`, and `/openapi.json` are forwarded only for `adminCidr`.                                                                                                                                                                                     |
| Admin UI       | Auth0 SSO, role mapping, idempotent setup script, branding                          | Done. The browser sign-in itself is not verified.                                                                                                                                                                                                                    |
| OCR            | Endpoint, parameters, limits, URL rules, cost per page, key and team access, flag   | Done (O1 to O9). New in this pass: `503 OCR is not configured on this gateway` when no Google key is stored, instead of LiteLLM's generic `400`.                                                                                                                     |
| Dashboard      | Requests, latency, tokens, cost, errors, throttles, routing, fallbacks, OCR, region | Done in the template. Not seen with real data.                                                                                                                                                                                                                       |
| Infrastructure | Synth clean, tags, KMS, alarms, health checks, autoscaling                          | Done. cfn-lint and cdk-nag are clean.                                                                                                                                                                                                                                |

### Found and fixed in this pass

| ID  | Finding                                                                                                                                                                                                                                                                                                                   | Status                                                                                                             |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| C1  | The container-start validator checked the model list but none of the gateway settings (master key reference, message logging, `store_model_in_db`, client-side credentials, plugins and callbacks, `request_timeout`). Only synth checked them.                                                                           | Fixed: `settings_problems` in `catalog.py` mirrors `validateSettings`, with host and in-image tests.               |
| C2  | `catalog.py` accepted `configurable_clientside_auth_params` on a deployment, non-mapping `model_list` entries, and `.inf` or `.nan` prices.                                                                                                                                                                               | Fixed.                                                                                                             |
| C3  | The Python OCR size ceiling was 50 MB while the stack allows 19 MB.                                                                                                                                                                                                                                                       | Fixed: 19 MB in both.                                                                                              |
| C4  | `bench/run.py` took every `/v1/models` ID as a default route, which now includes the wildcard groups and `afxm-ocr`.                                                                                                                                                                                                      | Fixed: those are skipped.                                                                                          |
| C5  | `scripts/preflight.sh` refused `global.*` profiles, which the catalog now allows.                                                                                                                                                                                                                                         | Fixed.                                                                                                             |
| C6  | Sample-era leftovers: "this sample" wording in code messages, `switchyard-*` names for test containers and images, an unreferenced architecture diagram (`assets/architecture.*`), `docs/PLUGIN-MIGRATION.md`, and a stale `THIRD-PARTY-LICENSES` paragraph that said the gateway used no single sign-on and no database. | Fixed: renamed, removed, or rewritten. The changelog now opens with the changes compared with the upstream sample. |
| C7  | About twenty environment variables read by the container, Compose, or the scripts were not in the docs.                                                                                                                                                                                                                   | Fixed: README configuration reference and CONTRIBUTING.md.                                                         |
| C8  | No coverage figure, no Markdown lint, no link check, no workflow lint, and no repository scan in CI; no deploy or code-scanning workflow.                                                                                                                                                                                 | Fixed: see below.                                                                                                  |
| C9  | The `directModelArns` branch of the Bedrock grant cannot be reached: the validators refuse a bare model ID.                                                                                                                                                                                                               | Accepted: kept for a future in-Region model; it grants nothing today.                                              |

No TODO, commented-out block, unused dependency, or unused export was found in this pass.

### Fresh clone

A fresh clone of the last commit, with a new `.env.local` holding only a generated master key, a
database password, and the four surface flags, on another port: the stack came up healthy,
`/health/liveliness` answered 200, the Admin UI loaded (200), `/v1/models` answered 401 without a
key and listed the groups with it. No model was called (`RUN_LIVE_TESTS` was not set); the
mock-provider test covers a routed chat call. One gap found and documented: `docker compose up
--build` needs BuildKit for the brand build context, so with podman the image has to be built
first (README, "Run it locally"). `.env.example` was not used for this check, because I may not
read it.

### Workflows

| Workflow     | Trigger                                 | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ci.yml`     | pull requests, pushes to `main`         | Lint, type-check, Lint, type-check, Jest with coverage (thresholds in `jest.config.js`; 97.6 % of statements at the time of this pass), offline synth of the `stage`, `random`, and `capable-first` profiles in HTTP and HTTPS form and of the private shape, cfn-lint, `yarn npm audit`, shellcheck, Python tests, `py_compile`, ruff, pyright, Trivy repository scan, image build, Trivy image scan, pip-audit, `yarn validate:profile` for the three profiles, in-image and mock-provider tests, gitleaks, markdownlint, offline link check, actionlint. No AWS credentials. The row describes the workflow file as of December 9, 2026. |
| `codeql.yml` | pull requests, pushes to `main`, weekly | CodeQL for TypeScript, Python, and the workflows.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `deploy.yml` | manual (`workflow_dispatch`) only       | `cdk diff` by default, `cdk deploy` when chosen, in a GitHub environment, with AWS access through OIDC. **Never run.**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

All actions are pinned by commit, tool images by digest, every job has a timeout and a concurrency
group, and the token is read-only. Dependabot covers npm, pip, GitHub Actions, the Dockerfile, and
Compose. actionlint passes. checkov was not added: cdk-nag and cfn-lint already check the
templates. Trivy's misconfiguration scan of the synthesized templates is not part of CI: it
reports the public load balancer, the plain-HTTP listener of the opt-in template, open egress,
the access-log bucket's S3-managed encryption (the only kind load balancer logs support), and the
public subnets, all of which are design choices recorded in `docs/DECISIONS.md`.

**The workflows have not run.** On December 8, 2026 `gh run list` returned no run. Their first
run on GitHub may still need fixes (decisions 22 and 35).

## Private deployment into an existing VPC

Status: **deployed on December 7, 2026**, after the owner confirmed the deployment plan.
[DEPLOY.md](DEPLOY.md) has the parameters, the outputs, the checks, and the known issues; what was
exercised is also under [Private POC deployment](#private-poc-deployment-december-7-2026). Added
during the deployment at the owner's request: resource names (`lib/naming.ts`), the shared cache,
the wider Bedrock catalog, the `/ui/` redirect, the logo from the SVG, prompt-cache prices, and
the forwarded client address.

- Done: the stack imports an existing VPC by ID (`vpcId`, `vpcCidr`, `privateSubnetIds`,
  `privateSubnetAzs`, `dbSubnetIds`, `dbSubnetAzs`) and then creates no VPC, subnet, NAT gateway,
  route, flow log, or endpoint; without `vpcId` it creates the VPC as before.
- Done: `internal=true` gives an internal load balancer in the private subnets; `allowedCidr` and
  `adminCidr` take lists; `vpcEndpoints` is a flag (off for an imported VPC).
- Done: `hostedZoneId` imports the zone with no lookup; `additionalDomainNames` and `uiDomainName`
  give the Admin UI its own name on the same load balancer.
- Done: cost settings `dbInstanceSize`, `dbAllocatedGb`, `dbMaxAllocatedGb`,
  `dbPerformanceInsights`, `taskCpu`, `taskMemoryMiB`, `logRetentionDays`, `enableWaf`, and
  `desiredCount=1`. Defaults are unchanged.
- Done: the stack `AfxmLlmGatewayRegistry-<envName>` (ECR repository `afxm-llm-gateway/gateway`),
  `scripts/build-push.sh`, `imageTag`, and the three deploy steps in `deploy.yml`.
- Done: `scripts/auth0-setup.sh --secret-name` stores the Auth0 client in Secrets Manager without
  printing it.
- Open: decision 24 (the VPC route that makes Vertex AI unreachable, the client networks, the
  alarm e-mail, the GitHub OIDC role, and one Marketplace subscription).

## Validation record

What was exercised, when, on which design, and what was not. Each run has its own section; this
table is the index.

| When              | Where                                                                         | What                                                    | Record                                                                                                           |
| ----------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| December 7, 2026  | Workstation: local Compose stack, offline tools                               | The audit and its follow-up changes                     | [Final status](#final-status), [Production-readiness rework](#production-readiness-rework-december-7-2026)       |
| December 7, 2026  | Account `<account ID>`, `eu-west-1`, from a workstation on the VPN            | The first deployment, the private POC                   | [Private POC deployment](#private-poc-deployment-december-7-2026), [DEPLOY.md](DEPLOY.md)                        |
| December 8, 2026  | Read-only AWS calls, the deployed log, a local gateway                        | Feature by feature                                      | [Feature verification](#feature-verification-december-8-2026)                                                    |
| December 9, 2026  | Workstation: local Compose stack against Amazon Bedrock                       | LiteLLM 1.113.0 and the free features                   | [LiteLLM upgrade and free features](#litellm-upgrade-and-free-features-december-9-2026)                          |
| December 10, 2026 | Workstation: local Compose stack with Lens, offline tools, `cdk diff`         | LiteLLM 1.113.1, Lens, Chat model logos                 | [LiteLLM 1.113.1, Lens, and the Chat model logos](#litellm-11131-lens-and-the-chat-model-logos-december-10-2026) |
| December 10, 2026 | Read-only AWS calls, a local gateway with the POC's Google key, offline tools | The VPC of its own, the service names, Gemini locations | [A VPC of its own, service names, and Gemini](#a-vpc-of-its-own-service-names-and-gemini-december-10-2026)       |

No load test, no Availability Zone or database failover, no deployment rollback, and no database
restore is in this record.

### Production-readiness rework (December 7, 2026)

The rework turned the upstream sample into the current gateway: one catalog of EU inference
profiles, tier groups and fallbacks, PostgreSQL, the Admin UI with Auth0 sign-in, at least two
tasks, VPC endpoints, a KMS key, alarms, and a dashboard. **The rework deployed, updated, and
destroyed no stack.** Everything ran on a workstation: the local Compose stack, and offline tools
on the synthesized template and the image. The check results, what was verified locally against
Amazon Bedrock, and what was not verified are under [Final status](#final-status). Two things that
table does not say:

- cdk-nag (AwsSolutions) ran on the synthesized stack; the accepted findings are acknowledged with
  reasons in `lib/nag-suppressions.ts`.
- pip-audit ran with the two `opentelemetry-api` CVEs of S13 ignored. The ignores were removed on
  December 9, 2026.

After the changes listed under [Changes after the audit](#changes-after-the-audit),
`scripts/sanity-check.sh` passed in full on the rebuilt image, with the counts of the checks table
(Jest 665, host Python 325 with 5 skipped, in-image 120, mock provider 10). gitleaks was not
installed on the machine and was skipped. On the local stack, restarted on that image:

- The start log shows the wildcard groups, `env_credential_login: off`, and Gemini and OCR
  disabled with the reason "GOOGLE_CREDENTIALS_JSON is empty".
- `/.well-known/litellm-ui-config` reports `auto_redirect_to_sso: true`.
- A chat call to `bedrock/eu.amazon.nova-micro-v1:0` through the Nova wildcard group returned 200,
  answered by `bedrock/converse/eu.amazon.nova-micro-v1:0`. No other wildcard model was called.
- `/v1/ocr` answered 400 "no healthy deployments" for `afxm-ocr`, as expected without a Google
  key. The gateway was changed afterwards to answer 503 "OCR is not configured on this gateway" in
  this case; the mock-provider and in-image tests cover it.

OCR ran end to end only against the mock provider in `test/plugin_e2e.py`: a base64 request and a
multipart upload, the per-page cost header, the refusals, and the `ocr_request` log line. **No
call reached Vertex AI**, for OCR or for Gemini: no Google credentials were available, and
`gcloud` was not installed. The OCR model ID and location come from Google's documentation. The
opt-in live test `test/live/test_ocr_live.py` exists and has not been run.

### Private POC deployment (December 7, 2026)

The owner confirmed the deployment plan, and the gateway was deployed to account `<account ID>` in
`eu-west-1`: an existing VPC, an internal load balancer, the image from the account's ECR
repository. [DEPLOY.md](DEPLOY.md) has the outputs, the table of checks, and the known issues.

Exercised on the deployment, from a workstation on the VPN: health on both names, the HTTP
redirect, the private addresses, the SSO redirect, one call to each of the 59 listed Bedrock
models (58 answered; one needs a Marketplace subscription), the tier groups and `switchyard`,
spend rows, the CloudWatch metrics, the shared cache, and the start-up log.

Not working there: Gemini and `POST /v1/ocr`. A route of the VPC sends Google's `172.217.x.x`
addresses to the transit gateway, so Vertex AI is unreachable. Neither has answered a real request
anywhere yet.

Not exercised: the alarms, autoscaling, a rollback, a database restore, key rotation, the smoke
test script, the bench, and the GitHub workflows.

### Upstream-sample history

The earlier record of the upstream AWS sample (the design before this fork's rework: global and
in-Region models, one Fargate task, no database, the Admin UI switched off, a stack named
`SwitchyardGateway`) was removed from the working tree. It does not describe or validate the
current gateway. The last commit that has it is `ec203b0`:
`git show ec203b0:docs/VALIDATION.md`, section "Upstream-sample history (previous design)".

## Feature verification (December 8, 2026)

Audit at commit `c7a79f3` and later (branch `poc-production-readiness`). Deployed at the time:
stacks `AfxmLlmGateway-poc` and `AfxmLlmGatewayRegistry-poc`, account `<account ID>`, `eu-west-1`,
image tag `fa041ee`. No AWS, Google Cloud, or Auth0 resource was changed. The local checks created
and deleted test keys, one team, and one user in the local database only.

### How the evidence was gathered

| Source                 | What it is                                                                                                                                                                | Limits                                                                                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **AWS (read-only)**    | `describe`, `list`, `get` calls, CloudWatch logs and metrics, one Logs Insights query, and `cdk diff --no-change-set`, in `eu-west-1`.                                    | No write was made.                                                                                                                                                                                  |
| **Deployed log**       | The gateway's log group for the 30 hours before the audit: 102 model calls made on December 7.                                                                            | None of the calls was made on the day of the audit (next row).                                                                                                                                      |
| **Deployed endpoints** | Not reachable on the day: the machine was not on the VPN (`curl` timed out).                                                                                              | Every deployed re-run is still to do (decision 36). The December 7 checks stand ([DEPLOY.md](DEPLOY.md), "Verification").                                                                           |
| **Local gateway**      | `compose.yaml` with the image built from the tree, PostgreSQL, and real Bedrock calls (39 small requests in all, about 0.0006 USD).                                       | Same gateway code as the deployed image (the only image input changed since `fa041ee` was the Rust builder tag). No Google key locally, so no Gemini or OCR call. No load balancer, Valkey, or SSO. |
| **Tests**              | `scripts/sanity-check.sh`: 21 of 21 checks passed (987 Jest, 368 host Python, 127 in-image, 11 proxy tests against a mock provider, Trivy, pip-audit, cfn-lint, cdk-nag). | The mock provider stands in for Bedrock and Vertex AI.                                                                                                                                              |
| **Auth0**              | Not read: the Auth0 CLI session had expired (`auth token expired`).                                                                                                       | Application and role settings were not re-checked; nothing was changed.                                                                                                                             |

Local requests ran inside the container, where the master key already is, so no key reached a
terminal.

### Summary by feature

Status values: **VERIFIED**, **PARTIAL** (part proven, the rest named), **BROKEN**, **MISSING**,
**UNTESTABLE** (with the reason). "Locally" means the local gateway of the table above. Tests
marked "new" were added in this audit.

| #   | Feature                                                  | Status                                                           | Main tests                                                                                   |
| --- | -------------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 1   | Model catalog (Claude, Nova, open Bedrock, wildcards)    | VERIFIED                                                         | `test/python/test_catalog.py`, `test/unit/routing-config.test.ts`                            |
| 2   | Gemini on Vertex AI                                      | BROKEN on the POC; UNTESTABLE locally (no key)                   | `GeminiValidationTests`, in-image `GeminiWildcard`                                           |
| 3   | Tiers and Switchyard routing                             | VERIFIED                                                         | in-image `StageProfile`, `RandomProfile`; `test/plugin_e2e.py`                               |
| 4   | Fallbacks on throttle, 5xx, timeout                      | VERIFIED against the mock provider; not forced live              | in-image `Fallbacks`; `test_failing_groups_fall_back_and_metrics_are_logged_without_content` |
| 5   | Region policy (EU first, `global` only without an EU ID) | VERIFIED; no per-model runtime "global fallback" (decision 30)   | `test_us_profiles_other_vendors_and_embedding_models_are_refused`                            |
| 6   | Provider allowlist (Bedrock and Vertex AI)               | VERIFIED                                                         | `test_provider_allowlist_only_the_vertex_ai_ocr_model_is_accepted`                           |
| 7   | Master key and virtual keys                              | VERIFIED locally; deployed re-run pending                        | new `test/live/test_access_live.py`; in-image `ProxyAuthentication`                          |
| 8   | Key and team model access                                | VERIFIED locally                                                 | new `test/live/test_access_live.py`                                                          |
| 9   | Rate limits and budgets                                  | VERIFIED locally; shared counters across tasks not exercised     | new `test/live/test_access_live.py`                                                          |
| 10  | Request guard (caller credentials)                       | VERIFIED                                                         | `test/python/test_request_guard.py`                                                          |
| 11  | Admin UI and docs switches                               | PARTIAL: they come from SSM, not Secrets Manager (decision 29)   | `test/stack/gateway-stack.test.ts` (flags, path rules)                                       |
| 12  | `/docs`, `/redoc`, `/openapi.json` not public            | VERIFIED (not reachable off the VPN)                             | `forwards the model APIs and the health check, and no management path`                       |
| 13  | Auth0 SSO: login, logout, role mapping                   | PARTIAL: redirect and mapping proven; browser login UNTESTABLE   | in-image `AdminLogin`, role-mapping tests                                                    |
| 14  | Viewer cannot administer                                 | VERIFIED locally                                                 | new `test_a_viewer_cannot_use_the_management_api`                                            |
| 15  | Afreximbank branding                                     | VERIFIED                                                         | `test/python/test_ui_settings.py`, stack tests                                               |
| 16  | OCR `POST /v1/ocr`: rules, limits, SSRF block, flag      | VERIFIED by tests; live call BROKEN on the POC                   | `test/python/test_ocr_guard.py` (38), in-image `OcrGuard`                                    |
| 17  | OCR cost per page                                        | VERIFIED against the mock provider only                          | `test/plugin_e2e.py`, `test/python/test_metrics.py`                                          |
| 18  | Dashboard: requests, latency, tokens, cost, errors       | VERIFIED                                                         | `shows requests, latency, tokens, cost, errors, throttles, and fallbacks`                    |
| 19  | Dashboard: throttles, fallbacks, OCR                     | PARTIAL: widgets exist, no data point yet                        | same, and `test/python/test_metrics.py`                                                      |
| 20  | Dashboard: region of model calls                         | Was MISSING; fixed in code, **needs deploy**                     | new `shows the region served by model calls from the llm_request log lines`                  |
| 21  | Logging: JSON, request ID, no content                    | VERIFIED; LiteLLM's start banner is not JSON                     | `test_success_and_failure_lines_hold_no_prompt_or_response_text`                             |
| 22  | Existing VPC, private subnets, internal ALB, VPN-only    | VERIFIED                                                         | `test/stack/poc-shape.test.ts`                                                               |
| 23  | Route 53 records, ACM, HTTP to HTTPS                     | VERIFIED by configuration; redirect not re-run today             | `test/stack/poc-shape.test.ts`                                                               |
| 24  | Low-cost RDS, Valkey cache                               | VERIFIED                                                         | `test/stack/poc-shape.test.ts`                                                               |
| 25  | ECR only: immutable, SHA tags, scan                      | VERIFIED; the scan reports 4 High with no fix (decision 34)      | registry stack tests; `config.ts` refuses `latest`                                           |
| 26  | Secrets Manager and KMS                                  | PARTIAL: the Auth0 secret uses the AWS managed key (decision 33) | `test/stack/gateway-stack.test.ts`                                                           |
| 27  | Alarms, autoscaling, tags                                | VERIFIED; the alarm topic has no subscriber                      | `test/stack/cdk-nag-app.test.ts` (tags), stack tests                                         |
| 28  | No drift between the code and the stacks                 | VERIFIED at `fa041ee`                                            | none (a `cdk diff`)                                                                          |
| 29  | CI (`ci.yml`), CodeQL, Dependabot                        | PARTIAL: pass locally; never run on GitHub                       | `scripts/sanity-check.sh`                                                                    |
| 30  | `deploy.yml`: manual, OIDC                               | UNTESTABLE: no GitHub OIDC role exists in the account            | actionlint                                                                                   |
| 31  | Docs accurate                                            | VERIFIED after the fixes of this audit                           | markdownlint, offline link check                                                             |

### What the table does not show

**Catalog (1).** Every model ID was compared with `aws bedrock list-inference-profiles` and
`list-foundation-models`: 59 exact IDs and 19 wildcards, none missing, none `us.`, and no
`global.` entry with an `eu.` twin available in the account. One open entry,
`eu.anthropic.claude-sonnet-4-5-20250929-v1:0`, is on a model AWS marks `LEGACY` (decision 32).
Locally, `GET /v1/models` with the master key returned 68 names, no wildcard among them, and the
four groups `simple`, `standard`, `complex`, `switchyard`.

**Gemini (2).** Locally, without a key, `gemini-2.5-flash` answered `400 ... no healthy
deployments`. On the POC the log holds `Failed to load vertex credentials:
HTTPSConnectionPool(host='oauth2.googleapis.com' ...` (3 lines). The cause is the VPC route
recorded in [DEPLOY.md](DEPLOY.md), "Known issues" (decision 24).

**Tiers and routing (3).** One request per group, with `max_tokens: 8`; the response header named
the model: `simple` Nova Micro, `standard` Nova Pro, `complex` Claude Sonnet, `switchyard` Claude
Haiku, and the pinned groups `claude-haiku`, `claude-sonnet`, `nova-lite`, `nova-pro`, and
`bedrock/mistral.ministral-3-14b-instruct` their own model. `POST /v1/messages` and
`POST /v1/messages/count_tokens` answered 200. `bedrock/global.amazon.ergo-1.0` answered 200 with
`max_tokens: 64` and 400 (`The provided request is not valid`) with `max_tokens: 8`: the model
refuses a very small limit.

**Fallbacks (4).** The trigger is LiteLLM's router, after retries, on 429, 5xx, or timeout; this
repository has no trigger code. Not forced against Bedrock: a real throttle cannot be produced
with one small prompt. The `Fallbacks` metric has no data point in the POC, which matches the log:
no `llm_fallback` line.

**Region policy (5).** Deployed log, 30 hours: 75 calls served in `eu`, 27 in `global`. Locally,
`bedrock/us.anthropic.claude-3-haiku-20240307-v1:0` answered 400. "EU default and global fallback
per model" is a catalog rule: no request falls back from an EU profile to a global one at run
time (decision 30).

**Provider allowlist (6).** Locally `gpt-4o`, `openai/gpt-4o`, `azure/gpt-4`, and
`mistral/mistral-large-latest` answered `400 ... There are no healthy deployments`; no model call
was made. `aws iam get-role-policy` on the task role shows three statements, all `bedrock`, and no
Marketplace action.

**Keys, model access, limits, budgets, viewer (7, 8, 9, 14).** No test existed for these before
the audit; `test/live/test_access_live.py` (opt-in, 5 tests) was added and passed against the
local gateway. Observed locally:

- No key or a bad key: 401 on `GET /v1/models`, on a chat call, and on `GET /key/list`.
- A key with `models=[nova-micro]` and `rpm_limit=1`: `claude-haiku` 403
  (`key_model_access_denied`); the first `nova-micro` call 200, the second 429 with
  `retry-after=60`; `GET /key/list` 403; `POST /key/generate` 401.
- A key with `max_budget=1e-07`: the first call 200, then 429 `budget_exceeded`.
- A team with `models=[nova-micro]`, a key in the team: `claude-haiku` 403
  (`team_model_access_denied`), `nova-micro` 200.
- A key of a user with the role `internal_user_viewer`: `POST /key/generate`, `/team/new`,
  `/user/new`, and `/key/delete` 401, `/model/new` 403, `GET /global/spend/logs` 401.

Not exercised: the same limits counted across two tasks through Valkey (the POC runs one task, and
the local gateway had no Valkey), and a re-run against the deployed endpoint.

**Request guard (10).** Locally an `api_key` in the body and a nested
`extra_body.aws_secret_access_key` each answered 400 `Rejected Request: ... is not accepted`.

**Admin UI, docs, and path rules (11, 12).** Deployed configuration: the four SSM parameters
`DISABLE_ADMIN_UI`, `NO_DOCS`, `NO_REDOC`, `NO_OPENAPI` are `False`. The listener rules were: 5,
the redirect of `/` on the UI name; 10, the five API paths; 11, `/v1/ocr`; 20, the sources
`<VPC CIDR>` and `<VPN range>`; default, a fixed `404`. From a network outside the allowed
ranges, `/health/liveliness` on the API name and `/docs` on the UI name timed out. Two differences
from the audit brief: the switches are SSM parameters, not Secrets Manager values (decision 29),
and `adminCidr` equals `allowedCidr` in the POC, so every allowed network reaches `/docs` and the
Admin UI; the internal load balancer and its security group are what keep them off the internet
(decision 31).

**Auth0 SSO and branding (13, 15).** Locally `GET /sso/key/generate` answered `303` to
`id.uat.afreximbank.net/authorize`, `GET /get_image` answered `200 image/png`, and the start log
has `ui_settings_applied {"enable_chat_ui": true}`. Deployed configuration:
`GENERIC_ROLE_MAPPINGS_DEFAULT_ROLE = internal_user_viewer`, `AUTO_REDIRECT_UI_LOGIN_TO_SSO = true`,
and the client ID and secret from the secret `afxm-llm-gateway/poc/auth0`. Untestable in this
audit: a real login and logout need a browser and a staff account, and the Auth0 application and
role could not be read. What a viewer may do was proven with a key of that role, not with a
signed-in viewer.

**OCR (16, 17).** Locally, without a Google key, `POST /v1/ocr` answered `503 OCR is not
configured on this gateway` and a chat call naming `afxm-ocr` answered 400. The deployed settings
read were `OCR_ENABLED` `true`, `OCR_MAX_FILE_MB` `15`, and `OCR_MAX_PAGES` `100`. On the POC the
rules run (one `ocr_request` line in the log), but a real OCR call times out for the same reason
as Gemini. Not proven outside tests: the MIME, size, page, and SSRF refusals with a served OCR
group, and the cost per page from a real Vertex AI answer.

**Dashboard and metrics (18, 19, 20).** Deployed, 30 hours, CloudWatch metrics against the log
lines they come from: `Requests` 107, `Errors` 33, `Throttles` 0, `CostUSD` 0.003804932,
`InputTokens` 1613, `OutputTokens` 947; 102 `llm_request` lines, cost sum 0.003805, 1613 tokens
in, 947 out, all 102 with a request ID. Cost and tokens are equal. The request count differs by 5
because the metric window started on the hour and the log window 30 hours back to the minute.
Locally, the spend log against the metric lines of the same 33 requests: 33 rows, spend 0.00028240
and 88 completion tokens in both. Input tokens differ (206 in the spend log, 178 in the metric
lines): LiteLLM stores an estimated prompt size for refused requests, and the metric line reports
0 for them. `Region` is a field of each `llm_request` line and a metric dimension for OCR only, so
the dashboard had no region view of model calls. It was fixed with a table widget over the log
group (no new metric); the query, run against the deployed log group, returned 75 requests for
`eu` and 27 for `global`. The widget was deployed on December 9, 2026, with image `ff2807a`, and has not been looked at in the console. No data yet on the POC: throttles,
fallbacks, and the OCR widgets.

**Logging (21).** Deployed, 3,000 log lines: none holds `"messages"`, `"content"`, `"prompt"`,
`"document"`, or a PDF data URI. Locally every prompt carried a marker; `grep -c` for it over the
290 container log lines returned 0, and the spend rows hold `messages {}` and `response {}`.
Limit: 180 of the 3,000 deployed lines are not JSON. They are LiteLLM's start banner (the list of
model groups), printed before its JSON logger is set up.

**Infrastructure (22 to 27).** Read with read-only calls on the day: an internal load balancer in
two subnets without public addresses; listener 80 redirecting with `HTTP_301` and listener 443
with the policy `ELBSecurityPolicy-TLS13-1-2-PQ-2025-09` and a default `404`; a security group
open on 80 and 443 to `<VPC CIDR>` and `<VPN range>` only; the service `ACTIVE` with 1 of 1
tasks, healthy, and no public address; both names as alias records to the load balancer; the
certificate `*.poc.afreximbank.net` issued, until 2027-02-27; the database `db.t4g.micro`,
PostgreSQL 17.11, 20 GB (max 50), single-AZ, not public, encrypted, with deletion protection and a
7-day backup; the cache `cache.t4g.micro` Valkey with transit and at-rest encryption and an AUTH
token; the registry immutable, scanning on push, with KMS; 8 alarms, all `OK`; autoscaling from 1
to 3 tasks at 60 % CPU and 75 % memory; the tags `Project`, `Env`, and `Environment`; and no WAF
(`enableWaf=false`, the owner's decision). Findings:

- ECR basic scan of `fa041ee`: 4 High, 24 Medium, 12 Low. The four are one CVE (`CVE-2026-84243`)
  in the glibc packages `2.44-r6`. The image built on the day had the same package, and Trivy,
  which fails only on a finding with a fix, passed: no fixed package existed (decision 34).
- The secret `afxm-llm-gateway/poc/auth0` has no customer managed key (decision 33).
- The alarm topic has 0 subscriptions (`alarmEmail` is not set).
- `allowedCidr` includes `<VPN range>`, which is wider than the private range `172.16.0.0/12`.
- The HTTP to HTTPS redirect was read from the configuration, not re-run on the day.

**Cross-checks (28).** The running task reported `gateway:fa041ee` with the digest ECR reports for
that tag, and `fa041ee` is a commit of the branch. `lib/` has no public registry reference: the
task pulls from the account's ECR only; `ghcr.io` (LiteLLM base) and `public.ecr.aws` (Rust
builder) are read at build time, pinned by digest. `make diff ENV=poc TAG=fa041ee` at `c7a79f3`
printed `There were no differences` for both stacks; after the audit's commit it showed one
change, the dashboard widget. The 11 environment names and 34 `secrets` names of task definition
revision 3 matched `lib/gateway-service.ts`. `start.sh` reads four variables the stack does not
set, on purpose: `PROXY_ADMIN_ID`, `UI_LOGO_PATH_DARK`, `DB_SSLMODE` (default `require`), and
`GATEWAY_SKIP_CATALOG_CHECK` (tests).

**CI and deployment workflows (29, 30).** `scripts/sanity-check.sh` ran the same checks locally.
`gh run list` returned no run, so no workflow had run on GitHub. The account has no GitHub OIDC
provider (`aws iam list-open-id-connect-providers` listed an EKS provider only), so `deploy.yml`
cannot assume a role yet, and it has no variable for `enableRedis`, `redisNodeType`, or the OCR
keys; their defaults apply (decision 35).

**Docs (31).** Fixed in the audit: `README.md` (cache and trusted-proxy variables, the minimum of
`desiredCount`, the region table on the dashboard) and `CLAUDE.md` (the `Env` tag, two context
keys, the bump targets). The counts the documents stated were checked against the code on the
day: 19 wildcards, 59 open models, 8 alarms.

### Needs deploy

Nothing the audit found was applied. The one list of what needs a deployment, with the items of
this audit (the dashboard region table, own egress for Gemini and OCR, the glibc rebuild, and the
deployed re-run), is "Needs deploy" in [UNUSED_FEATURES.md](UNUSED_FEATURES.md#needs-deploy). The
decisions of this audit are 29 to 36 under [Open decisions](#open-decisions).

## LiteLLM upgrade and free features (December 9, 2026)

Branch `feat/litellm-upgrade-features`. LiteLLM moved from 1.102.4 to 1.113.0, and the free
features of [UNUSED_FEATURES.md](UNUSED_FEATURES.md) that fit the gateway were built. That file
lists each feature as enabled, optional, or skipped with the reason, and has the "Needs deploy"
list.

**Nothing was deployed, and no AWS, Google Cloud, or Auth0 resource was changed.** AWS was used
read-only (`bedrock list-foundation-models`, `list-inference-profiles`) and for model calls from
the local Compose stack and the opt-in live tests. The largest single call was the context
window check: one prompt of 330,000 tokens answered by Claude Sonnet, about USD 0.75.

The counts are those of this run.

| Check                                    | Result                                                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `scripts/sanity-check.sh`                | 21 of 21 checks pass (ruff and pyright were added to it later that day)                                 |
| Unit and stack tests, cdk-nag            | 1034 tests pass                                                                                         |
| Host Python tests                        | 395 run, 8 skipped (need PyYAML; they pass in the image)                                                |
| In-image tests                           | 131 pass                                                                                                |
| Image against a mock provider            | 11 pass                                                                                                 |
| Trivy on the image                       | no High or Critical finding with a fix                                                                  |
| pip-audit on the image's Python packages | no known vulnerability; the two ignore flags of S13 were removed                                        |
| Live tests (opt-in), on the upgrade      | 5 of 5 access tests and 7 of 7 Bedrock tests pass against the local stack                               |
| Database migration, local                | a 1.102.4 database (key, team, user, spend) moved to 1.113.0: 98 migrations, no row lost, old key works |

The image was the ARM64 image, built with Podman. The build's `uv pip check` step reports only the
base image's own conflict (`litellm-admin-mcp` pins `mcp` 2.2.0). For the migration check, the
1.102.4 image created the rows on a local PostgreSQL and the 1.113.0 image then started on the
same volume.

Verified on the local stack against Amazon Bedrock in `eu-west-1`: the tiers, `switchyard`,
`/v1/messages`, `/v1/messages/count_tokens`, the model list (71 names), and the request guard.
With Valkey, the response cache at 60 seconds, and health checks at 300 seconds:

- The same chat request twice returned the same answer ID, the second with `x-litellm-cache-key`;
  with `"cache": {"no-cache": true}` the model was called again.
- A key created without limits got the defaults, and each limit above its upper bound was refused
  with `400`.
- `GET /health` reported the five priced models healthy.
- Each of the three embedding models answered `200`, and a repeated embedding request was not
  served from the cache.
- `POST /v1/responses` answered for `nova-micro` and `switchyard`, also streamed.
  `GET /v1/responses/<id>` answered `500` and `previous_response_id` answered `400`, as LiteLLM
  does not support either for Bedrock. A body `api_key` was refused with `400`.
- A prompt of 330,000 tokens sent to `simple` was answered by Claude Sonnet, with one attempted
  fallback in the response headers (the context window fallback).

Not verified:

- The Bedrock guardrail and the S3 request log. Both need a resource in the account. They are
  covered by unit tests, stack tests, and cdk-nag only.
- `content_policy_fallbacks`: no provider refusal was provoked.
- The `capable-first` profile against Bedrock (mock models only).
- The upgrade on the deployed POC, a rollback after the migration, Gemini and OCR against Google
  (no key is stored), the x86_64 image, and the workflows on GitHub.

Findings of this pass:

| ID  | Severity | Finding                                                                                                                                    | Status                                                                               |
| --- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| U1  | Medium   | LiteLLM 1.113.0 calls Bedrock CountTokens for `/v1/messages/count_tokens`; the catalog models do not support it and the role has no grant. | Fixed: `token_counting.py` keeps the local estimate. In-image test.                  |
| U2  | Low      | `GET /v1/models` listed each Gemini model twice on 1.113.0.                                                                                | Fixed in `model_listing.py`. In-image test.                                          |
| U3  | Low      | The base image changed its user; the image's own user (uid 10001) no longer owned `/app`.                                                  | Fixed: the image runs as the base's uid 65532 and states it (`USER`, Trivy DS-0002). |
| U4  | Low      | A request over its budget is answered with `422` on 1.113.0, `400` before.                                                                 | Documented; the live test accepts both.                                              |
| U5  | Low      | Health-check calls are counted in the metrics with model group `unknown`.                                                                  | Accepted: the feature is off by default.                                             |
| U6  | Low      | `scripts/preflight.sh` does not check access to the embedding models.                                                                      | Open. The local calls succeeded with the owner's credentials.                        |
| U7  | Medium   | Keys created before the default limits keep no limit.                                                                                      | Open: review existing keys after the deployment (decision 26).                       |

## LiteLLM 1.113.1, Lens, and the Chat model logos (December 10, 2026)

Branch `feat/lens-litellm-1.113.1`. [docs/deploy-plan-lens.md](docs/deploy-plan-lens.md) has the design, the cost,
and the steps that wait for approval.

Until the owner's go-ahead, AWS was used read-only (`ssm get-parameters` for the ECS image,
`service-quotas get-service-quota`, `cdk diff --no-change-set`) and for a few model calls from the
local Compose stack. **Then both parts were deployed to the POC** (image `4e6a241`, Lens on,
`lensStoreContent` off): [DEPLOY.md](DEPLOY.md), "Update of December 10, 2026", has the steps, the
first run that rolled back, and the list of what was not checked. No Auth0 or Google Cloud resource
was changed. The requests made to the POC afterwards, over the VPN, are in that record.

| Check                                        | Result                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/sanity-check.sh`                    | 24 of 24 checks pass: 23 in the full run, and Jest in a second run after one test that still named Lens 0.14.0 was corrected. In-image tests 134, proxy test 11                                                                                                                                                                                                                                                                             |
| Jest with coverage                           | 1,064 tests pass; 98.49 % of statements, 96.94 % of branches; `lib/lens.ts` 100 %                                                                                                                                                                                                                                                                                                                                                           |
| Host Python tests                            | 420 pass, 8 skipped (the opt-in live tests)                                                                                                                                                                                                                                                                                                                                                                                                 |
| Database on 1.113.1                          | The local database of 1.113.0, with its keys and spend, started on 1.113.1 with no migration to apply (269 in both)                                                                                                                                                                                                                                                                                                                         |
| Trivy on the Lens and ClickHouse images      | No High or Critical finding with a fix, after `apt-get install --only-upgrade` of five packages in the ClickHouse image                                                                                                                                                                                                                                                                                                                     |
| `cdk diff` of the POC with `enableLens=true` | Gateway stack: 26 resources added, 5 changed (key policy, the gateway task definition and its execution-role policy, two dependency lists). Registry stack: 2 repositories added. No change to the VPC, the database, or the cache                                                                                                                                                                                                          |
| Lens locally, content off                    | `GET /lens/service`: connected, storage ready, credentials ready, release 0.15.0. `POST /v1/traces` and `/v1/logs`: `403` with the reason. A chat call still answers                                                                                                                                                                                                                                                                        |
| Lens locally, content on                     | An OTLP trace is accepted and shows in `GET /v1/traces`, in its detail, and in the Lens pages. `/ui/lens/` opens in the dashboard with the dashboard session (Playwright); its Settings page says "Connected to LiteLLM"                                                                                                                                                                                                                    |
| Lens's model key                             | Created by the gateway on connect: alias `lens-models-...`, default limits (budget 25 per 30 days, 60 requests and 200,000 tokens a minute, 10 parallel). With a signal model set (`claude-haiku`), a new trace produced spend on that key                                                                                                                                                                                                  |
| Chat model logos                             | Before: one generic icon on each of 68 rows. After: a logo on 68 of 68, every logo request answered by the gateway, no request to another host (Playwright)                                                                                                                                                                                                                                                                                 |
| Lens 0.15.0 (released December 10, 2026)     | Moved from 0.14.0 the same day. The local ClickHouse data of 0.14.0 opened on 0.15.0 (eight new migrations), and an empty volume too. With content off, a marker in a chat prompt was in no Lens table; with content on, the marker of an agent trace was in `otel_traces` and `lens_trace_summaries`, and the chat prompt's still in none. The Lens page still asks for the four model roles; the queued investigation was not tried again |

What the request asked for and Lens 0.15.0 does not have:

- **One Lens service, not two components.** Lens is one image (`ghcr.io/berriai/lens`) that the
  gateway calls. Its Settings page says "Connected to LiteLLM".
- **No investigation ran.** Lens 0.13.0 removed the Investigations page. One created through the
  API (`POST /lens`) stays `queued`: background analysis needs four model roles, and the
  "decision" role needs LiteLLM's Decisions API, which eight models on Baseten, Fireworks AI,
  Google AI Studio, and Azure AI serve, and none on Amazon Bedrock or Vertex AI.
- **Pull request 45529** was not confirmed by number. What was confirmed: the 1.113.1 image has
  the Lens adapter (`litellm/integrations/lens`), the `/lens` routes, and the `/ui/lens/` page.

Not verified:

- Lens on AWS beyond the checks in `DEPLOY.md`: the mount of the data volume, the snapshots, a
  restore, and the pages in a browser after a sign-in through Auth0.
- Landlock on the instance's kernel (6.1). The Lens documentation asks for Landlock ABI 3 for
  "investigation calculations"; no ECS-optimized image with kernel 6.12 exists.
- The logos of the Gemini rows (no Google key locally), and the logos on the POC.
- The prices in the cost estimate: they are from memory, not from the AWS price list.
- A rollback from 1.113.1 to 1.113.0, or from Lens 0.15.0 to 0.14.0 on the same data.

## A VPC of its own, service names, and Gemini (December 10, 2026)

Branch `feat/own-vpc-service-names`. [DEPLOY_PLAN.md](DEPLOY_PLAN.md) has the plan, and
[docs/status.md](docs/status.md) the diagnosis with its evidence. **Nothing of this branch is
deployed.** No AWS write was made: the AWS calls were `describe`, `get`, and `list` calls, the
Price List API, and two reads of secret values into shell variables (the Google key and the
master key), never printed.

What changed: a created VPC can be private (`internal=true`) and attached to a transit gateway
(`vpcCidr`, `transitGatewayId`, `transitGatewayCidrs`, `transitGatewayRoutes`, `privateDns`); the
database can come from a snapshot (`dbSnapshotId`); the ECS services are named `llm-gateway`,
`llm-lens`, and `llm-clickhouse`, Lens and ClickHouse being two services now; each Gemini model
verified on Vertex AI is pinned in the catalog with the location that serves it; the environment
`poc2`.

Exercised:

| Check                                                   | Result                                                                                                           |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Jest (validators, synthesized templates, cdk-nag)       | 1132 tests pass, with 2 snapshots (resource inventory and names of the new shape)                                |
| Host Python tests (`test/python`)                       | 428 run, pass (9 skipped), before the tests of `envs/poc2.sh` were added                                         |
| In-image tests, image rebuilt with the new wrapper code | 135 run, pass                                                                                                    |
| `tsc --noEmit`, pyright, ruff                           | Clean                                                                                                            |
| Gemini, one call per model and location, local gateway  | The matrix in `docs/status.md`: 13 of 21 names answer in at least one location (11 are pinned), 8 answer nowhere |
| OCR live tests against the local gateway                | 2 of 5 fail: `mistral-ocr-2505` answers 404 in three locations (not enabled for the project)                     |
| Offline synth of `poc2` (`make synth ENV=poc2`)         | Synthesizes; 158 resources, three ECS services, no registry stack deployed for it                                |

Not exercised:

- Any deployment of `AfxmLlmGateway-poc2`. Every statement about it comes from the synthesized
  template and its tests.
- The transit gateway attachment: whether CloudFormation waits for the owner's acceptance or
  completes with the attachment pending, the propagation of the new CIDR in the transit gateway's
  route table (not readable from this account), and reachability over the VPN.
- The restore of the database from a snapshot, and of the ClickHouse volume.
- Lens and ClickHouse as two services on one instance: the Cloud Map name, the security group
  between them, and the restart of Lens after ClickHouse were tested in the template only.
- The cutover of the two DNS records, and its rollback.
- Gemini and OCR from AWS. The calls above left from a workstation, not from the new VPC.
- "Replacing an ECS service" in `RUNBOOK.md`: written from CloudFormation's behaviour, not run.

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
4. **Branding.** Done for the Admin UI: the logo and favicon are `assets/brand/afrxm.png`, rendered
   from `assets/brand/afrxm.svg` (LiteLLM cannot serve an SVG). Still open: the Auth0 Universal
   Login page is tenant-wide on `portal-uat` and was not changed.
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
11. **Accepted Medium CVEs (S13).** Closed: the LiteLLM 1.113.0 base has the fixes. It needs a deployment.
12. **Claude Haiku 5.5 price.** The Price List API publishes 0.11 / 0.55 USD per million tokens for
    the EU, a twentieth of Sonnet's. The catalog uses it as published; check it against the first bill.
13. **`CODE_OF_CONDUCT.md`** is still the upstream Amazon text with an amazon.com contact. Replace
    it with the bank's policy or remove it.
14. **CDK bootstrap.** Closed for the POC account: the deployment of December 7, 2026 created the
    `CDKToolkit` stack in `eu-west-1` ([DEPLOY.md](DEPLOY.md), "Outputs"). Another account or
    Region needs `cdk bootstrap` once.
15. **Data leaving AWS (Gemini and OCR).** Both run on Google Vertex AI: prompts and documents
    leave AWS for Google Cloud, in an EU location by default. This is an exception to the "Bedrock
    in the EU only" design the audit started from. Default: both stay off until you store a Google
    key. Decide whether the bank's data policy allows it, and for which data classes.
16. **OCR is on by default (`ocrEnabled=true`) but untested against Google.** It was exercised
    against a mock provider only, and it answers only once the Google key is stored. Before
    storing the key: enable the Vertex AI API and Mistral OCR in Model Garden, create the service
    account (README, "OCR"), run `RUN_LIVE_TESTS=1` with the OCR live test, and check the per-page
    price against your Google price list.
17. **Google credentials are a service-account key.** Workload identity federation from the ECS
    task role (no long-lived key) is possible with Vertex AI but was not built or tested. Default:
    a key in Secrets Manager, encrypted with the stack's key. Rotate it as the runbook describes.
18. **OCR limits.** 15 MB per file, 100 pages per request, PDF, PNG, JPEG, TIFF, WebP. Say if you
    need larger documents: the WAF body limit (20 MB) would have to move with it.
19. **`global` models.** The catalog now holds models that run from a `global.*` inference
    profile, where a request may be processed outside the EU: `global.amazon.ergo-1.0`, the twelve
    `global.openai.gpt-*` models (5.4 to 6.2), `global.xai.grok-4.6` and `-4.7`,
    `global.zai.glm-5.3` and `-5.4`, `global.moonshotai.kimi-k3` and `-k3.1`, and any later model
    of those five prefixes through its wildcard group. None has an EU profile. Default: allowed,
    as requested, with a row each in the README table. Say if a family should be removed, or if
    `global` should need an explicit switch.
20. **Every listed Bedrock model is callable by any key without a model list.** That is 59 models
    and every later model of the 19 allowed ID prefixes, including the most expensive ones.
    Default: as requested. Recommended: give keys and teams explicit model lists and budgets.
21. **Chunked uploads and the size limit.** AWS WAF applies the 20 MB limit to `Content-Length`;
    a chunked request has none. LiteLLM's own `max_request_size_mb` needs a licence. Default: left
    as is; the OCR guard still refuses a decoded document above `ocrMaxFileMb`. Decide whether a
    WAF rule should refuse requests without `Content-Length` on the API paths.
22. **GitHub settings the workflows need.** `deploy.yml` expects an environment per stage with
    required reviewers, an OIDC deploy role (`AWS_DEPLOY_ROLE_ARN`), and the network and hostname
    variables. None exists yet, and none was created. CodeQL results need GitHub Advanced Security
    if the repository is private; without it, remove `codeql.yml`.
23. **Hostnames in `cdk.json` and `scripts/auth0-setup.sh`.** The Auth0 issuer and tenant domain
    of `portal-uat` are defaults in the repository. They are not secrets. Say if you want them
    passed in at deploy time instead.
24. **Private POC deployment.** Decided by the owner: AWS WAF off, deploy as planned. Still open:
    - **The VPC route `<VPN range>` to the transit gateway**, in both the private and the public
      route table, makes Vertex AI unreachable, so Gemini and OCR time out, and it catches one of
      the two Auth0 addresses. Decided by the owner: the gateway gets its own subnets and NAT
      gateway in the VPC (`egressSubnetCidrs`, `egressPublicSubnetCidr`, `internetGatewayId`), and
      the VPC's route tables stay as they are. Code ready, not deployed. Before the deployment the
      owner must raise the Elastic IP quota or release an address: the account uses 5 of 5. It
      costs about 35 USD a month more, plus data.
    - The client networks (`<VPN range>` is wider than the private range), the alarm e-mail, and
      the GitHub OIDC role for `deploy.yml`.
    - The Marketplace subscription for `global.openai.gpt-6.2-sol`: noted, left for later.
25. **One ECR repository name per account and Region.** `afxm-llm-gateway/gateway` is fixed, so a
    second environment in the same account needs `-c imageRepository=` and its own registry stack
    name.
26. **Unpriced models.** The `bedrock/<ID>` models have no price in the catalog. Spend, budgets,
    and the cost alarm use LiteLLM's bundled US list prices, and count 0 for a model the pinned
    LiteLLM does not know, so a budget does not stop such a model. Default: left unpriced.
    Recommended: add a priced catalog entry for each model that sees real use.
27. **Third-party model access.** The task role has no AWS Marketplace permission. The AWS
    documentation says a model sold through AWS Marketplace is subscribed on first use by a caller
    with `aws-marketplace:Subscribe`, `Unsubscribe`, and `ViewSubscriptions`, and that once
    enabled it needs no such permission. So an administrator must invoke each such model once
    (the `global.openai.gpt-*` models; on 2026-12-07 a live call to each listed model succeeded
    except `global.openai.gpt-6.2-sol`, which answered 403). Until then the gateway lists these models and a call fails with an
    access error. Default: listed anyway. Say if they should stay out of the catalog until enabled.
28. **Global Claude profiles left out.** The account has `global.anthropic.claude-fable-5`,
    `-5-1`, `-5-2`, and `global.anthropic.claude-sonnet-4-20250514-v1:0`, which have no EU
    profile. They are not in the catalog, because the request named other families. The
    validators accept them as single entries. Say if you want them.
29. **Where the UI and docs switches are stored.** The audit brief of December 8 names Secrets
    Manager for `DISABLE_ADMIN_UI`, `NO_DOCS`, `NO_REDOC`, and `NO_OPENAPI`. They are SSM
    parameters, injected through the task definition's `secrets` like every other setting.
    Default: keep SSM; they are not secrets, and an SSM parameter costs nothing. Say if they must
    move.
30. **No run-time fallback from the EU to `global`.** A model runs on its EU ID, or on a `global.`
    profile when the EU does not offer it. The fallbacks are between tier groups, all in the EU.
    Default: keep, so no request leaves the EU because of a throttle.
31. **Admin network equals the client network in the POC.** `adminCidr` defaults to `allowedCidr`,
    so the Admin UI and `/docs` answer every allowed network. Recommended: a narrower range.
32. **A legacy model is listed.** Bedrock marks `anthropic.claude-sonnet-4-5-20250929-v1:0` as
    `LEGACY`; its EU profile is an open entry. Default: keep until AWS sets an end date.
33. **The Auth0 secret uses the AWS managed key.** `scripts/auth0-setup.sh` creates it before the
    stack and its key exist. Default: unchanged. To use the stack's key, re-create the secret
    with `--kms-key-id` after the first deployment.
34. **ECR reports four High findings on the deployed image.** One CVE (`CVE-2026-84243`) in the
    glibc packages of the base image, with no fixed package yet; Trivy, which fails on a finding
    with a fix, passes. Default: rebuild and redeploy when the fix is published.
35. **GitHub workflows have never run**, the account has no GitHub OIDC provider or deploy role,
    and `deploy.yml` has no variable for `enableRedis`, `redisNodeType`, or the OCR keys.
36. **Deployed re-run of the audit.** With the VPN connected and the Auth0 CLI signed in: the
    smoke test, `test/live` (including `test_access_live.py` and `test_ocr_live.py`), a browser
    login and logout as administrator and as viewer, and the OCR refusals.
37. **Deploy LiteLLM 1.113.0.** Done on December 9, 2026 (image `ff2807a`; `DEPLOY.md`, "Update of December 9, 2026"). What follows was written before it. The branch is not deployed. The first start migrates the database
    (98 migrations); take a snapshot first. A rollback after the migration was not tested. See
    "Needs deploy" in [UNUSED_FEATURES.md](UNUSED_FEATURES.md).
38. **Default and upper-bound limits for keys.** Default: USD 25 per 30 days, 60 requests and
    200,000 tokens per minute, 10 parallel requests for a key created without limits; at most
    USD 500, 600 requests, 2,000,000 tokens, and 50 parallel requests for any key; 200 parallel
    requests per task. The numbers are mine. A coding agent can reach 200,000 tokens per minute;
    say what the limits should be. Keys that exist are not changed: review them. No default key
    expiry is set.
39. **Response cache.** Off. It saves cost on repeated requests, but it is shared by all keys and
    holds answer text in Valkey for its time to live. Decide whether that fits the data classes
    the gateway carries.
40. **Bedrock guardrail.** Off, and never run. Default content: five content filters and the
    prompt-attack filter at medium strength, and masking of e-mail addresses, phone numbers, card
    data, IBAN, SWIFT codes, PINs, passwords, and AWS keys, with the AWS-owned key. Decide the
    filter strengths, the list of masked data (names and addresses are not on it), whether the
    stack's key should encrypt it, and whether the delay on streamed answers is acceptable.
41. **Request log in S3.** Off, and never run. Records are kept 90 days. Decide whether a second
    copy of the request metadata is wanted next to the spend log in the database.
42. **Background health checks.** Off. Each check is five billed one-token calls per task.
43. **Embedding models.** Three are allowed: Titan Text Embeddings V2, Cohere Embed Multilingual
    v3, and Cohere Embed v4 (EU profile). `cohere.embed-english-v3` was left out. Any key without
    a model list may call them.
44. **MCP gateway and pass-through endpoints.** Not built: both carry traffic past the catalog,
    the request guard, and the metrics. Say if one is needed, and for which servers.
45. **Alarm e-mail.** Still no subscriber (decision 8). LiteLLM's own alerts need Slack, a
    webhook, or SMTP, and were not set up.
46. **`request_timeout` below one second.** Both validators accept a value above 0, and their
    message says "between 1 and 600". Tighten the rule to 1, or change the message.
47. **Size of an OCR document URL.** The download is bounded by a 20-second deadline, and its size
    is checked after it. A limit while it runs needs a streamed download with the gateway's own
    address checks, in place of LiteLLM's `async_safe_get`.
48. **`scripts/auth0-setup.sh` on a large tenant.** It reads the first 100 applications when it
    looks for `afxm-llm-gateway-admin`, and it leaves the Auth0 CLI switched to the tenant.
    Neither was changed, because neither can be tested without calls to the tenant.
49. **Branch of a deployment from GitHub.** `deploy.yml` runs from any branch. Restrict the
    GitHub environments to `main` in the repository settings, or say that a step should check it.
50. **Dependabot cooldown.** `.ncurc.yml` waits one day after a release; `.github/dependabot.yml`
    has no such wait.
51. **Upper bounds.** `desiredCount`, `maxCount`, and `STACK_NAME` are refused by AWS at deploy
    when wrong, not at synth.
52. **Deploy LiteLLM 1.113.1 and the Chat model logos to the POC.** Done on December 10, 2026. A new
    image and a new task definition; no migration.
53. **Deploy LiteLLM Lens to the POC.** Done on December 10, 2026 (`enableLens` in `envs/poc.sh`). About USD 63 to 66 a month for one
    `t4g.large` instance, its volumes, snapshots, secrets, and logs; the prices are from memory.
54. **Prompts and replies in Lens** (`lensStoreContent`). See the table below.
55. **A decision model for Lens.** See the table below.
56. **The script that adds logos to the Chat model list.** See the table below.
57. **Lens retention and backup.** See the table below.
58. **The repository is public and its history names the POC.** The account ID, the VPC and
    subnet IDs, the CIDR ranges, and the hosted zone ID are out of the current files
    (`envs/poc.private`), but every earlier commit and the two pushed branches still hold them.
    Options: make the repository private; or rewrite the history and force-push (every clone and
    both pull requests are affected); or accept it, since none of the values is a credential.
    Default: nothing rewritten. Recommendation: make the repository private.
59. **Local `main` is not on the remote.** `origin/main` is the upstream sample's first commit;
    the local `main` is 70 commits ahead and was never pushed. Pushing it publishes the whole
    design, the audit, and the deployment records, with the identifiers of item 58 in its history.
    Default: not pushed.

60. **CIDR of the new VPC.** It must not overlap any network behind the transit gateway, and only
    the network team sees them all. Default in `envs/poc2.private`: a `/20` next to the ranges
    of the account's other VPCs, free in this account. Confirm it before the deployment; the CIDR
    of a VPC cannot be changed afterwards.
61. **One more Elastic IP address.** The NAT gateway of the new VPC needs one, and the account
    uses 5 of its quota of 5, none of them this project's. Raise the quota (Service Quotas, EC2-VPC
    Elastic IPs) or release an unused address. Default: nothing requested; the deployment waits.
62. **The transit gateway attachment.** The transit gateway belongs to another account and does not
    accept attachments by itself. Its owner must accept the attachment of the new VPC, make sure
    its route table reaches the new CIDR, and the VPN side needs the route and any firewall rule
    for that CIDR. None of it is in this stack. Default: the stack is deployed first without the
    routes (`transitGatewayRoutes=false`), and stays unreachable until that is done.
63. **ClickHouse: restore or start empty.** The Lens data is 14 days of spend records, which the
    database also has. Restore needs a snapshot of the old volume and the four Lens secret values
    copied to the new stack. Default: start empty unless you ask for the restore.
64. **Mistral OCR in the Google project.** `mistral-ocr-2505` answers 404 in every location tried:
    a project owner enables it in the Google Cloud console (Vertex AI, Model Garden). OCR stays
    broken until then, in the old stack and in the new one.
65. **Interface endpoints in the new VPC.** Off in `envs/poc2.sh`: the seven endpoints cost about
    USD 112 a month in two zones, and the NAT gateway carries the traffic instead. On
    (`vpcEndpoints=true`), Bedrock, ECR, Secrets Manager, SSM, CloudWatch Logs, and STS stay on
    the AWS network and survive a failure of the one NAT gateway.
66. **Removal of the old stack.** After the cutover, `AfxmLlmGateway-poc` costs about as much as
    before while it idles. Removing it deletes its database (a final snapshot is left), cache,
    Lens instance, and load balancer; its KMS key must stay, because the restored database of
    `poc2` is encrypted with it. Default: nothing removed; a proposal follows the cutover and
    waits for your yes.
67. **Cutover.** The two public DNS records move to the new load balancer only on your yes
    (`POC2_PUBLIC_DNS` in `envs/poc2.private`). Until then the new stack is checked through its
    own address.

Items 54 to 57, with the options, for the owner to decide. Costs are from the AWS Price List API
for `eu-west-1` (December 10, 2026).

| Item                    | Options                                                                                                                                                                                                                                      | Risk                                                                                                                                                                                                                                      | Cost                                                                                                                              | Recommendation                                                                                                             |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 54 `lensStoreContent`   | **A.** Off (now): Lens shows spend records only. **B.** On: agents may send traces, and Lens shows sessions, tools, and replies                                                                                                              | A: none; Lens is a cost view only. B: prompts and replies of every tracing agent sit in ClickHouse for 14 days, readable by every dashboard administrator, and Lens's signals would send them to a model again                            | A: none. B: storage grows with the traces (gp3 at USD 0.088 a GB-month; the 30 GiB volume is the limit)                           | **A**, until there is a named use for traces and a data owner has agreed to the retention. Then B for one team's key first |
| 55 Decision model       | **A.** None (now): no background analysis, no investigations. **B.** Allow one more provider for that role (Google AI Studio `gemini`, Azure AI, Fireworks AI, or Baseten). **C.** Wait for a Bedrock or Vertex AI implementation in LiteLLM | A: the Lens overview keeps its "Set up your models" banner. B: a third provider, outside the EU-first rule unless it has an EU endpoint, and trace content would leave Bedrock and Vertex AI; it also needs 54 B to be useful. C: no date | A, C: none. B: the provider's price for each analysed trace                                                                       | **A now, C as the plan.** B breaks two standing decisions for a feature that needs trace content anyway                    |
| 56 Chat logo script     | **A.** Keep (now): one script tag added to LiteLLM's exported pages at image build. **B.** Remove: one generic icon for every model                                                                                                          | A: a LiteLLM upgrade can change the page so that the script matches nothing; the generic icons then come back, and nothing breaks. The in-image test fails when the tag is missing. B: none                                               | None                                                                                                                              | **A.** It is small, fails safe, and is covered by a test. Drop it when LiteLLM draws logos there                           |
| 57 Retention and backup | **A.** 14 days, daily snapshot, seven kept, taken while ClickHouse runs (now). **B.** Longer retention (`lensRetentionDays` up to 365) and a larger volume. **C.** No snapshots                                                              | A: a snapshot is crash-consistent, and at most one day of spend records is lost on a restore; the same records are in PostgreSQL. B: more data at rest. C: a lost volume loses Lens's history                                             | A: under USD 1 a month for snapshots. B: USD 0.088 a GB-month of volume and USD 0.05 a GB-month of snapshot. C: saves under USD 1 | **A.** Lens is a view; the spend records of record are in PostgreSQL. Revisit when 54 changes                              |

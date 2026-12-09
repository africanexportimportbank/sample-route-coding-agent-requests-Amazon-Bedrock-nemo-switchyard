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
| Medium   | 24    | 22    | 1                      | 1    |
| Low      | 13    | 5     | 8                      | 0    |

The one open Medium item (S9, Auth0 connections) needs a change in the Auth0 tenant that only you
can decide; see [Open decisions](#open-decisions).

### Checks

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

### Not verified

- **An Auth0 login through to the Admin UI.** I had no user credentials. The redirect chain and the
  role mapping function are tested; the browser sign-in, the callback, and the resulting
  `proxy_admin` session are not.
- **Anything on deployed infrastructure**: load balancer rules, WAF, RDS, settings injection from
  SSM and Secrets Manager, the Bedrock policy under the task role, autoscaling, alarms, and how the
  dashboard renders with real data.
- **Branding in a browser.** The logo and favicon are served by the local gateway (`/get_image`, `/get_favicon`); how the pages look was not checked.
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
| F4  | Afreximbank logo and favicon in the image, from `assets/brand/afrxm-logo.png`. LiteLLM serves PNG and JPEG only, so the SVG is unused.                                                                                                                                                                                | `docker/gateway/Dockerfile` (`brand` build context), `lib/gateway-service.ts`                                                   | Done. Verified locally.                                                                                                                                                                             |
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

### OCR

**Support in the pinned LiteLLM (v1.102.4).** `litellm/llms/*/ocr` has transformations for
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

| ID  | Finding                                                                                                                  | Status                                                                                                                                                                                                                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| O1  | LiteLLM lets a key with an empty model list call every model, OCR included.                                              | Fixed: the key or its team must list `afxm-ocr` by name (proxy admins excepted); otherwise `403`.                                                                                                                                                                                                    |
| O2  | LiteLLM forwards any parameter and any document type.                                                                    | Fixed: only `model`, `document`, `pages`, `include_image_base64`, `image_limit`, `image_min_size`; PDF, PNG, JPEG, TIFF, WebP by the file's first bytes; size and page limits; `400`, `413`, `415`.                                                                                                  |
| O3  | A document URL makes the gateway fetch it (server-side request forgery).                                                 | Fixed in two layers: the gateway accepts only `https` on port 443 with no credentials, refuses private, loopback, link-local, and metadata addresses after resolving the host, and downloads through LiteLLM's `async_safe_get`, which checks every redirect and connects to the address it checked. |
| O4  | LiteLLM caches a fetched document by URL in memory and logs the URL on a rejected fetch.                                 | Fixed: the gateway downloads the document itself and passes it inline, so LiteLLM's fetch and its cache are not used.                                                                                                                                                                                |
| O5  | A fallback could answer an OCR request with a chat model.                                                                | Fixed: `afxm-ocr` and the Gemini group may not appear in `router_settings.fallbacks`, and `default_fallbacks`, `context_window_fallbacks`, and `content_policy_fallbacks` are refused. A chat request naming `afxm-ocr` is refused with `400`.                                                       |
| O6  | No OCR figures on the dashboard.                                                                                         | Fixed: `ocr_request` log lines (request ID, model, region, key, team, type, size, pages, latency, cost, status; never the document or its text) and two dashboard rows.                                                                                                                              |
| O7  | The download of a document URL is read into memory before its size is checked when the server sends no `Content-Length`. | Accepted: bounded by a 20 s timeout; the size check then refuses it. Listed in SECURITY.md.                                                                                                                                                                                                          |
| O8  | The page count of a PDF is read from its page objects; a PDF with compressed object streams is counted low.              | Accepted: the provider bills and limits by its own count; `OCR_MAX_PAGES` is exact when the caller sends `pages`.                                                                                                                                                                                    |
| O9  | `ocr_cost_per_page_batches` was requested. LiteLLM v1.102.4 has no batch OCR route and no such price field.              | Not set. The per-page price (USD 0.0005) is set on the entry and verified in the mock-provider test through `x-litellm-response-cost`.                                                                                                                                                               |

## Final completeness audit

A second pass over the whole repository after all the changes above: every tracked file read, the
Markdown set cleaned up, and the workflows reworked. `scripts/sanity-check.sh` passed in full
afterwards: 21 checks, none skipped.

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

No TODO, commented-out block, unused dependency, or unused export was found.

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

| Workflow     | Trigger                                 | What it does                                                                                                                                                                                                                                                                                                                                                          |
| ------------ | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ci.yml`     | pull requests, pushes to `main`         | Lint, type-check, Jest with coverage (thresholds in `jest.config.js`; 97.6 % of statements now), offline synth of both profiles, cfn-lint, `yarn npm audit`, shellcheck, Python tests, Trivy repository scan, image build, Trivy image scan, pip-audit, in-image and mock-provider tests, gitleaks, markdownlint, offline link check, actionlint. No AWS credentials. |
| `codeql.yml` | pull requests, pushes to `main`, weekly | CodeQL for TypeScript, Python, and the workflows.                                                                                                                                                                                                                                                                                                                     |
| `deploy.yml` | manual (`workflow_dispatch`) only       | `cdk diff` by default, `cdk deploy` when chosen, in a GitHub environment, with AWS access through OIDC. **Never run.**                                                                                                                                                                                                                                                |

All actions are pinned by commit, tool images by digest, every job has a timeout and a concurrency
group, and the token is read-only. Dependabot covers npm, pip, GitHub Actions, the Dockerfile, and
Compose. actionlint passes. checkov was not added: cdk-nag and cfn-lint already check the
templates. Trivy's misconfiguration scan of the synthesized templates is not part of CI: it
reports the public load balancer, the plain-HTTP listener of the opt-in template, open egress,
the access-log bucket's S3-managed encryption (the only kind load balancer logs support), and the
public subnets, all of which are design choices recorded in `docs/DECISIONS.md`.

**The workflows have not run**: the branch is not pushed. Their first run on GitHub may still
need fixes.

## Private deployment into an existing VPC

Status: **deployed on December 7, 2026**, after the owner confirmed
[DEPLOY_PLAN.md](DEPLOY_PLAN.md). [DEPLOY.md](DEPLOY.md) has the outputs, the checks, and the known
issues. Added during the deployment at the owner's request: resource names (`lib/naming.ts`), the
shared cache, the wider Bedrock catalog, the `/ui/` redirect, the logo from the SVG, prompt-cache
prices, and the forwarded client address.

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
- Open: the deployment itself, its verification, and the decisions listed in
  [DEPLOY_PLAN.md](DEPLOY_PLAN.md) under "Open decisions".

## Feature verification audit (December 8, 2026)

[FEATURE_MATRIX.md](FEATURE_MATRIX.md) holds one row per feature with its code, tests, the commands
run, and their output. In short:

- **Verified:** the catalog (59 of 59 model IDs exist in Bedrock, none `us.`), tiers and routing,
  the provider allowlist, keys, key and team model access, rate limits, budgets, the viewer role,
  the request guard, JSON logs without content, cost and tokens equal between CloudWatch, the log
  lines, and the spend log, the private network shape, the registry, alarms, autoscaling, tags,
  and no drift at `fa041ee`. `scripts/sanity-check.sh`: 21 of 21.
- **Broken on the POC, known:** Gemini and real OCR calls (the VPC's `172.0.0.0/8` route). The fix
  is built and waits for an Elastic IP and a go-ahead.
- **Was missing, fixed in code, needs a deploy:** a dashboard view of the region that served model
  calls.
- **Not proven:** a browser login and logout through Auth0, the Auth0 application settings (the
  CLI session had expired), the deployed endpoints on the day (no VPN; the December 7 checks
  stand), limits counted across two tasks, and the GitHub workflows (never run).
- **Added:** `test/live/test_access_live.py` (keys, teams, limits, budgets, viewer), a test that
  the TypeScript and Python prefix tables are equal, and a dashboard test.

No AWS, Google Cloud, or Auth0 resource was changed. The local checks created and deleted test
keys, one team, and one user in the local database only.

## LiteLLM upgrade and free features (December 9, 2026)

Branch `feat/litellm-upgrade-features`. LiteLLM moved from 1.102.4 to 1.113.0, and the free
features of [UNUSED_FEATURES.md](UNUSED_FEATURES.md) that fit the gateway were built. That file
lists each feature as enabled, optional, or skipped with the reason, and has the "Needs deploy"
list.

**Nothing was deployed, and no AWS, Google Cloud, or Auth0 resource was changed.** AWS was used
read-only (`bedrock list-foundation-models`, `list-inference-profiles`) and for model calls from
the local Compose stack and the opt-in live tests. The largest single call was the context
window check: one prompt of 330,000 tokens answered by Claude Sonnet, about USD 0.75.

| Check                                    | Result                                                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `scripts/sanity-check.sh`                | 21 of 21 checks pass                                                                                    |
| Unit and stack tests, cdk-nag            | 1034 tests pass                                                                                         |
| Host Python tests                        | 395 run, 8 skipped (need PyYAML; they pass in the image)                                                |
| In-image tests                           | 131 pass                                                                                                |
| Image against a mock provider            | 11 pass                                                                                                 |
| Trivy on the image                       | no High or Critical finding with a fix                                                                  |
| pip-audit on the image's Python packages | no known vulnerability; the two ignore flags of S13 were removed                                        |
| Live tests (opt-in), on the upgrade      | 5 of 5 access tests and 7 of 7 Bedrock tests pass against the local stack                               |
| Database migration, local                | a 1.102.4 database (key, team, user, spend) moved to 1.113.0: 98 migrations, no row lost, old key works |

Verified locally against Amazon Bedrock: the tiers, `switchyard`, `/v1/messages`, the model list
(71 names), the request guard, the context window fallback, the default and upper-bound key
limits, the response cache with Valkey (hit, and `no-cache`), the background health checks, the
three embedding models, and the Responses API (plain, streamed, routed).

Not verified:

- The Bedrock guardrail and the S3 request log. Both need a resource in the account. They are
  covered by unit tests, stack tests, and cdk-nag only.
- `content_policy_fallbacks`: no provider refusal was provoked.
- The `capable-first` profile against Bedrock (mock models only).
- The upgrade on the deployed POC, a rollback after the migration, Gemini and OCR against Google
  (no key is stored), and the x86_64 image.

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
4. **Branding.** Done for the Admin UI with the logo you added (`assets/brand/afrxm-logo.png`). Still
   open: the Auth0 Universal Login page is tenant-wide on `portal-uat` and was not changed, and LiteLLM
   cannot serve the SVG (`assets/brand/afrxm.svg` is in the repository, unused).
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
14. **CDK bootstrap.** The account has no `CDKToolkit` stack in `eu-west-1`; the first deployment
    needs `cdk bootstrap` (README, step 2).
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
    - **The VPC route `172.0.0.0/8` to the transit gateway**, in both the private and the public
      route table, makes Vertex AI unreachable, so Gemini and OCR time out, and it catches one of
      the two Auth0 addresses. Decided by the owner: the gateway gets its own subnets and NAT
      gateway in the VPC (`egressSubnetCidrs`, `egressPublicSubnetCidr`, `internetGatewayId`), and
      the VPC's route tables stay as they are. Code ready, not deployed. Before the deployment the
      owner must raise the Elastic IP quota or release an address: the account uses 5 of 5. It
      costs about 35 USD a month more, plus data.
    - The client networks (`172.0.0.0/8` is wider than the private range), the alarm e-mail, and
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
    Default: keep SSM; they are not secrets. Say if they must move.
30. **No run-time fallback from the EU to `global`.** A model runs on its EU ID, or on a `global.`
    profile when the EU does not offer it. The fallbacks are between tier groups, all in the EU.
    Default: keep, so no request leaves the EU because of a throttle.
31. **Admin network equals the client network in the POC.** `adminCidr` defaults to `allowedCidr`,
    so the Admin UI and `/docs` answer every allowed network. Recommended: a narrower range.
32. **A legacy model is listed.** Bedrock marks `anthropic.claude-sonnet-4-5-20250929-v1:0` as
    `LEGACY`; its EU profile is an open entry. Default: keep until AWS sets an end date.
33. **The Auth0 secret uses the AWS managed key.** `scripts/auth0-setup.sh` creates it before the
    stack and its key exist. Default: unchanged.
34. **ECR reports four High findings on the deployed image.** One CVE (`CVE-2026-84243`) in the
    glibc packages of the base image, with no fixed package yet; Trivy, which fails on a finding
    with a fix, passes. Default: rebuild and redeploy when the fix is published.
35. **GitHub workflows have never run**, the account has no GitHub OIDC provider or deploy role,
    and `deploy.yml` has no variable for `enableRedis`, `redisNodeType`, or the OCR keys.
36. **Deployed re-run of the audit.** With the VPN connected and the Auth0 CLI signed in: the
    smoke test, `test/live`, a browser login and logout as administrator and as viewer.
37. **Deploy LiteLLM 1.113.0.** The branch is not deployed. The first start migrates the database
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

# Validation record

This page says what has been exercised, when, and on which design. It has two parts:

- [Production-readiness rework (December 7, 2026)](#production-readiness-rework-december-7-2026): the current design, on a workstation.
- [Private POC deployment (December 7, 2026)](#private-poc-deployment-december-7-2026): the first deployment of the current design.
- [Upstream-sample history](#upstream-sample-history-previous-design): older entries, kept as they were written. They describe the previous design and do not validate the current one.

## Production-readiness rework (December 7, 2026)

The rework turned the upstream sample into the current gateway: one catalog of EU inference profiles, tier groups and fallbacks, PostgreSQL, the Admin UI with Auth0 sign-in, at least two tasks, VPC endpoints, a KMS key, alarms, and a dashboard.

**No stack was deployed, updated, or destroyed.** Everything below ran on a workstation: the local Compose stack, and offline tools on the synthesized template and the image.

### Local gateway against real Amazon Bedrock

The Compose stack (the gateway image and PostgreSQL) ran locally with temporary AWS credentials and called Amazon Bedrock in `eu-west-1`.

| Check                             | Result                                                                                           |
| --------------------------------- | ------------------------------------------------------------------------------------------------ |
| Models and groups                 | All five EU models answered through every group                                                  |
| Streaming                         | Streamed responses with usage on Nova and on Claude                                              |
| Tool calls                        | Nova Micro, Nova Pro, and Claude Haiku returned tool calls; Nova Pro also in a streamed response |
| Anthropic-compatible API          | `/v1/messages` answered for `switchyard` and for `claude-sonnet`                                 |
| Metrics                           | The container wrote embedded-metric-format lines with request IDs and no prompt text             |
| Database                          | The Prisma migrations ran against the local PostgreSQL                                           |
| Admin UI sign-in, up to the login | The SSO redirect chain reached the Auth0 login page                                              |

These are single observations of the provider integration through the local container. They are not a benchmark, and they say nothing about load.

### Offline checks on the template and the image

- `cdk synth` succeeded in the plain-HTTP opt-in form and in the HTTPS form, with no AWS credentials.
- cdk-nag (AwsSolutions) ran on the synthesized stack; the accepted findings are acknowledged with reasons in `lib/nag-suppressions.ts`.
- cfn-lint ran on the synthesized templates.
- Trivy scanned the gateway image: no High or Critical vulnerability that has a fix. Two Medium findings are accepted: `glibc` 2.44-r6 from the base image, and `opentelemetry-api` 1.28.0 (CVE-2026-114603, CVE-2026-126360).
- pip-audit ran over the image's Python packages, with those two CVEs ignored.
- `yarn npm audit --all --recursive --severity high` ran on the Node.js dependencies.

### Test suites

This page records no pass counts. The final status of each suite is in the table in [AUDIT.md](../AUDIT.md).

| Suite                                      | Command                                                             | Needs                                                                  |
| ------------------------------------------ | ------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Validators (`test/unit`)                   | `yarn test`                                                         | Nothing                                                                |
| Stack and cdk-nag (`test/stack`)           | `yarn test`                                                         | Nothing                                                                |
| Host-side Python (`test/python`)           | `yarn test:python`                                                  | Nothing                                                                |
| In-image routing (`docker/gateway/tests`)  | `docker run ... -m unittest discover -s /repo/docker/gateway/tests` | The built image, no network                                            |
| Mock-provider proxy (`test/plugin_e2e.py`) | `yarn test:proxy`                                                   | The built image                                                        |
| Live integration (`test/live`)             | `RUN_LIVE_TESTS=1 python3 -m unittest discover -s test/live -v`     | A running gateway and real Bedrock calls; skipped without the variable |

### Follow-up changes (December 7, 2026)

After the changes listed in `AUDIT.md` under "Changes after the audit" (UI sign-in, Chat, branding, Gemini, OCR, the region policy, the Bedrock wildcard groups, the scripts), `scripts/sanity-check.sh` passed in full on the rebuilt image: lint, type-check, Jest (665 tests), host Python tests (325, 5 skipped), both profiles, synth of both profiles in HTTP and HTTPS form, cfn-lint, `yarn npm audit`, shellcheck, the in-image tests (120), the mock-provider test (10), Trivy (no High or Critical), and pip-audit. gitleaks is not installed on this machine and was skipped.

On the local stack, restarted on that image:

- The start log shows the wildcard groups, `env_credential_login: off`, and Gemini and OCR disabled with the reason "GOOGLE_CREDENTIALS_JSON is empty".
- `/.well-known/litellm-ui-config` reports `auto_redirect_to_sso: true`.
- A chat call to `bedrock/eu.amazon.nova-micro-v1:0` through the Nova wildcard group returned 200, answered by `bedrock/converse/eu.amazon.nova-micro-v1:0`. No other wildcard model was called.
- `/v1/ocr` answered 400 "no healthy deployments" for `afxm-ocr`, as expected without a Google key. (The gateway was changed afterwards to answer 503 "OCR is not configured on this gateway" in this case; the mock-provider and in-image tests cover it.)

OCR ran end to end only against the mock provider in `test/plugin_e2e.py`: a base64 request and a multipart upload, the per-page cost header, the refusals, and the `ocr_request` log line. **No call reached Vertex AI**, for OCR or for Gemini: no Google credentials were available, and `gcloud` is not installed here. The OCR model ID and location come from Google's documentation. The opt-in live test `test/live/test_ocr_live.py` exists and has not been run.

### Not verified in this rework

- **Anything on deployed infrastructure.** The load balancer rules (API paths for `allowedCidr`, everything else for `adminCidr`, the default `404`), AWS WAF (rate limit, the `413` size limit), RDS (TLS-only connections, Multi-AZ, backups), the alarms and their SNS notifications, how the dashboard renders, and autoscaling exist only in the synthesized template and its tests.
- **An interactive Auth0 login through to the Admin UI.** No user credentials were available. The role mapping (`LLM_GATEWAY_ADMIN` to `proxy_admin`, everyone else `internal_user_viewer`), the e-mail domain allowlist, and logout are therefore untested.
- **A full Claude Code session.** Only single `/v1/messages` requests were sent.
- **The Bedrock IAM policy under the task role.** The local calls used temporary AWS credentials from the workstation, not the role the stack creates. The inference-profile and `bedrock:InferenceProfileArn` statements are checked by stack tests only.
- **Settings injection in ECS.** The SSM parameters and Secrets Manager values reach the container through the task definition only in a deployment. Locally they came from `.env.local`.
- **Load, failover, and rollback.** This record has no load test, no Availability Zone or database failover, and no deployment rollback.

The first deployment should start with `scripts/preflight.sh`, then the README's deploy steps, then the smoke test, and this page should get a new dated section for it.

## Private POC deployment (December 7, 2026)

The owner confirmed [DEPLOY_PLAN.md](../DEPLOY_PLAN.md), and the gateway was deployed to account
`897729139167` in eu-west-1: an existing VPC, an internal load balancer, the image from the
account's ECR repository. [DEPLOY.md](../DEPLOY.md) has the outputs, the table of checks, and the
known issues.

Exercised on the deployment: health on both names, the HTTP redirect, the private addresses, the
SSO redirect, one call to each of the 59 listed Bedrock models (58 answered; one needs a Marketplace
subscription), the tier groups and `switchyard`, spend rows, the CloudWatch metrics, the shared
cache, and the start-up log.

Not working there: Gemini and `POST /v1/ocr`. A route of the VPC sends Google's `172.217.x.x`
addresses to the transit gateway, so Vertex AI is unreachable. Neither has answered a real request
anywhere yet.

Not exercised: the alarms, autoscaling, a rollback, a database restore, key rotation, the smoke
test script, the bench, and the GitHub workflows.

## LiteLLM 1.113.0 and feature checks (December 9, 2026)

Branch `feat/litellm-upgrade-features`, ARM64 image built with Podman. Nothing was deployed.

- `scripts/sanity-check.sh`: 21 of 21 checks pass. Jest: 1034 tests. Host Python tests: 395 run, 8 skipped (need PyYAML; they pass in the image). In-image
  tests: 131. Proxy test against the mock provider: 11.
- The build's `uv pip check` step reports only the base image's own conflict (`litellm-admin-mcp`
  pins `mcp` 2.2.0).
- Database migration: the 1.102.4 image created a key, a team, a user, and spend rows on a local
  PostgreSQL; the 1.113.0 image then started on the same volume and applied 98 migrations. The
  rows were all there, and the old key still worked with its model list.
- Local stack against Amazon Bedrock in `eu-west-1`, on the upgrade: the opt-in live tests (5
  access tests, 7 Bedrock tests), the tiers, `switchyard`, `/v1/messages`,
  `/v1/messages/count_tokens`, the model list, and the request guard.
- Local stack with Valkey, the response cache at 60 seconds, and health checks at 300 seconds:
  - the same chat request twice returned the same answer ID, the second with
    `x-litellm-cache-key`; with `"cache": {"no-cache": true}` the model was called again;
  - a key created without limits got the defaults, and each limit above its upper bound was
    refused with `400`;
  - `GET /health` reported the five priced models healthy;
  - each of the three embedding models answered `200`, and a repeated embedding request was not
    served from the cache;
  - `POST /v1/responses` answered for `nova-micro` and `switchyard`, also streamed;
    `GET /v1/responses/<id>` answered `500` and `previous_response_id` answered `400`, as LiteLLM
    does not support either for Bedrock; a body `api_key` was refused with `400`;
  - a prompt of 330,000 tokens sent to `simple` was answered by Claude Sonnet, with one attempted
    fallback in the response headers.

Not checked: the Bedrock guardrail and the S3 request log (never run), `content_policy_fallbacks`
with a real refusal, the `capable-first` profile against Bedrock, Gemini and OCR against Google,
the x86_64 image, the workflows on GitHub, and a deployment of any of this.

## Upstream-sample history (previous design)

> The entries below predate the rework. They were made on the upstream AWS sample's design: global and in-Region models (Claude Opus 5.5, Nemotron 3 Super 120B), one Fargate task, no database, the Admin UI switched off, and a stack named `SwitchyardGateway`. They are kept unchanged as history. Counts, model names, commands (`npm`, `retainLegacyLogs`), and results in them do **not** describe or validate the current gateway.

### LiteLLM plugin migration

Checked October 21, 2026.

### Build and local checks

These counts are from the migration commit. The [Hardening changes](#hardening-changes) section records the current counts.

- ARM64 gateway image built successfully.
- Switchyard source: `21075c6652152dac88a5fbc6b878ca37d7617c1c`.
- LiteLLM: 1.102.0.
- TypeScript build and ESLint/Prettier checks passed.
- 84 TypeScript unit and stack tests passed, including the migration log-retention check.
- Five Python runner tests passed.
- Three offline proxy tests passed, covering authentication, Stage selection and escalation, Random candidate boundaries, and saved coding-task artifacts.
- Both example profiles passed configuration validation.
- The npm dependency audit reported no vulnerabilities.

#### Hardening checks (local image)

Checked October 21, 2026, with the LiteLLM 1.102.0 gateway image and the Stage profile set to `mock_response`, so no provider was called. The container published no port. Requests went from inside the container to `127.0.0.1:4000` without a key, except the chat completion. "Flags" means `DISABLE_ADMIN_UI`, `NO_DOCS`, `NO_REDOC`, and `NO_OPENAPI` set to `True`.

| Path                         | Without flags          | With flags                    |
| ---------------------------- | ---------------------- | ----------------------------- |
| `/`                          | 200, Swagger UI        | 200, `"LiteLLM: RUNNING"`     |
| `/redoc`                     | 200, ReDoc             | 404                           |
| `/openapi.json`              | 200, OpenAPI document  | 404                           |
| `/docs`                      | 404                    | 404                           |
| `/sso/key/generate`          | 200, setup page        | 200, "Admin UI Disabled" page |
| `/ui`, `/ui/login`           | 200, LiteLLM Dashboard | 200, LiteLLM Dashboard        |
| `/health/liveliness`         | 200                    | 200                           |
| `/v1/chat/completions` (key) | 200, mock reply        | 200, mock reply               |

`/ui` still returns 200 locally: LiteLLM 1.102.0 serves the `/ui` static files even with `DISABLE_ADMIN_UI` set. In AWS, the load balancer forwards only `/v1/chat/completions`, `/v1/models`, and `/health/liveliness` and answers every other path, including `/ui`, with its own 404. Locally, Compose publishes the port on `127.0.0.1` only. Stack tests check the load balancer rules; the 404 responses have not been checked against a deployed stack in this run. The smoke test checks them on its next run against a deployed gateway.

### Real Bedrock checks

The pinned image ran locally with temporary AWS credentials in `eu-west-1`:

- Stage ordinary request selected Nemotron 3 Super 120B.
- Stage repeated-failure fixture selected Claude Opus 5.5.
- Random requests stayed inside the configured two-model pool; both candidates were observed.
- The live slugify coding task passed all four supplied tests within the six-turn limit. It saved original and final files, a transcript, test output, a patch, and a result.

These checks validate the provider integration through the local container. They are not a benchmark comparison. The local coding artifacts are gitignored workload data.

### AWS deployment review

The migration diff uses the existing stack's allowed CIDR. Network, load-balancer, and secret logical resources are preserved. Internal security-group rules switch from port 8080 to 4000. The first migration uses `retainLegacyLogs=true` to retain the previous Switchyard log group.

The existing `SwitchyardGateway` stack was updated successfully in `eu-west-1` using the Stage profile. CloudFormation reported `UPDATE_COMPLETE`; ECS reported a completed deployment with one desired and one running ARM64 task containing only the `litellm` container.

The deployed endpoint passed health, missing-key rejection, model-group discovery, efficient selection, and controlled escalation checks. The live slugify task then passed all four supplied tests in five model turns, selecting Nemotron 3 Super 120B throughout, and saved its workload artifacts under the gitignored `bench/results/` directory.

The existing gateway URL and master-key secret were preserved. Random was exercised through the local image against real Bedrock, rather than deployed as a separate ECS stack.

### Additional coding-task runs

The saved task artifacts from October 21, 2026 also record these runs through the deployed Stage profile:

| Task    | Model calls | Supplied tests | Models selected                      |
| ------- | ----------: | -------------: | ------------------------------------ |
| Roman   |           5 |       4 passed | Nemotron 3 Super                     |
| LRU/TTL |           4 |      10 passed | Nemotron 3 Super                     |
| Calc    |          12 |       7 passed | Nemotron 3 Super and Claude Opus 5.5 |

The Calc run recorded failed test calls on turns 5, 7, and 9, selected Opus for a file read on turn 10, and returned to Super for the final edit and passing test call. Opus's response contained no visible diagnosis. This trace establishes that both models were selected during the task; it does not establish that the Opus call caused the successful repair.

A separate Calc run limited to four model calls failed its final test check with a syntax error. That check happened after the model loop ended, so its result was not supplied to another routing request. These are individual observations, not repeatability or savings measurements.

Raw transcripts and generated workspaces remain under the gitignored `bench/results/` directory. The README contains a summary without local paths, credentials, or raw workload files.

### Hardening changes

Checked October 21, 2026. After the migration, three hardening changes were verified locally against the pinned gateway image: the load balancer path allowlist with LiteLLM's docs routes turned off, the Converse pin for every model with the bundled cost map, and the single-model baseline groups behind the `switchyard_gateway` wrapper.

#### Offline checks

All on ARM64 macOS with Docker (Colima); no provider was called.

- `npm ci`, ESLint/Prettier, and the TypeScript build passed.
- 109 TypeScript unit and stack tests passed in six suites.
- 96 Python runner tests passed (`test/python`).
- Every Python file under `bench`, `scripts`, and `test` compiled, and shellcheck reported no findings for `scripts/*.sh`.
- The gateway image was rebuilt, and both example profiles passed configuration validation.
- Eight in-image routing tests passed with networking disabled: profile loading, Stage selection and escalation, Random pool and weights, baseline pass-through, and Stage rejecting a baseline group without the wrapper.
- Five offline proxy tests passed against a mock provider: authentication, Stage selection and escalation, saved coding-task artifacts, baseline pass-through, the Random pool, `/v1/models` listing, and unpriced turns with missing usage.
- Both profiles synthesized with no AWS credentials, using a placeholder account and a seeded Availability Zone context.

#### Real Bedrock checks

Both profiles ran through Compose in `eu-west-1` with temporary AWS credentials and a fresh master key. The published port listened on `127.0.0.1:4000` only. The smoke test passed for each profile; it skips the load balancer checks for a local gateway.

| Profile | Request                          | Selected model                 |
| ------- | -------------------------------- | ------------------------------ |
| Stage   | Ordinary request                 | Nemotron 3 Super 120B          |
| Stage   | Repeated-failure fixture         | Claude Opus 5.5                |
| Random  | Four ordinary requests           | Opus, Nemotron, Opus, Nemotron |
| Both    | `claude-opus-5-5` baseline       | Claude Opus 5.5                |
| Both    | `nemotron-super-3-120b` baseline | Nemotron 3 Super 120B          |

With the Stage profile running, one slugify run per model group passed:

| Route                   | Model calls | Supplied tests | Models selected  | Estimated cost (USD) |
| ----------------------- | ----------: | -------------- | ---------------- | -------------------: |
| `switchyard`            |           5 | Passed         | Nemotron 3 Super |             0.000792 |
| `claude-opus-5-5`       |           2 | Passed         | Claude Opus 5.5  |             0.012756 |
| `nemotron-super-3-120b` |           5 | Passed         | Nemotron 3 Super |             0.000823 |

One multiturn run (slugify coding task and the algorithms chat script, capped at $0.50) also passed on every route:

| Route                   | Coding        | Chat checks | Models selected  | Total estimated cost (USD) |
| ----------------------- | ------------- | ----------- | ---------------- | -------------------------: |
| `switchyard`            | 1/1 (3 calls) | 5/5         | Nemotron 3 Super |                   0.002498 |
| `claude-opus-5-5`       | 1/1 (1 call)  | 5/5         | Claude Opus 5.5  |                   0.077908 |
| `nemotron-super-3-120b` | 1/1 (3 calls) | 5/5         | Nemotron 3 Super |                   0.001482 |

These are single observations, not a repeatability or savings measurement. Costs are estimates from per-turn token usage.

#### Deployed check (October 22, 2026)

- The Linux CI workflow passed on the pull request: lint, type-check, unit and stack tests, synth of both profiles, Python checks, the image build, the in-image routing tests, the offline proxy tests, and the secret scan.
- The existing `SwitchyardGateway` stack in `eu-west-1` was updated in place to the Stage profile with `retainLegacyLogs=true`. CloudFormation completed the update; ECS reported one running ARM64 task and a completed rollout. The gateway URL and master-key secret were preserved.
- The smoke test passed through the load balancer, reading the URL and key from the stack outputs. A plain request selected `bedrock/converse/nvidia.nemotron-super-3-120b`, the repeated-failure fixture selected `bedrock/converse/global.anthropic.claude-opus-5-5`, each baseline group answered with its own model, and every closed path returned the load balancer's `Not found`.
- Direct requests to the load balancer: `/health/liveliness` returned 200; `/ui`, `/docs`, `/v1/models/`, `/chat/completions`, and `/key/generate` returned 404; a chat request without a key returned 401.

- The stack was then updated to the Random profile. The smoke test passed through the load balancer: `switchyard` picks included both Nemotron 3 Super and Claude Opus 5.5, each baseline answered with its own model, and every closed path returned `Not found`.
- The README key rotation steps ran as written in 2 min 50 s, including the wait for the ECS service to stabilise. Afterwards `/v1/models` rejected the old key with HTTP 400 and accepted the new one with HTTP 200.

#### Not verified

- HTTPS (custom domain) was not deployed.

### Request-flow check (October 28, 2026)

A fresh `SwitchyardGateway` stack (Stage, ARM64, HTTP, one `/32` allowed CIDR) was deployed to `eu-west-1` and checked against each step of the README's request flow:

| Step | Check                                                                                                                                                                                                                            |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | `"model": "switchyard"` with the gateway key returned 200; without the key, 401. The load balancer security group allowed only port 80 from the configured `/32`.                                                                |
| 2    | The web ACL on the load balancer had the IP reputation, known-bad-inputs, and per-IP rate-limit rules. The smoke test's closed paths answered 404. The task ran on Fargate in a private subnet with no public IP and NAT egress. |
| 3    | The task ran one container, `litellm`. A plain request selected Nemotron 3 Super 120B; the escalation fixture selected Claude Opus 5.5. Baseline groups each answered with their own model.                                      |
| 4    | CloudTrail recorded `Converse` and `ConverseStream` calls from the task role, each through the Bedrock Runtime interface endpoint (`vpcEndpointId` set). The task role's Bedrock grant named the two configured models.          |
| 5    | Non-streaming and streaming responses carried `x-litellm-model-name`; the streamed response ended with `[DONE]`.                                                                                                                 |

HTTPS was not deployed in this check.

### Image update check (October 29, 2026)

The gateway image was rebuilt for ARM64 on LiteLLM 1.102.2 with the patched Python and Wolfi packages and without Node.js and ddtrace. No provider was called.

- The build's `uv pip check` step reported only the base image's own `langfuse`/`packaging` conflict, and the image has no `node` binary.
- Eight in-image routing tests passed with networking disabled, and the five offline proxy tests passed against the mock provider.
- The keyless path checks from the [hardening checks](#hardening-checks-local-image) table, repeated with the flags set, gave the same results on 1.102.2: `/ui` and `/ui/login` still return 200, so the load balancer allowlist is still what blocks them in AWS.
- LiteLLM 1.102.2 still sends `bedrock/global.anthropic.claude-opus-5-5` to InvokeModel and `bedrock/converse/global.anthropic.claude-opus-5-5` to Converse.

The x86_64 image was not built locally; the CI image job builds it on Linux. No stack was deployed in this check.

### Dependency update check (December 7, 2026)

The Node.js packages moved to their latest compatible releases under Yarn 4.19.0, and the gateway image was rebuilt for ARM64 with Podman on LiteLLM 1.102.4 and Switchyard v0.4.0 (`5386e20657a9a5e43bf6e4ba1895c1db5b68ea23`). No provider was called and no stack was deployed.

- `yarn install --immutable`, ESLint 10/Prettier, and the TypeScript 6.0 build passed on Node.js 26. `yarn npm audit --all --recursive --severity high` reported nothing.
- Both example profiles passed configuration validation, and `cdk synth` succeeded offline for both with the plain-HTTP opt-in.
- The build's `uv pip check` step reported only the base image's own `langfuse`/`packaging` conflict.
- Eleven in-image routing tests passed with networking disabled, and the five offline proxy tests passed against the mock provider.
- With the flags set, `/docs`, `/redoc`, and `/openapi.json` return 404. `/ui` and `/ui/login` now answer 307 to the same path with a trailing slash, which returns 200, so the load balancer allowlist is still what blocks them in AWS.
- A body `api_base`, `aws_bedrock_runtime_endpoint`, `aws_sts_endpoint`, or `aws_role_name` still gets LiteLLM's HTTP 401, and a body `api_key` gets the gateway's HTTP 400.

Not checked: the InvokeModel and Converse routing of bare `bedrock/<id>` model strings on 1.102.4, the x86_64 image, the CI workflow on GitHub, real Bedrock calls, and a deployment.

### Coverage limits

The image was built and exercised on ARM64. The x86_64 stack configuration was synthesized in tests, but an x86_64 image was not built in this run. No broader model matrix, HTTPS deployment, or cost-saving benchmark was run.

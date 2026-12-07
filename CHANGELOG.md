# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

The first block is the production-readiness rework that turned the upstream AWS sample into the
Afreximbank LLM gateway. Nothing in it has been deployed to AWS; `docs/VALIDATION.md` says what
was exercised. The second block holds the earlier unreleased changes, made on the sample's
design. Where the two disagree, the rework wins.

### Added

- Wildcard groups `bedrock/eu.anthropic.claude-*` and `bedrock/eu.amazon.nova-*`: every Claude
  and Nova model with an EU inference profile is callable by its profile ID. The task role may
  invoke every EU profile of the two families, and the foundation-model statement now matches
  the profile ARN with `StringLike`.
- `POST /v1/ocr` with the model group `afxm-ocr`: Mistral OCR on Vertex AI (`mistral-ocr-2505`,
  `europe-west4`), on by default (`ocrEnabled`, `OCR_ENABLED`) and served once the Google key is
  stored. The gateway checks every request
  (parameters, file type by content, size, pages, document URL), requires the key or its team to
  list `afxm-ocr` by name, keeps the group out of every fallback, prices it per page, and writes
  an `ocr_request` log line and two dashboard rows. The load balancer forwards `/v1/ocr` with a
  rule of its own.
- Region policy for every model: EU first, `global` only where the EU does not offer the model.
  The validators accept `eu.*` and `global.*` inference profiles and an EU or `global` Vertex AI
  location; `llm_request` lines and the start-up log state the region.
- Gemini on Vertex AI through the wildcard group `gemini/<model>`, off until the secret
  `afxm-llm-gateway/<env>/google-credentials` holds a service-account key.
- The Chat page of the Admin UI is on (`enableChatUi`, `GATEWAY_UI_SETTINGS`), and the image
  carries the Afreximbank logo and favicon from `assets/brand`.
- `AUTO_REDIRECT_UI_LOGIN_TO_SSO=true` with SSO (`ssoAutoRedirect`): the login page goes straight
  to Auth0.
- `scripts/sanity-check.sh` (every CI check, one summary), `scripts/bump-deps.sh` with
  `scripts/bump_pins.py` (npm, Yarn, Python pins, image tags and digests, GitHub Actions,
  gitleaks, then the sanity check), and six Claude Code skills under `.claude/skills/`.

- One model catalog, `profiles/litellm.yaml`, shared by both routing profiles: five EU inference
  profiles (Claude Sonnet 5.5, Claude Haiku 5.5, Nova Pro, Nova Lite, Nova Micro), each with a
  catalog ID, family, tier, and EU price. See `docs/MODELS.md`.
- Tier groups `simple`, `standard`, and `complex` beside the routed group `switchyard`, and one
  pinned group per catalog entry. Switchyard routes every group that has two models.
- Fallbacks between groups (`router_settings.fallbacks`), with two retries and a cooldown, and a
  fix in the gateway wrapper so that a fallback from a routed group to a single-model group works.
- `GATEWAY_MODEL_<CATALOG_ID>` overrides one catalog entry's Bedrock ID. The IAM policy and the
  container follow it.
- `switchyard_gateway/catalog.py` validates the catalog again when the container starts and
  stops the task on a problem (`catalog_invalid`), with the rules `lib/routing-config.ts` applies
  at synth.
- `switchyard_gateway/metrics.py`, a LiteLLM callback that writes one JSON line per model call
  and per fallback in CloudWatch embedded metric format (namespace `AfxmLlmGateway`): request
  ID, group, model, team, key alias, latency, tokens, and cost, never prompt or response text.
- RDS PostgreSQL (`lib/database.ts`) for the Admin UI, keys, teams, and spend, and a PostgreSQL
  container in `compose.yaml`.
- The LiteLLM Admin UI and API docs, reachable from the new `adminCidr` only, with Auth0 sign-in
  through generic OIDC SSO: role `LLM_GATEWAY_ADMIN` maps to `proxy_admin`, everyone else is
  `internal_user_viewer`. `scripts/auth0-setup.sh` creates the Auth0 application and role.
  `-c uiAuth=password` uses a generated login instead.
- `/v1/messages` and `/v1/messages/count_tokens` on the load balancer, for Anthropic-compatible
  clients such as Claude Code.
- `lib/observability.ts`: an SNS alarm topic, eight alarms (5xx, latency, throttles, failed
  fallbacks, estimated daily cost, unhealthy tasks, database CPU, database storage), and the
  CloudWatch dashboard `afxm-llm-gateway-<envName>` with a price table generated from the catalog.
- Service autoscaling on CPU and memory between `desiredCount` and `maxCount`, and the ECS
  deployment circuit breaker with rollback.
- VPC interface endpoints for Secrets Manager, Systems Manager, CloudWatch Logs, and Amazon ECR
  (api and dkr), an S3 gateway endpoint, isolated subnets for the database, and a VPC flow log
  of rejected traffic.
- Load balancer access logs in an S3 bucket, kept 90 days.
- Deployment settings: `envName`, `region`, `adminCidr`, `uiAuth`, `auth0Issuer`,
  `auth0TenantDomain`, `auth0AdminRole`, `auth0SecretName`, `allowedEmailDomains`, `uiLogoUrl`,
  `uiFaviconUrl`, `maxCount`, `dbMultiAz`, `alarmEmail`, `dailyCostAlarmUsd`, and
  `latencyAlarmSeconds`.
- Stack outputs `AdminUiUrl`, `DashboardUrl`, `AlarmTopicArn`, and, with the password login,
  `UiLoginSecretArn`.
- `RUNBOOK.md` (rollback, key rotation, Auth0 problems, `AccessDenied`, alarms),
  `docs/MODELS.md`, and `AUDIT.md`.
- CI: cfn-lint on the synthesized templates, a Trivy scan of the image, pip-audit over the
  image's Python packages, and synth of the HTTPS form beside the plain-HTTP form.
- Tests for the catalog check, the metrics callback, and the preflight script in `test/python`,
  new bad-catalog fixtures in `test/stack/fixtures`, and an opt-in live integration test in
  `test/live`, gated by `RUN_LIVE_TESTS=1`.

### Changed

- Password and master-key sign-in to the Admin UI is off whenever an SSO client is configured
  (`general_settings.disable_env_credential_login: true`). The container turns it back on when
  there is no SSO client.
- The image build takes the brand assets as a named build context:
  `docker build --build-context brand=assets/brand ...`.

- **Breaking:** The stack is `AfxmLlmGateway-<envName>` (default `poc`) instead of
  `SwitchyardGateway`, tagged `Project=afxm-llm-gateway` and `Environment=<envName>`. It is a new
  stack, not an update of the sample's.
- **Breaking:** Each routing profile is only `profiles/<name>/switchyard.toml`. The per-profile
  `litellm.yaml` files are gone.
- **Breaking:** Models are EU inference profiles of Claude and Amazon Nova only
  (`eu.anthropic.claude-*`, `eu.amazon.nova-*`). Validation rejects bare model IDs, `global.` and
  `us.` profiles, and other families. The groups `claude-opus-5-5` and `nemotron-super-3-120b`
  are gone.
- **Breaking:** The Region comes from the configuration (`-c region`, default `eu-west-1`) and
  must be an EU Region. The caller's AWS profile no longer chooses it.
- **Breaking:** The service runs at least two tasks in two Availability Zones; `desiredCount`
  below 2 is refused. The stack names its zones, so synth needs no lookup.
- The master key is for administration. Clients use per-user or per-application keys with model
  lists and budgets, stored in the database.
- The load balancer forwards the five API paths for every allowed source, every other path for
  `adminCidr` only, and answers the rest with `404`. `DISABLE_ADMIN_UI`, `NO_DOCS`, `NO_REDOC`,
  and `NO_OPENAPI` are `False`.
- Container settings are SSM parameters under `/afxm-llm-gateway/<envName>/` and Secrets Manager
  values, injected through the task definition's `secrets`. The value `unset` means "not set".
- Validation requires `json_logs: true`, `turn_off_message_logging: true`, a `request_timeout`
  of at most 600 seconds, the metrics callback, tier and pinned groups, prices, and fallbacks,
  and refuses `store_prompts_in_spend_logs: true` and `store_model_in_db: true`. Stage needs
  exactly two models in every routed group; one Random `weights` list must fit all of them.
- The task role's foundation-model statement names exact model IDs in `eu-*` Regions and is
  conditioned on `bedrock:InferenceProfileArn`, in place of the sample's wildcard grant.
- Every log group keeps three months and is encrypted with the stack key.
- The image tag is `afxm-llm-gateway:local` (`afxm-llm-gateway:ci` in CI) instead of
  `switchyard-litellm`.
- The image keeps Node.js and the `openssl` command, which LiteLLM's Prisma CLI needs for the
  database migrations, and gives them minimum versions (`nodejs-26>=26.13.1`,
  `openssl-4.0>=4.0.4`) beside the other Wolfi package floors.
- `bench/run.py` reads its prices from the catalog. `scripts/preflight.sh` checks the catalog's
  EU inference profiles, and `scripts/smoke-test.py` checks every group, both inference paths,
  and whether the admin paths are closed or open from where it runs (`SMOKE_ADMIN_PATHS`).
- The synth warning for plain HTTP is `afxm-llm-gateway:plain-http-listener`.
- "Bumping pinned images and packages" moved from the README to `CONTRIBUTING.md`.
  `CONTRIBUTING.md` and `SECURITY.md` describe this repository instead of the AWS sample.
  `docs/VALIDATION.md` has a dated section for the rework and marks the older entries as
  upstream-sample history.

### Removed

- `profiles/stage/litellm.yaml` and `profiles/random/litellm.yaml`, and the rule that only
  `switchyard` may hold more than one model.
- The `retainLegacyLogs` setting and the legacy `switchyard` log group.
- The hand-edited `PRICES` table in `bench/run.py`; a fallback copy remains for a missing catalog.
- The README's "Before production" list. `AUDIT.md` tracks what is open.

### Security

- One customer managed KMS key with rotation encrypts the secrets, the database, the log groups,
  and the alarm topic.
- The database is in isolated subnets, accepts TLS connections from the tasks only, is encrypted,
  and has deletion protection, backups, and a final snapshot.
- Prompts and responses stay out of logs, callbacks, and the spend table
  (`turn_off_message_logging`, `store_prompts_in_spend_logs: false`), enforced by validation.
- AWS WAF blocks a request whose `Content-Length` is 20 MB or more with `413`. A chunked upload
  is not limited.
- AWS traffic from the tasks uses VPC endpoints. One NAT gateway remains for Auth0.
- The Auth0 client secret is created outside the stack and imported by name, so it never passes
  through CloudFormation. No secret value is in the template or the image.
- The Admin UI, the API docs, and the management API are reachable from `adminCidr` only.
  Auth0 sign-in is refused on a plain-HTTP listener. LiteLLM limits free SSO to five users.
- CI fails on a High or Critical image vulnerability that has a fix (Trivy). As of 2026-12-07
  there is none. Accepted Medium findings: `glibc` 2.44-r6 from the base image, and
  `opentelemetry-api` 1.28.0 (CVE-2026-114603, CVE-2026-126360).
- Not verified yet: an interactive Auth0 login through to the Admin UI, and every control on
  deployed infrastructure. See `docs/VALIDATION.md`.

### Earlier unreleased changes (upstream sample design)

These entries predate the rework. Some are superseded by it: the single-model baseline groups
and their names, the three-path allowlist, the switched-off Admin UI and docs, the removal of
Node.js and `openssl` from the image, "CI doesn't scan the image", and `retainLegacyLogs`.

#### Changed

- The repository uses Yarn 4.19.0 in place of npm: `yarn.lock` replaces `package-lock.json`,
  `.yarnrc.yml` pins the release in `.yarn/releases/` and uses the `node_modules` linker, and
  CI, the scripts, and the documentation call `yarn`. npm `overrides` became `resolutions`
  (`js-yaml`, and `tar` 8 for the `node-gyp` that Yarn adds for native packages).
- Node.js packages are at their latest compatible releases, including `aws-cdk-lib` 2.278.0,
  `aws-cdk` 2.1149.0, ESLint 10, and `@types/node` 26. TypeScript is 6.0.3, not 7, because
  typescript-eslint 8 supports TypeScript below 6.1. Node.js 22 is the minimum, and CI runs
  on Node.js 24.
- The gateway image moves to LiteLLM 1.102.4, the latest release on the 1.102.x line that the
  Switchyard plugin targets, Switchyard v0.4.0 (`5386e20`), maturin 1.16.0, uv 0.13.13, and the
  current digests of the Dockerfile frontend and the `rust:1.99.1-slim-bookworm` builder. The
  Python patches are at their latest compatible releases; `mcp` stays on 1.x and `pypdf` on 6.x
  because LiteLLM 1.102.4 requires them, and `urllib3` is gone because the base ships 2.8.0.
  The `glibc-2.44`, `zlib`, and `py3-pip-wheel` minimums are gone because the base ships them.
- The Trivy scan command in `docs/DECISIONS.md` uses Trivy 0.77.0, and CI uses
  `actions/setup-node` 7.2.0.
- `assets/architecture.png` is exported at 2x scale from a new editable source,
  `assets/architecture.drawio`, which replaces the outdated source that still showed the
  earlier model alternatives. The diagram shows the single-container gateway with both example
  profiles, numbered to match the README's five-step request flow.
- `docs/TROUBLESHOOTING.md` explains the HTTP 400 `no_db_connection` response that a wrong
  `sk-` key gets from the gateway.
- `scripts/smoke-test.sh` uses an exported `LITELLM_MASTER_KEY` only when `GATEWAY_URL` is also
  set; otherwise it reads both the URL and the key from the stack outputs.
- **Breaking:** The gateway runs one LiteLLM container with NVIDIA's Switchyard LiteLLM
  routing plugin (Switchyard source `21075c6`, LiteLLM 1.102.2) in place of the standalone
  `switchyard-server` in front of LiteLLM. See `docs/PLUGIN-MIGRATION.md`.
  - **Breaking:** Clients send `"model": "switchyard"` or a baseline group name instead of a
    route ID such as `task`, `execution`, or `auto`.
  - **Breaking:** The selected model is in the `x-litellm-model-name` response header, which
    carries the full LiteLLM model string. `x-model-router-selected-model` is gone.
  - **Breaking:** The load balancer targets LiteLLM on port 4000 instead of the server on
    port 8080.
- Configuration lives in deployment profiles, `profiles/<name>/litellm.yaml` and
  `switchyard.toml`, with Stage and Random examples that share Claude Opus 5.5 and
  Nemotron 3 Super 120B. Select one with `-c routingProfile=<name>` or `ROUTING_PROFILE`;
  the stack reports it in the `RoutingProfile` output.
- The stack validates the selected profile and derives Bedrock invocation permissions from
  its models. `npm run validate:profile -- <name>` runs the same checks.
- The coding demo and benches record usage and the selected model from each response.
  Coding-task workspaces, transcripts, diffs, and results are saved under `bench/results/`.
- The load balancer forwards only `/v1/chat/completions`, `/v1/models`, and
  `/health/liveliness`; every other path gets the load balancer's own 404. The smoke test
  checks that the closed paths answer that 404.
- LiteLLM's Swagger, ReDoc, and OpenAPI routes are off (`NO_DOCS`, `NO_REDOC`, `NO_OPENAPI`)
  and `DISABLE_ADMIN_UI` is set. LiteLLM 1.102.2 still serves the `/ui` static files; the
  load balancer allowlist blocks `/ui` in AWS, and Compose publishes on 127.0.0.1 only.
- Every model goes through the Bedrock Converse API (`bedrock/converse/<id>`), and LiteLLM
  uses the cost map bundled in the pinned image (`LITELLM_LOCAL_MODEL_COST_MAP=True`, set in
  the image, the ECS task definition, and Compose).
- Validation requires that only `switchyard` has more than one deployment, that every routed
  model has a baseline group, that every model uses `bedrock/converse/`, and that the
  profile registers only the gateway wrapper as its plugin.
- `bench/run.py` compares cost per task across model groups: `--routes` (default: every
  group from `/v1/models`, `switchyard` first) and `--repeats`, a summary with `RUNS`,
  `SOLVED`, `ERRORS`, `COST/TASK`, and `COST/SOLVED` columns, and one JSONL summary record
  per run.
  Turns are priced by Bedrock model ID from the selected-model header; cached input stays
  unpriced.
- `bench/multiturn.py` works with the plugin gateway: it defaults to every model group, stops
  on unpriced spend only when a budget is set (`--max-conv-cost 0` removes the
  per-conversation cap), records harness errors without stopping the run, treats 200
  responses without a reply as turn errors, and prints a summary per model group.
- The gateway image mounts `uv` only for the wheel install, so `uv` is not in the runtime
  image. `start.sh` reports a missing or unreadable configuration file by path.
- The gateway image is built on LiteLLM 1.102.2 and pins every base image by digest. The Rust
  builder comes from the Docker Official Image mirror on Amazon ECR Public, and uv comes from
  PyPI with hashes instead of the `ghcr.io/astral-sh/uv` image. The image no longer contains
  Node.js or the Datadog tracer, so LiteLLM's database (Prisma) features and Datadog tracing
  aren't available. The README's "Bumping pinned images and packages" section explains each pin.
- Dependabot proposes updates to the gateway image's Python requirements files.
- CI synthesizes both profiles, runs the in-image routing tests, sets up Node.js in every job
  that runs npm, and has timeouts on the image job and the offline proxy tests.
- CI builds the gateway image from a copy of the Dockerfile that pulls the Docker Official
  Images from Docker Hub by the same digests, because anonymous Amazon ECR Public pulls from
  shared runners hit its data limit. The Dockerfile still pulls from Amazon ECR Public.
- Dependabot watches `docker/gateway`. The pull request and bug report templates name the
  profile commands.

#### Added

- One single-model baseline group per routed model in each profile (`claude-opus-5-5`,
  `nemotron-super-3-120b`), and the `switchyard_gateway` wrapper in the image, which applies
  Switchyard to groups with two or more unique candidates and passes single-model groups
  through.
- In-image routing tests under `docker/gateway/tests`, offline proxy tests with a mock
  provider (`npm run test:proxy`), and baseline checks in the smoke test.
- `ClusterName` and `ServiceName` stack outputs, used by the README's key rotation steps.
- `E2E_PROVIDER_HOST` and `E2E_READY_TIMEOUT` (default 180 seconds) for the offline proxy
  tests.
- `THIRD-PARTY-LICENSES`, which lists the third-party software the build pulls in, including
  the LiteLLM image's `enterprise/` directory and its separate license.
- A README "Before production" list (HTTPS, per-user keys with budgets, customer managed KMS
  keys, ALB access logs and VPC flow logs, container hardening, a request-size limit), and a
  "Known limitations" section in `SECURITY.md` for the items the sample accepts.

#### Fixed

- Bench comparisons keep running past bad responses: malformed tool calls end only their run,
  unexpected exceptions become failed records, runs that fail before the first turn count as
  $0, missing headers or usage get their own unpriced reason, an unpriced turn stops a
  multi-turn conversation under either budget, queued conversations are cancelled once a run
  stops, and summaries show six decimals.
- The offline proxy tests no longer assume rootless Docker reaches the host's loopback; they
  ask for `E2E_PROVIDER_HOST` instead.

#### Removed

- `scripts/patch-bundled-deps.js`, its postinstall hook, and the `brace-expansion`
  devDependency, which had nothing left to patch.
- **Breaking:** The standalone `switchyard-server` container, its route catalog (`auto`,
  `task`, `execution`, `composite`, `random-oss`, and the per-model passthroughs), and its
  session-statistics endpoints. Task and Composite routing need judge calls that the plugin
  integration does not make.
- `config/litellm.yaml`, `config/switchyard.toml`, and `docker/switchyard-server/`.
- The `/SwitchyardGateway/switchyard` log group. Deploy the migration once with
  `-c retainLegacyLogs=true` to keep it.

#### Security

- **Breaking:** The gateway serves HTTPS by default. Synth fails unless you pass `domainName`
  with `hostedZone` or with the new `certificateArn` (an existing ACM certificate in the stack's
  Region; the stack creates no DNS record and outputs `LoadBalancerDnsName` for your CNAME), or
  opt in to plain HTTP with `-c allowPlainHttp=true`. Ambiguous combinations fail. **Upgrade
  note:** a stack deployed over HTTP needs `-c allowPlainHttp=true` on its next `cdk diff` and
  `cdk deploy`, or the HTTPS settings to move to HTTPS.
- With the plain-HTTP opt-in, CDK prints a synth warning (`switchyard-gateway:plain-http-listener`)
  that names what crosses the network unencrypted, and the `GatewayUrl` output description says
  the URL is for short tests only. The README and `SECURITY.md` say the same, and recommend an
  AWS Budgets alert for Amazon Bedrock, because every key holder can spend without a cap.
- The load balancer drops header fields whose names are not letters, digits, and hyphens
  (`routing.http.drop_invalid_header_fields.enabled`).
- AWS WAF no longer keeps sampled requests, which stored every request header, including the
  master key, for three hours. CloudWatch metrics stay on.
- The cdk-nag acknowledgment for the Bedrock foundation-model wildcard matches the partition
  that `cdk synth` renders, and a new test runs cdk-nag on the app with the `cdk.json` context.
  The acknowledgment reason now says that the wildcard matches every model ID with the same
  prefix and that the grant isn't conditioned on the inference profile ARN. IAM permissions are
  unchanged.
- CI pins actions by commit SHA, doesn't persist the checkout token, and scans the history with
  the gitleaks 8.30.1 CLI (checksum-verified, `--redact`) instead of gitleaks-action, which
  needs a license in an organization. shellcheck also covers `docker/gateway/start.sh`.
- `aws-cdk-lib` 2.274.0 bundles `brace-expansion` 5.0.12, so `npm ci` reports no high-severity
  advisory and the postinstall patch has nothing left to remove.
- The gateway image raises the minimum version of `glibc-2.44` and its subpackages
  (`glibc-2.44-locale-posix`, `ld-linux-2.44`, `libcrypt1-2.44`) to 2.44-r4 for CVE-2026-19499,
  and of `zlib` to 1.3.2.1_rc20260601-r0 for CVE-2026-85091.
- The image build moves the Rust crates in Switchyard's `Cargo.lock` that have published
  advisories to their first fixed releases before the `--locked` build: rustls 0.23.46,
  rustls-webpki 0.103.16, quinn-proto 0.11.18, h2 0.4.16, and webpki-root-certs 1.0.10, plus
  aws-lc-rs 1.19.0 and aws-lc-sys 0.47.0 for rustls. PyO3 stays on 0.28.3 until Switchyard
  moves to 0.29; the extension doesn't call the APIs that GHSA-36hh-v3qg-5jq4 and
  GHSA-chgr-c6px-7xpp affect.
- The image installs pyasn1 0.6.5 and pypdf 6.21.4, which fix newly published high-severity
  advisories in the base image's pyasn1 0.6.4 and the previously patched pypdf 6.21.2.
- The gateway image removes the `openssl` command-line package, which nothing in the image
  uses, and raises the minimum version of `python-3.13` to 3.13.18 for CVE-2026-115557 and
  of `libexpat1` to 2.10.0 for CVE-2026-113351 and CVE-2026-115506. The fixed Python links
  OpenSSL 4.0, whose configuration files the removed package owned.
- The gateway plugin rejects a request whose body carries its own credential (`api_key`,
  `aws_access_key_id`, `aws_secret_access_key`, `aws_session_token`, or an `Authorization`
  entry in `extra_headers`, `headers` or `provider_specific_header`, the three header
  containers LiteLLM merges into the outbound request, as a mapping or a list of pairs)
  with HTTP 400 before routing. The check walks the whole body, so a credential inside
  `extra_body` or a per-request `fallbacks`, `context_window_fallbacks` or
  `content_policy_fallbacks` dict target, which the router merges into the call, is
  rejected too; `messages`, `tools`, `functions`, `tool_choice` and `response_format` are
  content and are not inspected.
  LiteLLM 1.102.2 otherwise keeps a body `api_key` as an extra deployment of the model
  group and reuses it for other callers' later requests, and sends a caller's
  `Authorization` header in place of the task role's signature.
- Profile validation fails if a profile sets `allow_client_side_credentials` (in
  `general_settings` or `litellm_settings`) or a deployment's
  `configurable_clientside_auth_params`, the two settings that turn off LiteLLM's
  request-body guard.

## 0.1.0 - 2026-10-15

### Added

- Repository scaffold: AWS CDK (TypeScript) project, aws-samples community files,
  MIT-0 license, CI configuration.
- `docker/switchyard-server/Dockerfile`: builds `switchyard-server` 0.3.0 from crates.io on
  a slim Rust image into a non-root `debian:bookworm-slim` runtime.
- `config/litellm.yaml` with ten Amazon Bedrock aliases (Claude Opus 5.5, Claude Sonnet 5.5,
  GPT-5.5, GPT-5.6 Luna, Kimi K3, GLM 5.3, Qwen3 Coder Next, DeepSeek V3.2, MiniMax M2.5,
  gpt-oss-120b) and `config/switchyard.toml` with the LiteLLM clients and targets.
- `compose.yaml` for a local run of the two-container task, plus `lib/routing-config.ts`,
  which loads both files and validates them against each other at synth and test time.
- Full Switchyard route catalog: `auto`, `task`, `task-gpt-oss`, `task-claude-gpt`
  (Task routing across the Claude+OSS, GPT+OSS, and Claude+GPT pairs), `execution`,
  `composite`, `random-oss`, and a passthrough baseline per model.
- `scripts/smoke-test.sh`: checks health, the model list, key enforcement, every route's
  selected model, Task routing on an easy and an under-specified prompt, and Execution
  routing escalation driven by `scripts/fixtures/stage-escalation.json`.
- AWS CDK stack (`SwitchyardGateway`): VPC with a Bedrock Runtime endpoint, a task role
  scoped to the configured models, one Fargate task running `switchyard-server` and
  LiteLLM, an allowlisted Application Load Balancer (HTTP, or HTTPS with ACM and Route 53
  when a domain is given), AWS WAF, CloudWatch log groups, and a Secrets Manager master key.
- cdk-nag AwsSolutions checks with documented acknowledgments, and a GitHub Actions
  workflow (lint, type-check, tests, synth, audit, shellcheck, image build, secret scan).
- `scripts/preflight.sh`: read-only checks of the toolchain, AWS identity and Region, CDK
  bootstrap, Docker build platform, and per-model Amazon Bedrock availability and
  authorization for every model in `config/litellm.yaml`.
- `bench/`: a standard-library coding agent with four Python tasks that measures cost per
  task and cost per solved task per route, priced from Switchyard's per-session statistics
  (which include the Task routing judge call).
- Documentation: README (architecture, route catalog, model table, deploy, test, agent
  setup, bench, configuration, security, cost, clean-up, limitations),
  `docs/TROUBLESHOOTING.md`, and `docs/DECISIONS.md`.
- `assets/architecture.drawio` and `assets/architecture.png`: the architecture diagram showing
  the Switchyard server and LiteLLM containers in one Fargate task.
- NVIDIA Nemotron 3 Super 120B and Nemotron 3 Nano 30B aliases in `config/litellm.yaml`
  (in-Region model IDs; no cross-Region inference profile exists in `eu-west-1`) and seven
  routes in `config/switchyard.toml`: `auto-nemotron`, `task-nemotron`, `execution-nemotron`,
  `execution-nemotron-nano`, `composite-nemotron`, and a passthrough for each model. Each
  pairs Claude Opus 5.5 with a Nemotron model, for comparison with the Kimi K3 routes.
- `bench/multiturn.py`: runs the same agentic coding loops and scripted seven-turn chats
  through every route, and records each model turn (served model from the response header
  and body, tokens, latency, HTTP status, retries, test or check result) and each
  conversation's cost from Switchyard's session statistics. Spend caps per run and per
  conversation, and exponential backoff with jitter for throttled calls.
- `docs/TROUBLESHOOTING.md`: models that reject the `temperature` field.

### Changed

- `bench/run.py`: prices for the two Nemotron aliases, and the unit tests run in an
  isolated Python interpreter with a minimal environment, so model-written code cannot read
  the gateway key or AWS credentials from the environment.
- README: the route and model tables, the smoke test, and the bench section cover the
  Nemotron routes and `bench/multiturn.py`.
- `.gitignore`: ignore local `.agents/` working notes.

This release was deployed to a non-production account in `eu-west-1` (7 min 49 s) and
checked from outside AWS: all 17 routes returned `200` with the expected selected model,
Task routing sent under-specified prompts to the capable tier on all three pairs, Execution
routing escalated on the repeated-failure fixture, no-key requests got `401`, and the
`slugify` bench solved on the capable-only, efficient-only, and `task` routes. The
deployment was destroyed afterwards. Model IDs were checked in `eu-west-1`: Kimi K3 and GLM 5.3
are available as global cross-Region inference profiles, so every Claude, GPT, Kimi, and GLM
alias used a global profile; Qwen3 Coder Next, DeepSeek V3.2, MiniMax M2.5, and gpt-oss-120b
used in-Region IDs, and Qwen3 Coder Next is not offered in `us-west-2`.

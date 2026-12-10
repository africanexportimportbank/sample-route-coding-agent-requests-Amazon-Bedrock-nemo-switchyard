# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Changes compared with the upstream sample

This repository is a fork of the aws-samples repository
`sample-route-coding-agent-requests-Amazon-Bedrock-nemo-switchyard`. The table sums up what the
fork changed; the sections below it have the details. There is no in-place upgrade from a stack
of the sample: deploy this gateway as a new stack. The first deployment is the private POC of December 7, 2026 (`DEPLOY.md`);
the validation record in `AUDIT.md` says what was exercised.

| Area            | Upstream sample                                                    | This gateway                                                                                                                                              |
| --------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stack           | `SwitchyardGateway`, one Fargate task, Region from the AWS profile | `AfxmLlmGateway-<envName>` (default `poc`), two tasks by default in two Availability Zones with autoscaling, Region from the configuration (EU only)      |
| Configuration   | `profiles/<name>/litellm.yaml` and `switchyard.toml`               | One catalog, `profiles/litellm.yaml`; `profiles/<name>/switchyard.toml` holds the selection policy only; validated at synth and again at container start  |
| Models          | Global and in-Region IDs (Claude Opus 5.5, Nemotron 3 Super 120B)  | EU inference profiles of Claude and Amazon Nova with EU prices; `global.*` only for a model without an EU profile; `us.*` and bare IDs refused            |
| Groups          | `switchyard` and one baseline group per model, no fallbacks        | `switchyard`, the tier groups `simple`, `standard`, `complex`, one pinned group per entry, a group per `bedrock/<ID>` model, and fallbacks between groups |
| Other providers | None                                                               | Optional Google Vertex AI: Gemini (`gemini/<model>`) and OCR (`POST /v1/ocr`, model `afxm-ocr`)                                                           |
| Keys and spend  | One shared master key, no database                                 | RDS PostgreSQL; per-user keys, teams, and budgets; the master key is for administration                                                                   |
| Paths           | Three paths forwarded; Admin UI and API docs off                   | Five API paths, `/v1/ocr`, `/v1/embeddings`, and `/v1/responses` for `allowedCidr`; Admin UI and API docs on for `adminCidr` only, with Auth0 sign-in     |
| Settings        | Plain task environment variables                                   | SSM parameters under `/afxm-llm-gateway/<envName>/` and Secrets Manager values                                                                            |
| Network         | VPC with a Bedrock Runtime endpoint                                | Adds endpoints for Secrets Manager, SSM, CloudWatch Logs, ECR, and S3, isolated database subnets, a flow log, and one NAT gateway for Auth0 and Vertex AI |
| Encryption      | No customer managed key                                            | One customer managed KMS key for the secrets, the database, the log groups, and the alarm topic                                                           |
| Observability   | CloudWatch log groups                                              | One metric log line per model call, eight alarms, an SNS topic, and the dashboard `afxm-llm-gateway-<envName>`                                            |
| Image           | `switchyard-litellm:local`, without Node.js                        | `afxm-llm-gateway:local`, with Node.js and `openssl` for the Prisma migrations, the brand assets, and the `switchyard_gateway` wrapper                    |
| Tooling         | npm                                                                | Yarn 4, `scripts/sanity-check.sh`, `scripts/bump-deps.sh`, and CI with cfn-lint, Trivy, and pip-audit                                                     |

Unchanged: the response header `x-litellm-model-name` names the model that answered, Stage reads
the full conversation history in each request, and the image pins Switchyard `5386e20` (v0.4.0).
LiteLLM moved from 1.102.4 to 1.113.0 on December 9, 2026, and to 1.113.1 on December 10, 2026.

## Unreleased

The first five sections are the production-readiness rework and its follow-ups. "Earlier
unreleased changes" were made on the sample's design; where the two disagree, the rework wins.

### A VPC of its own, the services named `llm-gateway`, `llm-lens`, `llm-clickhouse`, and Gemini by location (December 10, 2026; not deployed yet)

Branch `feat/own-vpc-service-names`. [DEPLOY_PLAN.md](DEPLOY_PLAN.md) has the plan of the move
(environment `poc2`), its cost, the cutover, and the rollback. Nothing here is deployed: the POC
still runs the stack of the entry below, and every step of the plan waits for the owner.

Root causes, found with read-only calls and a local gateway:

- **Network.** The POC runs in another team's VPC, whose route tables send `172.0.0.0/8` to the
  transit gateway. That range holds public addresses: the regional Vertex AI endpoints, and one of
  the two addresses of each Auth0 name. Calls to them time out. The VPN itself needs two `/16`
  ranges only.
- **Gemini.** The catalog used one location for every Gemini model. Google serves three of the
  listed models from `europe-west1`; the others answer `404` there, and need the `eu` multi-region
  or `global`. The credentials and the routing were not the cause.
- **OCR.** Vertex AI answers `404` for `mistral-ocr-2505` in every location tried: the model is
  not enabled in the Google project's Model Garden. This needs the owner, in Google Cloud.

- Added: the stack's own VPC takes a CIDR (`vpcCidr`, `/16` to `/21`) and an attachment to a
  transit gateway (`transitGatewayId`, `transitGatewayCidrs`, `transitGatewayRoutes`). Only private
  ranges may be routed to it, and the routes come with a second deployment, once the owner of the
  transit gateway has accepted the attachment. `privateDns` adds a private hosted zone for each
  served name. An STS interface endpoint joins the others; the S3 gateway endpoint no longer
  depends on `vpcEndpoints`; no subnet assigns a public address on launch.
- Added: `dbSnapshotId` creates the database from an RDS snapshot.
- Added: the environment `poc2` (`envs/poc2.sh`, `envs/poc2.private.example`), which shares the
  image repositories of `poc` (`ENV_SHARED_REGISTRY`). The environment `poc` is frozen
  (`ENV_FROZEN`): `make` refuses to write to it. The sanity check and CI synthesize the new shape
  (`cdk.out-own-vpc`).
- Changed: the ECS services are named exactly `llm-gateway`, `llm-lens`, and `llm-clickhouse`.
  Containers have the same names, task definitions are `<service>-<envName>`, and log groups
  `/afxm-llm-gateway/<envName>/<service>` (the gateway's was `.../litellm`). An existing stack that
  takes this change gets new services, task definitions, and log groups.
- Changed: Lens and ClickHouse are two ECS services on the one instance instead of one task with
  two containers. Lens finds ClickHouse through a Cloud Map name
  (`llm-clickhouse.<envName>.afxm-llm-gateway.internal`), and only the Lens task reaches its port.
- Changed: eleven Gemini models are pinned in the catalog under both of their names, each with the
  location that serves it (three on the deployment's location, five on `eu`, three on `global`;
  README, "Where each model runs"). The two wildcard groups stay for other names and are no longer
  listed by `GET /v1/models`. Both validators check the new shape.
- Changed: the plan of the Lens deployment moved to
  [docs/deploy-plan-lens.md](docs/deploy-plan-lens.md).
- Checked: Jest, the host and in-image Python tests, and one call per Gemini model and location
  from a local gateway with the POC's Google project. Not checked: any deployment of `poc2`, the
  transit gateway attachment, a database restored from a snapshot.

### Close-out of the Lens deployment (December 10, 2026)

`docs/status.md` has the evidence, `docs/lens.md` the design summary.

- Changed: `envs/poc.sh` reads the account ID, the VPC and subnet IDs, the CIDR ranges, the hosted
  zone ID, and the certificate ARN from `envs/poc.private`, which git ignores, and checks each
  value (`envs/poc.private.example`, `test/python/test_poc_env.py`). The docs and the tests name
  placeholders instead. The git history still holds the old values: an open decision.
- Changed: `scripts/build-push.sh` keeps one scan archive for each run, so the three images can be
  pushed side by side.
- Changed: the Lens cost estimate comes from the AWS Price List API (about USD 63 to 66 a month).
- Added: `CONTRIBUTING.md`, "Limits that only a deployment checks" (the Amazon ECS health-check
  limits, and what a rollback leaves behind).
- Removed: every mention of a separate Lens worker and its token. Lens is one service.
- Checked on the POC: ClickHouse runs and writes to its encrypted volume, a test call's spend
  record reaches Lens without its prompt, the smoke test passes, and 15 of 17 live tests pass (the
  two OCR tests fail on the known egress issue).
- Tried again on Lens 0.15.0: the decision role refuses every Bedrock model, and LiteLLM's
  Decisions API has no Bedrock or Vertex AI provider. Investigations and signals stay off.

### LiteLLM 1.113.1, LiteLLM Lens, and the Chat model logos (December 10, 2026; deployed to the POC the same day)

Branch `feat/lens-litellm-1.113.1`. [docs/deploy-plan-lens.md](docs/deploy-plan-lens.md) has the plan, the cost, and
the decisions that wait for the owner; `AUDIT.md` has the record of what was checked.

- Changed: LiteLLM `v1.113.1` (digest, version assert; `filelock` 4.4.2 in the patch list). It is
  a patch release: five Python files differ from 1.113.0 and the 269 database migrations are the
  same, so the wrapper did not change. `eslint-config-prettier` 10.2.0 and shellcheck v0.12.0.
  `scripts/bump_pins.py` keeps Valkey on its major version.
- Added: LiteLLM Lens as an optional part of the stack (`enableLens`, off by default;
  `lib/lens.ts`): the Lens service 0.15.0 and ClickHouse 26.9.6.6 as one task on one EC2
  instance, an encrypted data volume with daily snapshots, four generated secrets, a listener
  on port 4318 that admits only the gateway tasks, and the context keys `lensAmiId`,
  `lensStoreContent`, `lensRetentionDays`, `lensInstanceType`, `lensDataVolumeGb`,
  `lensDataSnapshotId`. Two more repositories in the registry stack, `scripts/build-push.sh
  --image lens|clickhouse`, and `make deploy-registry`.
- Added: the Compose profile `lens` and `scripts/lens-env.sh`, which writes generated secrets to
  `.env.lens` without printing them.
- Added: `LENS_STORE_CONTENT` (`switchyard_gateway/lens.py`). Agent traces (`POST /v1/traces`,
  `/v1/logs`) carry prompts and replies; the gateway answers `403` unless the setting is true.
  The default is false.
- Fixed: the model list of the Chat page showed one generic icon for every model. LiteLLM's
  picker there has no logo code; the provider data the gateway returns was correct. The image now
  adds one script to the UI pages (`docker/gateway/ui/chat-model-logos.js`,
  `switchyard_gateway/ui_patch.py`) that shows the logo files LiteLLM already ships, from the
  gateway itself.
- The Lens and ClickHouse images name their non-root users (`65532`, and `clickhouse`, 101).
- Not working: Lens background analysis and investigations. They need a model that serves
  LiteLLM's Decisions API, and no model on Amazon Bedrock or Vertex AI does.

### Code-quality review (December 9, 2026)

`QUALITY_REVIEW.md` has the baseline, the result, and every finding with its fix.

- Fixed: a `document.type` that is not a string on `POST /v1/ocr` was answered with HTTP 500, now
  400; the download of a document URL had no overall deadline, now 20 seconds; `taskMemoryMiB=1536`
  was accepted with `taskCpu=256`, which Fargate refuses; a priced catalog entry could set
  `api_key`, `api_base`, or AWS keys; the bench sent its tasks to every listed Gemini model;
  `scripts/smoke-test.sh --help` ran the test; `scripts/bump_pins.py` stopped on a PyPI error or
  a pre-release pin.
- Added: ruff and pyright in CI and in `scripts/sanity-check.sh` (`ruff.toml`,
  `pyrightconfig.json`); `test/load_local.py`, a short load test against the mock provider;
  `--help` on every script; `scripts/auth0-setup.sh --dry-run`; the `capable-first` profile in the
  synth and validation steps; `noImplicitOverride` in `tsconfig.json`.
- Changed: shellcheck and the image of `scripts/render-brand.sh` are pinned by digest; a run of
  `ci.yml` on `main` is no longer cancelled by the next push; `deploy.yml` passes the Region and
  the optional-feature settings to the stack.
- Removed: the `synth`, `deploy`, and `destroy` scripts of `package.json` (use `yarn cdk ...` and
  the Makefile); thirteen exports nothing imported; `DEPLOY_PLAN.md` (now in `DEPLOY.md`),
  `FEATURE_MATRIX.md` and `docs/VALIDATION.md` (now in `AUDIT.md`); the record of the upstream
  sample's validation, which stays in git history.

### LiteLLM 1.113.0 and the free features (December 9, 2026; deployed to the POC the same day)

`UNUSED_FEATURES.md` has the full list: what is on, what is optional, what was skipped and why,
and what needs a deployment.

- **LiteLLM 1.113.0** (from 1.102.4). The image runs as the base image's non-root user
  (uid 65532) and creates none; the `apk add --upgrade` line is gone and the Python patch list
  went from twelve packages to five, because the base ships the fixes; pip-audit ignores no finding any more. The
  wrapper follows four LiteLLM changes: the wildcard expansion of `GET /v1/models` (each Gemini
  model is listed once, under its bare name), the Admin UI settings cache, the in-memory OCR
  upload, and the Bedrock token counter (`token_counting.py` keeps the local estimate for
  `POST /v1/messages/count_tokens`). A request over its budget now gets `422`, not `400`. The
  first start applies 98 database migrations; a 1.102.4 database with keys, a team, a user, and
  spend was migrated locally without loss.
- **Fallbacks.** `context_window_fallbacks` (`simple` to `standard` then `complex`, `standard` to
  `complex`) and `content_policy_fallbacks` (the pairs of `fallbacks`). Both validators require
  them.
- **Limits on keys.** `default_key_generate_params` (USD 25 per 30 days, 60 requests and
  200,000 tokens per minute, 10 parallel requests), `upperbound_key_generate_params` (USD 500,
  600, 2,000,000, 50), and `global_max_parallel_requests: 200`. Both validators require them, so
  no key is created unlimited. Existing keys are not changed.
- **Embeddings.** `POST /v1/embeddings` with `bedrock/amazon.titan-embed-text-v2:0`,
  `bedrock/cohere.embed-multilingual-v3`, and `bedrock/eu.cohere.embed-v4:0`. The validators
  accept exactly these; the task role names each by its exact ID.
- **Responses API.** `POST /v1/responses` over the same groups, keys, routing, and request guard
  as chat. Stateless: Bedrock stores no response.
- **Listener rule 12** forwards `/v1/embeddings` and `/v1/responses` as exact paths.
- **Optional features**, off by default, applied by `switchyard_gateway/features.py` at container
  start: the response cache (`responseCacheTtlSeconds`), a Bedrock guardrail (`enableGuardrail`,
  `lib/guardrail.ts`), background health checks (`healthCheckIntervalSeconds`), and a request log
  in S3 (`enableRequestLog`, `lib/request-log.ts`). The guardrail and the request log were never
  run against AWS.
- **Switchyard.** `profiles/capable-first/switchyard.toml`, an example of Stage with
  `picker = "capable_first"`, `escalation_note`, and `deescalation_note`. The `stage` and `random`
  profiles are unchanged and list their optional keys in a comment.
- `compose.yaml`: an optional Valkey service (`--profile cache`) to try the response cache.
- Not built, with the reason in `UNUSED_FEATURES.md`: rerank and image generation (no model in
  `eu-west-1`), the MCP gateway and pass-through endpoints (traffic would pass the catalog, the
  request guard, and the metrics), LiteLLM's own alerting (no SNS channel), and the Switchyard
  LLM classifiers (design note).

### Added

- `FEATURE_MATRIX.md`: the feature-by-feature verification audit of December 8, 2026, with the
  commands run and their output, what needs a deployment, and the open decisions. Merged into
  `AUDIT.md` ("Feature verification") on December 9, 2026.
- Dashboard: a table of model calls by region served (EU or global), a query over the
  `llm_request` log lines. It adds no metric.
- `test/live/test_access_live.py` (opt-in): a key calls only its models, `rpm_limit` and
  `max_budget` are enforced, a team key calls only the team's models, and a viewer cannot use the
  management API. A test that the Bedrock prefix table is the same in both validators.
- `make bump-dry` and `make bump` (formerly `bump-check`); `.ncurc.yml` holds the packages kept on
  their major version and a one-day release cooldown, which Yarn's age gate needs.
- Private deployment into an existing VPC: `vpcId` with `vpcCidr`, `privateSubnetIds`,
  `privateSubnetAzs`, `dbSubnetIds`, and `dbSubnetAzs` imports the VPC and creates no network
  resource; `internal=true` makes the load balancer internal; `vpcEndpoints` switches the
  interface endpoints. `allowedCidr` and `adminCidr` accept lists. See `DEPLOY.md`.
- Own egress in an existing VPC: `egressSubnetCidrs`, `egressPublicSubnetCidr`, and
  `internetGatewayId` (all three, with `vpcId`). The stack adds private subnets for the tasks, a
  public subnet with its own NAT gateway and Elastic IP address, and a route table for each. The
  load balancer, the database, and the cache stay in the existing subnets, and nothing that exists
  is changed. For a VPC whose route tables send public addresses to a transit gateway. Code ready,
  not deployed. See `DEPLOY.md`.
- `hostedZoneId` (zone import with no lookup), `additionalDomainNames`, and `uiDomainName`: a
  second name for the Admin UI on the same load balancer, with alias records for each name.
- Cost settings: `dbInstanceSize`, `dbAllocatedGb`, `dbMaxAllocatedGb`, `dbPerformanceInsights`,
  `taskCpu`, `taskMemoryMiB`, `logRetentionDays`, `enableWaf`; `desiredCount` may be 1.
- The stack `AfxmLlmGatewayRegistry-<envName>` with the ECR repository `afxm-llm-gateway/gateway`
  (immutable tags, scan on push, KMS, last 10 images), `scripts/build-push.sh` (build, Trivy
  scan, push by git SHA), and `-c imageTag=` to run that image. `deploy.yml` runs the three steps.
- `scripts/auth0-setup.sh --secret-name` stores the Auth0 client in Secrets Manager.
- The tag `Env=<envName>` on every resource.
- A `Makefile` (`make help`) and one file per environment in `envs/` (`envs/poc.sh`, template
  `envs/example.sh`): `make status|diff|synth|health|logs|push|deploy|release ENV=<name>`. The
  targets that write to AWS need `CONFIRM=deploy`, a clean tree, and credentials of the
  environment's account. `scripts/poc-context.sh` moved to `envs/poc.sh`; its own-egress keys
  apply only with `OWN_EGRESS=1`.
- A shared cache, on by default (`enableRedis`, `redisNodeType`): one Amazon ElastiCache Valkey
  node with TLS, the stack key, and a generated token. LiteLLM uses it for rate limits, budgets,
  and spend counters across workers and tasks.
- The Admin UI name redirects `/` to `/ui/` when `uiDomainName` is a name of its own.
- Prompt-cache prices for the five priced models, from the AWS price list for eu-west-1.
- `TRUSTED_PROXY_CIDRS` (the VPC CIDR, set by the stack): LiteLLM reads the caller's address from
  the load balancer's `X-Forwarded-For` header.
- The logo and favicon are `assets/brand/afrxm.png`, rendered from `assets/brand/afrxm.svg` by
  `scripts/render-brand.sh`.
- One naming convention, in `lib/naming.ts`: `afxm-llm-gateway-<envName>` for the cluster, service,
  task family, load balancer, and target group, with a role suffix for security groups, IAM roles,
  alarms, the alarm topic, and scaling policies; `afxm-llm-gateway/<envName>/<name>` for secrets and
  log groups; KMS aliases. `envName` is at most 15 characters. The LiteLLM log group moved from
  `/<stack name>/litellm` to `/afxm-llm-gateway/<envName>/litellm`, and the two generated stack
  outputs that repeated `GatewayUrl` and `LoadBalancerDnsName` are gone.

- One model catalog, `profiles/litellm.yaml`, shared by both routing profiles: Claude Sonnet 5.5,
  Claude Haiku 5.5, Nova Pro, Nova Lite, and Nova Micro, each with a catalog ID, family, tier,
  and EU price. Tier groups `simple`, `standard`, and `complex` beside `switchyard`, and one
  pinned group per entry. Switchyard routes every group that has two models. See `docs/MODELS.md`.
- Wildcard groups `bedrock/eu.anthropic.claude-*` and `bedrock/eu.amazon.nova-*`: every Claude
  and Nova model with an EU inference profile is callable by its profile ID, unpriced. A failed
  wildcard call is reported with the model group `wildcard`.
- The other Bedrock chat models, each as a group `bedrock/<ID>`, unpriced: 59 models of Claude,
  Nova, Ergo, GPT, `gpt-oss`, Mistral, Grok, GLM, Kimi, Qwen, Nemotron, MiniMax, and Gemma. A model
  is listed only after a live call to it succeeded from `eu-west-1`; four end-of-life models
  (Claude 3 Haiku, Claude 3 Sonnet, Llama 3.2 1B and 3B) were removed, so no Llama model is listed.
  `GET /v1/models` lists each once. One wildcard group per allowed ID prefix (19) answers a model
  the catalog does not name yet and is not listed (`switchyard_gateway/model_listing.py`).
- The Gemini group `gemini-*`: the bare names the model list shows (`gemini-2.5-flash`) now answer.
  The list shows Gemini chat models only.
- Metric families `ergo`, `openai`, `meta`, `mistral`, `xai`, `zai`, `moonshot`, `qwen`, `nvidia`,
  `minimax`, and `gemma`, on the log lines and the dashboard.
- `CHECK_OPEN_MODELS=1 scripts/preflight.sh` reports which `bedrock/<ID>` models are not enabled.
- Region policy: EU first, `global` only where the EU does not offer the model. The validators
  accept `eu.*` and `global.*` inference profiles and an EU or `global` Vertex AI location;
  `llm_request` lines and the start-up log state the region.
- Fallbacks between groups (`router_settings.fallbacks`), with two retries and a cooldown, and a
  fix in the wrapper so that a fallback from a routed group to a single-model group works.
- `GATEWAY_MODEL_<CATALOG_ID>` overrides one catalog entry's Bedrock ID. The IAM policy and the
  container follow it.
- `switchyard_gateway/catalog.py` validates the catalog again when the container starts and
  stops the task on a problem (`catalog_invalid`), with the rules `lib/routing-config.ts` applies
  at synth.
- `switchyard_gateway/metrics.py` writes one JSON line per model call and per fallback in
  CloudWatch embedded metric format (namespace `AfxmLlmGateway`), never prompt or response text.
- `POST /v1/ocr` with the model group `afxm-ocr`: Mistral OCR on Vertex AI (`mistral-ocr-2505`,
  `europe-west4`), on by default (`ocrEnabled`, `OCR_ENABLED`) and served once the Google key is
  stored. The gateway checks every request, requires the key or its team to list `afxm-ocr` by
  name, keeps the group out of every fallback, prices it per page, and writes an `ocr_request`
  log line. The load balancer forwards `/v1/ocr` with a rule of its own.
- Gemini on Vertex AI through the wildcard group `gemini/<model>`, off until the secret
  `afxm-llm-gateway/<envName>/google-credentials` holds a service-account key.
- RDS PostgreSQL (`lib/database.ts`) for the Admin UI, keys, teams, and spend, and a PostgreSQL
  container in `compose.yaml`.
- The LiteLLM Admin UI and API docs, reachable from the new `adminCidr` only, with Auth0 sign-in
  through generic OIDC SSO (`scripts/auth0-setup.sh`). The login page goes straight to Auth0
  (`ssoAutoRedirect`, `AUTO_REDIRECT_UI_LOGIN_TO_SSO`), the Chat page is on (`enableChatUi`,
  `GATEWAY_UI_SETTINGS`), and the image carries the logo and favicon from `assets/brand`.
  `-c uiAuth=password` uses a generated login instead.
- `/v1/messages` and `/v1/messages/count_tokens` on the load balancer, for Anthropic-compatible
  clients such as Claude Code.
- `lib/observability.ts`: an SNS alarm topic, eight alarms, and the CloudWatch dashboard
  `afxm-llm-gateway-<envName>` with a price table generated from the catalog and two OCR rows.
- Autoscaling on CPU and memory between `desiredCount` and `maxCount`, the ECS deployment
  circuit breaker, VPC endpoints for Secrets Manager, Systems Manager, CloudWatch Logs, Amazon
  ECR, and S3, isolated subnets for the database, a flow log of rejected traffic, and load
  balancer access logs kept 90 days.
- Stack outputs `AdminUiUrl`, `DashboardUrl`, `AlarmTopicArn`, `GoogleCredentialsSecretArn`, and,
  with the password login, `UiLoginSecretArn`.
- `scripts/sanity-check.sh` (every CI check, one summary), `scripts/bump-deps.sh` with
  `scripts/bump_pins.py`, and six Claude Code skills under `.claude/skills/`.
- `RUNBOOK.md`, `docs/MODELS.md`, and `AUDIT.md`. Tests for the catalog check, the metrics
  callback, the OCR rules, and the preflight script in `test/python`, bad-catalog fixtures in
  `test/stack/fixtures`, and opt-in live tests in `test/live`, gated by `RUN_LIVE_TESTS=1`.
- CI: cfn-lint on the synthesized templates, a Trivy scan of the image, pip-audit over the
  image's Python packages, and synth of the HTTPS form beside the plain-HTTP form.

### Changed

- The validators hold one table of allowed Bedrock ID prefixes (`BEDROCK_PREFIXES`) instead of two
  families and two geographies. In-Region model IDs of the listed vendors are accepted. A
  `global.*` entry is refused when its `eu.*` twin is in the catalog.
- The task role's Bedrock grant is by ID-prefix pattern, in three statements: inference profiles,
  foundation models only through those profiles (for a global profile: the calling Region and the
  ARN with no Region), and in-Region models. It has no AWS Marketplace action.
- Several models now run from `global`: Ergo, GPT, Grok, GLM 5.x, and Kimi. See the README table
  "Where each model runs".
- **Breaking:** The stack is `AfxmLlmGateway-<envName>` (default `poc`) instead of
  `SwitchyardGateway`, tagged `Project=afxm-llm-gateway` and `Environment=<envName>`.
- **Breaking:** Each routing profile is only `profiles/<name>/switchyard.toml`.
- **Breaking:** Bedrock models are inference profiles of Claude and Amazon Nova. Validation
  rejects bare model IDs, `us.` profiles, and other families. The groups `claude-opus-5-5` and
  `nemotron-super-3-120b` are gone.
- **Breaking:** The Region comes from the configuration (`-c region`, default `eu-west-1`) and
  must be an EU Region.
- **Breaking:** The service runs two tasks in two Availability Zones by default. `desiredCount`
  below 2 was refused at first; it may be 1 since the private deployment (see "Added"). The stack
  names its zones, so synth needs no lookup.
- The master key is for administration. Clients use per-user or per-application keys with model
  lists and budgets, stored in the database.
- Password and master-key sign-in to the Admin UI is off whenever an SSO client is configured
  (`general_settings.disable_env_credential_login: true`). The container turns it back on when
  there is no SSO client.
- The load balancer forwards the five API paths and `/v1/ocr` (and, since December 9, 2026,
  `/v1/embeddings` and `/v1/responses`) for every allowed source, every other path for `adminCidr`
  only, and answers the rest with `404`. `DISABLE_ADMIN_UI`,
  `NO_DOCS`, `NO_REDOC`, and `NO_OPENAPI` are `False`.
- Container settings are SSM parameters under `/afxm-llm-gateway/<envName>/` and Secrets Manager
  values, injected through the task definition's `secrets`. The value `unset` means "not set".
- Validation requires `json_logs: true`, `turn_off_message_logging: true`, a `request_timeout`
  of at most 600 seconds, the metrics callback, tier and pinned groups, prices, and fallbacks,
  and refuses `store_prompts_in_spend_logs: true` and `store_model_in_db: true`. Stage needs
  exactly two models in every routed group; one Random `weights` list must fit all of them.
- The task role may invoke the catalog's inference profiles and every EU profile of the two
  families. Its foundation-model statement is conditioned on `bedrock:InferenceProfileArn` with
  `ForAnyValue:StringLike`, in place of the sample's unconditioned grant.
- Every log group keeps three months and is encrypted with the stack key.
- The image is `afxm-llm-gateway:local` (`afxm-llm-gateway:ci` in CI), built with the brand
  assets as a named context (`docker build --build-context brand=assets/brand ...`). It keeps
  Node.js and the `openssl` command for LiteLLM's Prisma CLI. The minimum versions it set at
  first (`nodejs-26>=26.13.1`, `openssl-4.0>=4.0.4`) went with the `apk add --upgrade` line on the
  LiteLLM 1.113.0 base.
- `bench/run.py` reads its prices from the catalog. `scripts/preflight.sh` checks the catalog's
  EU inference profiles, and `scripts/smoke-test.py` checks every group, both inference paths,
  and whether the admin paths are closed or open from where it runs (`SMOKE_ADMIN_PATHS`).
- The synth warning for plain HTTP is `afxm-llm-gateway:plain-http-listener`.
- "Bumping pinned images and packages" moved from the README to `CONTRIBUTING.md`.
  `docs/VALIDATION.md` marks the older entries as upstream-sample history. (The file was merged
  into `AUDIT.md` on December 9, 2026; the upstream-sample history is in git history.)

### Removed

- `profiles/stage/litellm.yaml` and `profiles/random/litellm.yaml`, and the rule that only
  `switchyard` may hold more than one model.
- The `retainLegacyLogs` setting and the legacy `switchyard` log group.
- The hand-edited `PRICES` table in `bench/run.py`; a fallback copy remains for a missing catalog.
- The README's "Before production" list (`AUDIT.md` tracks what is open) and
  `docs/PLUGIN-MIGRATION.md` (the table at the top of this file replaces it).

### Security

- One customer managed KMS key with rotation encrypts the secrets, the database, the log groups,
  and the alarm topic.
- The database is in isolated subnets, accepts TLS connections from the tasks only, is encrypted,
  and has deletion protection, backups, and a final snapshot.
- Prompts and responses stay out of logs, callbacks, and the spend table
  (`turn_off_message_logging`, `store_prompts_in_spend_logs: false`), enforced by validation.
- AWS WAF blocks a request whose `Content-Length` is 20 MB or more with `413`. A chunked upload
  is not limited.
- AWS traffic from the tasks uses VPC endpoints. One NAT gateway remains for Auth0 and Vertex AI.
- The Auth0 client secret is created outside the stack and imported by name, so it never passes
  through CloudFormation. No secret value is in the template or the image.
- The Admin UI, the API docs, and the management API are reachable from `adminCidr` only.
  Auth0 sign-in is refused on a plain-HTTP listener. LiteLLM limits free SSO to five users.
- CI fails on a High or Critical image vulnerability that has a fix (Trivy). As of 2026-12-07
  there is none. Accepted Medium findings: `glibc` 2.44-r6 from the base image, and
  `opentelemetry-api` 1.28.0 (CVE-2026-114603, CVE-2026-126360).
- Not verified yet: an interactive Auth0 login through to the Admin UI, any call to Vertex AI,
  and every control on deployed infrastructure. See the validation record in `AUDIT.md`.

### Earlier unreleased changes (upstream sample design)

These entries predate the rework. The rework superseded the single-model baseline groups and
their names, the three-path allowlist, the switched-off Admin UI and docs, the removal of
Node.js and `openssl` from the image, and `retainLegacyLogs`.

#### Changed

- **Breaking:** The gateway runs one LiteLLM container with NVIDIA's Switchyard LiteLLM routing
  plugin in place of the standalone `switchyard-server` in front of LiteLLM. Clients send
  `"model": "switchyard"` or a group name instead of a route ID such as `task`, `execution`, or
  `auto`. The selected model is in the `x-litellm-model-name` response header;
  `x-model-router-selected-model` is gone. The load balancer targets LiteLLM on port 4000
  instead of the server on port 8080.
- Configuration lives in `profiles/`, selected with `-c routingProfile=<name>` or
  `ROUTING_PROFILE` and reported in the `RoutingProfile` output. The stack validates the
  selected profile and derives the Bedrock permissions from its models; `validate:profile` runs
  the same checks.
- Every model goes through the Bedrock Converse API (`bedrock/converse/<id>`), and LiteLLM uses
  the cost map bundled in the pinned image (`LITELLM_LOCAL_MODEL_COST_MAP=True`).
- The repository uses Yarn 4 in place of npm, with `yarn.lock`, `.yarnrc.yml`, and
  `resolutions`. Node.js 22 is the minimum, and CI runs on Node.js 24. Packages include
  `aws-cdk-lib` 2.278.0, `aws-cdk` 2.1149.0, ESLint 10, and TypeScript 6.0.3.
- The gateway image moves to LiteLLM 1.102.4, Switchyard v0.4.0 (`5386e20`), maturin 1.16.0,
  uv 0.13.13, and the `rust:1.99.1-slim-bookworm` builder, with every base image pinned by
  digest. uv comes from PyPI with hashes and is mounted only for the wheel install. The Datadog
  tracer is removed.
- `bench/run.py` compares cost per task across model groups (`--routes`, `--repeats`, a summary
  with `RUNS`, `SOLVED`, `ERRORS`, `COST/TASK`, and `COST/SOLVED`), pricing turns by Bedrock
  model ID from the selected-model header. `bench/multiturn.py` works with the plugin gateway
  and prints a summary per model group. Results are saved under `bench/results/`.
- `scripts/smoke-test.sh` uses an exported `LITELLM_MASTER_KEY` only when `GATEWAY_URL` is also
  set; otherwise it reads both from the stack outputs.
- `start.sh` reports a missing or unreadable configuration file by path.
- CI synthesizes both profiles, runs the in-image routing tests, and builds the image from a
  copy of the Dockerfile that pulls the Docker Official Images from Docker Hub by the same
  digests. Dependabot watches `docker/gateway` and its Python requirements files.

#### Added

- The `switchyard_gateway` wrapper in the image, which applies Switchyard to groups with two or
  more unique candidates and passes single-model groups through.
- In-image routing tests under `docker/gateway/tests`, and offline proxy tests with a mock
  provider (`test:proxy`), with `E2E_PROVIDER_HOST` and `E2E_READY_TIMEOUT` (default 180
  seconds).
- `ClusterName` and `ServiceName` stack outputs, used by the key rotation steps.
- `THIRD-PARTY-LICENSES`, which lists the third-party software the build pulls in, including
  the LiteLLM image's `enterprise/` directory and its separate license.
- A "Known limitations" section in `SECURITY.md`.

#### Fixed

- Bench comparisons keep running past bad responses: malformed tool calls end only their run,
  unexpected exceptions become failed records, runs that fail before the first turn count as
  $0, missing headers or usage get their own unpriced reason, and an unpriced turn stops a
  multi-turn conversation under either budget.
- The offline proxy tests no longer assume rootless Docker reaches the host's loopback; they
  ask for `E2E_PROVIDER_HOST` instead.

#### Removed

- **Breaking:** The standalone `switchyard-server` container, its route catalog (`auto`,
  `task`, `execution`, `composite`, `random-oss`, and the per-model passthroughs), and its
  session-statistics endpoints. Task and Composite routing need judge calls that the plugin
  integration does not make.
- `config/litellm.yaml`, `config/switchyard.toml`, `docker/switchyard-server/`,
  `scripts/patch-bundled-deps.js` with its postinstall hook, and the
  `/SwitchyardGateway/switchyard` log group.

#### Security

- **Breaking:** The gateway serves HTTPS by default. Synth fails unless you pass `domainName`
  with `hostedZone` or with `certificateArn` (an existing ACM certificate in the stack's Region;
  the stack creates no DNS record and outputs `LoadBalancerDnsName`), or opt in to plain HTTP
  with `-c allowPlainHttp=true`. Ambiguous combinations fail. With the opt-in, CDK prints a
  synth warning and the `GatewayUrl` output description says the URL is for short tests only.
- The load balancer drops header fields whose names are not letters, digits, and hyphens.
- AWS WAF no longer keeps sampled requests, which stored every request header, including the
  master key, for three hours.
- A test runs cdk-nag on the app with the `cdk.json` context.
- CI pins actions by commit SHA, doesn't persist the checkout token, and scans the history with
  the gitleaks CLI (checksum-verified, `--redact`). shellcheck also covers
  `docker/gateway/start.sh`.
- The image build moves the Rust crates in Switchyard's `Cargo.lock` that have published
  advisories to their first fixed releases before the `--locked` build: rustls 0.23.46,
  rustls-webpki 0.103.16, quinn-proto 0.11.18, h2 0.4.16, webpki-root-certs 1.0.10, aws-lc-rs
  1.19.0, and aws-lc-sys 0.47.0. PyO3 stays on 0.28.3 until Switchyard moves to 0.29; the
  extension doesn't call the APIs that GHSA-36hh-v3qg-5jq4 and GHSA-chgr-c6px-7xpp affect.
- The image patches the base image's vulnerable Python packages (pyasn1 0.6.5, pypdf 6.21.4)
  and raises the minimum versions of `python-3.13` (3.13.18, CVE-2026-115557) and `libexpat1`
  (2.10.0, CVE-2026-113351 and CVE-2026-115506).
- The gateway plugin rejects a request whose body carries its own credential (`api_key`,
  `aws_access_key_id`, `aws_secret_access_key`, `aws_session_token`, or an `Authorization`
  entry in `extra_headers`, `headers`, or `provider_specific_header`) with HTTP 400 before
  routing. The check walks the whole body, per-request fallback targets included; `messages`,
  `tools`, `functions`, `tool_choice`, and `response_format` are content and are not inspected.
  LiteLLM otherwise keeps a body `api_key` as an extra deployment of the model group and reuses
  it for other callers' later requests.
- Validation fails if the catalog sets `allow_client_side_credentials` or a deployment's
  `configurable_clientside_auth_params`, the two settings that turn off LiteLLM's request-body
  guard.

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

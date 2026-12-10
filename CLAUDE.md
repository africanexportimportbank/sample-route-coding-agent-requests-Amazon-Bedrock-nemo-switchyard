# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

`afxm-llm-gateway`: Afreximbank's LLM gateway, a fork of the AWS sample `sample-route-coding-agent-requests-Amazon-Bedrock-nemo-switchyard`. An OpenAI- and Anthropic-compatible LiteLLM proxy on ECS Fargate (AWS CDK, TypeScript) with the NVIDIA Switchyard routing plugin (Python, in the container image). It calls the EU cross-Region inference profiles (`eu.anthropic.claude-*`, `eu.amazon.nova-*`) of Amazon Bedrock, from `eu-west-1` by default, and optionally Google Vertex AI (Gemini, and Mistral OCR on `POST /v1/ocr`). Allowed providers are Bedrock and Vertex AI only. Region policy: EU first; `global` (a `global.*` profile, or the Vertex AI location `global`) only for a model the EU does not offer, with a row in the README table "Where each model runs". Clients send a model group name: a tier (`simple`, `standard`, `complex`), the routed group `switchyard`, or a pinned model (`claude-sonnet`). The `x-litellm-model-name` response header names the model that answered.

`README.md`, `RUNBOOK.md`, `docs/MODELS.md`, and `AUDIT.md` are owned by the repository owner and are the current design summary. Read them; do not edit them unless asked.

## Standing rule: no deployments, no AWS writes

**Never run `cdk deploy`, `cdk destroy`, `cdk bootstrap`, or any AWS or Google Cloud create, update, or delete call from this repository** (`aws ... create-*`, `put-*`, `update-*`, `delete-*`, `modify-*`, and the like). The deploy and operations commands live in `README.md` and `RUNBOOK.md` for the owner to run. One deployment exists: the private POC of December 7, 2026 (`DEPLOY.md`, environment `poc`), which the owner asked for and confirmed. That confirmation covered that deployment only; any other deploy or AWS write still needs the owner's go-ahead. It runs in another team's VPC and was deployed from commit `6fdad28`, before the services were renamed; it still serves, and `make` refuses to write to it (`ENV_FROZEN` in `envs/poc.sh`). The environment `poc2` (`envs/poc2.sh`, `DEPLOY_PLAN.md`) is the planned move to a VPC of its own: **planned, not deployed**; every step of that plan waits for the owner's yes.

Also do not run these unprompted; they touch AWS or cost money:

- `scripts/preflight.sh`: read-only AWS calls (identity, bootstrap stack, inference profiles, model access).
- `scripts/smoke-test.sh` (`scripts/smoke-test.py`), `bench/run.py`, `bench/multiturn.py`: real Bedrock inference through a gateway.
- `docker compose --env-file .env.local up`: local gateway with PostgreSQL that still calls Bedrock.
- `RUN_LIVE_TESTS=1 python3 -m unittest discover -s test/live -v`: opt-in live tests with real Nova and Claude calls (`test_access_live.py` also creates and deletes keys, a team, and a user through the management API).
- `scripts/auth0-setup.sh`: changes the Auth0 tenant (one application, one role) and writes the client secret to `.env.local`. It makes no AWS call unless `--secret-name` is given (then it writes that one secret to Secrets Manager).

Do not read `.env.local` or `.env.example`.

## Commands

Run from the repository root. None of these need AWS credentials or make model calls.

```bash
yarn install --immutable           # Yarn 4, pinned by .yarnrc.yml (yarnPath) and packageManager
yarn lint                          # eslint + prettier --check (yarn format to fix)
yarn build                         # tsc --noEmit (type-check only)
yarn test                          # Jest: test/unit (validators) + test/stack (synthesis, cdk-nag)
yarn test:python                   # unittest over test/python
uvx ruff@0.15.0 check && pyright   # Python lint and types (the sanity check installs both when missing)
yarn validate:profile stage        # also: random. Prints the validated catalog manifest as JSON
scripts/sanity-check.sh --quick    # all of the above plus synth, cfn-lint, audit, shellcheck; no --quick adds the image
scripts/bump-deps.sh --check       # report what a dependency and image bump would move (no --check: bump, then sanity check)
                                   # .ncurc.yml: the packages held on their major version, and a one-day release cooldown
```

`make help` lists short names for all of these (`make check`, `make test`, `make image`, `make bump-dry`, `make bump`). The environment targets (`make status`, `diff`, `synth`, `health`, `logs`, `push`, `deploy-registry`, `deploy`, `release`) take `ENV=<name>` (default `poc`) and read `envs/<name>.sh`, which sets the account, Region, profile, URLs, and the `CDK_CONTEXT` array; `envs/example.sh` is the template. `envs/poc.sh` holds no account or network identifier: it reads them from `envs/poc.private` (ignored by git; `envs/poc.private.example` is the template) and refuses a missing, malformed, or placeholder value. The repository is public, so keep account IDs, VPC and subnet IDs, CIDR ranges, and hosted zone IDs out of committed files, the docs included (they use `<VPC ID>` and the like). `envs/poc2.sh` does the same with `envs/poc2.private`, which also holds the state of the move (`POC2_TGW_ROUTES`, `POC2_PUBLIC_DNS`) and the optional snapshot IDs. The four that write to AWS (`push`, `deploy-registry`, `deploy`, `release`) refuse to run without `CONFIRM=deploy`, a clean tree, and credentials of the environment's account, and the standing rule above still applies to them. An environment file may also set `ENV_FROZEN` (a reason: those four refuse the environment), `ENV_SHARED_REGISTRY` (the repositories belong to that environment, so no registry stack is deployed or compared), and `ENV_SERVICE` and `ENV_LOG_GROUP` (the gateway's service and log group, for an environment deployed before they were named `llm-gateway`).

Project skills in `.claude/skills/` cover the recurring work: `sanity-check`, `bump-deps`, `catalog-change`, `local-stack`, `synth-check`, `gateway-image`.

Single tests:

```bash
yarn jest test/unit/routing-config.test.ts -t "test name"
python3 -m unittest discover -s test/python -p test_request_guard.py -v
```

Image-dependent checks (slow first build: compiles Switchyard's Rust bindings):

```bash
docker build --build-context brand=assets/brand -t afxm-llm-gateway:local docker/gateway
docker run --rm --network none --entrypoint python \
  -e REPO_ROOT=/repo -e AWS_REGION=eu-west-1 -e PYTHONDONTWRITEBYTECODE=1 \
  -v "$PWD:/repo:ro" afxm-llm-gateway:local \
  -m unittest discover -s /repo/docker/gateway/tests -v   # in-image routing tests
yarn test:proxy    # test/plugin_e2e.py: image against a local mock provider
python3 test/load_local.py   # short load test, same mock provider: p50/p95 latency and memory as JSON
```

`test:proxy` reads `GATEWAY_IMAGE`, `E2E_READY_TIMEOUT`, `E2E_PROVIDER_HOST`, `E2E_TMPDIR`, `E2E_CONTAINER_CLI` (see CONTRIBUTING.md). On Colima/Docker Desktop, `E2E_TMPDIR` must be a path shared with the Docker VM. It starts the image with `GATEWAY_SKIP_CATALOG_CHECK=1`, because the mock models are not Bedrock models; the stack never sets that variable.

Offline synth (what CI does) needs `allowedCidr` and a listener choice, or it fails by design. The Region comes from the configuration, and the stack names its two Availability Zones, so no lookup runs:

```bash
CDK_DEFAULT_ACCOUNT=123456789012 yarn cdk synth --quiet \
  -c allowedCidr=203.0.113.0/24 -c allowPlainHttp=true -c routingProfile=stage
CDK_DEFAULT_ACCOUNT=123456789012 yarn cdk synth --quiet \
  -c allowedCidr=203.0.113.0/24 -c adminCidr=203.0.113.16/28 -c domainName=llm-gateway.example.com \
  -c certificateArn=arn:aws:acm:eu-west-1:123456789012:certificate/11111111-2222-3333-4444-555555555555
```

`-c hostedZone=...` needs a Route 53 lookup and therefore credentials; use `certificateArn` offline. The sanity check and CI synthesize five shapes: each profile with HTTP and HTTPS, the private shape in an existing VPC (`cdk.out-private`), Lens (`cdk.out-lens`), and a VPC of its own behind a transit gateway with the database from a snapshot (`cdk.out-own-vpc`).

`yarn test:coverage` runs Jest with coverage thresholds (jest.config.js). CI (`.github/workflows/ci.yml`) also runs markdownlint (`.markdownlint-cli2.jsonc`), an offline link check, actionlint, a Trivy repository scan, cfn-lint on the synthesized templates, `shellcheck scripts/*.sh envs/*.sh docker/gateway/start.sh`, `py_compile` over `bench scripts test docker/gateway`, ruff (`ruff.toml`) and pyright (`pyrightconfig.json`) over the Python code, `yarn npm audit --all --recursive --severity high`, a Trivy scan of the image (fails on High or Critical with a fix), pip-audit over the image's Python packages, and gitleaks.

## Architecture

### One catalog, and a routing profile per directory

`profiles/litellm.yaml` is the one model catalog and holds the gateway settings: models, tiers, EU prices, fallbacks, callbacks. `profiles/<name>/switchyard.toml` holds only the selection policy (`algorithm = "stage"` or `"random"`), chosen with `-c routingProfile=<name>` (default `stage`; `random`; and the example `capable-first`, which is Stage with `picker = "capable_first"` and the two notes). There is no per-profile `litellm.yaml`.

- `lib/routing-config.ts` loads and cross-validates the catalog and the selected TOML. `GatewayStack` calls it at synth, so a bad catalog fails `cdk synth`, `yarn test`, and `yarn validate:profile` the same way.
- `docker/gateway/switchyard_gateway/catalog.py` applies the same catalog rules again when the container starts, and writes the resolved file LiteLLM loads. A failure logs `catalog_invalid` and stops the task. **Keep the two validators in step.**
- `lib/bedrock-policy.ts` turns the model strings into the task role's Bedrock resources: the catalog's inference profiles, and their foundation models in `eu-*` only through those profiles (`bedrock:InferenceProfileArn` condition).
- `lib/gateway-service.ts` puts the raw text of both files into task-definition environment variables (`LITELLM_CONFIG_TEXT`, `SWITCHYARD_CONFIG_TEXT`); `docker/gateway/start.sh` writes them to `/tmp`, runs `catalog.py`, and execs LiteLLM. Config-only changes roll out as a new task definition without an image rebuild. The YAML lands in the CloudFormation template in plain text, so the catalog must never hold credentials.
- `compose.yaml` bind-mounts `profiles/` instead, using the same image, with PostgreSQL beside it.
- `GATEWAY_MODEL_<CATALOG_ID>` (for example `GATEWAY_MODEL_CLAUDE_SONNET`) replaces a catalog entry's Bedrock ID. Synth reads it from the shell, derives IAM from it, and passes it to the task; the container applies it to the unchanged catalog text.
- `bench/run.py` reads its `PRICES` from the catalog (`FALLBACK_PRICES` only when the file is missing; a test fails when the two differ).

Validation rules that are easy to trip over when editing the catalog or a profile:

- Every Bedrock model is `bedrock/converse/<id>` with `aws_region_name: os.environ/AWS_REGION`, where the ID starts with a prefix of `BEDROCK_PREFIXES` (one table of prefix → family, the same in both validators): an EU profile (`eu.anthropic.claude-`), an in-Region model (`qwen.qwen3-`), or a `global.` profile for a model with no EU profile. `us.` profiles, unknown vendors, and embedding models outside `EMBEDDING_MODELS` are rejected. A `global.` entry is refused when its `eu.` twin is in the catalog. The Region must match `eu-*`.
- A priced entry (tier, prices, pinned group) is a Claude or Nova model. Every other Bedrock entry is "open": group `bedrock/<ID>` on `bedrock/converse/<the same ID>`, with `catalog_id` and `catalog_family` only (no tier, price, override, or fallback). Each verified model has one, and `GET /v1/models` lists it.
- The wildcard entries are exactly `BEDROCK_WILDCARDS`, derived from the prefix table in both validators (19: one per prefix, none for a `global.` prefix with an `eu.` twin), for example `bedrock/eu.anthropic.claude-*` and `bedrock/global.openai.gpt-*`. They answer a model the catalog does not name and are not listed by `GET /v1/models`. The IAM grant follows as prefix patterns, matched with `StringLike`; a pattern replaces the exact ARNs it covers, and synth fails when the grant passes 9,000 characters. The task role has no AWS Marketplace action.
- The embedding entries (`POST /v1/embeddings`) have their own exact shape and skip the chat rules: one of `EMBEDDING_MODELS` (the same list in both validators), group `bedrock/<ID>` on model `bedrock/<the same ID>` (not the Converse form), `catalog_family: embedding`, `mode: embedding`, `aws_region_name: os.environ/AWS_REGION`, no tier, price, or override, and never in a fallback. No wildcard covers them: the IAM grant names each by exact ID.
- The optional Vertex AI entries have their own exact shape and skip the Bedrock rules: Gemini (the pinned models, each under both names `gemini-<model>` and `gemini/gemini-<model>` on `vertex_ai/gemini-<model>`, with an optional `vertex_location` of `eu`, `europe-*`, or `global` that both names share; then the two wildcard groups `gemini-*` and `gemini/gemini-*`, both on `vertex_ai/gemini-*`, last and without `vertex_location`) and OCR (`afxm-ocr` on `vertex_ai/mistral-ocr-2505`, `mode: ocr`, `ocr_cost_per_page` in both `litellm_params` and `model_info`, a `timeout`). Both read `os.environ/GOOGLE_CREDENTIALS_JSON`, must not set project, key, or base URL, nor a location other than a pinned Gemini model's `vertex_location` (the container fills them in, a location only where none is set, or drops the entry when the key is `{}` or, for OCR, `OCR_ENABLED` is false; it defaults to true), and never appear in a fallback.
- Every deployment needs `model_info.catalog_id`, `catalog_family`, `catalog_tier` (`simple`/`standard`/`complex`), and positive `input_cost_per_token`/`output_cost_per_token` in `litellm_params`. One `catalog_id` always carries the same model, family, tier, and prices: use the YAML anchors.
- Do not use `model_info.tier`: LiteLLM reserves it and silently drops the deployment. That is why the keys are `catalog_*`, and why `catalog.py` checks `model_info` against LiteLLM's own schema.
- The groups `simple`, `standard`, `complex`, and `switchyard` must exist. A tier group holds only models of that tier. Every catalog entry needs a **pinned group** named after its `catalog_id` with that one model. A group lists an entry once.
- `router_settings.fallbacks` must cover those four groups, name only existing groups, and never point a group at itself. `context_window_fallbacks` and `content_policy_fallbacks` are required too and follow the same rules, without the coverage requirement (`OPTIONAL_FALLBACK_LISTS`).
- `litellm_settings.default_key_generate_params` and `upperbound_key_generate_params` must each set `max_budget`, `budget_duration`, `rpm_limit`, `tpm_limit`, and `max_parallel_requests` (`KEY_LIMITS`), the default never above the upper bound, and `general_settings.global_max_parallel_requests` must be a positive integer: no key is created unlimited.
- The response cache, guardrails, health-check settings, and the `s3_v2` callback are not in the catalog: `features.py` adds them from the environment, and refuses a catalog that defines `guardrails` when `GUARDRAIL_ID` is set.
- Every group with two or more unique models is routed by Switchyard, not only `switchyard`. Stage needs **exactly two** in each such group, **capable first, efficient second** (role is by declaration order). Random uses one `weights` list for all routed groups, so its length must match each of them.
- `router_settings.plugins` must be exactly `[switchyard_gateway.configured.ROUTING_PLUGIN]`, also registered in `litellm_settings.callbacks` together with `switchyard_gateway.metrics.METRICS`; the upstream `switchyard_litellm...ROUTING_PLUGIN` must not be registered.
- `drop_params: true`, `json_logs: true`, `turn_off_message_logging: true`, `request_timeout` between 1 and 600, `master_key: os.environ/LITELLM_MASTER_KEY`; `store_prompts_in_spend_logs` and `store_model_in_db` must not be true; no `allow_client_side_credentials` / `configurable_clientside_auth_params`.
- Unknown keys in `switchyard.toml` are rejected (allowlists live in `validateSwitchyard`).

When swapping or adding a model, follow `docs/MODELS.md`. The Stage smoke test (`scripts/smoke-test.py`, `scripts/fixtures/stage-escalation.json`) assumes the shipped routing settings.

### Gateway wrapper (`docker/gateway/switchyard_gateway/`)

Code this repository owns on top of the experimental upstream plugin:

- `configured.py`: the `ROUTING_PLUGIN` object LiteLLM imports by dotted path; loads the TOML named by `SWITCHYARD_LITELLM_CONFIG` at proxy start.
- `plugin.py`: `MultiCandidateRouting` hands groups with ≥2 unique candidates to Switchyard and passes single-model groups through (upstream Stage rejects them). Its `async_pre_call_hook` must be defined on this class itself, not a base class, or the proxy won't call it. `async_filter_deployments` drops a narrowed candidate list left by an earlier group, so a fallback from a routed group to a single-model group works.
- `ocr_guard.py` (pure) and `ocr.py`: the rules for `POST /v1/ocr`, applied from the plugin's pre-call hook for call type `aocr`: flag (404 when off), configured (503 when the router has no `afxm-ocr` group, that is, no Google key), access (403) (the key or team must list `afxm-ocr` by name), allowed parameters, file type by content, size, pages, and document URL (public `https` only; the gateway downloads it with LiteLLM's `async_safe_get` and passes it inline). `PROXY_FIELDS` in `ocr.py` lists what LiteLLM adds to the body before the hook; revisit it on a LiteLLM upgrade.
- `ui_settings.py`: writes the Admin UI switches in `GATEWAY_UI_SETTINGS` (the Chat page) to the database at start, because LiteLLM refuses to change them through its API while `store_model_in_db` is false.
- `model_listing.py`: replaces LiteLLM's wildcard expansion for `GET /v1/models` at proxy start (installed by `configured.py`; the start fails if the LiteLLM function is gone). A `bedrock/` wildcard and the two Gemini wildcard groups list nothing, so every listed name is a catalog entry and callable (the pinned Gemini models are listed as entries). Revisit it on a LiteLLM upgrade.
- `features.py` (pure): the optional features, added to the resolved configuration by `catalog.py` at container start from environment variables: `RESPONSE_CACHE_TTL_SECONDS` (chat answers in Valkey, needs `REDIS_HOST`), `GUARDRAIL_ID` + `GUARDRAIL_VERSION` (one Bedrock guardrail, pre and post call, `default_on`), `HEALTH_CHECK_INTERVAL_SECONDS` (priced pinned groups only), `REQUEST_LOG_BUCKET` (`s3_v2` callback; refused without `turn_off_message_logging`). Unset, empty, `unset`, and 0 mean off; a wrong value stops the container. Its limits must match `lib/config.ts`.
- `lens.py`: agent traces (`POST /v1/traces`, `/v1/logs`) carry prompts and replies; it wraps LiteLLM's `_forward_to_lens` and answers `403` unless `LENS_STORE_CONTENT` is true (installed by `configured.py`). Revisit it on a LiteLLM upgrade.
- `ui_patch.py` (pure): adds the script tag for `docker/gateway/ui/chat-model-logos.js` to LiteLLM's exported UI pages while the image builds, in both the packaged directory and `/var/lib/litellm/ui` (the one LiteLLM serves). The script puts provider logos in the Chat page's model list, which has none upstream.
- `token_counting.py`: keeps LiteLLM's local estimate for `POST /v1/messages/count_tokens` (installed by `configured.py`): Bedrock has no CountTokens for the catalog models and the task role has no permission for it. Revisit it on a LiteLLM upgrade.
- `request_guard.py`: walks the whole request body and rejects caller-supplied credentials (`api_key`, AWS keys, `Authorization` in header containers) with HTTP 400. `RUNBOOK.md` and `docs/TROUBLESHOOTING.md` quote its `REJECTION` message.
- `catalog.py`: overrides and catalog validation at container start (see above); also `settings_problems` (the same gateway-setting rules as `validateSettings` in `lib/routing-config.ts`), `apply_login_policy` (password sign-in to the UI is off when an SSO client is set), `apply_gemini`, `apply_ocr`, and `apply_trusted_proxies` (`TRUSTED_PROXY_CIDRS`, the VPC CIDR from the stack, turns on `use_x_forwarded_for`).
- `metrics.py`: the `METRICS` callback. One JSON line per model call (`llm_request`, with `Region` `eu` or `global`), per OCR call (`ocr_request`: pages, bytes, cost, region), and per fallback (`llm_fallback`) in CloudWatch embedded metric format, namespace `AfxmLlmGateway`, with the request ID and never prompt or response text. Metric and dimension names must stay in step with `lib/observability.ts`.

`request_guard.py`, `ocr_guard.py`, `features.py`, the rule of `model_listing.py`, and the pure functions of `catalog.py` and `metrics.py`, have no third-party imports so `test/python` can load them on the host. The rest depends on `litellm` and `switchyard_litellm`, which exist only inside the image; hence the in-image tests in `docker/gateway/tests/`.

### CDK stack (`bin/app.ts` → `lib/`)

One stack, `AfxmLlmGateway-<envName>` (default `poc`; `STACK_NAME` overrides the name), tagged `Project=afxm-llm-gateway`, `Environment=<envName>`, and `Env=<envName>`. `lib/config.ts` reads CDK context and **fails closed** before any template is produced:

- `allowedCidr` is required and never world-open; `adminCidr` defaults to it.
- A listener must be chosen: `domainName` + `hostedZone`, `domainName` + `certificateArn`, or `allowPlainHttp=true` (mutually exclusive with HTTPS settings; never set it in `cdk.json`).
- `region` must be an EU Region (default `eu-west-1`); it comes from the configuration, not the caller's profile.
- `uiAuth` is `sso` with HTTPS and `password` with plain HTTP; `sso` with plain HTTP is refused, and `sso` needs `auth0Issuer` and `auth0TenantDomain` (set in `cdk.json`).
- `maxCount` is at least `desiredCount`.
- Optional features (all off by default): `responseCacheTtlSeconds` (0, or 1 to 3600; needs `enableRedis`), `healthCheckIntervalSeconds` (0, or 300 to 86400), `enableGuardrail`, `enableRequestLog`. The first two become SSM settings; the last two create `GatewayGuardrail` (`lib/guardrail.ts`) and `GatewayRequestLog` (`lib/request-log.ts`) and set plain environment variables. Neither was ever deployed.
- OCR and UI keys: `ocrEnabled` (default true), `ocrVertexLocation`, `ocrMaxFileMb`, `ocrMaxPages`, `vertexLocation`, `enableChatUi`, `ssoAutoRedirect`.
- Created VPC (the default; `envs/poc2.sh`): `vpcCidr` (`/16` to `/21`, default `10.0.0.0/16`), `transitGatewayId` + `transitGatewayCidrs` (an attachment of the private subnets; the ranges must be RFC 1918 and outside the VPC CIDR, so a public range such as `172.0.0.0/8` is refused), `transitGatewayRoutes` (default false: the routes are added by a second deployment, once the attachment is accepted; synth warns until then), `privateDns` (a private hosted zone per served name; needs `domainName`). These four are refused with `vpcId`; `createdVpc` in `GatewayConfig` is set exactly when `vpc` is not. `dbSnapshotId` (any shape) creates the database from a snapshot.
- Private shape (`DEPLOY.md`, `envs/poc.sh`): `vpcId` (+ `vpcCidr`, `privateSubnetIds`, `privateSubnetAzs`, optional `dbSubnetIds`, `dbSubnetAzs`) imports an existing VPC with no lookup and creates no network resource; it requires `internal=true` (internal ALB). `vpcEndpoints` defaults to false there. Own egress in that VPC (optional; all three keys or none, only with `vpcId`): `egressSubnetCidrs` (new private task subnets, one CIDR per entry of `privateSubnetAzs`), `egressPublicSubnetCidr` (one new public subnet for the stack's own NAT gateway), `internetGatewayId` (the VPC's existing internet gateway, only the target of one new route); `vpc.egress` in `GatewayConfig`. `allowedCidr`/`adminCidr` take comma-separated lists (`allowedCidrs`, `adminCidrs` in `GatewayConfig`). `hostedZoneId`, `additionalDomainNames`, `uiDomainName` (`PROXY_BASE_URL`).
- Cost and image keys: `dbInstanceSize`, `dbAllocatedGb`, `dbMaxAllocatedGb`, `dbPerformanceInsights`, `taskCpu`, `taskMemoryMiB`, `logRetentionDays`, `enableWaf`, `imageTag` (image from ECR instead of a `DockerImageAsset`; never `latest`), `imageRepository`. `desiredCount` is at least 1 (default 2).
- LiteLLM Lens (`enableLens`, off by default, on in the POC since December 10, 2026; `docs/deploy-plan-lens.md`): `lensAmiId` (required, a pinned ECS-optimized Amazon Linux 2023 arm64 image), `lensStoreContent`, `lensRetentionDays` (1 to 365, default 14), `lensInstanceType`, `lensDataVolumeGb`, `lensDataSnapshotId`. Needs `arm64`; a `lens*` key without `enableLens` is an error.
- Other keys: `envName`, `routingProfile`, `enableRedis`, `redisNodeType`, `litellmLicenseSecretName`, `auth0AdminRole`, `auth0SecretName`, `allowedEmailDomains`, `uiLogoUrl`, `uiFaviconUrl`, `dbMultiAz`, `alarmEmail`, `dailyCostAlarmUsd`, `latencyAlarmSeconds`, `cpuArchitecture` (`arm64` default).

The app has two stacks, so `cdk deploy` needs a stack name: `AfxmLlmGatewayRegistry-<envName>` (`lib/registry-stack.ts`: the ECR repository `afxm-llm-gateway/gateway`, pushed to by `scripts/build-push.sh`) and the gateway stack.

Resource names follow `lib/naming.ts`: `afxm-llm-gateway-<envName>[-<role>]` for flat names, `afxm-llm-gateway/<envName>/<name>` for secrets, parameters, and log groups. The ECS services are the exception (`SERVICE_NAMES`): exactly `llm-gateway`, `llm-lens`, `llm-clickhouse`, with no project or environment in the name (the cluster carries those). Their containers have the same names, their task families are `<service>-<envName>`, their log groups `/afxm-llm-gateway/<envName>/<service>`, and the Cloud Map namespace is `<envName>.afxm-llm-gateway.internal`. A fixed service name stops CloudFormation from replacing a service in place; `RUNBOOK.md` has the steps. Give every new nameable resource a name from it. `envName` is at most 15 characters for that reason. Not named, because renaming would replace them: the database secret (a rename replaces the database), the DB subnet and parameter groups, and the access-log bucket.

`GatewayStack` composes:

- a KMS customer managed key (secrets, database, log groups, alarm topic);
- `GatewayNetwork` (`lib/network.ts`): two named zones, public/private/isolated subnets, flow log of rejected traffic, no public address assigned on launch, the S3 gateway endpoint (always), interface endpoints with `vpcEndpoints` (Bedrock Runtime, Secrets Manager, SSM, Logs, ECR api and dkr, STS), one NAT gateway for Auth0 and Vertex AI egress (and all AWS traffic without the endpoints), and with `transitGatewayId` a transit gateway attachment on the private subnets, plus one route per private route table and range when `transitGatewayRoutes` is true. With `vpcId` it imports the VPC and creates none of that. With own egress it adds, to the imported VPC, private task subnets, one public subnet, one Elastic IP address and NAT gateway, and a route table for each (L1 resources, named `afxm-llm-gateway-<envName>-egress...`), and changes nothing that exists. It exposes `taskSubnets` (tasks and interface endpoints), `loadBalancerSubnets` (an internal load balancer; the existing `privateSubnetIds` in an imported VPC), and `dbSubnets` (database and cache); the first two differ only with own egress;
- `GatewayCache` (`lib/cache.ts`, with `enableRedis`, default on): one ElastiCache Valkey node for LiteLLM's shared rate-limit, budget, and spend counters; LiteLLM finds it through `REDIS_HOST`, `REDIS_PORT`, `REDIS_SSL`, `REDIS_PASSWORD`;
- `GatewayDatabase` (`lib/database.ts`): RDS PostgreSQL in the isolated subnets for the Admin UI, keys, teams, and spend. With `dbSnapshotId` it is a `DatabaseInstanceFromSnapshot`: the restored instance keeps the snapshot's KMS key, database name, and master user, and gets a new generated password;
- the task role;
- `GatewayService` (`lib/gateway-service.ts`): ALB, Fargate service with autoscaling and the deployment circuit breaker, access-log bucket, master-key suffix secret (`start.sh` prepends `sk-`), and the settings;
- `GatewayWaf` (`lib/waf.ts`): reputation and known-bad-inputs rule groups, per-IP rate limit, and a `Content-Length` size limit (20 MB, `413`);
- `GatewayLens` (`lib/lens.ts`, with `enableLens`): one EC2 instance in the gateway's ECS cluster running two services of one task each: `llm-clickhouse` (port 8123, admitted from the Lens task's security group only, registered in Cloud Map as `llm-clickhouse.<envName>.afxm-llm-gateway.internal`) and `llm-lens` (port 4318, started after ClickHouse); each task has its own network interface, and a `t4g.large` has three, an encrypted data volume kept on termination with daily snapshots, four secrets under `afxm-llm-gateway/<envName>/lens/`, a load-balancer listener on 4318 that admits only the gateway tasks, and listener rules 13 (Lens's model calls from the VPC CIDR) and 14 (`/v1/traces`, `/v1/logs`; only with `lensStoreContent`). The gateway proxies the Lens UI under `/ui/lens/` and `/lens/*`; the browser never reaches Lens;
- `GatewayObservability` (`lib/observability.ts`): SNS alarm topic, eight alarms, and the dashboard `afxm-llm-gateway-<envName>` (metric widgets, and one log query: model calls by region served).

Things to know before changing the service:

- The ALB forwards `API_PATHS` in `lib/gateway-service.ts` (`/v1/chat/completions`, `/v1/messages`, `/v1/messages/count_tokens`, `/v1/models`, `/health/liveliness`) for every allowed source. Every other path is forwarded only for `adminCidr`; the default action is a fixed `404 Not found`. A listener rule holds at most five path values, so `/v1/ocr` has its own rule (`OCR_PATHS`), and `/v1/embeddings` and `/v1/responses` a third (`EXTRA_API_PATHS`, exact paths: `/v1/responses/<id>` stays admin-only because Bedrock stores no response). `scripts/smoke-test.py` keeps its own copy of the list.
- The Admin UI and API docs are **on** (`DISABLE_ADMIN_UI`, `NO_DOCS`, `NO_REDOC`, `NO_OPENAPI` all `False`); the `adminCidr` rule is what limits them. Sign-in is Auth0 through LiteLLM's generic OIDC SSO: role `LLM_GATEWAY_ADMIN` maps to `proxy_admin`, everyone else is `internal_user_viewer`. `uiAuth=password` creates a generated login secret instead.
- Per-environment settings are SSM parameters under `/afxm-llm-gateway/<envName>/`; keys, database fields, and the Auth0 client come from Secrets Manager. All are injected through the task definition's `secrets`. The value `unset` means "not set": `start.sh` drops the variable. The plain `environment` holds only non-secret values.
- The Auth0 client secret is created outside the stack (`scripts/auth0-setup.sh` prints the command) and imported by name, so it never passes through CloudFormation.
- cdk-nag runs in tests; accepted findings are acknowledged with reasons in `lib/nag-suppressions.ts`. Stack outputs have pinned logical IDs because scripts query them by `OutputKey`.

### Pinned image

`docker/lens/Dockerfile` (Lens `0.15.0`) and `docker/lens/clickhouse/Dockerfile` (ClickHouse `26.9.6.6`, with the Keeper and logging configuration of the Lens release) are pinned by digest and bumped by hand, together; `scripts/bump_pins.py` does not move them. Locally: `scripts/lens-env.sh` writes `.env.lens`, then `docker compose --env-file .env.local --env-file .env.lens --profile lens up --wait` (it calls Bedrock like the plain stack, so not unprompted).

`docker/gateway/Dockerfile` pins everything by digest or hash: LiteLLM `v1.113.1` base (with a build-time version assert), Switchyard source commit `5386e20` (v0.4.0), Rust crates, and hash-locked `requirements-*.txt` compiled from `.in` files with `uv pip compile` (commands in CONTRIBUTING.md, "Bumping pinned images and packages"). Node.js and the `openssl` command stay in the image: LiteLLM's Prisma CLI needs both for the database migrations. The image runs as the base image's non-root user (uid 65532). There is no `apk add --upgrade` line at present; add one with version floors when a scan finds a fixed Wolfi package. LiteLLM upgrades are manual and must move the digest, the assert, and the CVE patch list together (steps in CONTRIBUTING.md, including the database migration test); a stale `--no-deps` patch entry downgrades a newer package. The Switchyard plugin declares `litellm==1.102.0` and is installed with `--no-deps`. The wrapper must be revisited whenever the Switchyard pin moves.

### Bench and tests

- `bench/run.py` and `bench/multiturn.py` drive coding tasks and chats through a running gateway and price turns from the response header. `bench/tasks/*` are fixtures that **fail on purpose** until a model fixes them. Never point test discovery at `bench/`; use `test/python`.
- `test/unit` (pure validators), `test/stack` (synthesized template and cdk-nag assertions, with bad-catalog fixtures in `test/stack/fixtures`), `test/python` (host-side tests of the bench, smoke and preflight scripts, request guard, catalog, and metrics), `docker/gateway/tests` (in-image), `test/plugin_e2e.py` (image and mock provider), `test/live` (opt-in, real Bedrock, gated by `RUN_LIVE_TESTS=1`).

## Docs worth reading before non-trivial changes

`README.md` and `docs/MODELS.md` (current design), `RUNBOOK.md` (operations), `docs/DECISIONS.md` (why each constraint above exists), `docs/TROUBLESHOOTING.md`, `DEPLOY.md` (the private shape, the POC deployment, its plan, checks, and known issues), `DEPLOY_PLAN.md` (the move of the POC to a VPC of its own, environment `poc2`: root causes, resources, cost, cutover, rollback; not deployed), `docs/deploy-plan-lens.md` (the plan of the Lens deployment of December 10, 2026), `UNUSED_FEATURES.md` (LiteLLM and Switchyard features that are on, optional, or skipped, and the "Needs deploy" list), `SECURITY.md` (known limitations), `docs/lens.md` (Lens: parts, data, limits), `docs/status.md` (the state of the POC with the commands that show it), `QUALITY_REVIEW.md` (the code-quality review of December 9, 2026: findings, fixes, and what was left), `AUDIT.md` (findings and open decisions; the validation record: what has actually been exercised, and what has not; and what was verified feature by feature on December 8, 2026, and how). Keep the docs in sync when behavior they describe changes, and do not claim something was verified unless it was.

## Workflows

`.github/workflows/ci.yml` (pull requests and `main`; no AWS credentials), `codeql.yml`, and `deploy.yml`. `deploy.yml` is `workflow_dispatch` only, defaults to `cdk diff`, and uses a GitHub environment and OIDC; never trigger it, and never add another trigger to it. Actions are pinned by commit SHA and tool images by digest; `scripts/bump-deps.sh` moves them. Validate workflow edits with actionlint (`scripts/sanity-check.sh --quick` runs it).

# Design decisions

The gateway runs the Switchyard routing plugin inside one LiteLLM container image on Amazon ECS with AWS Fargate. LiteLLM handles authentication, keys, spend, and provider calls; Switchyard selects a candidate model. The [gateway Dockerfile](../docker/gateway/Dockerfile) pins LiteLLM and the Switchyard source revision, builds the Rust bindings, and includes the upstream license and notice.

The repository started as a fork of an AWS sample. Several decisions below replace the sample's: one catalog instead of a model list per profile, EU inference profiles first, a database, an enabled Admin UI, and at least two tasks. One deployment exists, the private POC of December 7, 2026 ([DEPLOY.md](../DEPLOY.md)); the [validation record](../AUDIT.md#validation-record) says what was exercised.

## One catalog, shared by both routing profiles

**Context.** The sample paired a `litellm.yaml` with each `switchyard.toml`, so the same model list existed twice and a gateway setting had to be changed in two files.

**Decision.** `profiles/litellm.yaml` is the one catalog: models, tiers, EU prices, fallbacks, and gateway settings. A routing profile is only `profiles/<name>/switchyard.toml`, the selection policy (`stage` or `random`), chosen with `-c routingProfile=<name>`.

The catalog defines four kinds of group:

- the tier groups `simple`, `standard`, and `complex`, each holding only models of that tier;
- the routed group `switchyard`, which coding agents call;
- one pinned group per catalog entry, named after it, with that one model.

Each deployment carries `model_info.catalog_id`, `catalog_family`, and `catalog_tier`, and its per-token prices. The names start with `catalog_` because LiteLLM reserves `model_info.tier` and drops, without an error, a deployment that sets it to anything but `free` or `paid`.

**Consequences.** The IAM policy, the dashboard price table, the bench prices, the preflight check, and the smoke test all follow the one file. A catalog change affects every profile (`stage`, `random`, and the example `capable-first`), so each is validated. Stage needs exactly two models, capable first, in every group that has more than one, because the wrapper routes every such group. [Model catalog](MODELS.md) has the rules and the steps to add a model.

## EU first, global only where the EU does not offer the model

**Context.** This gateway was first required to use EU inference only. The sample used global and in-Region model IDs. The rule was later widened: a model that is not offered in the EU may run from `global`, on Amazon Bedrock or on Vertex AI, and nowhere else.

**Decision.** Every Bedrock model is a cross-Region inference profile of Claude or Amazon Nova: an EU one (`eu.anthropic.claude-*`, `eu.amazon.nova-*`) by default, and a global one (`global.*`) only for a model without an EU profile. The validator rejects a bare model ID, a `us.` profile, and any other family. A Vertex AI entry takes an EU location or `global`. The location is set per model (`GATEWAY_MODEL_<CATALOG_ID>`, `VERTEXAI_LOCATION`, `OCR_VERTEX_LOCATION`), and every model shipped runs in the EU. The Region comes from the configuration, never from the caller's AWS profile; it defaults to `eu-west-1` and must be an EU Region. Beside the priced entries, one wildcard group per family (`bedrock/eu.anthropic.claude-*`, `bedrock/eu.amazon.nova-*`) makes every EU profile of Claude and Nova callable by its ID, unpriced. (Later widened to other vendors, in-Region models, and global-only models: see "Other Bedrock models are named one by one" below.) The task role may invoke the catalog's profiles by exact ARN and every EU profile of the two families by pattern, and their foundation models by exact ID in the profile's Regions (`eu-*`, or every Region for a global profile) only through those profiles (`bedrock:InferenceProfileArn` condition, `ForAnyValue:StringLike` because the wildcard ARNs are patterns).

**Consequences.** A request can't reach a US profile or a bare model ID through a catalog mistake: synth fails first, and so does the container. It can reach `global` when someone writes a `global.*` ID or the location `global`: the validators no longer stop that, so the README table "Where each model runs" is the record of each such choice and its reason, and the start-up log and every request line state `eu` or `global`. The Region in the foundation-model ARN is the pattern `eu-*`, because a profile routes to several EU Regions; cdk-nag's wildcard finding is acknowledged with that reason. An organization SCP must allow every destination Region of a profile, not only `eu-west-1`. Nova Premier has no EU profile and is not in the catalog.

## The catalog is validated at synth and again at container start

**Context.** A synth-time check doesn't cover a container started another way: Compose, a changed override, or an edited task definition. LiteLLM also keeps starting when it drops a deployment, and then every request to that group fails.

**Decision.** `lib/routing-config.ts` validates the catalog and the selected profile at synth, in `yarn test`, and in `yarn validate:profile`. `switchyard_gateway/catalog.py` applies the same catalog rules when the container starts, checks each `model_info` against LiteLLM's own schema, and writes the resolved file that LiteLLM loads. A failure writes one `catalog_invalid` log line with every problem and stops the container.

**Consequences.** A bad catalog never serves a request. With the ECS deployment circuit breaker, a task that stops this way rolls the deployment back. The rules exist in TypeScript and in Python and must be changed together. The offline proxy test sets `GATEWAY_SKIP_CATALOG_CHECK=1` because its mock models are not Bedrock models; the stack never sets it.

## A model can be overridden without editing the catalog

**Decision.** `GATEWAY_MODEL_<CATALOG_ID>` replaces one catalog entry's Bedrock ID in every group that uses it. At synth the stack reads it from the deploying shell, derives the IAM policy from it, and passes it to the task. The container applies it to the unchanged catalog text. The override passes the same checks as the catalog.

**Consequences.** Replacing a misbehaving model is a redeploy with one variable. An override set only in the container, and not at deploy time, fails with `AccessDenied`, because the IAM policy doesn't list it. Prices don't follow an override; update the catalog if the new model costs something else.

## Every model goes through the Converse API with the bundled cost map

**Context.** With a bare `bedrock/<id>` model string, LiteLLM picks Converse or InvokeModel per model from its cost map. Unless told otherwise, LiteLLM also downloads the cost map at startup, so the same image could route differently from one day to the next.

**Decision.** Every Bedrock model is `bedrock/converse/<id>`, and validation rejects anything else. The image, the task definition, and Compose set `LITELLM_LOCAL_MODEL_COST_MAP=True`, so LiteLLM uses the cost map bundled in the pinned image. Prices of the five catalog entries come from the catalog. The wildcard groups and Gemini have no catalog price and use the bundled cost map.

**Consequences.** Request shape, tool calls, and usage look the same for Claude and Nova, so a model swap doesn't change how the gateway talks to Bedrock. Startup makes no cost-map download. A model that Converse doesn't support can't be added without changing this rule.

## The wrapper routes groups with a choice and passes the others through

**Context.** LiteLLM runs routing plugins on every model group, and the upstream Stage plugin raises an error for any group without exactly two unique candidates. A one-model group can't sit beside a routed group with the upstream plugin alone.

**Decision.** The image adds a small wrapper, `switchyard_gateway`, registered as `switchyard_gateway.configured.ROUTING_PLUGIN`. It hands groups with two or more unique candidates to the configured Switchyard plugin and passes single-model groups through unchanged. The upstream plugin may not be registered beside it, which would load a second, unwrapped instance. The wrapper also clears a narrowed candidate list that an earlier group left in the request metadata, so a fallback from a routed group to a single-model group works.

**Consequences.** One deployment serves the tier groups, `switchyard`, and the pinned groups, and the bench can compare them. The wrapper is code this repository owns on top of an experimental upstream API. It has in-image tests and an import check in the Dockerfile, and it has to be revisited when the Switchyard pin moves.

## Fallbacks between groups

**Decision.** LiteLLM retries a failed call twice. On a throttle, a server error, or a timeout it then sends the request to the fallback group: `simple` to `standard`, `standard` to `complex`, `complex` to `standard`, and `switchyard` to `complex`, then `standard`. Validation requires a fallback for each of those four groups. Pinned groups have none on purpose.

**Consequences.** A throttled model degrades to another tier instead of failing the request, which can cost more per token. A caller who pins a model gets that model or an error. Each fallback writes a log line and counts in the `Fallbacks` metric; a request that fails on every group raises the `FallbackFailures` alarm.

## Metrics come from one log line per model call

**Context.** Per-model cost, routing, and fallback figures are not in any AWS namespace, and shipping them through an agent or a metrics API would add a component and an IAM permission.

**Decision.** The callback `switchyard_gateway.metrics.METRICS` writes one JSON line per model call and one per fallback to stdout, in CloudWatch embedded metric format, namespace `AfxmLlmGateway`. CloudWatch Logs turns the lines into metrics. Each line carries the request ID, the group, the model that answered, the team, the key alias, latency, token counts, and cost, and never prompt or response text. The catalog also sets `json_logs: true`, `turn_off_message_logging: true`, and `store_prompts_in_spend_logs: false`, and validation requires them.

**Consequences.** The dashboard and the alarms need no extra service, and one request can be found in the logs by its `x-litellm-call-id`. CloudWatch bills per metric and dimension combination, so the dimensions are bounded: group and model come from the catalog, team and key alias from what administrators create. A failed call through a wildcard group names a model that may not exist, so it is reported with the model group `wildcard`. Cost is tokens multiplied by the catalog prices, an estimate and not the bill. Metric names in `metrics.py` and `lib/observability.ts` must stay in step.

## Configuration changes roll out through ECS

The task definition carries the catalog text and the selected `switchyard.toml` in plain environment variables. The startup script writes them to temporary files, runs the catalog check, and starts LiteLLM. A catalog or profile change rolls out as a new task definition; the image is reused. The text is visible in the CloudFormation template, so credentials stay out of the catalog.

## Settings and secrets are injected, not baked in

**Context.** The same image runs locally and in every environment. A value in the image or the template would need a rebuild or would expose a secret.

**Decision.** Each per-environment setting is an SSM parameter under `/afxm-llm-gateway/<envName>/`. The master key suffix, the database fields, the password login, the Auth0 client, and the Google service-account key come from Secrets Manager. All reach the container through the task definition's `secrets`. The Auth0 client secret is created outside the stack (`scripts/auth0-setup.sh` prints the command) and imported by name. An SSM value of `unset` means "not set"; the startup script drops the variable, because LiteLLM treats an empty `GENERIC_CLIENT_ID` as configured SSO. Locally the same names come from `.env.local`.

**Consequences.** No secret value is in the template, the image, or the repository. A setting can be read per environment by path. LiteLLM reads everything at start, so a changed parameter or secret needs a new deployment of the service, and no secret rotates by itself; the [runbook](../RUNBOOK.md) has the manual steps.

## A database, per-user keys, and the master key

**Context.** The sample had no database: every caller shared one key, with no budget and no record of who spent what.

**Decision.** The stack runs RDS PostgreSQL for LiteLLM's keys, teams, users, and spend. Secrets Manager generates the master key suffix; the container adds the `sk-` prefix. The master key is for administration: it creates per-user and per-application keys with model lists and budgets. `store_model_in_db: false` keeps the model list in the catalog only, so the Admin UI can't add or change a model. Prompts are not stored.

The instance sits in isolated subnets, accepts TLS connections from the tasks only, is encrypted with the stack key, has deletion protection and seven days of backups, and has a standby in a second Availability Zone unless `dbMultiAz=false`. The startup script composes `DATABASE_URL` from the secret's fields, so the template never holds the connection string. LiteLLM's Prisma migrations run when a task starts.

**Consequences.** Spend can be attributed and capped per key and team. LiteLLM now depends on the database for keys and spend records, and the instance is a cost that the sample did not have. Migrations only move forward; going back means a point-in-time restore. The image has to keep Node.js and the `openssl` command for Prisma (see below).

## The Admin UI is on, behind the admin network and Auth0

**Context.** Keys, teams, budgets, and usage need an interface. LiteLLM serves much more than the model APIs: an Admin UI, Swagger, ReDoc, and OpenAPI docs, key and team management routes, and `/health`, which calls every model when given a key. It answers several of those routes without a key.

**Decision.** `DISABLE_ADMIN_UI`, `NO_DOCS`, `NO_REDOC`, and `NO_OPENAPI` are `False`. The load balancer is what limits who reaches them:

- A rule forwards the five API paths (`API_PATHS` in `lib/gateway-service.ts`: `/v1/chat/completions`, `/v1/messages`, `/v1/messages/count_tokens`, `/v1/models`, `/health/liveliness`) for every allowed source. Two more rules do the same for `/v1/ocr` (`OCR_PATHS`) and for `/v1/embeddings` and `/v1/responses` (`EXTRA_API_PATHS`), as exact paths.
- A further rule forwards every path for `adminCidr`.
- The default action is the load balancer's own `404`.

Sign-in is Auth0 through LiteLLM's generic OIDC SSO. The Auth0 role `LLM_GATEWAY_ADMIN` maps to `proxy_admin`; every other user is `internal_user_viewer`. The authorization request asks for the tenant's userinfo audience, because the tenant's default audience is another API. `-c uiAuth=password` creates a generated username and password instead, and is the default on a plain-HTTP test, where SSO is refused.

**Consequences.** Clients outside `adminCidr` reach only the model APIs, whatever LiteLLM adds in a later release. `adminCidr` defaults to `allowedCidr`, so pass a narrower range. Five path values is the most one listener rule holds, which is why `/v1/ocr` has its own rule; another API path needs another rule. LiteLLM allows SSO for five users without a licence. Auth0 enables every connection for a new application, so the staff identity provider has to be selected by hand. On the POC the owner signed in to the Admin UI in a browser ([DEPLOY.md](../DEPLOY.md#verification)); no check of the role mapping is recorded. The smoke test checks that the admin paths are either all closed or all forwarded from where it runs.

## Tasks run privately, in two zones, with scaling

**Decision.** The VPC spans two Availability Zones with public subnets for the load balancer, private subnets for the tasks, and isolated subnets for the database. Two tasks run by default, one per zone (`desiredCount`; one is allowed for a low-cost test and is a single point of failure); the service scales between `desiredCount` and `maxCount` on CPU (60%) and memory (75%). A rolling deployment keeps all running tasks until the new ones are healthy, and the deployment circuit breaker rolls a failed one back.

AWS traffic stays on the AWS network: interface endpoints for Bedrock Runtime, Secrets Manager, Systems Manager, CloudWatch Logs, and Amazon ECR, and the S3 gateway endpoint for image layers. One NAT gateway remains for the destinations outside AWS: the Auth0 token and userinfo endpoints, and Google Vertex AI when Gemini or OCR is in use (OCR document URLs are downloaded through it too). A flow log records rejected traffic. The stack names its zones (`<region>a`, `<region>b`), so synth needs no AWS lookup.

**Consequences.** Tasks and the database standby cover two zones. The single NAT gateway is in one zone; Auth0 sign-in, Gemini, and OCR depend on it, and Bedrock calls do not use it. Nothing limits task egress through the NAT gateway to those destinations. The endpoints and the NAT gateway are a fixed monthly cost.

## Restricted ingress, AWS WAF, and a size limit

The load balancer accepts connections from `allowedCidr` and `adminCidr` only; the stack rejects a world-open range for either. It drops header fields with invalid names. AWS WAF adds the Amazon IP reputation list, the known-bad-inputs rule group, a rate limit per source address (2,000 requests per five minutes), and a request size limit.

Agent requests carry source code and long prompts, which trip the generic managed body rules, so the web ACL does not use them. The size rule reads the `Content-Length` header and answers `413` at 20 MB or more, because AWS WAF inspects only the first 8 KB of a body behind an Application Load Balancer. A chunked upload has no `Content-Length` and is not limited. The web ACL keeps no sampled requests, which would store the `Authorization` header.

## HTTPS is the default; plain HTTP needs an explicit opt-in

**Context.** Every request carries a key in its `Authorization` header, the prompts, and the tool results and source code a coding agent sends, and the responses come back the same way. Over plain HTTP, anyone on the network path can read or change all of it.

**Decision.** Synth fails unless the deployment chooses a listener:

- `domainName` with `hostedZone`: CDK creates a DNS-validated ACM certificate and the Route 53 alias record.
- `domainName` with `certificateArn`: the load balancer uses an existing ACM certificate in the stack's Region, for a domain whose DNS can be anywhere. The stack creates no certificate and no DNS record, and the `LoadBalancerDnsName` output names the target for your CNAME record.
- `allowPlainHttp=true`, with no HTTPS setting: plain HTTP on port 80 for a short test, with a synth-time warning (`afxm-llm-gateway:plain-http-listener`) and a `GatewayUrl` output description that says so.

Both HTTPS modes use the same listener, TLS policy, and port 80 redirect. Ambiguous combinations fail: `certificateArn` without `domainName` or beside `hostedZone`, `allowPlainHttp=true` beside any HTTPS setting, and `uiAuth=sso` with plain HTTP. `cdk.json` never sets `allowPlainHttp`.

**Consequences.** A deployment is encrypted unless the deployer types the opt-in. The opt-in path keeps the network allowlists, AWS WAF, and the path rules, but it has no Auth0 sign-in.

## One key encrypts the stack's data

One customer managed KMS key, with rotation, encrypts the secrets, the database, the log groups, and the alarm topic. The key policy lets CloudWatch Logs and CloudWatch alarms use it, each with a condition. The key is retained when the stack is deleted, so a database snapshot stays readable. The load balancer access-log bucket uses SSE-S3, because log delivery supports nothing else.

## Alarms and the dashboard are part of the stack

The stack creates an SNS topic, eight alarms (5xx responses, p95 latency, Bedrock throttles, failed fallbacks, estimated daily cost, unhealthy tasks, database CPU, database storage), and the dashboard `afxm-llm-gateway-<envName>`. The dashboard's price table is generated from the catalog. `alarmEmail` subscribes one address; without it the topic has no subscriber. Thresholds for cost and latency are deployment settings (`dailyCostAlarmUsd`, `latencyAlarmSeconds`). On the POC, [DEPLOY.md](../DEPLOY.md#verification) records that the metrics exist; the alarms were not checked (the topic has no subscriber), and no check of the dashboard is recorded.

## OCR runs on Vertex AI, behind its own rules

**Context.** `POST /v1/ocr` was asked for, on Amazon Bedrock if possible and on Vertex AI otherwise, with no other provider. LiteLLM v1.102.4 has no OCR route for Bedrock, and Bedrock in `eu-west-1` lists no OCR model.

**Decision.** One group, `afxm-ocr`, on `vertex_ai/mistral-ocr-2505` in `europe-west4`, sharing the Google key with Gemini. It is on by default (`ocrEnabled`, `OCR_ENABLED`) and served once the key is set. Until then the container removes the entry and the endpoint answers `503` ("OCR is not configured on this gateway"). With the flag set to false it answers `404`. `ocr_guard.py` holds the request rules as plain functions (parameters, file type by content, size, pages, URL, access), and `ocr.py` applies them in the proxy's pre-call hook. The gateway downloads a document URL itself, through LiteLLM's `async_safe_get`, and passes the document inline. A key or its team must list `afxm-ocr` by name. The group takes part in no fallback.

**Consequences.** OCR sends documents to Google Cloud, like Gemini. An unknown parameter is an error, so a LiteLLM upgrade that adds a field to the request before the hook runs breaks OCR until `PROXY_FIELDS` in `ocr.py` is updated; the mock-provider test catches that. Documents are held in memory, so the size limit (15 MB by default) bounds what one request can cost a task.

## LiteLLM upgrades are manual

**Context.** LiteLLM handles every request the load balancer forwards. The Switchyard LiteLLM plugin declares `litellm==1.102.0`; the image has run LiteLLM 1.113 since December 9, 2026 (1.113.1 since December 10), with the plugin installed without its dependencies. The gateway wrapper replaces or reads several LiteLLM internals, and the Dockerfile asserts the exact LiteLLM version at build time.

**Decision.** Dependabot ignores the LiteLLM base image, so a LiteLLM upgrade is a deliberate change: move the base image digest, the version assert, and the security patch list together (see [Bumping pinned images and packages](../CONTRIBUTING.md#bumping-pinned-images-and-packages)), rebuild, run the in-image routing tests and `yarn test:proxy`, and for a minor version test the database migration on a copy of old data.

**Consequences.** Fixes in newer LiteLLM releases don't arrive by themselves. Check LiteLLM's [security advisories](https://github.com/BerriAI/litellm/security/advisories). CI scans every image it builds with Trivy, failing on a High or Critical vulnerability that has a fix, and runs pip-audit over the image's Python packages. To scan locally, from the repository root:

```bash
docker build --build-context brand=assets/brand -t afxm-llm-gateway:local docker/gateway
docker save afxm-llm-gateway:local -o "$HOME/afxm-llm-gateway-local.tar"
docker run --rm -v "$HOME/afxm-llm-gateway-local.tar:/image.tar:ro" \
  public.ecr.aws/aquasecurity/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36 \
  image --input /image.tar --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed
```

Trivy downloads its vulnerability database when it runs. Delete the image tarball afterwards.

## The image patches the LiteLLM base image in place

**Context.** LiteLLM publishes its image only on the GitHub Container Registry (`ghcr.io`), and a LiteLLM image ships Python and Wolfi packages with known vulnerabilities by the time it is a few weeks old.

**Decision.** The Dockerfile pins every base image by digest, and the Rust builder comes from the Docker Official Image mirror on Amazon ECR Public. On top of the LiteLLM image, the build:

- Upgrades only the Wolfi packages that have fixed releases (`apk add --upgrade` with minimum versions). The 1.113.1 base needs none, so the line is absent at present. A full `apk upgrade` would replace the rest of the base image as well.
- Runs as the base image's non-root user (uid 65532) and states it with `USER`.
- Keeps Node.js and the `openssl` command. LiteLLM's Prisma CLI needs both to migrate and reach the PostgreSQL database. The sample removed them; with a database they have to stay, so they are patched instead.
- Installs fixed releases of the vulnerable Python packages from `requirements-cve-patches.txt`, checked against hashes, without their dependencies.
- Removes the Datadog tracer (`ddtrace`), which LiteLLM imports only when `USE_DDTRACE` is set.
- Fails if `uv pip check` reports any dependency conflict other than the base image's own one (`litellm-admin-mcp` pins `mcp` 2.2.0; LiteLLM ships 2.3.0).

uv comes from PyPI, checked against hashes, and is mounted only for the install steps.

**Consequences.** LiteLLM's code stays as released. [Known limitations](../SECURITY.md#known-limitations) has the current scan result ("Image findings"): no High or Critical vulnerability with a fix on the 1.113.0 base; the two Medium findings accepted on the 1.102.4 base (`glibc` 2.44-r6, `opentelemetry-api` 1.28.0) went with that base. Datadog tracing isn't available. The patch list has to follow the base image: when a new base already ships a patched version, delete that entry, or the `--no-deps` install downgrades it. The LiteLLM base and the Dockerfile frontend still come from registries outside Amazon ECR Public, pinned by digest so that a moved tag can't change the build.

## The coding demo stays local

The coding demo records response usage and selected models without a server statistics endpoint, and prices turns from the catalog. Saved workspaces and transcripts stay under the ignored results directory. Model-written Python runs locally without an operating-system sandbox. See [Coding tasks](CODING-TASKS.md).

See the [validation record](../AUDIT.md#validation-record) for what was exercised and what was not, and the [changelog](../CHANGELOG.md#changes-compared-with-the-upstream-sample) for what changed from the upstream sample.

## Other Bedrock models are named one by one, and wildcards are not listed

**Context.** Callers asked for the other chat models on Amazon Bedrock (GPT, Ergo, Llama, Mistral, Grok, GLM, Kimi, Gemma, MiniMax, Nemotron, `gpt-oss`, Qwen), callable and in the model list. LiteLLM builds the list of a wildcard group from its bundled price map, not from the account. For `bedrock/eu.anthropic.claude-*` it listed profiles the account does not have and left out Opus 5.5, Sonnet 5.5, and Haiku 5.5. For a prefix the map does not know it listed every Bedrock model in the map under that prefix. For the Gemini group it listed bare names (`gemini-2.5-flash`) that the group `gemini/gemini-*` did not answer, and image, embedding, and realtime models beside the chat models.

**Decision.** The catalog is the list. Each verified model has an entry of its own, group `bedrock/<ID>` on `bedrock/converse/<ID>`, with a family and no tier, price, or fallback. One table (`BEDROCK_PREFIXES`, the same in `lib/routing-config.ts` and `catalog.py`) holds the allowed ID prefixes and their families: EU profiles, in-Region models, and `global.*` profiles for models with no EU profile. The wildcard groups are derived from that table, one per prefix, and still answer a model the catalog does not name. `switchyard_gateway/model_listing.py` replaces LiteLLM's expansion function at proxy start: a `bedrock/` wildcard lists nothing, and the Gemini group lists chat models only. A second Gemini group, `gemini-*`, answers the bare names. The validators refuse `us.` profiles, unknown vendors, embedding models, wider wildcards, a price or tier on a `bedrock/<ID>` entry, and a `global.*` entry whose `eu.*` twin is in the catalog. The task role has no AWS Marketplace permission.

**Consequences.** Every name in `GET /v1/models` is callable, and appears once. A new model needs a catalog line to be listed; until then its wildcard group answers it. The replaced function is LiteLLM-internal: the proxy fails to start if an upgrade removes it, and the in-image tests check the list. The Gemini list still comes from the pinned LiteLLM, so it can name a model Google does not offer in the configured location. The IAM grant is by prefix pattern, because the exact ARNs of every listed model do not fit a role's inline policy; it is wider than the catalog by exactly the models that share a prefix. Several models run from `global` now; the README table lists them. A model sold through AWS Marketplace must be enabled once by an administrator ([MODELS.md](MODELS.md#model-access)). The catalog text in the task definition grew to about 32 KB; ECS allows 64 KB for a task definition.

## Optional features are switched on by the environment, not by the catalog

**Context.** The response cache, the Bedrock guardrail, the background health checks, and the request log each depend on the environment the task runs in: a cache node, a guardrail ID, a bucket, or a cost the owner accepts. The catalog file is the same text for every deployment and lands in the CloudFormation template.

**Decision.** The catalog holds what every deployment has: the fallback lists, the key limits, the embedding models. `switchyard_gateway/features.py` adds the four optional features to the resolved configuration at container start, from environment variables the stack sets (`responseCacheTtlSeconds`, `healthCheckIntervalSeconds`, `enableGuardrail`, `enableRequestLog`). All are off by default. A value that is set and wrong stops the container, like an invalid catalog. The catalog must not define `guardrails` itself when the environment does.

**Consequences.** One catalog text still serves every environment, and turning a feature on is a context key, not a catalog edit. The start-up log line names the features that are on. The response cache is shared by all keys and holds answer text in Valkey for its time to live, which is why it is off by default. The guardrail and the request log were never run against AWS; [UNUSED_FEATURES.md](../UNUSED_FEATURES.md) says what was checked.

## Embedding models are named exactly, and the Responses API is stateless

**Context.** Clients asked for embeddings and the OpenAI Responses API. The chat catalog rules do not fit an embedding model: it is not called through the Converse API, and it joins no tier. Amazon Bedrock stores no response, so the Responses API can create an answer and nothing else.

**Decision.** Both validators accept exactly the models of `EMBEDDING_MODELS`, each as group `bedrock/<ID>` on model `bedrock/<the same ID>` with `catalog_family: embedding` and `mode: embedding`, unpriced, and in no fallback. No wildcard group covers an embedding family, so the task role names each model by its exact ID. The load balancer forwards `/v1/embeddings` and `/v1/responses` as exact paths; `/v1/responses/<id>` stays closed to clients.

**Consequences.** Adding an embedding model is a change to the list in both validators and a live check, as for a chat model. A chat request to an embedding model fails at the provider with `400`. MCP servers and pass-through endpoints were not added: both would carry traffic past the catalog, the request guard, and the per-call metrics.

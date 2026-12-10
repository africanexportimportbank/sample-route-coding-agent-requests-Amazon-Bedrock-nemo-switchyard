# LiteLLM and Switchyard features: enabled, optional, and skipped

First written on December 9, 2026, at commit `7fd518e`, as the list of features the gateway did not use. Updated the same day on branch `feat/litellm-upgrade-features`: LiteLLM moved to the latest stable release, and every free feature that fits the gateway was built. This file now records what is on, what is behind a switch, what was skipped and why, and what needs a deployment.

The private POC runs image `4e6a241` since December 10, 2026 (LiteLLM 1.113.1, with Lens). "Needs deploy" says which items of this file are deployed and which are not.

Sources:

- LiteLLM: the code of the pinned release, read inside the local image `afxm-llm-gateway:local`, the release notes from `v1.102.4` to `v1.113.0`, and the gateway settings in `profiles/litellm.yaml`.
- Switchyard: the code of the pinned release in the same image (`switchyard_litellm/configuration/loader.py`, `switchyard.libsy`).
- Amazon Bedrock: read-only calls in `eu-west-1` on December 9, 2026 (`list-foundation-models`, `list-inference-profiles`).

Sign-in and users stay under Auth0, so the LiteLLM features for identity (JWT authentication, SCIM) are left out of this document.

## Versions

| Component  | Pinned here                   | Latest stable upstream        | Up to date |
| ---------- | ----------------------------- | ----------------------------- | ---------- |
| Switchyard | `v0.4.0` (commit `5386e20`)   | `v0.4.0` (November 23, 2026)  | Yes        |
| LiteLLM    | `v1.113.1` (December 9, 2026) | `v1.113.1` (December 9, 2026) | Yes        |
| Lens       | `0.15.0`, ClickHouse 26.9.6.6 | `0.15.0`                      | Yes        |

The Switchyard plugin declares `litellm==1.102.0`. Its wheel is installed with `--no-deps`, and the in-image tests and the proxy test are what show that it works on 1.113.1. No step down to the 1.108 line was needed.

What the upgrade changed in this repository:

- The base image runs as its own non-root user (uid 65532). The image no longer creates a user.
- LiteLLM asks Amazon Bedrock to count tokens for `POST /v1/messages/count_tokens`. Bedrock has no CountTokens for the catalog models and the task role has no such permission, so `switchyard_gateway/token_counting.py` keeps the local estimate.
- `GET /v1/models` listed each Gemini model twice, once per group. `model_listing.py` lists it once, under the bare name.
- The OCR upload arrives as an in-memory file. `ocr_guard.py` reads both forms.
- A request over its budget is answered with `422`; it was `400`.
- The database schema moves forward by 98 migrations at the first start. A copy of a 1.102.4 database with a key, a team, a user, and spend rows was migrated locally: all rows survived and the old key kept its limits.
- LiteLLM enforces the limit of five SSO users without a licence (`AUDIT.md`, open decision 5).

## Enabled for every deployment

These are settings of `profiles/litellm.yaml`. Both validators require them.

| Feature                             | Setting                                                                                                                                                | Checked                                                                                                                                                                                 |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Context window fallbacks            | `context_window_fallbacks`: `simple` to `standard` then `complex`; `standard` to `complex`                                                             | In-image tests. Locally against Bedrock: a prompt of 330,000 tokens sent to `simple` was answered by Claude Sonnet.                                                                     |
| Content policy fallbacks            | `content_policy_fallbacks`: the same pairs as `fallbacks`                                                                                              | Validators and in-image tests only. No provider refusal was provoked.                                                                                                                   |
| Default limits for a new key        | `default_key_generate_params`: budget USD 25 per 30 days, 60 requests and 200,000 tokens per minute, 10 parallel requests                              | Locally: a key created with no limits got these.                                                                                                                                        |
| Upper bounds for a key              | `upperbound_key_generate_params`: budget USD 500, 600 requests and 2,000,000 tokens per minute, 50 parallel requests                                   | Locally: a request above any bound was refused with `400`.                                                                                                                              |
| Parallel request limit per task     | `global_max_parallel_requests: 200`                                                                                                                    | Validators only.                                                                                                                                                                        |
| Embeddings, `POST /v1/embeddings`   | Three models, called by Bedrock ID: `bedrock/amazon.titan-embed-text-v2:0`, `bedrock/cohere.embed-multilingual-v3`, `bedrock/eu.cohere.embed-v4:0`     | Locally against Bedrock: `200` from all three. Not cached. The metric line carries family `other`.                                                                                      |
| Responses API, `POST /v1/responses` | Listener rule for the exact path. The same model groups, keys, routing, and request guard as chat.                                                     | Locally against Bedrock: plain and streamed answers, routing through `switchyard`, and the request guard. `GET /v1/responses/<id>` and `previous_response_id` do not work with Bedrock. |
| Switchyard example profile          | `profiles/capable-first/switchyard.toml`: Stage with `picker = "capable_first"`, `escalation_note`, `deescalation_note`. Select with `routingProfile`. | In-image tests with mock models. Not run against Bedrock. The default profile is unchanged.                                                                                             |

The number in each limit is a default chosen so the work could continue. `AUDIT.md` lists them as open decisions.

## Optional, off by default

The container adds these to the configuration at start when the environment asks for them (`docker/gateway/switchyard_gateway/features.py`). A value that is set and wrong stops the container.

| Feature                  | Switch (CDK context)                  | Container variable                  | What it does                                                                                                                                                                 | Checked                                                                                                              |
| ------------------------ | ------------------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Response cache           | `responseCacheTtlSeconds` (1 to 3600) | `RESPONSE_CACHE_TTL_SECONDS`        | Answers an identical chat request from Valkey for that many seconds. Chat only: never OCR, embeddings, or the Responses API. Needs `enableRedis`.                            | Locally with Valkey: the second request returned the stored answer; `"cache": {"no-cache": true}` went to the model. |
| Bedrock guardrail        | `enableGuardrail=true`                | `GUARDRAIL_ID`, `GUARDRAIL_VERSION` | Creates a guardrail (`lib/guardrail.ts`) and applies it to every prompt and answer. No key can skip it.                                                                      | Unit tests, stack tests, cdk-nag. **Never run**: it needs a guardrail in the account.                                |
| Background health checks | `healthCheckIntervalSeconds` (300 up) | `HEALTH_CHECK_INTERVAL_SECONDS`     | Calls each of the five priced models once per interval and serves the result on `GET /health` (admin network).                                                               | Locally against Bedrock: five healthy models.                                                                        |
| Request log in S3        | `enableRequestLog=true`               | `REQUEST_LOG_BUCKET`                | Creates a bucket (`lib/request-log.ts`) and writes one record per request through LiteLLM's `s3_v2` callback: key, team, model, tokens, cost, timings. No prompt, no answer. | Unit tests, stack tests, cdk-nag. **Never run**: it needs a bucket.                                                  |

LiteLLM Lens is a fifth, with its own switch and resources:

| Feature      | Switch (CDK context) | Container variables                                                                                                      | What it does                                                                                                                              |
| ------------ | -------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| LiteLLM Lens | `enableLens=true`    | `LITELLM_LENS_URL`, `LITELLM_LENS_PUBLIC_URL`, `LITELLM_LENS_SERVICE_TOKEN`, `LENS_GATEWAY_SECRET`, `LENS_STORE_CONTENT` | Lens 0.15.0 and ClickHouse on one EC2 instance (`lib/lens.ts`); the Lens page of the dashboard. Verified locally only (`DEPLOY_PLAN.md`). |

Read these before turning one on:

- **Lens.** Spend records go to Lens without message text. Agent traces carry prompts and replies and are refused unless `lensStoreContent=true`. Background analysis and investigations need a decision model, which no allowed provider has; signals with a chat model work. About USD 63 to 66 a month.

- **Response cache.** The cache is shared by all keys. An answer one caller paid for is served to any caller who sends the same model group, messages, and parameters within the time to live. With the cache on, Valkey holds answer text for that time. A caller keeps an answer out of it with `"cache": {"no-store": true}`.
- **Guardrail.** The guardrail filters sexual, violent, hateful, insulting, and misconduct content and prompt attacks at medium strength, and masks e-mail addresses, phone numbers, card data, IBAN, SWIFT codes, PINs, passwords, and AWS keys. Names and addresses are not masked. A blocked request is answered with `400`. The answer check runs when the answer is complete, so a streamed answer may be held back until then; measure this before using it with coding agents. Each check is a billed `ApplyGuardrail` call. The guardrail uses the AWS-owned key, not the stack's key. The call does not depend on the model, so a Gemini request is checked by the same Bedrock guardrail; Vertex AI's own safety settings were not configured.
- **Health checks.** Each check is a real, billed call of one token: five calls per interval, per task. At 3600 seconds and two tasks that is 240 calls a day, well under USD 0.01. The metric lines of these calls carry the model group `unknown`.
- **Request log.** The record is LiteLLM's standard logging payload. The container refuses to start the callback unless `turn_off_message_logging` is true. OpenTelemetry was not chosen: it needs a collector, and the bucket costs less.

## Skipped, with the reason

| Feature                                               | Reason                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rerank                                                | Amazon Bedrock in `eu-west-1` lists no rerank model and no EU profile for one. Not checked on Vertex AI.                                                                                                                                                                                     |
| Image generation                                      | Amazon Bedrock in `eu-west-1` lists no model with image output.                                                                                                                                                                                                                              |
| Embeddings on Vertex AI                               | Not added. The catalog names Gemini chat models only, and no Vertex AI embedding model was checked.                                                                                                                                                                                          |
| `cohere.embed-english-v3`                             | Available in `eu-west-1`, left out: the multilingual model covers English. Add it to `EMBEDDING_MODELS` in both validators if it is wanted.                                                                                                                                                  |
| Stored responses (`GET /v1/responses/<id>`, chaining) | LiteLLM does not support them for Bedrock. The load balancer forwards the exact path `/v1/responses` only.                                                                                                                                                                                   |
| MCP gateway                                           | Not built. An MCP server is a new outbound destination, which the provider rule (Bedrock and Vertex AI only) does not cover, and tool calls and their results would pass outside the request guard and the metric lines. The gateway would also have to hold the credentials of each server. |
| Pass-through endpoints                                | Not built. A pass-through route sends the request to the provider as it is: it skips the catalog, the routing plugin, the fallbacks, the request guard, and the per-call metrics, and the task role would decide what is reachable.                                                          |
| LiteLLM alerting (Slack, e-mail, webhook)             | LiteLLM sends alerts to Slack, a webhook, or SMTP, and cannot publish to an SNS topic. Each is a new outbound destination and a new secret. The alarm topic has an e-mail subscriber setting already (`alarmEmail`); no address was guessed.                                                 |
| Routing strategies (least busy, latency, usage)       | Switchyard chooses the model. A second strategy on top would hide its choice.                                                                                                                                                                                                                |
| Prompt management                                     | Prompts would be stored in the gateway. The gateway stores no prompt.                                                                                                                                                                                                                        |
| OpenTelemetry, Langfuse, Datadog                      | New destinations. The S3 request log covers the need at a lower cost.                                                                                                                                                                                                                        |
| Audio, batches, files, realtime                       | Not asked for. They stay reachable from the admin network only.                                                                                                                                                                                                                              |

### Switchyard: `llm_classifier` and `llm_task_classifier` (design note)

Not built. The plugin for LiteLLM exposes Stage and Random only. The library also has two classifier algorithms, built from `LlmClassifierConfig`, `TaskClassifierConfig`, `EscalationClassifierConfig`, or `CustomClassifierConfig`. Each asks a judge model about the request and then names the target.

A wrapper would need all of the following, which is more than a contained change:

1. A plugin class next to `plugin.py` that runs the algorithm's steps. The algorithm yields model calls for the host to make; the host must send the judge call through the LiteLLM router, so that it stays on a catalog model and under the request guard.
2. A judge model in the catalog, a deadline for it (`judge_deadline_ms`), and a rule for what happens when it fails or is late.
3. New keys in `switchyard.toml` and in the TypeScript validator, and a prompt and schema for the verdict.
4. Metric lines and cost for the judge call, which doubles the number of model calls for a routed request.
5. Live tests: a judge cannot be checked with mock models.

The judge also reads the prompt, which is a second place where prompt text is processed. Recommended only if Stage's signals prove too weak in the bench.

Other library parts that stay unused: the optional LLM-classifier fallback of `stage_router`, `switchyard.translation` (LiteLLM already translates between the OpenAI and Anthropic formats), and `noop`. A routed group still holds exactly two models under Stage.

## Off by decision

- Models editable in the Admin UI (`store_model_in_db`).
- Prompts in spend logs, and message logging.
- Client-supplied credentials.
- Any provider other than Amazon Bedrock and Vertex AI.

## Needs an Enterprise licence

The stack can pass a licence (`litellmLicenseSecretName`); none is set. Without one these stay unavailable: audit logs, tag-based budgets, key rotation, IP allow-lists per key, the Prometheus metrics endpoint, `max_request_size_mb`, and more than five SSO users.

## Needs deploy

Items 1 to 3 were done on December 9, 2026, at the owner's request: image `ff2807a` (commit `ff2807a` of `main`) ran on the POC until December 10, 2026; `DEPLOY.md`, "Update of December 9, 2026", has the record. Items 12 and 13 were done on December 10, 2026. Every other item is open and needs the owner's go-ahead.

1. **Build and push the new image** (`make push ENV=poc CONFIRM=deploy`). It carries LiteLLM 1.113.0 and the wrapper changes.
2. **Deploy the gateway stack** (`make deploy ENV=poc CONFIRM=deploy`). The template changes are:
   - the task definition: the new image tag and the new catalog text;
   - listener rule 12 for `/v1/embeddings` and `/v1/responses`;
   - the task role: the embedding profile, its model, and two in-Region embedding models, each by exact ID;
   - two new SSM parameters, `RESPONSE_CACHE_TTL_SECONDS` and `HEALTH_CHECK_INTERVAL_SECONDS`, both `0`;
   - the dashboard: the table of model calls by region served, built on December 8, 2026 (commit `1b76d69`).
3. **Database migration.** The first new task applied the migrations on December 9, 2026. No manual snapshot was taken; the instance keeps 7 days of automated backups. A rollback to the 1.102.4 image after the migration was not tested.
4. **Model access for the embedding models.** `bedrock/amazon.titan-embed-text-v2:0` answered on the POC on December 9, 2026; the two Cohere models were not called there. Check that the account may call the three models (`scripts/preflight.sh` does not check them yet). The local calls with the owner's credentials succeeded.
5. **Existing keys.** The default limits apply to keys created after the deployment. Keys that exist keep what they have, including no limit. Review them in the Admin UI.
6. **Clients that test for a `400` on an exhausted budget** must accept `422`.
7. **Optional features**, each only if wanted, as CDK context on the deploy command:
   - `-c responseCacheTtlSeconds=<seconds>`: no new resource.
   - `-c healthCheckIntervalSeconds=<seconds>`: no new resource.
   - `-c enableGuardrail=true`: creates a guardrail and a version, and adds `bedrock:ApplyGuardrail` to the task role. Check the first requests of a coding agent against it before leaving it on.
   - `-c enableRequestLog=true`: creates a bucket encrypted with the stack's key, kept when the stack is deleted, and adds `s3:PutObject` under `requests/` and `kms:GenerateDataKey` to the task role.
   - `-c routingProfile=capable-first`: the example profile; it costs more than the default.
8. **A subscriber on the alarm topic**: `-c alarmEmail=<address>`. The address must confirm the subscription.
9. **Own egress for Gemini and OCR** (built on December 7, 2026, opt-in): `make deploy ENV=poc OWN_EGRESS=1 CONFIRM=deploy` adds the stack's own subnets and NAT gateway. Blocked on one Elastic IP address: the account uses 5 of 5 (quota `L-0263D0A3`). See "Known issues" in `DEPLOY.md` and open decision 24 in `AUDIT.md`.
10. **The glibc finding of the deployed image.** On December 8, 2026 the ECR scan of `fa041ee` reported `CVE-2026-84243` in glibc `2.44-r6`, with no fixed package (`AUDIT.md`, open decision 34). The 1.113.0 base has glibc `2.44-r31`; whether that closes the finding was not checked. Check the ECR scan of the new image after the push, and rebuild (`make release`) when a fixed package exists.
11. **Deployed re-run of the checks**, after items 2 and 9, with the VPN connected and the Auth0 CLI signed in: `scripts/smoke-test.sh`, `RUN_LIVE_TESTS=1` with `test/live` (including `test_access_live.py` and `test_ocr_live.py`), a browser login and logout as an administrator and as a viewer, and the OCR refusals (`AUDIT.md`, open decision 36).
12. **LiteLLM 1.113.1 and the Chat model logos** (built and deployed on December 10, 2026, image `4e6a241`): a new image, `make push` and `make deploy`. No migration: 1.113.1 has the same 269 migrations as 1.113.0.
13. **LiteLLM Lens** (built and deployed to the POC on December 10, 2026; `DEPLOY.md` has the record and the checks that still need the VPN): `docs/deploy-plan-lens.md` has the steps: the registry stack first (`make deploy-registry`), then the three images, then the gateway stack with `-c enableLens=true -c lensAmiId=<image>`. 26 new resources, about USD 63 to 66 a month.

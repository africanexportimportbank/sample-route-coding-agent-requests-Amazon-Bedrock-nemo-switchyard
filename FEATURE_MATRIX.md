# Feature verification matrix

Audit of December 8, 2026, at commit `c7a79f3` and later (branch `poc-production-readiness`).
Deployed: stacks `AfxmLlmGateway-poc` and `AfxmLlmGatewayRegistry-poc`, account `897729139167`,
`eu-west-1`, image tag `fa041ee`.

## How the evidence was gathered

| Source                 | What it is                                                                                                                                                                | Limits                                                                                                                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **AWS (read-only)**    | `describe`, `list`, `get` calls, CloudWatch logs and metrics, one Logs Insights query, `cdk diff --no-change-set`, with `--profile mayoub-poc` in `eu-west-1`.            | No write was made.                                                                                                                                                                                 |
| **Deployed log**       | The gateway's log group for the 30 hours before the audit: 102 model calls made on December 7.                                                                            | The calls are yesterday's; none was made today (next row).                                                                                                                                         |
| **Deployed endpoints** | Not reachable today: this machine was not on the VPN (`curl` timed out; see [Infrastructure](#14-infrastructure)).                                                        | Every "deployed re-run" below is still to do. `DEPLOY.md` and `docs/VALIDATION.md` hold the December 7 checks.                                                                                     |
| **Local gateway**      | `compose.yaml` with the image built from this tree, PostgreSQL, and real Bedrock calls (39 small requests in all, about 0.0006 USD).                                      | Same gateway code as the deployed image (the only image input changed since `fa041ee` is the Rust builder tag). No Google key locally, so no Gemini or OCR call. No load balancer, Valkey, or SSO. |
| **Tests**              | `scripts/sanity-check.sh`: 21 of 21 checks passed (987 Jest, 368 host Python, 127 in-image, 11 proxy tests against a mock provider, Trivy, pip-audit, cfn-lint, cdk-nag). | The mock provider stands in for Bedrock and Vertex AI.                                                                                                                                             |
| **Auth0**              | Not read: the Auth0 CLI session had expired (`auth token expired`).                                                                                                       | Application and role settings were not re-checked; nothing was changed.                                                                                                                            |

Local requests ran inside the container, where the master key already is, so no key reached a
terminal. Test keys, the team, and the user created for the checks were deleted afterwards.

Status values: **VERIFIED** (evidence below), **PARTIAL** (part proven, the rest named),
**BROKEN**, **MISSING**, **UNTESTABLE** (with the reason).

## Summary

| #   | Feature                                                  | Status                                                           | Evidence                              | Main tests                                                                                   |
| --- | -------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------- | -------------------------------------------------------------------------------------------- |
| 1   | Model catalog (Claude, Nova, open Bedrock, wildcards)    | VERIFIED                                                         | [1](#1-model-catalog)                 | `test/python/test_catalog.py`, `test/unit/routing-config.test.ts`                            |
| 2   | Gemini on Vertex AI                                      | BROKEN on the POC; UNTESTABLE locally (no key)                   | [2](#2-gemini-on-vertex-ai)           | `GeminiValidationTests`, in-image `GeminiWildcard`                                           |
| 3   | Tiers and Switchyard routing                             | VERIFIED                                                         | [3](#3-tiers-and-routing)             | in-image `StageProfile`, `RandomProfile`; `test/plugin_e2e.py`                               |
| 4   | Fallbacks on throttle, 5xx, timeout                      | VERIFIED against the mock provider; not forced live              | [4](#4-fallbacks)                     | in-image `Fallbacks`; `test_failing_groups_fall_back_and_metrics_are_logged_without_content` |
| 5   | Region policy (EU first, `global` only without an EU ID) | VERIFIED; no per-model runtime "global fallback" (decision 30)   | [5](#5-region-policy)                 | `test_us_profiles_other_vendors_and_embedding_models_are_refused`                            |
| 6   | Provider allowlist (Bedrock and Vertex AI)               | VERIFIED                                                         | [6](#6-provider-allowlist)            | `test_provider_allowlist_only_the_vertex_ai_ocr_model_is_accepted`                           |
| 7   | Master key and virtual keys                              | VERIFIED locally; deployed re-run pending                        | [7](#7-keys-teams-limits-budgets)     | new `test/live/test_access_live.py`; in-image `ProxyAuthentication`                          |
| 8   | Key and team model access                                | VERIFIED locally                                                 | [7](#7-keys-teams-limits-budgets)     | new `test/live/test_access_live.py`                                                          |
| 9   | Rate limits and budgets                                  | VERIFIED locally; shared counters across tasks not exercised     | [7](#7-keys-teams-limits-budgets)     | new `test/live/test_access_live.py`                                                          |
| 10  | Request guard (caller credentials)                       | VERIFIED                                                         | [8](#8-request-guard)                 | `test/python/test_request_guard.py`                                                          |
| 11  | Admin UI and docs switches                               | PARTIAL: they come from SSM, not Secrets Manager (decision 29)   | [9](#9-admin-ui-docs-and-path-rules)  | `test/stack/gateway-stack.test.ts` (flags, path rules)                                       |
| 12  | `/docs`, `/redoc`, `/openapi.json` not public            | VERIFIED (not reachable off the VPN)                             | [9](#9-admin-ui-docs-and-path-rules)  | `forwards the model APIs and the health check, and no management path`                       |
| 13  | Auth0 SSO: login, logout, role mapping                   | PARTIAL: redirect and mapping proven; browser login UNTESTABLE   | [10](#10-auth0-sso-and-branding)      | in-image `AdminLogin`, role-mapping tests                                                    |
| 14  | Viewer cannot administer                                 | VERIFIED locally                                                 | [7](#7-keys-teams-limits-budgets)     | new `test_a_viewer_cannot_use_the_management_api`                                            |
| 15  | Afreximbank branding                                     | VERIFIED                                                         | [10](#10-auth0-sso-and-branding)      | `test/python/test_ui_settings.py`, stack tests                                               |
| 16  | OCR `POST /v1/ocr`: rules, limits, SSRF block, flag      | VERIFIED by tests; live call BROKEN on the POC                   | [11](#11-ocr)                         | `test/python/test_ocr_guard.py` (38), in-image `OcrGuard`                                    |
| 17  | OCR cost per page                                        | VERIFIED against the mock provider only                          | [11](#11-ocr)                         | `test/plugin_e2e.py`, `test/python/test_metrics.py`                                          |
| 18  | Dashboard: requests, latency, tokens, cost, errors       | VERIFIED                                                         | [12](#12-dashboard-and-metrics)       | `shows requests, latency, tokens, cost, errors, throttles, and fallbacks`                    |
| 19  | Dashboard: throttles, fallbacks, OCR                     | PARTIAL: widgets exist, no data point yet                        | [12](#12-dashboard-and-metrics)       | same, and `test/python/test_metrics.py`                                                      |
| 20  | Dashboard: region of model calls                         | Was MISSING; fixed in code, **needs deploy**                     | [12](#12-dashboard-and-metrics)       | new `shows the region served by model calls from the llm_request log lines`                  |
| 21  | Logging: JSON, request ID, no content                    | VERIFIED; LiteLLM's start banner is not JSON                     | [13](#13-logging)                     | `test_success_and_failure_lines_hold_no_prompt_or_response_text`                             |
| 22  | Existing VPC, private subnets, internal ALB, VPN-only    | VERIFIED                                                         | [14](#14-infrastructure)              | `test/stack/poc-shape.test.ts`                                                               |
| 23  | Route 53 records, ACM, HTTP to HTTPS                     | VERIFIED by configuration; redirect not re-run today             | [14](#14-infrastructure)              | `test/stack/poc-shape.test.ts`                                                               |
| 24  | Low-cost RDS, Valkey cache                               | VERIFIED                                                         | [14](#14-infrastructure)              | `test/stack/poc-shape.test.ts`                                                               |
| 25  | ECR only: immutable, SHA tags, scan                      | VERIFIED; the scan reports 4 High with no fix (decision 34)      | [14](#14-infrastructure)              | registry stack tests; `config.ts` refuses `latest`                                           |
| 26  | Secrets Manager and KMS                                  | PARTIAL: the Auth0 secret uses the AWS managed key (decision 33) | [14](#14-infrastructure)              | `test/stack/gateway-stack.test.ts`                                                           |
| 27  | Alarms, autoscaling, tags                                | VERIFIED; the alarm topic has no subscriber                      | [14](#14-infrastructure)              | `test/stack/cdk-nag-app.test.ts` (tags), stack tests                                         |
| 28  | No drift between the code and the stacks                 | VERIFIED at `fa041ee`                                            | [15](#15-cross-checks)                | none (a `cdk diff`)                                                                          |
| 29  | CI (`ci.yml`), CodeQL, Dependabot                        | PARTIAL: pass locally; never run on GitHub                       | [16](#16-ci-and-deployment-workflows) | `scripts/sanity-check.sh`                                                                    |
| 30  | `deploy.yml`: manual, OIDC                               | UNTESTABLE: no GitHub OIDC role exists in the account            | [16](#16-ci-and-deployment-workflows) | actionlint                                                                                   |
| 31  | Docs accurate                                            | VERIFIED after the fixes of this audit                           | [17](#17-docs)                        | markdownlint, offline link check                                                             |

## Details

### 1. Model catalog

- Code: `profiles/litellm.yaml` (5 priced entries, 59 open `bedrock/<ID>` entries, 19 Bedrock
  wildcards, 2 Gemini wildcard groups, `afxm-ocr`); `lib/routing-config.ts:38` (`BEDROCK_PREFIXES`),
  `:445` (`validateCatalog`); `docker/gateway/switchyard_gateway/catalog.py:56`, `:421`.
- Config: `GATEWAY_MODEL_<CATALOG_ID>`, `-c routingProfile`; task definition variables
  `LITELLM_CONFIG_TEXT`, `SWITCHYARD_CONFIG_TEXT` (`lib/gateway-service.ts:166`).
- Tests: `test/python/test_catalog.py` (`ValidationTests`, `ShippedCatalogTests`, `WildcardTests`,
  `OpenEntryTests`), `test/unit/routing-config.test.ts`, in-image
  `test_the_catalog_holds_one_wildcard_group_per_allowed_id_prefix`. Added:
  `ValidatorParityTests.test_the_prefix_table_is_the_same_in_both_validators` (no test compared the
  TypeScript and Python tables before).
- Runtime, every model ID against Bedrock:

  ```text
  $ aws bedrock list-inference-profiles ...; aws bedrock list-foundation-models ...
  exact ids 59 wildcards 19 by prefix {'eu': 17, 'global': 19, 'google': 3, 'minimax': 3,
    'mistral': 6, 'nvidia': 4, 'openai': 2, 'qwen': 4, 'zai': 1}
  missing: []      us.: []      global with eu twin available in account: []
  not active: [('eu.anthropic.claude-sonnet-4-5-20250929-v1:0', 'model LEGACY')]
  ```

- Runtime, local: `GET /v1/models` with the master key returns 200 with 68 names, no wildcard
  among them, and the four groups `simple`, `standard`, `complex`, `switchyard`.
- Note: one open entry is on a model AWS marks `LEGACY` (decision 32).

### 2. Gemini on Vertex AI

- Code: `catalog.py` (`apply_gemini`), `model_listing.py:31`; variables `GOOGLE_CREDENTIALS_JSON`
  (Secrets Manager), `VERTEXAI_LOCATION` (SSM).
- Tests: `GeminiValidationTests`, `ApplyGeminiTests`, in-image `GeminiWildcard`,
  `test_gemini_is_not_served_without_a_google_key`.
- Runtime, local, no key: `chat model=gemini-2.5-flash` returns `400 ... no healthy deployments`.
- Runtime, deployed: **BROKEN**. The log holds `Failed to load vertex credentials:
HTTPSConnectionPool(host='oauth2.googleapis.com' ...` (3 lines). Cause, as recorded in
  `DEPLOY.md`: both route tables of the VPC send `172.0.0.0/8` to a transit gateway, and Google's
  endpoints resolve inside that range. Fix plan: [Needs deploy](#needs-deploy), item 2.

### 3. Tiers and routing

- Code: `routing-config.ts:28` (`TIERS`), `:678` (`validateSwitchyard`);
  `switchyard_gateway/plugin.py:62`; `profiles/stage/switchyard.toml`.
- Tests: `Stage needs exactly two unique candidates in each routed group`; in-image `StageProfile`,
  `RandomProfile`; `test_stage_auth_selection_escalation_and_coding_artifacts`.
- Runtime, local, one request per group (`max_tokens: 8`), the response header names the model:

  ```text
  chat simple:        200 | x-litellm-model-name=bedrock/converse/eu.amazon.nova-micro-v1:0
  chat standard:      200 | x-litellm-model-name=bedrock/converse/eu.amazon.nova-pro-v1:0
  chat complex:       200 | x-litellm-model-name=bedrock/converse/eu.anthropic.claude-sonnet-5-5
  chat switchyard:    200 | x-litellm-model-name=bedrock/converse/eu.anthropic.claude-haiku-5-5
  chat claude-haiku:  200 | ...eu.anthropic.claude-haiku-5-5     chat claude-sonnet: 200 | ...claude-sonnet-5-5
  chat nova-lite:     200 | ...eu.amazon.nova-lite-v1:0          chat nova-pro: 200 | ...eu.amazon.nova-pro-v1:0
  chat bedrock/mistral.ministral-3-14b-instruct: 200 | ...mistral.ministral-3-14b-instruct
  POST /v1/messages nova-micro: 200          POST /v1/messages/count_tokens: 200 {"input_tokens":9}
  ```

- `bedrock/global.amazon.ergo-1.0` answered 200 with `max_tokens: 64` and 400 (`The provided
request is not valid`) with `max_tokens: 8`: the model refuses a very small limit.

### 4. Fallbacks

- Code: `profiles/litellm.yaml` `router_settings.fallbacks` (simple to standard, standard to
  complex, complex to standard, switchyard to complex then standard; `num_retries: 2`);
  `routing-config.ts:569`; `metrics.py` (`fallback_record`). The trigger is LiteLLM's router, after
  retries, on 429, 5xx, or timeout; this repository has no trigger code.
- Tests (all passed today): in-image `test_a_throttled_simple_group_is_answered_by_standard`,
  `test_a_failing_standard_group_is_answered_by_complex`,
  `test_the_routed_group_reaches_its_second_fallback`, `test_a_pinned_group_has_no_fallback`;
  proxy test `test_failing_groups_fall_back_and_metrics_are_logged_without_content`.
- Runtime: not forced against Bedrock (a real throttle cannot be produced with one small prompt).
  The `Fallbacks` metric has no data point in the POC, which matches the log: no `llm_fallback` line.

### 5. Region policy

- Code: `routing-config.ts:104` (`regionOf`), `catalog.py:288`, `lib/config.ts:729` (EU Region
  only), `lib/bedrock-policy.ts:108`.
- Tests: `refuses a global profile while the catalog holds the EU profile of the same model`,
  `test_us_profiles_other_vendors_and_embedding_models_are_refused`,
  `test/unit/bedrock-policy.test.ts`.
- Runtime: no `us.` ID in the catalog; none of the 19 `global.` entries has an `eu.` twin in the
  account (output under 1). Deployed log, 30 hours: `regions: {'eu': 75, 'global': 27}`. Local:
  `chat model=bedrock/us.anthropic.claude-3-haiku-20240307-v1:0` returns 400.
- Difference from the brief: "EU default + global fallback per model" is a catalog rule. A model
  runs in the EU or, when the EU does not offer it, on its `global.` profile. No request falls back
  from an EU profile to a global one at run time (decision 30).

### 6. Provider allowlist

- Code: rejected at synth (`routing-config.ts:358`, `:445`), at container start (`catalog.py:303`,
  `:421`), and by IAM (the task role holds Bedrock actions only).
- Tests: `test_provider_allowlist_only_the_vertex_ai_ocr_model_is_accepted`,
  `test_no_other_provider_passes_as_a_bedrock_entry_either`, in-image
  `test_a_model_outside_the_catalog_is_refused`.
- Runtime, local (no model call is made; all `400 ... There are no healthy deployments`):
  `gpt-4o`, `openai/gpt-4o`, `azure/gpt-4`, `mistral/mistral-large-latest`.
- Runtime, IAM: `aws iam get-role-policy --role-name afxm-llm-gateway-poc-task` shows three
  statements, all `bedrock`, and `marketplace actions: False`.

### 7. Keys, teams, limits, budgets

- Code: LiteLLM built-ins; this repository configures them. Master key: `gateway-service.ts:117`
  (secret), `:475`, `docker/gateway/start.sh:6`. Counters: `lib/cache.ts:67` (Valkey). Keys, teams,
  and spend: RDS.
- Tests: none existed for model access, limits, budgets, or the viewer role. Added
  `test/live/test_access_live.py` (opt-in, `RUN_LIVE_TESTS=1`; 5 tests, passed against the local
  gateway).
- Runtime, local:

  ```text
  no key GET /v1/models: 401 "Authentication Error, No api key passed in."
  bad key GET /v1/models: 401          no key POST chat: 401          no key GET /key/list: 401
  key models=[nova-micro], rpm_limit=1:
    -> claude-haiku: 403 key_model_access_denied "This key can only access models=['nova-micro']"
    -> nova-micro #1: 200        -> nova-micro #2: 429 "Rate limit exceeded ... Limit type: requests", retry-after=60
    -> GET /key/list: 403        -> POST /key/generate: 401
  key max_budget=1e-07: #1 200, then 429 budget_exceeded "Current cost: 1.68e-06, Max budget: 1e-07"
  team models=[nova-micro], key in team: -> claude-haiku: 403 team_model_access_denied; -> nova-micro: 200
  user role internal_user_viewer, its key: POST /key/generate 401, /team/new 401, /user/new 401,
    /model/new 403, GET /global/spend/logs 401, POST /key/delete 401
  ```

- Not exercised: the same limits counted across two tasks through Valkey (the POC runs one task,
  and the local gateway has no Valkey), and a re-run against the deployed endpoint.

### 8. Request guard

- Code: `switchyard_gateway/request_guard.py:28`, `plugin.py:97`.
- Tests: `test/python/test_request_guard.py` (7), in-image `RequestBodyCredentials`.
- Runtime, local:

  ```text
  api_key in body:  400 "Rejected Request: api_key is not accepted; the gateway signs every call with its task role"
  aws key nested:   400 "Rejected Request: extra_body.aws_secret_access_key is not accepted; ..."
  ```

### 9. Admin UI, docs, and path rules

- Code: `gateway-service.ts:48` (`LITELLM_SURFACE_FLAGS`, all `False`), `:449` (one SSM parameter
  each, injected through the task definition's `secrets`); path rules `:33`, `:347` to `:384`.
- Tests: stack tests for the flags and `forwards the model APIs and the health check, and no
management path`; `test/python/test_smoke.py::test_api_paths_match_the_load_balancer_rule`.
- Runtime, deployed configuration:

  ```text
  $ aws ssm get-parameters --names /afxm-llm-gateway/poc/DISABLE_ADMIN_UI ... (String)
  DISABLE_ADMIN_UI False   NO_DOCS False   NO_REDOC False   NO_OPENAPI False
  $ aws elbv2 describe-rules ...
  5  redirect  / | llm-dashboard.poc.afreximbank.net
  10 forward   /v1/messages/count_tokens,/health/liveliness,/v1/messages,/v1/chat/completions,/v1/models
  11 forward   /v1/ocr
  20 forward   source 10.166.0.0/16,172.0.0.0/8
  default      fixed-response 404
  ```

- Negative, from a network outside the allowed ranges (this machine without the VPN):

  ```text
  https://llm-gateway.poc.afreximbank.net/health/liveliness -> 000 (Connection timed out after 8006 ms)
  https://llm-dashboard.poc.afreximbank.net/docs            -> 000 (Connection timed out after 8004 ms)
  ```

- Differences from the brief:
  - The four switches are SSM parameters, as `README.md` and `DEPLOY.md` say. The task receives
    them the same way as a secret (the `secrets` block), but the store is not Secrets Manager
    (decision 29).
  - In the POC `adminCidr` equals `allowedCidr`, so every allowed network reaches `/docs` and the
    Admin UI. The internal load balancer and its security group are what keep them off the
    internet (decision 31).

### 10. Auth0 SSO and branding

- Code: `gateway-service.ts:520` to `:578` (`GENERIC_*`, role mapping to `proxy_admin` and
  `internal_user_viewer`, `PROXY_LOGOUT_URL`, `ALLOWED_EMAIL_DOMAINS`); `catalog.py:170`
  (`apply_login_policy`); branding `gateway-service.ts:55`, `ui_settings.py`.
- Tests: in-image `test_the_admin_role_claim_maps_to_proxy_admin`,
  `test_a_payload_without_the_admin_role_maps_to_the_viewer_role`, `AdminLogin` (4);
  `LoginPolicyTests`; stack tests for the parameters.
- Runtime, local: `GET /sso/key/generate` returns `303` to `id.uat.afreximbank.net/authorize`;
  `GET /get_image` returns `200 image/png` (the logo rendered from `assets/brand/afrxm.svg`); the
  start log has `ui_settings_applied {"enable_chat_ui": true}`.
- Runtime, deployed configuration: `GENERIC_ROLE_MAPPINGS_DEFAULT_ROLE = internal_user_viewer`,
  `AUTO_REDIRECT_UI_LOGIN_TO_SSO = true`; the client ID and secret come from the secret
  `afxm-llm-gateway/poc/auth0`.
- UNTESTABLE here: a real login and logout need a browser and a staff account, and the Auth0
  application and role could not be read (expired CLI session). What a viewer may do was proven
  with a key of that role (section 7), not with a signed-in viewer.

### 11. OCR

- Code: `switchyard_gateway/ocr_guard.py:43` (parameters), `:45` (types), `:34` (limits), `:105`
  (access), `:137` and `:149` (public address, URL), `:235`, `:262`; `ocr.py:42` (503), `:67`
  (download); `plugin.py:112`; cost `catalog.py:112`, `metrics.py:190`. Variables `OCR_ENABLED`,
  `OCR_VERTEX_LOCATION`, `OCR_MAX_FILE_MB`, `OCR_MAX_PAGES` (SSM; deployed values `true`, `15`,
  `100` read today).
- Tests: `test/python/test_ocr_guard.py` (38); in-image `OcrGuard`:
  `test_disabled_answers_404_before_anything_else`,
  `test_a_router_without_the_ocr_group_answers_503_not_configured`,
  `test_a_key_without_the_group_gets_403`,
  `test_a_host_that_resolves_to_a_private_address_is_refused_without_a_request`,
  `test_a_redirect_away_from_https_is_refused`, `test_an_oversized_download_is_refused`; proxy
  tests for a base64 request, a multipart upload, and the per-page cost header.
- Runtime, local, no Google key:

  ```text
  POST /v1/ocr: 503 "OCR is not configured on this gateway: no Google service-account key is stored."
  chat model=afxm-ocr: 400 "The model afxm-ocr answers on /v1/ocr only."
  ```

- Runtime, deployed: the rules run (one `ocr_request` line in the log), but a real OCR call times
  out for the same reason as Gemini. **BROKEN** until the egress fix is deployed.
- Not proven outside tests: the MIME, size, page, and SSRF refusals with a served OCR group, and
  the cost per page from a real Vertex AI answer.

### 12. Dashboard and metrics

- Code: `lib/observability.ts:239` (dashboard), `:112` (alarms), `:329` (new log query widget);
  `switchyard_gateway/metrics.py` (`DIMENSION_SETS`, `record`, `ocr_record`). Metric and dimension
  names are the same on both sides.
- Tests: `shows requests, latency, tokens, cost, errors, throttles, and fallbacks`; new `shows the
region served by model calls from the llm_request log lines`; `test/python/test_metrics.py`.
- Runtime, deployed, 30 hours (CloudWatch metrics against the log lines they come from):

  ```text
  $ aws cloudwatch get-metric-statistics --namespace AfxmLlmGateway --metric-name <name> --statistics Sum ...
  Requests 107   Errors 33   Throttles 0   CostUSD 0.003804932   InputTokens 1613   OutputTokens 947
  log lines (llm_request): 102, cost sum 0.003805, in 1613, out 947, all 102 with a request_id
  ```

  Cost and tokens are equal. The request count differs by 5 because the metric window started on
  the hour and the log window 30 hours back to the minute.

- Runtime, local, spend log against the metric lines of the same 33 requests:

  ```text
  LiteLLM_SpendLogs: 33 rows, spend 0.00028240, completion tokens 88
  llm_request lines: spend 0.0002824, output tokens 88
  per request: claude-sonnet 0.0000902, standard 0.00003864, simple 0.00000168 in both
  ```

  Input tokens differ (206 in the spend log, 178 in the metric lines): LiteLLM stores an estimated
  prompt size for refused requests, and the metric line reports 0 for them.

- Region: `Region` is a field of each `llm_request` line and a metric dimension for OCR only, so
  the dashboard had no region view of model calls. Fixed with a table widget over the log group
  (no new metric, no extra cost). The query was run against the deployed log group:

  ```text
  {'Region': 'eu', 'requests': '75', 'errors': '22', 'input_tokens': '971', 'output_tokens': '590', 'cost_usd': '0.002947'}
  {'Region': 'global', 'requests': '27', 'errors': '6', 'input_tokens': '642', 'output_tokens': '357', 'cost_usd': '0.0008582'}
  ```

- No data yet: throttles, fallbacks, and the OCR widgets (none has happened successfully).

### 13. Logging

- Code: `profiles/litellm.yaml` (`json_logs: true`, `turn_off_message_logging: true`), enforced by
  `routing-config.ts:624` and `catalog.py:555`; request ID in `metrics.py:165`.
- Tests: `test_success_and_failure_lines_hold_no_prompt_or_response_text`, in-image
  `test_a_refused_request_is_measured_without_the_caller_text`, the proxy test named under 4.
- Runtime, deployed, 3,000 log lines: no line holds `"messages"`, `"content"`, `"prompt"`,
  `"document"`, or a PDF data URI.
- Runtime, local: every prompt carried the marker `audit-marker-7731`.
  `grep -c audit-marker-7731` over the 290 container log lines returns 0, and the spend rows hold
  `messages {}` and `response {}`.
- Limit: 180 of the 3,000 deployed lines are not JSON. They are LiteLLM's start banner (the list
  of model groups), printed before its JSON logger is set up.

### 14. Infrastructure

- Code and tests: `lib/network.ts:80` (import), `gateway-service.ts:272` (internal),
  `lib/database.ts:84`, `lib/registry-stack.ts:40`, `lib/cache.ts:67`, `bin/app.ts:38` (tags);
  `test/stack/poc-shape.test.ts`, `test/stack/cdk-nag-app.test.ts`.
- Runtime (read-only calls, today):

  ```text
  load balancer   internal, subnets subnet-088fe1d38066f9267 + subnet-0ebf82338e80b8c46 (MapPublicIpOnLaunch False)
  listeners       80 redirect HTTP_301; 443 ELBSecurityPolicy-TLS13-1-2-PQ-2025-09, default 404
  security group  80 and 443 from 10.166.0.0/16, 172.0.0.0/8 only
  service         ACTIVE 1/1 COMPLETED, assignPublicIp DISABLED, task HEALTHY
  DNS             llm-gateway / llm-dashboard .poc.afreximbank.net -> alias to the internal load balancer (10.166.x)
  certificate     *.poc.afreximbank.net ISSUED, until 2027-02-27
  database        db.t4g.micro, PostgreSQL 17.11, 20 GB (max 50), single-AZ, not public, encrypted, deletion protection, 7-day backup
  cache           valkey cache.t4g.micro, transit and at-rest encryption, AUTH token
  registry        afxm-llm-gateway/gateway IMMUTABLE, scanOnPush True, KMS; tags 9e5a808, aedb351, fa041ee
  alarms          8, all OK: daily-cost, database-cpu, database-storage, fallback-failures, http-5xx, latency, throttles, unhealthy-tasks
  autoscaling     1 to 3 tasks, CPU 60 %, memory 75 %
  tags            Project=afxm-llm-gateway, Env=poc, Environment=poc (read from the ECS service)
  WAF             none (enableWaf=false, the owner's decision)
  ```

- Findings:
  - ECR basic scan of `fa041ee`: `HIGH 4, MEDIUM 24, LOW 12`. The four are one CVE
    (`CVE-2026-84243`) in the glibc packages `2.44-r6`. The image built today has the same package,
    and Trivy (which fails only on a finding with a fix) passes: no fixed package exists yet
    (decision 34).
  - The secret `afxm-llm-gateway/poc/auth0` has no customer managed key. `scripts/auth0-setup.sh`
    creates it before the stack exists, so it uses the AWS managed key (decision 33).
  - The alarm topic has 0 subscriptions (`alarmEmail` is not set).
  - `allowedCidr` includes `172.0.0.0/8`, which is wider than the private range `172.16.0.0/12`.

### 15. Cross-checks

- Image: the running task reports `gateway:fa041ee`,
  `sha256:4d601d677b506ddd3625b6661762fa165a8334e196b9c3207835bd7884bf417e`. ECR reports the same
  digest for the tag, and `fa041ee` is a commit of this branch. `lib/` has no public registry
  reference: the task pulls from the account's ECR only. `ghcr.io` (LiteLLM base) and
  `public.ecr.aws` (Rust builder) are read at build time, pinned by digest.
- Drift: `make diff ENV=poc TAG=fa041ee` at `c7a79f3` printed `There were no differences` for both
  stacks. At the current commit it shows one change, the dashboard widget of this audit.
- Task settings: the 11 environment names and 34 `secrets` names of task definition revision 3
  match `lib/gateway-service.ts` (covered by the diff above).
- Environment variables, differences only:
  - Read by `start.sh` and not set by the stack, on purpose: `PROXY_ADMIN_ID`,
    `UI_LOGO_PATH_DARK`, `DB_SSLMODE` (default `require`), `GATEWAY_SKIP_CATALOG_CHECK` (tests).
  - Set and not documented before this audit: `TRUSTED_PROXY_CIDRS`, `REDIS_HOST`, `REDIS_PORT`,
    `REDIS_SSL`, `REDIS_PASSWORD`. Now in `README.md`.
- Context keys: `lib/config.ts` reads 56. `README.md` lists the common ones and points to
  `DEPLOY.md` for the private shape; `redisNodeType` and `litellmLicenseSecretName` were missing
  from `CLAUDE.md` and are added. `envs/poc.sh` and the workflows pass no unknown key.
- Docs commands run today: `make diff`, `make bump-dry`, `scripts/sanity-check.sh`,
  `yarn validate:profile`, compose `up` and `down`, the in-image and proxy tests.

### 16. CI and deployment workflows

- Code: `.github/workflows/ci.yml` (jobs `verify`, `shell`, `docker`, `secrets`, `docs`,
  `workflows`), `codeql.yml` (JavaScript/TypeScript, Python, Actions; weekly), `deploy.yml`
  (`workflow_dispatch` only, default `diff`, GitHub environment, `id-token: write`),
  `.github/dependabot.yml` (npm, github-actions, docker, docker-compose, pip). Every action is
  pinned to a commit SHA.
- Runtime: `scripts/sanity-check.sh` ran the same checks here: `All 21 checks passed (0 skipped)`.
- Not proven: `gh run list` returns no run, so no workflow has run on GitHub. The account has no
  GitHub OIDC provider (`aws iam list-open-id-connect-providers` lists an EKS provider only), so
  `deploy.yml` cannot assume a role yet. `deploy.yml` has no variable for `enableRedis`,
  `redisNodeType`, or the OCR keys; their defaults apply (decision 35).

### 17. Docs

Fixed in this audit: `README.md` (cache and trusted-proxy variables; `desiredCount` minimum is 1,
not 2; the region table on the dashboard), `CLAUDE.md` (the `Env` tag, two context keys, the bump
targets). `README.md`, `DEPLOY.md`, `RUNBOOK.md`, and `SECURITY.md` name no script, path, or make
target that does not exist. The counts they state were checked against the code: 19 wildcards, 59
open models, 8 alarms.

## Needs deploy

Nothing below was applied. Each needs the owner's go-ahead.

1. **Dashboard region table** (commit `1b76d69`). `make diff ENV=poc TAG=fa041ee` shows one
   change, `AWS::CloudWatch::Dashboard` (in place, no other resource). Apply with
   `make deploy ENV=poc TAG=fa041ee CONFIRM=deploy`.
2. **Gemini and OCR egress** (built earlier, opt-in). `OWN_EGRESS=1 make deploy ENV=poc ...` adds
   the stack's own subnets and NAT gateway. Blocked on one Elastic IP: the account uses 5 of 5
   (quota `L-0263D0A3`).
3. **Image rebuild** when Wolfi publishes a glibc fix for `CVE-2026-84243` (`make release`).

After 1 and 2, run again with the VPN connected: `scripts/smoke-test.sh`,
`RUN_LIVE_TESTS=1 ... test/live` (including `test_access_live.py` and `test_ocr_live.py`), a
browser login and logout as an administrator and as a viewer, and the OCR refusals.

## Open decisions

The numbers continue the list in `AUDIT.md`, which holds the same items.

- **29. Switch storage.** The brief says the four UI and docs switches come from Secrets Manager;
  they are SSM parameters. Default: keep SSM (they are not secrets, and an SSM parameter costs
  nothing).
- **30. Global fallback.** No request falls back from an EU profile to a global one. Default: keep
  the static rule, so no call leaves the EU unless its model is offered nowhere else.
- **31. Admin network.** `adminCidr` equals `allowedCidr` in the POC. Default: unchanged;
  recommended: a narrower admin range.
- **32. Legacy model.** `bedrock/eu.anthropic.claude-sonnet-4-5-20250929-v1:0` is `LEGACY` in
  Bedrock. Default: keep it listed until AWS sets an end date.
- **33. Auth0 secret key.** Default: the AWS managed key. To use the stack's key, re-create the
  secret with `--kms-key-id` after the first deployment.
- **34. glibc finding.** Default: accept until a fixed package exists, then rebuild.
- **35. GitHub workflows.** The OIDC role, the first CI run, and the missing `deploy.yml`
  variables.
- **36. Deployed re-run.** Connect the VPN and renew the Auth0 CLI session, then re-run the
  deployed checks listed under "Needs deploy".

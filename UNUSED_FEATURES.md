# LiteLLM and Switchyard features this gateway does not use

Checked on December 9, 2026, at commit `7fd518e`.

Sources:

- LiteLLM: the gateway settings in `profiles/litellm.yaml`, the listener rules in `lib/gateway-service.ts`, and general knowledge of LiteLLM. The list was not checked line by line against the LiteLLM documentation of the pinned version.
- Switchyard: the code of the pinned release, read inside the local image `afxm-llm-gateway:local` (`switchyard_litellm/configuration/loader.py` and `switchyard.libsy.algorithms`).
- Versions: the release lists of `BerriAI/litellm` and `NVIDIA-NeMo/Switchyard` on GitHub.

Sign-in and users stay under Auth0, so the LiteLLM features for identity (JWT authentication, SCIM, SSO user limits) are left out of this document.

## Versions

| Component  | Pinned here                  | Latest stable upstream        | Up to date |
| ---------- | ---------------------------- | ----------------------------- | ---------- |
| Switchyard | `v0.4.0` (commit `5386e20`)  | `v0.4.0` (November 23, 2026)  | Yes        |
| LiteLLM    | `v1.102.4` (October 8, 2026) | `v1.113.0` (December 8, 2026) | No         |

LiteLLM is the last patch of the 1.102 line, and eleven minor versions behind the newest. That is deliberate for now: the Switchyard plugin declares `litellm==1.102.0`, on its `main` branch as well as in `v0.4.0`, so no Switchyard release targets a newer LiteLLM. LiteLLM also publishes patches on a 1.108 line (`v1.108.28`, December 8, 2026).

Moving LiteLLM is a manual upgrade (`CONTRIBUTING.md`, "Bumping pinned images and packages"): the digest, the build-time version assert, and the CVE patch list move together, and the wrapper code that depends on LiteLLM internals (`model_listing.py`, `PROXY_FIELDS` in `ocr.py`, `ui_settings.py`) must be checked again.

## What is enabled today

`profiles/litellm.yaml` sets:

- `router_settings`: the Switchyard plugin, `fallbacks` for the four groups, `num_retries: 2`, `retry_after: 1`, `allowed_fails: 3`, `cooldown_time: 30`;
- `litellm_settings`: the routing and metrics callbacks, `drop_params`, `request_timeout: 600`, `json_logs`, `turn_off_message_logging`;
- `general_settings`: `master_key`, `store_model_in_db: false`, `store_prompts_in_spend_logs: false`, `disable_env_credential_login: true`.

Virtual keys, teams, budgets, rate limits, spend tracking, and the Admin UI work through the database. Valkey holds the shared rate-limit, budget, and spend counters.

## LiteLLM: off, and free to turn on

| Feature                                                               | State here                                                                                             |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Response caching (`cache: true`)                                      | Off. Valkey holds counters only.                                                                       |
| Guardrails (Bedrock Guardrails, PII masking, prompt-injection checks) | None configured. Only the gateway's own request guard runs, which rejects caller-supplied credentials. |
| `context_window_fallbacks`, `content_policy_fallbacks`                | Not set; only the general `fallbacks`.                                                                 |
| Routing strategies (least busy, latency based, usage based)           | Not used; Switchyard chooses the model.                                                                |
| Background model health checks (`background_health_checks`)           | Off.                                                                                                   |
| Alerting (Slack or email on budgets, slow or failed calls)            | Off. CloudWatch alarms cover the service; their topic has no subscriber.                               |
| Third-party logging (Langfuse, OpenTelemetry, Datadog, S3)            | None; only the CloudWatch metrics callback.                                                            |
| Global parallel-request limit, default limits per key or user         | Not set. Limits exist only on the keys and teams an administrator creates.                             |
| MCP gateway, pass-through endpoints, prompt management                | Not configured.                                                                                        |

## LiteLLM: blocked by the load balancer or the catalog

- The load balancer forwards only `/v1/chat/completions`, `/v1/messages`, `/v1/messages/count_tokens`, `/v1/models`, `/health/liveliness`, and `/v1/ocr` for API clients. Embeddings, the Responses API, images, audio, rerank, batches, files, and realtime are reachable only from the admin network.
- The catalog validators reject embedding models, so an embeddings request fails from the admin network too.

## LiteLLM: off by decision

- Models editable in the Admin UI (`store_model_in_db`).
- Prompts in spend logs, and message logging.
- Client-supplied credentials.
- Any provider other than Amazon Bedrock and Vertex AI.

## LiteLLM: needs an Enterprise licence

The stack can pass a licence (`litellmLicenseSecretName`); none is set. Without one these stay unavailable:

- audit logs;
- tag-based budgets;
- key rotation;
- IP allow-lists per key;
- the Prometheus metrics endpoint.

## Switchyard: what is used

The default profile (`profiles/stage/switchyard.toml`) runs the Stage algorithm with `picker = "efficient_first"`, `confidence_threshold = 0.5`, `recent_window = 3`, and `only_on_wrong_signal_escalation = true`. The other profile (`profiles/random/switchyard.toml`) runs Random with `weights = [0.5, 0.5]`.

## Switchyard: supported by the plugin, not set

The plugin and both validators of this repository accept these keys; no profile sets them.

| Setting                                            | Effect                                                                                                                     |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `escalation_note`, `deescalation_note`             | Text added to the request when Stage moves a conversation to the other model. `deescalation_note` needs `escalation_note`. |
| `capable_system_prompt`, `efficient_system_prompt` | A separate system prompt for each model role.                                                                              |
| `picker = "capable_first"`                         | Start on the stronger model and step down. The gateway starts on the cheaper one.                                          |
| `seed` (Random only)                               | Reproducible random choices.                                                                                               |

## Switchyard: in the library, not exposed by the LiteLLM plugin

Using any of these means writing wrapper code in `docker/gateway/switchyard_gateway/`; a setting cannot turn them on.

- `llm_classifier`: a model classifies each request to choose the target.
- `llm_task_classifier`: routing by task capability.
- The optional LLM-classifier fallback of `stage_router`, for when its signals do not decide.
- `switchyard.translation`: translation between OpenAI and Anthropic wire formats. LiteLLM already does this.
- `noop`: a reference algorithm with no routing.

One limit comes from Stage itself: a routed group holds exactly two models, so one group cannot step through three.

## Suggested first steps

1. `context_window_fallbacks` between the tier groups (also gap 2 in `GAP_ANALYSIS.md`).
2. Default limits per key, so a new key is never unlimited.
3. Bedrock Guardrails, if prompts or answers need content rules.
4. A subscriber on the alarm topic (open decision in `AUDIT.md`).

Items 1 to 3 change `profiles/litellm.yaml` and need a deployment; none is applied.

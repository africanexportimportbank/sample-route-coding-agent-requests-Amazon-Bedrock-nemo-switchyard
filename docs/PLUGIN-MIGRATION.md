# Migration notes

This page records two changes of design: the upstream sample's move from a standalone Switchyard server to the LiteLLM plugin, and this repository's rework of that sample into the Afreximbank gateway. Use it to update clients, scripts, and habits that date from an earlier design.

## From the upstream sample to this gateway

There is no in-place upgrade. The stack has a new name, a new network layout, and a database, and nothing from this design has been deployed yet. Deploy it as a new stack with the steps in the [README](../README.md#deploy), and delete any stack of the upstream sample separately.

| Upstream sample                                                    | This gateway                                                                                            |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| Stack `SwitchyardGateway`                                          | Stack `AfxmLlmGateway-<envName>` (default `poc`), tagged `Project=afxm-llm-gateway`                     |
| `profiles/<name>/litellm.yaml` and `switchyard.toml`               | One catalog, `profiles/litellm.yaml`; `profiles/<name>/switchyard.toml` holds the selection policy only |
| Global and in-Region model IDs (Claude Opus 5.5, Nemotron 3 Super) | EU inference profiles only: Claude Sonnet 5.5, Claude Haiku 5.5, Nova Pro, Nova Lite, Nova Micro        |
| `"model": "switchyard"` plus one baseline group per routed model   | `switchyard`, the tier groups `simple`, `standard`, `complex`, and one pinned group per catalog entry   |
| Baseline groups `claude-opus-5-5`, `nemotron-super-3-120b`         | Pinned groups `claude-sonnet`, `claude-haiku`, `nova-pro`, `nova-lite`, `nova-micro`                    |
| Only `switchyard` may hold more than one model                     | Every group with two or more models is routed; Stage needs exactly two in each                          |
| No fallbacks                                                       | `router_settings.fallbacks` between groups, required by validation                                      |
| `PRICES` table edited by hand in `bench/run.py`                    | Prices in the catalog; the bench, the dashboard, and the spend figures read them                        |
| One shared master key, no database                                 | PostgreSQL; per-user keys, teams, and budgets; the master key is for administration                     |
| Admin UI and API docs switched off; three paths forwarded          | Admin UI and API docs on, for `adminCidr` only, with Auth0 sign-in; five API paths for `allowedCidr`    |
| `/v1/messages` not forwarded                                       | `/v1/messages` and `/v1/messages/count_tokens` forwarded, for Claude Code                               |
| One Fargate task                                                   | At least two tasks in two Availability Zones, with autoscaling                                          |
| Region from the caller's AWS profile                               | Region from the configuration: `eu-west-1` unless `-c region=<EU Region>`                               |
| Settings as plain task environment variables                       | Settings as SSM parameters under `/afxm-llm-gateway/<envName>/`, secrets from Secrets Manager           |
| Image tag `switchyard-litellm:local`, without Node.js              | Image tag `afxm-llm-gateway:local`, with Node.js and `openssl` for the Prisma migrations                |
| `-c retainLegacyLogs=true`                                         | Removed. The setting is no longer read                                                                  |
| Synth warning `switchyard-gateway:plain-http-listener`             | `afxm-llm-gateway:plain-http-listener`                                                                  |

What to change on the client side:

- Replace `claude-opus-5-5` and `nemotron-super-3-120b` with a group from the catalog. `GET /v1/models` lists the groups a key may use.
- Stop sharing the master key. Create a key per user or application; see [Use the gateway](../README.md#use-the-gateway).
- Bench commands name the new groups, for example `python3 bench/run.py --routes switchyard claude-sonnet claude-haiku`. Without `--routes`, the runner compares every group the gateway lists.
- Results recorded with the sample's models (see the older sections of the [validation record](VALIDATION.md)) do not describe this catalog.

What stayed the same:

- The response header `x-litellm-model-name` names the model that answered; the response body's `model` is the group.
- Stage reads the conversation. Keep the full history, including tool calls and results, in each request. A session ID does not replace it.
- The wrapper `switchyard_gateway.configured.ROUTING_PLUGIN` is the only routing plugin, registered in `router_settings.plugins` and in `litellm_settings.callbacks`. The metrics callback `switchyard_gateway.metrics.METRICS` is now registered beside it.
- The image pins Switchyard source revision `5386e20657a9a5e43bf6e4ba1895c1db5b68ea23` (the v0.4.0 release) and LiteLLM 1.102.4. The source archive has a checksum in the Dockerfile. The plugin is experimental and depends on source-only APIs; do not substitute a published package without verifying compatibility.

## Earlier: from the standalone server to the LiteLLM plugin

This happened in the upstream sample, before the fork. It is kept for readers who still hold scripts from that time.

| Standalone-server sample                                  | Plugin sample                                        |
| --------------------------------------------------------- | ---------------------------------------------------- |
| `model: task`, `execution`, or another server route       | A model group name, such as `switchyard`             |
| `config/litellm.yaml` and server `config/switchyard.toml` | Files under `profiles/`                              |
| `x-model-router-selected-model`                           | `x-litellm-model-name`                               |
| Server on port 8080 forwards to LiteLLM                   | The load balancer targets LiteLLM on port 4000       |
| Task and Composite judge calls                            | Stage or Random, selected at deployment              |
| Server session statistics                                 | Usage and selected model recorded from each response |

Remove old route IDs from clients, and update scripts that read the old header or the statistics endpoints. Benchmark results from that time describe the standalone-server implementation.

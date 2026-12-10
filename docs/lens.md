# LiteLLM Lens in this gateway

[LiteLLM Lens](https://docs.litellm.ai/docs/proxy/lens) shows usage and agent traces in the
dashboard. It is optional (`enableLens`, off by default) and on in the POC since December 10, 2026.
This file is the design summary. `RUNBOOK.md`, "LiteLLM Lens", has the operations, `DEPLOY_PLAN.md`
the comparison of the options and the cost, and `docs/status.md` the evidence from the POC.

## Parts

| Part        | Image                                                                          | Where it runs                               |
| ----------- | ------------------------------------------------------------------------------ | ------------------------------------------- |
| Lens        | `ghcr.io/berriai/lens:0.15.0`, mirrored by digest (`docker/lens/`)             | One ECS task on one EC2 instance, port 4318 |
| ClickHouse  | `clickhouse/clickhouse-server:26.9.6.6`, by digest (`docker/lens/clickhouse/`) | The same task; reached on `127.0.0.1` only  |
| The gateway | LiteLLM 1.113.1, which has the Lens adapter and the page `/ui/lens/`           | The Fargate service                         |

Lens is one service. The gateway calls it (`LITELLM_LENS_URL`) through a load-balancer listener on
port 4318 that admits only the gateway tasks, and signs its calls with two shared secrets
(`LITELLM_LENS_SERVICE_TOKEN`, `LENS_GATEWAY_SECRET`). The browser never reaches Lens: the gateway
serves `/ui/lens/` and proxies `/lens/*` with the dashboard session, so sign-in is the dashboard's
(Auth0). Lens calls the gateway only for its own model calls, with a virtual key the gateway
creates when an administrator first opens Lens (`lens-models-...`, the default key limits).

## What Lens stores

| Data                                         | Stored? | Notes                                                                                    |
| -------------------------------------------- | ------- | ---------------------------------------------------------------------------------------- |
| One spend record for each model call         | Yes     | Key, team, user, model, tokens, cost, times, request metadata. No messages, no answer    |
| Agent traces (`POST /v1/traces`, `/v1/logs`) | No      | They carry prompts and replies. The gateway answers `403` unless `lensStoreContent=true` |
| Lens's own state                             | Yes     | Settings, jobs, the cost of its own model calls                                          |

Everything is kept for `lensRetentionDays` (default 14), a time-to-live on every table. A key or
team can opt out of the spend export with the metadata `lens_enabled: false`.

## Storage and backup

ClickHouse writes to its own encrypted gp3 volume, which is not deleted with the instance. Amazon
Data Lifecycle Manager takes a snapshot every day at 01:00 UTC and keeps seven. `lensDataSnapshotId`
creates the volume from a snapshot (a restore). `RUNBOOK.md` has the steps.

## What does not work, and why

Lens asks for four model roles before it analyses anything in the background: embedding,
efficient, smart, and **decision**. The decision role needs a model that serves LiteLLM's Decisions
API (`POST /v1/decisions`). LiteLLM 1.113.1 implements that API for 23 providers; Amazon Bedrock
and Vertex AI are not among them (`Unknown Decisions provider 'bedrock'`). The gateway allows
Bedrock and Vertex AI only, so:

- work breakdowns, potential skills, and background analysis are off;
- an investigation created through the API stays `queued` (Lens 0.15.0 has no page for them);
- signals with a chat model as the judge call the gateway but did not classify a trace in the
  local test, and they need agent traces, which are off.

The Lens overview shows the banner "Set up your models ... Decision model required". It is Lens's
own page, mirrored unchanged, and nothing behind it fails. Adding a provider for that one role is
an open decision (`AUDIT.md`).

## Settings

| Context key                            | Default           | Meaning                                                       |
| -------------------------------------- | ----------------- | ------------------------------------------------------------- |
| `enableLens`                           | `false`           | Adds Lens to the stack. Needs `lensAmiId` and `arm64`         |
| `lensAmiId`                            | none              | The pinned Amazon ECS-optimized Amazon Linux 2023 arm64 image |
| `lensStoreContent`                     | `false`           | Accept agent traces, with their prompts and replies           |
| `lensRetentionDays`                    | `14`              | Days Lens keeps its data (1 to 365)                           |
| `lensInstanceType`, `lensDataVolumeGb` | `t4g.large`, `30` | The instance and its data volume                              |
| `lensDataSnapshotId`                   | none              | Create the data volume from this snapshot                     |

Locally: `scripts/lens-env.sh` writes `.env.lens` (generated secrets, never printed), then
`docker compose --env-file .env.local --env-file .env.lens --profile lens up --wait`.

## Upgrading Lens

The two pins move by hand and together: `docker/lens/Dockerfile` to the new Lens release, and
`docker/lens/clickhouse/Dockerfile` to the ClickHouse release and the two configuration files of
that release's `deploy/lens/compose.yaml`. Check the LiteLLM version the release needs, wait one
day after its publication, start the Compose profile on the existing local data (Lens migrates
its tables at start), and run the checks of `docs/status.md`.

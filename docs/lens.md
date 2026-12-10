# LiteLLM Lens in this gateway

[LiteLLM Lens](https://docs.litellm.ai/docs/proxy/lens) shows usage and agent traces in the
dashboard. It is optional (`enableLens`, off by default) and on in the POC since December 10, 2026.
This file is the design summary. `RUNBOOK.md`, "LiteLLM Lens", has the operations,
`docs/deploy-plan-lens.md` the comparison of the options and the cost, and `docs/status.md` the
evidence from the POC. The POC stack of December 10, 2026 still runs Lens and ClickHouse as two
containers of one task; the two services below are the current code, not deployed yet
(`DEPLOY_PLAN.md`).

## Parts

| Part        | Image                                                                          | Where it runs                                                                     |
| ----------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| Lens        | `ghcr.io/berriai/lens:0.15.0`, mirrored by digest (`docker/lens/`)             | ECS service `llm-lens`: one task on the EC2 instance, port 4318                   |
| ClickHouse  | `clickhouse/clickhouse-server:26.9.6.6`, by digest (`docker/lens/clickhouse/`) | ECS service `llm-clickhouse`: one task on the same instance, port 8123, Lens only |
| The gateway | LiteLLM 1.113.1, which has the Lens adapter and the page `/ui/lens/`           | ECS service `llm-gateway` on Fargate                                              |

## Two services on one instance

`llm-lens` and `llm-clickhouse` are two ECS services with one task each, both placed on the one
EC2 instance of the cluster (`lensInstanceType`, default `t4g.large`).

- **Names.** Service, container, and the start of the task family and log group are the same
  word: `llm-lens` (`llm-lens-<envName>`, `/afxm-llm-gateway/<envName>/llm-lens`) and
  `llm-clickhouse` likewise.
- **How Lens finds ClickHouse.** `llm-clickhouse` registers its task in an AWS Cloud Map private
  namespace, `<envName>.afxm-llm-gateway.internal`, as an A record with a time-to-live of 10
  seconds. Lens connects to `llm-clickhouse.<envName>.afxm-llm-gateway.internal:8123`. The name
  resolves inside the VPC only.
- **Who reaches ClickHouse.** Its task has its own security group, which admits port 8123 from the
  security group of the Lens task and from nothing else. No load balancer points at it.
- **Network interfaces.** Both tasks use the `awsvpc` network mode, so each takes one network
  interface of the instance. A `t4g.large` has three: the instance's own and one for each task.
  There is no room for a third task, and none for a second copy of either during a deployment: a
  deployment stops the old task before it starts the new one. A smaller instance type with two
  interfaces cannot run both.
- **Start and restart.** The Lens service is created after the ClickHouse service. Lens exits
  when ClickHouse does not answer; its container has a restart policy (at most one restart every
  60 seconds), so it comes back by itself after a restart of ClickHouse, without a new task.
- **Data.** Only `llm-clickhouse` mounts the data volume (host path `/var/lib/lens-clickhouse`).

Fixed service names mean CloudFormation cannot replace one of these services in place;
`RUNBOOK.md`, "Replacing an ECS service", has the steps.

## How the gateway reaches Lens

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

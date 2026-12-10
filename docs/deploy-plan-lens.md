# Deployment plan: LiteLLM 1.113.1 and LiteLLM Lens

> The plan of the Lens deployment of December 10, 2026, moved here from `DEPLOY_PLAN.md`. It describes the old `poc` stack (one Lens task with two containers, the names of commit `6fdad28`). `DEPLOY_PLAN.md` is now the plan of the move to a VPC of its own.

Branch `feat/lens-litellm-1.113.1`, written on December 10, 2026. **Both parts were deployed to the
POC on December 10, 2026**, after the owner's go-ahead: image `4e6a241` of this branch, with Lens on
and `lensStoreContent` off. `DEPLOY.md`, "Update of December 10, 2026", has the record and what was not checked.

The plan has two parts that can be approved separately:

1. **The image update** (LiteLLM 1.113.1, the Chat model logos, the agent-trace rule). No new
   resource, no cost change.
2. **Lens** (`enableLens=true`): one EC2 instance, one listener, four secrets, two repositories.
   About USD 63 to 66 a month in `eu-west-1`.

## What was built, and how it differs from the request

The request described an earlier shape of Lens. LiteLLM 1.113.1 and Lens 0.15.0 have two
components, the Lens service and its ClickHouse, and the build follows what the releases contain:

| Requested                                  | In LiteLLM 1.113.1 and Lens 0.15.0                                                                                                                                                                                                                |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A separate component that polls LiteLLM    | Lens is one service, `ghcr.io/berriai/lens`, that the gateway calls (`LITELLM_LENS_URL`) with `LITELLM_LENS_SERVICE_TOKEN` and `LENS_GATEWAY_SECRET`. Lens calls the gateway only for model calls. Its Settings page says "Connected to LiteLLM". |
| Route `/ui/lens` through the load balancer | The gateway serves `/ui/lens` and proxies `/lens/*` to Lens itself, with the dashboard session. The load balancer needs no Lens rule for browsers, and Lens has no browser address.                                                               |
| Run an investigation                       | Lens 0.13.0 removed Investigations from its UI. See [What does not work](#what-does-not-work).                                                                                                                                                    |
| PR #45529 contains the adapter and the UI  | The 1.113.1 image contains both (`litellm/integrations/lens/`, the dashboard page `lens`). The pull request itself was not looked up by number.                                                                                                   |
| ClickHouse "pinned version from the docs"  | `clickhouse/clickhouse-server:26.9.6.6` by digest: the pin of the Lens 0.15.0 Compose file.                                                                                                                                                       |

## Components

| Component  | Image                                                                                                                  | Where it runs                                |
| ---------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| Gateway    | `afxm-llm-gateway/gateway:<git SHA>` (LiteLLM 1.113.1)                                                                 | Fargate, unchanged                           |
| Lens       | `afxm-llm-gateway/lens:<git SHA>`, a mirror of `ghcr.io/berriai/lens:0.15.0` by digest                                 | One task on the Lens instance                |
| ClickHouse | `afxm-llm-gateway/clickhouse:<git SHA>`: 26.9.6.6 by digest, Lens's two configuration files, six fixed Ubuntu packages | The same task; reachable on `127.0.0.1` only |

All three come from Amazon ECR. `scripts/build-push.sh --image lens|clickhouse` builds, scans, and
pushes the two new ones; `make push` does it when the environment sets `enableLens=true`.

```text
browser (VPN) -> load balancer :443  -> gateway  /ui/lens, /lens/*       admin network rule
gateway       -> load balancer :4318 -> Lens                             gateway tasks only
Lens          -> load balancer :443  -> gateway  model APIs              Lens's own limited key
Lens          -> ClickHouse 127.0.0.1 inside the task                    no port leaves the task
```

## Where ClickHouse runs: the comparison

| Option                                 | Durable data                                                              | Lens sandbox (Landlock, seccomp) | Month, `eu-west-1` | Verdict                 |
| -------------------------------------- | ------------------------------------------------------------------------- | -------------------------------- | ------------------ | ----------------------- |
| **One EC2 instance, EBS volume**       | Yes: an encrypted gp3 volume that stays when the instance goes; snapshots | Instance kernel (6.1), see below | About USD 63       | **Chosen**              |
| Fargate with an ECS managed EBS volume | No: the volume belongs to one task and is not reattached to the next      | Not promised by Fargate          | About USD 75       | Loses data on a restart |
| Fargate with EFS                       | The files stay, but ClickHouse does not support its tables on NFS         | Not promised by Fargate          | About USD 75       | Unsupported storage     |
| ClickHouse Cloud                       | Yes, and the only managed service Lens is qualified on                    | Lens would still need a host     | From about USD 70  | A provider outside AWS  |

The Fargate figure is 2 vCPUs and 8 GiB on Graviton. Prices are list prices from memory, not from
the price API: check them in the AWS Pricing Calculator before approval.

### Cost of the chosen option

Prices from the AWS Price List API for `eu-west-1`, read on December 10, 2026
(`aws pricing get-products`); a month is 730 hours.

| Item                                                              | Unit price (USD)   | Month (USD)                                                            |
| ----------------------------------------------------------------- | ------------------ | ---------------------------------------------------------------------- |
| `t4g.large` instance, on demand, Linux                            | 0.0736 an hour     | 53.73                                                                  |
| EBS gp3: 30 GiB root and 30 GiB data                              | 0.088 a GB-month   | 5.28                                                                   |
| Daily snapshots, seven kept (incremental)                         | 0.05 a GB-month    | under 1 for a few GB of changed blocks; 3.00 if all 60 GiB were stored |
| Four secrets                                                      | 0.40 each          | 1.60                                                                   |
| Detailed monitoring of the instance (seven metrics)               | 0.30 a metric      | 2.10                                                                   |
| Two images in ECR, 0.43 GB                                        | 0.10 a GB-month    | 0.04                                                                   |
| Logs (warnings only; the log group held 0 bytes after nine hours) | 0.57 a GB ingested | under 0.10                                                             |
| **Total**                                                         |                    | **about 63 to 66**                                                     |

Lens's own model calls come on top. They go through the gateway with a key that the default key
limits bound: USD 25 in 30 days, 60 requests a minute.

## Data policy: what Lens stores

Checked in the local ClickHouse on December 10, 2026 (35 tables with Lens 0.15.0; these held rows).

| Data                                      | Source                                                      | Contains prompts or answers  | Stored                             |
| ----------------------------------------- | ----------------------------------------------------------- | ---------------------------- | ---------------------------------- |
| Spend records (`spend_logs`)              | The gateway, one per model call                             | **No**                       | Always, with Lens on               |
| Agent traces (`otel_traces`, `otel_logs`) | An agent's own spans, posted to `/v1/traces` and `/v1/logs` | **Yes**                      | Only with `lensStoreContent=true`  |
| Trace summaries, costs                    | Derived by Lens from the two above                          | A preview of the first input | With agent traces                  |
| Signal results                            | Lens's model calls about a trace                            | The model's verdict          | Only when an admin enables signals |
| Lens state                                | Settings, schedules, the model key Lens holds               | No                           | Always                             |

The columns of a spend record: request, response, and call IDs; call type; the key's hash and
alias; team, organization, user, and end user; model, model group, provider, and API base; spend
and token counts; times; status and error text; cache hit; session, trace, and span IDs; request
tags; metadata. LiteLLM removes `messages` and `response` before it sends the record.

`LENS_STORE_CONTENT` (`lensStoreContent`, default **false**) is the switch. Off, the gateway
answers `403` on `POST /v1/traces` and `/v1/logs`, and the load balancer does not forward them.
Lens has no setting that removes content from a span, so the choice is all or nothing. A key or
team can also opt out of the spend records with the metadata `lens_enabled: false`.

Every table has a time-to-live of `lensRetentionDays` (default 14), set by Lens.

## What was verified locally

Compose profile `lens`, with LiteLLM 1.113.1, Lens 0.15.0, ClickHouse 26.9.6.6, PostgreSQL 17, and
real model calls to Amazon Bedrock in `eu-west-1`, on December 10, 2026.

| Check                                                                   | Result                                                                                         |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `GET /lens/service`                                                     | `connected: true`, `storage_ready`, `credentials_ready`, release 0.15.0, `public_contract: 1`  |
| `/ui/lens/` with the dashboard session (Playwright, Chrome)             | The Lens page loads inside the dashboard; every Lens request goes through the gateway          |
| Settings, Models & analysis                                             | "Connected to LiteLLM", 66 analysis models                                                     |
| The key the gateway makes for Lens                                      | `all-proxy-models`, seven allowed routes, USD 25 in 30 days, 60 rpm, 200,000 tpm, 10 parallel  |
| `POST /v1/traces` with `LENS_STORE_CONTENT` unset, and `false`          | `403`, with the reason                                                                         |
| The same with `LENS_STORE_CONTENT=true`: one OTLP trace with a user key | `200`; the trace is in `GET /v1/traces`, in Lens Overview, and in Traces                       |
| A model call through the gateway                                        | One row in `spend_logs`, without message or answer                                             |
| A signal with the evaluation model `claude-haiku`, then a new trace     | Lens called the gateway with its key (spend USD 0.00036 on that key)                           |
| Database migration, 1.113.0 data to 1.113.1                             | No new migration (the two images hold the same 269); the existing local database started clean |

## What does not work

1. **Background analysis and investigations.** Lens 0.15.0 wants four model roles before it
   analyses in the background: embedding, decision, efficient, and smart. The catalog has models
   for three. A decision model is one that serves LiteLLM's Decisions API, and no model on Amazon
   Bedrock or Vertex AI does (LiteLLM lists eight: Baseten, Fireworks AI, Google AI Studio, and
   Azure AI). So Work breakdown, Potential Skills, and model signals on the Decisions API stay
   locked. An investigation created through `POST /lens` was accepted and stayed `queued`.
   Signals with a chat evaluation model do work.
2. **The analysis sandbox.** Lens's documentation asks for Landlock ABI 3 for "investigation
   calculations". The current Amazon ECS-optimized Amazon Linux 2023 image for arm64
   (`ami-051fd1540fdf7435e`, December 7, 2026) has kernel 6.1; ECS publishes no image with a newer
   kernel. Not tested on AWS. It matters only once item 1 is solved.
3. **With the WAF on** (it is off in the POC), its rate limit of 2,000 requests in five minutes
   per address also counts the gateway's calls to Lens.

## Steps (run on December 10, 2026)

Read-only checks already made with `--profile mayoub-poc`: the recommended image ID above, and
`cdk diff` of both stacks with Lens on.

`cdk diff` against the POC: 26 resources added to the gateway stack (the instance, its launch
template, profile, and role; two security groups and four rules between groups; the task
definition and its two roles with one policy; the service, the target group, the listener, and one
listener rule; four secrets; the log group; the snapshot policy with its role and policy), two
repositories added to the registry stack, and five changed: the key policy (the Lens execution
role may decrypt), the gateway task definition (new image, five Lens variables), its
execution-role policy, and two `DependsOn` lists.
**Nothing changes in the VPC, its subnets, route tables, or gateways, in the database, or in the
cache.**

| Step | Command                                                                                   | Writes                                                         |
| ---- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| 1    | Add `-c enableLens=true -c lensAmiId=ami-051fd1540fdf7435e` to `envs/poc.sh`              | A file in the repository                                       |
| 2    | `make deploy-registry ENV=poc CONFIRM=deploy` (the push in step 3 needs the repositories) | Two empty ECR repositories                                     |
| 3    | `make push ENV=poc CONFIRM=deploy`                                                        | Three images in ECR                                            |
| 4    | `make deploy ENV=poc CONFIRM=deploy`                                                      | The resources above; four secrets generated by Secrets Manager |
| 5    | Sign in to the dashboard as an administrator and open Lens once                           | One virtual key in the gateway database                        |

No Auth0 change is needed: Lens uses the dashboard session. No secret is written by hand.

Checks before step 4: the tasks' subnets must resolve `llm-gateway.poc.afreximbank.net` and
`llm-dashboard.poc.afreximbank.net` to the internal load balancer (the gateway calls Lens at the
first name on port 4318, and Lens calls the gateway at the second), and the account needs two
on-demand vCPUs of quota for the instance.

Checks after step 4: `make health ENV=poc`; `GET /lens/service` reports `connected: true`; the
Lens target group is healthy; `/ui/lens/` opens; `POST /v1/traces` answers `403`.

## Rollback

Remove `enableLens` and deploy: the gateway loses the five variables and the stack deletes the
Lens resources. The data volume is not deleted with the instance (delete it by hand, or keep it
for a restore with `lensDataSnapshotId`), and the two repositories and the snapshots stay. The
instance has termination protection, so turn that off first
(`aws ec2 modify-instance-attribute --no-disable-api-termination`), or the stack update fails at
the instance and rolls back. The image update alone rolls back like any other
(`RUNBOOK.md`, "Rollback").

## Decisions for the owner

They are also in `AUDIT.md`, "Open decisions", items 52 to 57.

1. Deploy the image update (1.113.1, logos) to the POC.
2. Deploy Lens to the POC at about USD 63 a month.
3. `lensStoreContent`: keep agent traces out (default), or store prompts and replies in Lens for
   14 days. Without them Lens shows spend records only.
4. A decision model for background analysis: none on the allowed providers. Leave it off, or allow
   one more provider for that one model.
5. The script that adds logos to the Chat model list is a patch of LiteLLM's UI. Keep it, or wait
   for LiteLLM to add logos there.
6. Retention (14 days) and snapshots (daily, seven kept, crash-consistent).

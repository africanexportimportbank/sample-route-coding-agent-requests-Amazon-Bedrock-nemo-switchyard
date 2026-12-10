# Status of the POC: LiteLLM 1.113.1 and Lens 0.15.0

The close-out of the deployment of December 10, 2026 (`DEPLOY.md`, "Update of December 10, 2026").
Each claim has the command that showed it and the part of its output that matters. Account and
resource IDs are replaced by `<...>`; `envs/poc.private` holds the real ones.

The commands ran on December 10, 2026, from a workstation on the VPN, with read-only AWS calls
unless a row says otherwise. `$K` is the master key, read from Secrets Manager into a shell
variable and never printed. `$A` is the API name and `$U` the dashboard name.

## Summary

| Question                                              | Answer                                                                                       |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Does ClickHouse run?                                  | Yes: one healthy task, both containers healthy, images from our ECR                          |
| Does it write to its own volume?                      | Yes: an XFS file system on the data volume, 19 GB written to it                              |
| Is the volume encrypted and kept?                     | Yes: the stack's KMS key, not deleted with the instance                                      |
| Who reaches Lens and ClickHouse?                      | Lens: the gateway tasks only, through the load balancer. ClickHouse: nobody outside its task |
| Is there a backup?                                    | A daily snapshot policy, seven kept. No snapshot exists yet: the first is due at 01:00 UTC   |
| Does data survive a restart, and does a restore work? | **Not tested.** Both need AWS writes, which wait for the owner                               |
| Does a model call show in Lens?                       | Yes: the spend record of a test call, without its prompt                                     |
| Smoke test                                            | Passes                                                                                       |
| Live tests                                            | 15 of 17 pass; the two OCR tests fail on the known egress issue                              |
| Browser check after an Auth0 sign-in                  | **Not done.** It needs the owner to sign in                                                  |

## ClickHouse runs

```bash
aws ecs describe-services --cluster afxm-llm-gateway-poc --services afxm-llm-gateway-poc-lens
aws ecs describe-tasks --cluster afxm-llm-gateway-poc --tasks <task>
```

```text
status ACTIVE, running 1, desired 1, rollout COMPLETED, launch type EC2
task RUNNING, health HEALTHY, started 2026-12-10T04:15:33Z
lens        <account>.dkr.ecr.eu-west-1.amazonaws.com/afxm-llm-gateway/lens:4e6a241        sha256:47fb23ad…cb8a  HEALTHY
clickhouse  <account>.dkr.ecr.eu-west-1.amazonaws.com/afxm-llm-gateway/clickhouse:4e6a241  sha256:003145f6…69d0  HEALTHY
```

The digests are those `scripts/build-push.sh` printed when it pushed the two images.

## The data volume

```bash
aws ecs describe-task-definition --task-definition afxm-llm-gateway-poc-lens:1
aws ec2 describe-instances --instance-ids <instance>
aws ec2 describe-volumes --filters Name=attachment.instance-id,Values=<instance>
aws ec2 get-console-output --instance-id <instance> --latest
```

```text
task volume clickhouse-data: host /var/lib/lens-clickhouse -> container /var/lib/clickhouse (read-write)
instance t4g.large, ami-051fd1540fdf7435e, private subnet, no public address, IMDSv2 required
/dev/xvda  30 GiB gp3  encrypted (the stack's key)  deleted with the instance
/dev/xvdf  30 GiB gp3  encrypted (the stack's key)  NOT deleted with the instance, tag afxm-llm-gateway:backup
console: cloud-init: meta-data=/dev/nvme1n1 ... (mkfs.xfs)
console: XFS (nvme1n1): Mounting V5 Filesystem / Ending clean mount
```

The console output shows the user data creating a file system on the second NVMe device and
mounting it. That the mount point is `/var/lib/lens-clickhouse` comes from the user data in
`lib/lens.ts`; nobody ran `df` on the instance (that needs `ssm send-command`, an AWS write).
The write counters of the two volumes show where ClickHouse writes:

```bash
aws cloudwatch get-metric-statistics --namespace AWS/EBS --metric-name VolumeWriteBytes \
  --dimensions Name=VolumeId,Value=<volume> --statistics Sum --period 36000 ...
```

```text
data volume (/dev/xvdf)  VolumeWriteBytes 19,018,788,864   VolumeWriteOps 496,580   (nine and a half hours)
root volume (/dev/xvda)  VolumeWriteBytes  4,332,922,368   VolumeWriteOps  42,081
```

Most of the 19 GB is ClickHouse's own merges and system logs: the Lens tables held 210 spend
records at that time.

## Access

```bash
aws ec2 describe-security-groups --group-ids <Lens task group> <Lens instance group> <load balancer group>
```

```text
afxm-llm-gateway-poc-lens           inbound: 4318 from the load balancer's group only
afxm-llm-gateway-poc-lens-instance  inbound: none
load balancer, port 4318            inbound: from the gateway tasks' group only ("Gateway tasks to Lens"), no CIDR
```

ClickHouse listens inside the task only. No rule names its ports.

## Backup and retention

```bash
aws dlm get-lifecycle-policy --policy-id <policy>
aws ec2 describe-snapshots --owner-ids self --filters Name=volume-id,Values=<data volume>,<root volume>
```

```text
policy ENABLED, resource type VOLUME, target tag afxm-llm-gateway:backup=afxm-llm-gateway-poc-lens
schedule: every 24 hours at 01:00 UTC, retain 7, copy tags
snapshots: none yet (the instance was created at 04:14 UTC; the first run is due at 01:00 UTC on December 11)
```

Retention inside ClickHouse is 14 days (`AGENT_TRACING_RETENTION_DAYS`, from `lensRetentionDays`),
a time-to-live on every Lens table. Checked locally on December 10, 2026, not on the POC.

## Tables, row counts, and a test call

LiteLLM has a read-only SQL endpoint over the Lens tables (`POST /v1/traces/query`). Its reader
sees five tables and no system table, so it cannot show disk usage.

```bash
curl -s -H "Authorization: Bearer $K" "$U/v1/traces/query" \
  -d '{"sql":"SELECT name, total_rows FROM system.tables WHERE database = currentDatabase() ORDER BY name LIMIT 50"}'
```

```text
agent_traces_by_key 0, lens_call_costs 627, lens_eval_traces 0, lens_task_profiles 0,
otel_logs 0, otel_traces 0, spend_logs 209
```

`otel_traces` and `otel_logs` are empty because agent traces are refused (`lensStoreContent` off).

A key with limits was created for the test (alias `closeout-test-20261210`: the group `simple`
only, USD 0.05, one day, 5 requests a minute), and one call was made with it:

```bash
curl -s -H "Authorization: Bearer <test key>" "$A/v1/chat/completions" \
  -d '{"model":"simple","max_tokens":8,"messages":[{"role":"user","content":"Say ok"}]}'
curl -s -H "Authorization: Bearer $K" "$U/v1/traces/query" -d '{"sql":"SELECT request_id, model, key_alias, total_tokens, spend, start_time FROM spend_logs WHERE start_time > now() - INTERVAL 1 HOUR AND key_alias = '"'"'closeout-test-20261210'"'"' LIMIT 5"}'
```

```text
before: spend_logs 209
chat 200, chatcmpl-343f640d-…, 10 tokens
{"request_id":"chatcmpl-343f640d-…","model":"bedrock/converse/eu.amazon.nova-micro-v1:0",
 "key_alias":"closeout-test-20261210","total_tokens":10,"spend":1.36e-6,"start_time":"2026-12-10 13:40:01.371"}
after: spend_logs 210
rows whose metadata holds "messages": 0 of 210
```

The record reached Lens within eight seconds, and it holds no prompt.

## Smoke test and live tests

```bash
SMOKE_ADMIN_PATHS=open scripts/smoke-test.sh
RUN_LIVE_TESTS=1 GATEWAY_URL=$A LITELLM_MASTER_KEY=$K python3 -m unittest discover -s test/live -v
```

```text
smoke: All checks passed. switchyard answered with claude-haiku-5-5 and, on the escalation
       fixture, claude-sonnet-5-5; the eight other groups answered with their EU profiles.
live:  Ran 17 tests, 15 ok, 2 failed:
       test_a_pdf_as_base64_json_returns_one_page_of_markdown
       test_a_png_as_multipart_upload_returns_one_page_of_markdown
       HTTP 408: Vertex_aiException - upstream request timed out ... (Connect): operation timed out
```

The two OCR failures are the known issue 1 of `DEPLOY.md`: the VPC routes a range that holds
Vertex AI's addresses to the transit gateway, and own egress (`OWN_EGRESS=1`) is not deployed.
The live access tests create and delete their own keys, team, and user.

## Lens on 0.15.0: what was tried again

Locally, on the Compose profile `lens` with agent-trace content on (the POC has it off, so
signals have nothing to read there).

| Tried                                                                                                               | Result                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| The decision role with `claude-haiku` and with `bedrock/eu.anthropic.claude-haiku-5-5` (`PUT /lens/company/config`) | `422 Select an available gateway decision model`. `GET /lens/company/models`: 66 chat models, 3 embedding models, 0 decision models        |
| The Decisions API with a Bedrock model (`POST /v1/decisions`)                                                       | `400 Unknown Decisions provider 'bedrock'`. The supported list has 23 providers; neither `bedrock` nor `vertex_ai` is in it                |
| The three other roles (embedding, efficient, smart) with Bedrock models                                             | Accepted. The Lens page then asks for the decision model only                                                                              |
| A signal with a chat model as the judge (`claude-haiku`), on a trace of a frustrated user                           | Lens called the gateway (USD 0.0005 on its key), but the trace stayed `unclassified` for several minutes. **Not working, cause not found** |
| An investigation through the API (`POST /lens`, model `claude-haiku`)                                               | Created, then `queued` for two minutes, no model call. **Not working**, as on 0.14.0                                                       |
| `background_analysis: false`                                                                                        | Accepted. The page still shows "Set up your models"                                                                                        |

Lens 0.15.0 has no Investigations page, so the dashboard has no button that fails. What stays is
the banner "Set up your models ... Decision model required" on the Lens overview. It comes from
the Lens UI, which the stack mirrors unchanged; its dialog offers an empty list for the decision
model and saves nothing. The browser console of the dashboard shows `404` for
`/ui/litellm-runtime-config.json` and `/favicon.ico`: both are requests of LiteLLM's own UI, on
every page, and not of Lens.

## Lens 0.15.0: keep the pin?

Lens 0.15.0 was published on December 10, 2026, 02:59 UTC, so the one-day wait of `.ncurc.yml`
ends on December 11, 03:00 UTC. Read on December 10, 13:40 UTC: no newer release, no open issue
against 0.15.0. Four fixes were merged after the release, all for "Delete Lens data" (a deletion
that stalls or is interrupted: pull requests 368, 370, 371, 372), and two for the overview page.
Decision for now: **keep 0.15.0**, and do not use "Delete Lens data" until a release carries those
fixes. Nothing in them touches ingestion or storage. Read the releases again after December 11.

## Open items

They wait for the owner, because each is an AWS write or needs a person:

1. `df` and row counts on the instance (`ssm send-command`).
2. A restart of the Lens task, to show that the data survives.
3. An on-demand snapshot, a restore of it to a temporary volume, a count of the rows, and the
   removal of the temporary volume.
4. The browser check after an Auth0 sign-in: `/ui/lens/` and `/ui/chat`, logos, console.

The test key `closeout-test-20261210` was deleted after the check.

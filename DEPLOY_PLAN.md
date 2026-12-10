# Deployment plan: the POC in a VPC of its own

Written on December 10, 2026, on the branch `feat/own-vpc-service-names`. **Nothing in this plan has
run.** Every step that writes to AWS waits for the owner's yes; the removal of the old stack waits
for a second one. The account, VPC, subnet, and transit gateway IDs and the CIDR ranges are not in
this file: `envs/poc2.private` holds them, and they appear here as `<...>`.

The plan of the Lens deployment of December 10, 2026 is now
[docs/deploy-plan-lens.md](docs/deploy-plan-lens.md).

## Why

[docs/status.md](docs/status.md), "Diagnosis of December 10, 2026", has the evidence. In short:

| Problem                                      | Root cause                                                                                                                                                                                          | Fixed by                                                             |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Calls to Vertex AI time out; Auth0 at times  | The shared VPC routes `172.0.0.0/8` to the transit gateway. That range holds public addresses: Vertex AI's regional endpoints and one of Auth0's two ranges. Only `<VPN ranges>` are behind the VPN | A VPC of this stack, which routes only `<VPN ranges>` to the gateway |
| A Gemini model answers `404` where it routes | Each Gemini model is served from some locations only (the regional one, the `eu` multi-region, or `global`), and the catalog sent all of them to one location                                       | The catalog pins each verified model to its location (code, tested)  |
| OCR answers `404`                            | `mistral-ocr-2505` is not enabled in the Google project (Model Garden). Seen from a workstation, where egress works                                                                                 | **The owner, in Google Cloud.** No code change fixes it              |

## What is deployed

A second environment, `poc2`, beside the old one. The stack `AfxmLlmGateway-poc2` creates all of
it; `envs/poc2.sh` has the settings.

- **Network.** A VPC `<new VPC CIDR>` (a /20) in two zones: two public subnets (the NAT gateway
  only; no subnet gives a public address), two private subnets (tasks, the Lens instance, the
  load balancer), two isolated subnets (database, cache). One NAT gateway with one Elastic IP
  address, flow log of rejected traffic, the S3 gateway endpoint. Interface endpoints are off
  (`vpcEndpoints=false`); see "Cost".
- **VPN.** A transit gateway attachment in the two private subnets and, in the two private route
  tables, one route for each of `<VPN ranges>` to the transit gateway. Nothing else is routed
  there, so public addresses leave through the NAT gateway.
- **Load balancer.** Internal, HTTPS on the existing wildcard certificate, HTTP redirects. Its
  security group admits `<VPN ranges>` only (and the gateway tasks and Lens, by group).
- **Names.** ECS services `llm-gateway` (Fargate), `llm-lens` and `llm-clickhouse` (one EC2
  instance, `t4g.large`), in the cluster `afxm-llm-gateway-poc2`. Task families
  `llm-gateway-poc2` and so on, containers named like their service, log groups
  `/afxm-llm-gateway/poc2/llm-gateway`, `/llm-lens`, `/llm-clickhouse`. Cloud Map namespace
  `poc2.afxm-llm-gateway.internal`; Lens reaches ClickHouse at `llm-clickhouse.<namespace>`.
- **DNS.** Two private hosted zones, one per name, associated with the new VPC only: inside it the
  names point at the new load balancer from the first deployment. The two public alias records
  stay with the old stack until the cutover.
- **Data.** PostgreSQL from a snapshot of the old database; a new empty Valkey node; a new
  ClickHouse volume (empty, or from a snapshot: decision 4).
- **Unchanged decisions.** Bedrock and Vertex AI only, EU first and `global` only where the EU has
  no offer, VPN only, private subnets, no public address, images from Amazon ECR only (the
  repositories of the registry stack of `poc`; no second registry stack), Auth0 single sign-on
  with the existing client, `lensStoreContent` off, no prompt logging.

One NAT gateway is the low-cost choice and a single point of failure: if its zone fails, the tasks
lose Auth0, Vertex AI, and (with the interface endpoints off) Bedrock, ECR, Secrets Manager, and
CloudWatch Logs until the zone returns. A second NAT gateway costs about USD 39 a month more. For
production, use one in each zone and turn the interface endpoints on.

## cdk diff

`make diff ENV=poc2`, December 10, 2026, read-only, against the account:

```text
Stack AfxmLlmGateway-poc2
171 additions (157 resources, 13 outputs, the description); no change and no removal
Number of stacks with differences: 1
```

The stack does not exist, so everything is new; no other stack is in the comparison. The 157
resources by type (the first deployment, without the attachment):

| Count | Resources                                                                                                                                                                                              |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 30    | Network: VPC, 6 subnets, 6 route tables and 6 associations, 4 routes, internet gateway and its attachment, NAT gateway, Elastic IP address, S3 gateway endpoint, flow log, default security group lock |
| 16    | 7 security groups with 9 separate rules                                                                                                                                                                |
| 14    | Load balancer, 3 listeners, 6 listener rules, 2 target groups, access-log bucket and its policy                                                                                                        |
| 12    | ECS: cluster, 3 services, 3 task definitions, scaling target and 2 policies, Cloud Map namespace and service                                                                                           |
| 4     | Lens instance: launch template, instance, instance profile, snapshot policy                                                                                                                            |
| 4     | Database: instance (from the snapshot), subnet group, parameter group, secret attachment                                                                                                               |
| 2     | Cache: replication group, subnet group                                                                                                                                                                 |
| 35    | 8 secrets, 27 SSM parameters                                                                                                                                                                           |
| 16    | IAM: 10 roles, 6 policies                                                                                                                                                                              |
| 5     | Log groups                                                                                                                                                                                             |
| 4     | 2 private hosted zones, 2 records                                                                                                                                                                      |
| 13    | 8 alarms, dashboard, alarm topic and its policy, the stack's KMS key and alias                                                                                                                         |
| 2     | The function behind the default security group lock, CDK metadata                                                                                                                                      |

The second deployment adds one `AWS::EC2::TransitGatewayAttachment`; the third adds four routes;
the cutover adds two public alias records. `make diff ENV=poc2` shows each before it is deployed.

The old stack, from its own commit `6fdad28` with image tag `4e6a241`, was compared too
(read-only): **no difference** as deployed, and without `hostedZone` exactly two removals, the two
alias records. That is the cutover step.

## Cost

Unit prices read with `aws pricing get-products` on December 10, 2026: `eu-west-1`, on demand, USD,
730 hours, without model usage. An estimate from list prices, not a quote.

| Item                                             | Unit price                             | A month    |
| ------------------------------------------------ | -------------------------------------- | ---------- |
| NAT gateway                                      | 0.048 an hour, 0.048 a GB              | 35.04      |
| Its public IPv4 address                          | 0.005 an hour                          | 3.65       |
| Transit gateway attachment                       | 0.05 an hour, 0.02 a GB                | 36.50      |
| Load balancer                                    | 0.0252 an hour, 0.008 an LCU-hour      | 18.40      |
| Gateway task, Fargate arm64, 0.5 vCPU, 2 GB      | 0.03238 a vCPU-hour, 0.00356 a GB-hour | 17.02      |
| Lens instance, `t4g.large`                       | 0.0736 an hour                         | 53.73      |
| Its two volumes, 60 GB gp3                       | 0.088 a GB-month                       | 5.28       |
| Database, `db.t4g.micro`, one zone               | 0.017 an hour                          | 12.41      |
| Its storage, 20 GB gp3                           | 0.127 a GB-month                       | 2.54       |
| Cache, `cache.t4g.micro`                         | 0.0136 an hour                         | 9.93       |
| 8 secrets                                        | 0.40 each                              | 3.20       |
| 3 private hosted zones (two names, Cloud Map)    | 0.50 each                              | 1.50       |
| KMS key (list price; not in the price API reply) | 1.00                                   | 1.00       |
| 8 alarms                                         | 0.10 each                              | 0.80       |
| **Fixed total**                                  |                                        | **201.00** |

By usage, on top: data through the NAT gateway and the transit gateway, log ingestion (USD 0.57 a
GB), snapshots (USD 0.05 a GB-month), and the models.

- **New compared with the old stack: about USD 77 a month** (NAT gateway, address, attachment,
  zones). The old stack used another team's NAT gateway and attachment.
- **While both stacks run:** the old one costs about USD 124 a month, so about USD 4 a day until it
  is removed.
- **Interface endpoints** (`vpcEndpoints=true`: ECR api and dkr, Logs, Secrets Manager, SSM,
  Bedrock Runtime, STS): 7 endpoints in 2 zones at USD 0.011 an hour is about USD 112 a month.
  Off in this plan; the NAT gateway carries that traffic.

## What must change outside the stack

None of these is done by the stack or by me. Each needs the owner or another team.

1. **The CIDR of the new VPC.** Proposed: a /20 next to the account's existing VPCs, free in this
   account (its four VPCs were read). Whether it is free behind the transit gateway and on the VPN
   cannot be seen from this account: the network team must confirm it.
2. **An Elastic IP address.** The account's quota is 5 and all 5 are associated, none by this
   project. The NAT gateway needs one: a quota increase (Service Quotas, `L-0263D0A3`, to 8), which
   I can request with the owner's yes, or an address another team gives up.
3. **Acceptance of the transit gateway attachment.** The transit gateway belongs to another
   account, is shared through AWS RAM, and does not accept attachments automatically. Its owner
   must accept the attachment after deployment 2, and associate it with the route table the two
   existing VPC attachments use, with the new VPC's CIDR propagated or added there. That route
   table is not readable from this account.
4. **The return path on the VPN.** Whatever announces the existing VPCs to VPN clients (routes
   pushed to clients, firewall rules, on-premises routes) must also cover `<new VPC CIDR>`, for
   TCP 443 and 80 to the load balancer.
5. **Mistral OCR in Google Cloud.** Enable `mistral-ocr-2505` in the project's Model Garden
   (README, "OCR"). Until then `POST /v1/ocr` answers `404` on either stack.
6. **Auth0: nothing.** Same names, same callback URLs, same client secret.

## Decisions for the owner

1. **Go ahead** with the writes listed under "Steps".
2. **The CIDR** (item 1 above) and **the Elastic IP address** (item 2).
3. **Spend recorded between the snapshot and the cutover stays in the old database.** The new
   database is created once, from the snapshot of step 2. Keys created, and spend recorded, on the
   old stack after that moment are not in the new one. Default: take the snapshot, and cut over
   within a day or two; create no key in between.
4. **ClickHouse: start empty** (my recommendation), or restore. No snapshot of the Lens volume
   exists yet (the first is due on December 11, 01:00 UTC), Lens holds about 210 spend records
   and no trace, and the spend history is in PostgreSQL, which moves. A restore needs the
   snapshot ID in `POC2_LENS_SNAPSHOT_ID` and the four Lens secret values copied.
5. **Interface endpoints** off (default, USD 112 a month saved) or on.
6. **The old stack's KMS key must be kept** after the old stack is removed: the restored database
   stays encrypted with it (a restore keeps the snapshot's key). The key is retained by the old
   stack's removal, and costs USD 1 a month. Removing it would make the database unreadable.

## Steps

Each numbered step is an AWS write unless marked read-only. `make` refuses a dirty tree, a wrong
account, and a missing `CONFIRM=deploy`. `$TAG` is the short SHA of the commit that is deployed.

| #   | Write                                                                                                                                                                                                                             | Why                                                        | Undo                             |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | -------------------------------- |
| 1   | `aws service-quotas request-service-quota-increase` for `L-0263D0A3` (unless an address is freed)                                                                                                                                 | The NAT gateway's address                                  | None needed                      |
| 2   | `aws rds create-db-snapshot` of `afxm-llm-gateway-poc` as `afxm-llm-gateway-poc-move-20261210`                                                                                                                                    | The new database starts from it. The old one keeps serving | Delete the snapshot (with a yes) |
| 3   | `make push ENV=poc2 CONFIRM=deploy`: three images, tag `$TAG`, to the existing repositories                                                                                                                                       | ECR-only images                                            | The tags stay; nothing uses them |
| 4   | Deployment 1: `make deploy ENV=poc2 CONFIRM=deploy`. No attachment yet                                                                                                                                                            | The whole stack; a refused attachment cannot roll it back  | Delete the stack (with a yes)    |
| 5   | `aws secretsmanager put-secret-value` twice: the master-key suffix and the Google credentials, read from the old stack's secrets and piped, never printed. Then `aws ecs update-service --force-new-deployment` for `llm-gateway` | The same master key and Google key as today                | Put the generated value back     |
| 6   | Deployment 2, with `POC2_TGW_ATTACH=true`: the attachment                                                                                                                                                                         | It then waits for its owner (outside item 3)               | Deploy with `false`              |
| 7   | Deployment 3, with `POC2_TGW_ROUTES=true`, after the acceptance: four routes                                                                                                                                                      | The VPN reaches the load balancer                          | Deploy with `false`              |
| 8   | Verification (below). Its only writes are in the gateway: a test key with limits, created and deleted, and about thirty small model calls                                                                                         | Proof before the cutover                                   | The key is deleted               |
| 9   | **Stop. The owner approves the cutover**                                                                                                                                                                                          |                                                            |                                  |
| 10  | Cutover (below): one deployment of the old stack, one of the new                                                                                                                                                                  | The names move                                             | "Rollback"                       |
| 11  | **Stop. Proposal for the removal of the old stack; the owner decides**                                                                                                                                                            |                                                            |                                  |

Notes:

- Step 4 takes about 25 minutes (the database restore and the cache are the slow parts). If it
  fails, CloudFormation rolls the new stack back; the old stack is not touched by any step before
  the cutover.
- Step 6: it is not documented whether CloudFormation reports the attachment as created while it
  waits for acceptance. That is why it is a deployment of its own: if it waits and times out, only
  this update rolls back. Have the transit gateway's owner ready.
- `POC2_DB_SNAPSHOT_ID` stays in `envs/poc2.private` for the life of the database: without it
  CloudFormation would replace the database, and the stack refuses that.
- Between steps 4 and 7 the new stack cannot be reached from the VPN. Its checks then are
  read-only AWS calls: target health, service events, logs, alarms.

## Verification (step 8, over the VPN, before the cutover)

The names still point at the old stack, so the workstation gets a hosts entry (or `curl --resolve`)
for the two names to an address of the new load balancer. The certificate and the Auth0 callback
are the same, so the browser check is the real one.

| Check                               | How                                                                                                                                                                                                                                            |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Health                              | `GET /health/liveliness` on both names: `200`                                                                                                                                                                                                  |
| Admin UI                            | Auth0 sign-in in a browser (**needs the owner**), keys and teams of the old stack listed                                                                                                                                                       |
| Chat                                | One call each: Nova (`simple`), Claude (`claude-sonnet`), `switchyard`; Gemini in each location: `gemini-2.5-flash` (regional), `gemini-3.5-flash` (`eu`), `gemini-3.6-flash` (`global`); the response header names the model and the API base |
| Smoke and live tests                | `scripts/smoke-test.sh`, `RUN_LIVE_TESTS=1 ... test/live`                                                                                                                                                                                      |
| OCR                                 | `POST /v1/ocr` with a one-page PDF. Expected `404` until outside item 5 is done; a timeout would be a network fault                                                                                                                            |
| Lens                                | `/ui/lens/` connected; the test call's spend record in `spend_logs` without its prompt                                                                                                                                                         |
| ClickHouse writes to its volume     | `VolumeWriteBytes` of the data volume; the task's mount; `llm-clickhouse` healthy                                                                                                                                                              |
| Alarms                              | Eight, all `OK`; the dashboard shows the calls                                                                                                                                                                                                 |
| Nothing reachable from the internet | Load balancer scheme `internal`; no network interface of the VPC with a public address except the NAT gateway; no security group rule from `0.0.0.0/0`; the names do not answer off the VPN                                                    |
| Old stack                           | Still healthy and serving                                                                                                                                                                                                                      |

## Cutover (step 10, after the owner's yes)

The two public alias records belong to the old stack in CloudFormation. They move by two
deployments, not by hand, so neither stack drifts.

1. In a checkout of commit `6fdad28` (the old stack's code), deploy `AfxmLlmGateway-poc` with its
   context minus `hostedZone` and `hostedZoneId`, and `-c imageTag=4e6a241`. The diff was read: it
   removes the two records and nothing else. The old stack keeps running.
2. Set `POC2_PUBLIC_DNS=true` in `envs/poc2.private`; `make deploy ENV=poc2 CONFIRM=deploy`. The
   stack creates the two records, pointing at the new load balancer.
3. Remove the hosts entry; `make health ENV=poc2`; one call; a sign-in.

**The names do not resolve between 1 and 2: about five to ten minutes.** Clients see DNS errors,
then the new stack. Keys work unchanged (same database content, same master key). Rate-limit and
budget counters in Valkey start at zero.

## Rollback

| When                        | How                                                                                                                                                                                                                                      |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Before the cutover          | Nothing to roll back for users: the old stack serves. The new stack can stay, or be deleted with a yes                                                                                                                                   |
| After the cutover           | Set `POC2_PUBLIC_DNS=false` and deploy `poc2` (its records go); deploy the old stack from `6fdad28` with its full context (its records return). Same gap of minutes. Spend recorded on the new stack meanwhile stays in the new database |
| After the old stack is gone | No rollback to it. Its final database snapshot and the Lens volume are what remains                                                                                                                                                      |

## After the cutover: the old stack (step 11, a proposal only)

Not part of the yes for this plan. For the decision then:

- **Removed with `AfxmLlmGateway-poc`:** its load balancer, ECS services and task definitions, the
  Lens instance, the cache, the security groups, secrets, parameters, alarms, dashboard, and log
  groups, all created by this project in the shared VPC. The shared VPC itself, its subnets,
  routes, and NAT gateway are not touched: the stack only imported them.
- **Kept by the removal:** the KMS key (needed, decision 6), the database (a final snapshot, by its
  removal policy), the Lens data volume (kept on termination), the access-log bucket. The registry
  stack `AfxmLlmGatewayRegistry-poc` stays: the new stack pulls from its repositories.
- **Data lost:** the old Valkey counters; the old Lens data unless its volume is kept; logs of the
  old log groups after their removal.
- **Saved:** about USD 124 a month.

## What was verified, and what was not

- **Verified:** the template (Jest: synthesis, names, CIDR and no-public-address rules, ECS limits,
  cdk-nag, two snapshots), the catalog rules for Gemini in both validators, the in-image tests,
  the Gemini model and location list by one call each from a local gateway with the POC's Google
  key, the offline synthesis of this environment, both `cdk diff` results above.
- **Not verified:** any deployment of this stack; the transit gateway attachment and its
  acceptance; the route back from the VPN; the database restore from a snapshot; two ECS services
  with `awsvpc` networking on the one `t4g.large` (three network interfaces: the instance and two
  tasks, which is its limit); the cutover.

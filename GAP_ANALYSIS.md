# Gap analysis: `sample-litellm-bedrock-gateway-on-eks` against `afxm-llm-gateway`

Reference: `aws-samples/sample-litellm-bedrock-gateway-on-eks`, branch `main`, commit
`034b16ae869c398899e2582f9a08cc4ffae2a54a` (August 28, 2026), cloned read-only to
`../ref-litellm-eks`. Ours: branch `poc-production-readiness` at `1fc2df8`. Written December 9, 2026; line numbers are those of that commit, except those into `profiles/litellm.yaml` and in the two rows changed on December 9, 2026 (context-window fallback, forwarded paths), which are current. Nothing was run from the reference repository, nothing was deployed, and
this file is the only change.

## Summary

The reference is a teaching sample: LiteLLM `v1.95.0` (upstream image) on EKS or ECS Fargate, an
ALB, WAF, Aurora Serverless v2, and four network "layers" to reach Bedrock (public, VPC endpoint,
cross-Region `us.` profile over peering, cross-account role). It has no Redis, caching, guardrails,
SSO, dashboards, alarms, autoscaling of the gateway, CI workflows, or load test. Most of what it
enables we already have, often in a stricter form. The gaps are small.

| Status    | Count | Meaning                                                    |
| --------- | ----- | ---------------------------------------------------------- |
| PRESENT   | 40    | Equivalent or stronger here.                               |
| DIFFERENT | 9     | Same goal, another approach.                               |
| WEAKER    | 6     | We have part of it, or a less complete form.               |
| MISSING   | 7     | Not in our repository.                                     |
| N/A       | 14    | EKS-only, or against a decision recorded for this gateway. |

No gap is a **MUST** for the POC. Recommended order for the ones worth closing:

| #   | Gap                                                                     | Priority | Effort | Monthly cost   |
| --- | ----------------------------------------------------------------------- | -------- | ------ | -------------- |
| 1   | Preflight quota checks (Elastic IPs, VPCs, zones)                       | SHOULD   | S      | 0              |
| 2   | `context_window_fallbacks` between the tier groups (done, see below)    | SHOULD   | S      | 0              |
| 3   | Read-only root filesystem for the task                                  | SHOULD   | M      | 0              |
| 4   | Load balancer health check on `/health/readiness`                       | SHOULD   | S      | 0              |
| 5   | Claude Code `apiKeyHelper` script and key-rotation note                 | SHOULD   | S      | 0              |
| 6   | Thinking parameters: documentation and one live test                    | SHOULD   | S      | 0              |
| 7   | Leftover-resource audit (read-only) for an environment                  | SHOULD   | S      | 0              |
| 8   | Bedrock Runtime interface endpoint alone in an existing VPC             | LATER    | S      | about 16 USD   |
| 9   | Application inference profiles for cost attribution                     | LATER    | M      | 0              |
| 10  | WAF Common Rule Set (when WAF is turned on), without its body-size rule | LATER    | S      | 1 USD plus WAF |

Effort: S is under half a day, M up to two days, L more. Costs are estimates for `eu-west-1`.

## Feature table

Reference paths are in `../ref-litellm-eks`; ours are in this repository.

### LiteLLM proxy

| Feature                                                     | Reference (file:line)                                            | Ours (file:line)                                                                             | Status    | Priority | Effort | Cost |
| ----------------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | --------- | -------- | ------ | ---- |
| Claude models through cross-Region profiles                 | `lib/litellm-config.ts:17-31` (three `global.` Claude models)    | `profiles/litellm.yaml` (5 priced, 59 open entries; EU first)                                | PRESENT   |          |        |      |
| Open-weight models by bare ID on `bedrock/converse/`        | `k8s/litellm-config.yaml:110-120` (commented example)            | `lib/routing-config.ts:38` (prefix table), `profiles/litellm.yaml`                           | PRESENT   |          |        |      |
| `us.` profile in another Region over VPC peering (L3)       | `k8s/litellm-config.yaml:69-77`, `lib/us-profile-stack.ts:63`    | refused: `lib/routing-config.ts:38`                                                          | N/A       |          |        |      |
| Per-model Bedrock endpoint (`aws_bedrock_runtime_endpoint`) | `k8s/litellm-config.yaml:55`                                     | private DNS of the endpoint instead: `lib/network.ts:140`                                    | DIFFERENT |          |        |      |
| Cross-account role per model (`aws_role_name`, L4)          | `k8s/litellm-config.yaml:91-102`, `lib/iam-stack.ts:183-250`     | none                                                                                         | MISSING   | LATER    | M      | 0    |
| Application inference profile for cost attribution          | `README.md:165`, `README.md:620` (described, not configured)     | none                                                                                         | MISSING   | LATER    | M      | 0    |
| Model groups, tiers, routed group                           | none (one model per name)                                        | `profiles/litellm.yaml`, `docker/gateway/switchyard_gateway/plugin.py:62`                    | PRESENT   |          |        |      |
| Fallbacks on failure                                        | `k8s/litellm-config.yaml:151-156` (names not in the model list)  | `profiles/litellm.yaml:599`, validated in `lib/routing-config.ts`                            | PRESENT   |          |        |      |
| Fallback on context-window overflow                         | `k8s/litellm-config.yaml:170-172`                                | set since December 9, 2026: `profiles/litellm.yaml:608`, required by both validators         | PRESENT   |          |        |      |
| Retries (`num_retries: 2`)                                  | `lib/litellm-config.ts:35`                                       | `profiles/litellm.yaml:618` (plus `allowed_fails`, `cooldown_time`)                          | PRESENT   |          |        |      |
| Request timeout 600 s, aligned with the load balancer       | `lib/litellm-config.ts:34`, `lib/gateway-stack.ts:467`           | `profiles/litellm.yaml:628`, `lib/gateway-service.ts:27`                                     | PRESENT   |          |        |      |
| Timeout configurable up to 4,000 s                          | `config/schema.ts:357`                                           | capped at 600 s: `lib/routing-config.ts:139`                                                 | DIFFERENT | LATER    | S      | 0    |
| `drop_params: true`                                         | `lib/litellm-config.ts:33`                                       | `profiles/litellm.yaml:627`                                                                  | PRESENT   |          |        |      |
| Models editable in the Admin UI (`store_model_in_db: true`) | `lib/litellm-config.ts:39`                                       | must not be true: `lib/routing-config.ts:666`                                                | N/A       |          |        |      |
| Prompts stored in spend logs                                | `lib/litellm-config.ts:40`                                       | must not be true: `lib/routing-config.ts:659`                                                | N/A       |          |        |      |
| Serve requests while the database is down                   | `lib/litellm-config.ts:45` (`allow_requests_on_db_unavailable`)  | none                                                                                         | MISSING   | LATER    | S      | 0    |
| Master key from the environment, never in the file          | `lib/litellm-config.ts:38`                                       | `profiles/litellm.yaml:650`, `lib/gateway-service.ts:121`                                    | PRESENT   |          |        |      |
| Virtual keys, budgets, model lists, teams                   | `README.md:450-470` (documented)                                 | `README.md:530`, `test/live/test_access_live.py`                                             | PRESENT   |          |        |      |
| Admin UI                                                    | `README.md:458`                                                  | `lib/gateway-service.ts:48` (on, with SSO)                                                   | PRESENT   |          |        |      |
| Spend log and cost per request; custom prices               | `README.md:494`                                                  | `profiles/litellm.yaml:20-43`, `docker/gateway/switchyard_gateway/metrics.py`                | PRESENT   |          |        |      |
| `/v1/chat/completions` and `/v1/messages`                   | `scripts/e2e-test.sh:32-54`                                      | `lib/gateway-service.ts:33`                                                                  | PRESENT   |          |        |      |
| Every LiteLLM route forwarded to clients (path `/`)         | `lib/gateway-stack.ts:517`                                       | five API paths, `/v1/ocr`, `/v1/embeddings`, `/v1/responses`: `lib/gateway-service.ts:33-48` | N/A       |          |        |      |
| Per-stage latency in the log (`LITELLM_DETAILED_TIMING`)    | `lib/gateway-stack.ts:295`, `lib/ecs-gateway-stack.ts:128`       | `LITELLM_LOG` only: `lib/gateway-service.ts:170`                                             | MISSING   | LATER    | S      | 0    |
| Thinking parameters by model generation (documentation)     | `README.md:474-488`, `k8s/litellm-config.yaml:192-199`           | none                                                                                         | MISSING   | SHOULD   | S      | 0    |
| Claude Code setup                                           | `README.md:418-446`, `scripts/claude-code/settings.json.example` | `README.md:545-550` (environment variables)                                                  | PRESENT   |          |        |      |
| Claude Code key helper with rotation                        | `scripts/claude-code/litellm-key.sh:10-18`                       | none                                                                                         | MISSING   | SHOULD   | S      | 0    |

### Security

| Feature                                            | Reference (file:line)                                         | Ours (file:line)                                                           | Status    | Priority | Effort | Cost           |
| -------------------------------------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------- | --------- | -------- | ------ | -------------- |
| Workload identity (Pod Identity; ECS task role)    | `lib/iam-stack.ts:70-94`, `lib/cluster-stack.ts:184`          | ECS task role: `lib/gateway-stack.ts`                                      | DIFFERENT |          |        |                |
| Bedrock IAM scope                                  | `lib/iam-stack.ts:150-162` (all Regions, all profiles)        | catalog models only, `eu-*`, profile condition: `lib/bedrock-policy.ts:31` | PRESENT   |          |        |                |
| Secrets to the container                           | `lib/gateway-stack.ts:223` (hand-made k8s Secret), ECS `:122` | Secrets Manager and SSM through `secrets`: `lib/gateway-service.ts:475`    | PRESENT   |          |        |                |
| Never world-open; fail closed at synth             | `config/schema.ts:188-208`                                    | `lib/config.ts:234`                                                        | PRESENT   |          |        |                |
| Opt-in for `0.0.0.0/0` (`acknowledgeOpenInternet`) | `config/schema.ts:121`                                        | refused always                                                             | N/A       |          |        |                |
| "Allow all except" mode (CIDR complement)          | `lib/cidr.ts:86`, `config/schema.ts:463`                      | none                                                                       | N/A       |          |        |                |
| Internal load balancer                             | `lib/ecs-gateway-stack.ts:172`                                | `lib/gateway-service.ts:275`                                               | PRESENT   |          |        |                |
| HTTPS required when internet-facing                | `config/schema.ts:381-390`                                    | HTTPS or an explicit `allowPlainHttp`; HTTP redirects: `:232`              | PRESENT   |          |        |                |
| WAF: per-IP rate limit                             | `lib/waf.ts:68-76`                                            | `lib/waf.ts:71` (off in the POC by the owner's decision)                   | PRESENT   |          |        |                |
| WAF: AWS Common Rule Set                           | `lib/waf.ts:50-58`                                            | reputation list and known bad inputs instead: `lib/waf.ts:65-66`           | WEAKER    | LATER    | S      | 1 USD plus WAF |
| WAF: block list of addresses                       | `lib/waf.ts:88-103`                                           | none                                                                       | N/A       |          |        |                |
| Non-root container                                 | `lib/gateway-stack.ts:273-280`                                | `docker/gateway/Dockerfile:90`                                             | PRESENT   |          |        |                |
| Read-only root filesystem, no capabilities         | `lib/gateway-stack.ts:331-337`                                | none on the task definition                                                | WEAKER    | SHOULD   | M      | 0              |
| Bedrock over a VPC endpoint (L2)                   | `lib/network-stack.ts:224-230`                                | `lib/network.ts:140`; off in an imported VPC (`vpcEndpoints=false`)        | WEAKER    | LATER    | S      | about 16 USD   |
| STS over a VPC endpoint                            | `lib/network-stack.ts:247-253`                                | none (no role assumption)                                                  | N/A       |          |        |                |
| Database reachable from the workload only          | `lib/network-stack.ts:204-207`                                | `lib/database.ts` (security group from the tasks)                          | PRESENT   |          |        |                |
| Storage encryption                                 | `lib/data-stack.ts:91` (default key)                          | customer managed key: `lib/gateway-stack.ts:91`, `lib/database.ts:94`      | PRESENT   |          |        |                |
| Production-account guard                           | `scripts/preflight.sh:100-120`, `scripts/destroy.sh:115-161`  | `scripts/preflight.sh:90`; `Makefile` (`CONFIRM=deploy`, account match)    | PRESENT   |          |        |                |

### Infrastructure and platform

| Feature                                     | Reference (file:line)                                       | Ours (file:line)                                                          | Status    | Priority | Effort | Cost         |
| ------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------- | --------- | -------- | ------ | ------------ |
| EKS cluster, node group, control-plane logs | `lib/cluster-stack.ts:121-164`                              | ECS Fargate                                                               | N/A       |          |        |              |
| AWS Load Balancer Controller, Ingress       | `lib/gateway-stack.ts:126`, `:502`                          | load balancer in CDK                                                      | N/A       |          |        |              |
| OpenTelemetry auto-injection switched off   | `lib/gateway-stack.ts:259-264`                              | not applicable on ECS                                                     | N/A       |          |        |              |
| ECS Fargate variant                         | `lib/ecs-gateway-stack.ts:91-162`                           | `lib/gateway-service.ts`                                                  | PRESENT   |          |        |              |
| Two replicas                                | `lib/gateway-stack.ts:248`, `lib/ecs-gateway-stack.ts:151`  | default 2 (`lib/gateway-service.ts:285`); the POC runs 1 to save cost     | WEAKER    | LATER    | S      | about 20 USD |
| Autoscaling of the gateway                  | none (node group 2 to 3 only)                               | CPU and memory target tracking: `lib/gateway-service.ts:616-625`          | PRESENT   |          |        |              |
| Rolling update 100/200                      | `lib/ecs-gateway-stack.ts:158-159`                          | `lib/gateway-service.ts:286-287`, plus circuit breaker `:296`             | PRESENT   |          |        |              |
| Startup, readiness, and liveness checks     | `lib/gateway-stack.ts:353-367`; ECS target `:232`           | liveliness for container and target: `lib/gateway-service.ts:184`, `:333` | WEAKER    | SHOULD   | S      | 0            |
| Graviton by default                         | `config/schema.ts:494`                                      | `lib/gateway-service.ts:139`                                              | PRESENT   |          |        |              |
| Database                                    | Aurora Serverless v2, 1 to 4 ACU: `lib/data-stack.ts:61-83` | RDS PostgreSQL `t4g`: `lib/database.ts:84`                                | DIFFERENT |          |        |              |
| Database deletion                           | `lib/data-stack.ts:95` (`DESTROY`)                          | deletion protection, snapshot, 7-day backup: `lib/database.ts:103-106`    | PRESENT   |          |        |              |
| New VPC, two zones, one NAT gateway         | `lib/network-stack.ts:114-116`                              | `lib/network.ts`; also an existing VPC and own egress                     | PRESENT   |          |        |              |
| Container Insights                          | `lib/ecs-gateway-stack.ts:76`, `lib/cluster-stack.ts:176`   | `lib/gateway-service.ts:264`                                              | PRESENT   |          |        |              |
| Tags `Project`, `ManagedBy`                 | `bin/app.ts:42`                                             | `Project`, `Environment`, `Env`: `bin/app.ts:38-40`                       | DIFFERENT | LATER    | S      | 0            |
| Image source                                | `ghcr.io` by tag: `lib/ecs-gateway-stack.ts:115`            | own ECR, immutable, digest-pinned base: `lib/registry-stack.ts:42`        | PRESENT   |          |        |              |

### Operations

| Feature                                               | Reference (file:line)                          | Ours (file:line)                                                 | Status    | Priority | Effort | Cost |
| ----------------------------------------------------- | ---------------------------------------------- | ---------------------------------------------------------------- | --------- | -------- | ------ | ---- |
| Preflight: tools, identity, Region, bootstrap, models | `scripts/preflight.sh:84-255`                  | `scripts/preflight.sh` (also model access per entry)             | PRESENT   |          |        |      |
| Preflight: quotas (zones, VPCs, Elastic IPs)          | `scripts/preflight.sh:261-310`                 | none                                                             | MISSING   | SHOULD   | S      | 0    |
| Configuration wizard                                  | `scripts/configure.ts:118-316`                 | `envs/<name>.sh` files, validated by `lib/config.ts`             | DIFFERENT |          |        |      |
| Teardown script with a leftover audit                 | `scripts/destroy.sh:720-759`, audit `:623-715` | no destroy by rule; `DEPLOY.md:265` (rollback)                   | WEAKER    | SHOULD   | S      | 0    |
| Structured logs, 30-day retention                     | `lib/ecs-gateway-stack.ts:108-110`             | JSON logs, `logRetentionDays`: `lib/gateway-service.ts:125`      | PRESENT   |          |        |      |
| Troubleshooting guide                                 | `docs/TROUBLESHOOTING.md:16-638`               | `docs/TROUBLESHOOTING.md`, `RUNBOOK.md`                          | PRESENT   |          |        |      |
| Release notes and upgrade notes                       | `docs/RELEASE.md:9-257`, `CHANGELOG.md`        | `CHANGELOG.md`, `CONTRIBUTING.md` (pins), `scripts/bump-deps.sh` | PRESENT   |          |        |      |
| Pre-production checklist                              | `README.md:610-638`                            | `AUDIT.md` (validation record, feature verification)             | DIFFERENT |          |        |      |
| Public-address helper for the allowlist               | `scripts/detect-ip.sh:17-53`                   | none (VPN ranges)                                                | N/A       |          |        |      |

### CI/CD, testing, documentation

| Feature                                | Reference (file:line)                                              | Ours (file:line)                                                            | Status    | Priority | Effort | Cost |
| -------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------- | --------- | -------- | ------ | ---- |
| Unit and synthesized-template tests    | `test/unit/*`, `test/snapshot/*` (161 cases)                       | `test/unit`, `test/stack` (987 on December 8, 2026), cdk-nag, coverage gate | PRESENT   |          |        |      |
| Local stack against a mock Bedrock     | `docker/docker-compose.yml:53-92`, `docker/mock-bedrock/server.py` | `test/plugin_e2e.py` (image and mock provider); compose calls real Bedrock  | DIFFERENT | LATER    | S      | 0    |
| End-to-end script against a deployment | `scripts/e2e-test.sh:28-58`                                        | `scripts/smoke-test.py`, `test/live`                                        | PRESENT   |          |        |      |
| LocalStack deployment of three stacks  | `scripts/verify-localstack.sh:264-309`                             | none (cfn-lint, cdk-nag, and the real deployment)                           | N/A       |          |        |      |
| Dependabot                             | `.github/dependabot.yml:3-16` (npm, actions)                       | `.github/dependabot.yml` (five ecosystems)                                  | PRESENT   |          |        |      |
| Bundled-dependency CVE prune           | `scripts/prune-bundled-cve.js:58-178`                              | `yarn npm audit` gate and `resolutions` in `package.json`                   | DIFFERENT |          |        |      |
| Make targets                           | `Makefile:48-109`                                                  | `Makefile`                                                                  | PRESENT   |          |        |      |
| Architecture diagrams, Chinese README  | `assets/diagrams/*`, `README.zh-CN.md`                             | one Mermaid diagram: `README.md:29`                                         | N/A       |          |        |      |

## Details and proposed changes

### 1. Preflight quota checks (MISSING, SHOULD, S)

The reference fails before a deploy when the account has fewer than two zones or no VPC left, and
warns when Elastic IPs are short (`scripts/preflight.sh:261-310`). Ours checks models and
bootstrap only. Our own-egress fix is blocked on exactly this quota (5 of 5 Elastic IPs), found
only after the change was built.

Change: in `scripts/preflight.sh`, add read-only checks (`describe-addresses` against quota
`L-0263D0A3`, `describe-vpcs` against `L-F678F1CE` when no `vpcId` is given, two zones). Fail only
when the selected shape needs the resource. Test in `test/python/test_preflight.py`. Risk: none.

### 2. `context_window_fallbacks` (DONE on December 9, 2026, not deployed)

Done on branch `feat/litellm-upgrade-features`: `simple` to `standard` then `complex`, and
`standard` to `complex`, required by both validators, with an in-image test and one live check.
The text below is the analysis as written.

A request too large for the model's window fails today; the reference names a larger-window model
to retry on. Our validator already checks that such a key names existing groups
(`lib/routing-config.ts:577`), but the catalog does not set it.

Change: in `profiles/litellm.yaml` `router_settings`, add `context_window_fallbacks` from `simple`
to `standard` and from `standard` to `complex`, after confirming each target's input window is
larger (the reference notes LiteLLM does not check this). Mirror the rule in `catalog.py`, add
tests in both validators, and one in-image test. Risk: a large request moves to a dearer model;
the `x-litellm-model-name` header and the fallback metric show it.

### 3. Read-only root filesystem (WEAKER, SHOULD, M)

The reference pod runs with a read-only root, no privilege escalation, and all capabilities
dropped, with writable `emptyDir` mounts for `/tmp` and caches (`lib/gateway-stack.ts:331-346`).
Our container is non-root only.

Change: `readonlyRootFilesystem: true` on the container in `lib/gateway-service.ts`, with task
volumes for `/tmp` and the home and cache paths that LiteLLM and Prisma write (the reference's
troubleshooting section 4 lists them). `start.sh` writes its files to `/tmp` already. Verify with
the in-image tests run under `--read-only` and with compose. Risk: a missed write path stops the
task at start; the deployment circuit breaker rolls back.

### 4. Readiness health check (WEAKER, SHOULD, S)

Our target group and container check `/health/liveliness`, which answers while the database is
unreachable. The reference uses `/health/readiness` for the target group
(`lib/ecs-gateway-stack.ts:232`).

Change: target group health check path to `/health/readiness` in `lib/gateway-service.ts:333`,
keeping liveliness for the container check. `API_PATHS` is unaffected (the check comes from the
load balancer). Risk: a database outage takes every task out of service, which is correct when
keys cannot be verified, but see open decision 2.

### 5. Claude Code key helper (MISSING, SHOULD, S)

The reference ships a helper script and a `settings.json` example, with a note on rotation
(`scripts/claude-code/litellm-key.sh:10-18`). Ours documents environment variables with a static
key. Yesterday's local check answered `/v1/messages` with a bearer key, so the static form works;
the helper adds rotation without editing shell profiles.

Change: add `scripts/claude-code/gateway-key.sh` and a `settings.json` example (group names
`claude-sonnet`, `claude-haiku`, `switchyard`), and a paragraph in `README.md` "Connect Claude
Code". Risk: none.

### 6. Thinking parameters (MISSING, SHOULD, S)

The reference documents which thinking fields each Claude generation accepts and that
`drop_params` must not strip them (`README.md:474-488`). We have no statement and no test that a
`thinking` request passes through our gateway.

Change: one opt-in live test in `test/live/test_live_bedrock.py` (a `thinking` request to
`claude-sonnet` returns a thinking block or its signature), and a short section in
`docs/MODELS.md`. Risk: none. Cost: one small request when the test is run.

### 7. Leftover-resource audit (WEAKER, SHOULD, S)

The reference teardown ends with a zero-residue audit by tag and prefix
(`scripts/destroy.sh:623-715`). We do not destroy, but we already have one leftover (a Container
Insights log group from before the rename) found by hand.

Change: `scripts/residue-audit.sh` and `make residue ENV=<name>`: read-only listing of resources
tagged `Project=afxm-llm-gateway` or named `afxm-llm-gateway*` that are not in the two stacks. No
delete. Risk: none.

### 8. Bedrock Runtime endpoint alone in an existing VPC (WEAKER, LATER, S)

In the POC, Bedrock calls leave through the VPC's NAT gateway. `vpcEndpoints=true` would create
all six interface endpoints (about 96 USD a month for two zones). The reference's L2 is the
Bedrock endpoint only.

Change: a context key such as `bedrockEndpoint=true` in `lib/config.ts` and `lib/network.ts` that
creates only the Bedrock Runtime endpoint in the task subnets. Cost: about 8 USD per zone per
month plus data. Risk: private DNS for `bedrock-runtime` changes for the whole VPC, so other
workloads in that VPC would use the endpoint too; its security group must allow them. That makes
it a decision for the VPC's owner.

### 9. Application inference profiles (MISSING, LATER, M)

The reference describes them for cost attribution in AWS billing. Our validators accept only the
prefixes in `BEDROCK_PREFIXES`, and the IAM grant has no `application-inference-profile` resource.
Our per-key and per-team spend already comes from LiteLLM.

Change, if billing-side attribution is wanted: a catalog field for the profile ARN, both
validators, `lib/bedrock-policy.ts`, and an EU-only rule (a profile wraps a regional model, not a
`global.` one). The profiles themselves would be created outside this stack.

### 10. WAF Common Rule Set (WEAKER, LATER, S)

Ours has the reputation list, known bad inputs, a rate limit, and a size limit; the reference adds
the Common Rule Set. Its `SizeRestrictions_BODY` rule blocks bodies over 8 KB, which would refuse
ordinary prompts, so it must be excluded.

Change: add the group in `lib/waf.ts` with that rule set to count. Only matters once `enableWaf`
is true. Cost: 1 USD a month for the rule plus the web ACL itself.

### Smaller items (LATER)

- **Cross-account role per model:** `aws_role_name` in the catalog, a trust and `sts:AssumeRole`
  with `sts:TagSession` grant. Only if Bedrock usage must be billed to another account.
- **`allow_requests_on_db_unavailable`:** see open decision 2.
- **`LITELLM_DETAILED_TIMING=true`:** one environment variable in `lib/gateway-service.ts`; adds
  log volume.
- **Timeout above 600 s:** raise `MAX_REQUEST_TIMEOUT_SECONDS` and the idle timeout together.
- **`ManagedBy=cdk` tag:** one line in `bin/app.ts`; re-tags every resource on the next deploy.
- **Compose against a mock provider:** a second compose file reusing the mock of
  `test/plugin_e2e.py`, for local runs with no AWS credentials.
- **Second task:** `desiredCount=2` in `envs/poc.sh` when availability matters more than cost.

## What we have that the reference lacks (keep)

- Validated catalog at synth and at start, with IAM derived from it; EU-first region policy.
- Tier groups, Switchyard routing, and fallbacks that are checked to exist.
- Vertex AI (Gemini) and OCR on `POST /v1/ocr` with its guard rules.
- Request guard against caller credentials; path allowlist on the load balancer.
- Auth0 SSO with role mapping; password sign-in off when SSO is set.
- Valkey cache for shared rate-limit and budget counters.
- CloudWatch dashboard, eight alarms, embedded metrics, cost alarm.
- Customer managed KMS key, database deletion protection and backups, access-log bucket.
- Existing-VPC deployment, own-egress option, Route 53 records, TLS 1.3 policy.
- Own ECR registry, digest and hash pins, Trivy and pip-audit gates, gitleaks, CodeQL, CI and a
  manual deploy workflow, cdk-nag, coverage thresholds, in-image and live tests, a bench.
- No prompt content in logs or spend rows.

## Not adopting

| Reference feature                                               | Reason                                                                                               |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `store_model_in_db: true`                                       | Models added in the UI would bypass the catalog rules, the region policy, and the derived IAM grant. |
| `store_prompts_in_spend_logs: true`                             | Prompts must not be stored.                                                                          |
| `us.` profiles and cross-Region peering                         | Region policy: EU first, `global` only without an EU offer.                                          |
| Internet-facing modes, "allow all except", open-internet opt-in | Private, VPN-only access.                                                                            |
| WAF address block list                                          | Meaningless behind an internal load balancer with an allowlist.                                      |
| Forwarding every LiteLLM route to clients                       | The path allowlist keeps management routes on the admin network.                                     |
| Upstream image from `ghcr.io` by tag                            | Images come from our ECR, pinned.                                                                    |
| Aurora Serverless v2                                            | The low-cost database decision; 1 ACU minimum costs several times the `t4g.micro`.                   |
| Database `removalPolicy: DESTROY`                               | We keep deletion protection and a final snapshot.                                                    |
| `destroy.sh`                                                    | No destroy commands from this repository; the audit part is gap 7.                                   |
| Configuration wizard, LocalStack run, address helper            | `envs/<name>.sh`, cfn-lint with cdk-nag, and VPN ranges cover the same needs.                        |
| EKS, node groups, Load Balancer Controller, Pod Identity        | We run on ECS Fargate.                                                                               |

## Open decisions

1. **Which gaps to build.** Default: none until you say; I recommend 1 to 7 (all free, no
   deployment needed for 1, 5, 6, 7; a deployment for 2, 3, 4).
2. **Behaviour when the database is down.** Either refuse traffic (readiness check, gap 4) or
   keep serving (`allow_requests_on_db_unavailable`, with keys served from cache and budgets not
   enforced meanwhile). They pull in opposite directions. Default: neither changed. Recommended:
   gap 4 alone, because budgets and key checks matter more here than availability.
3. **Bedrock endpoint in the shared VPC (gap 8).** It changes name resolution for every workload
   in `vpc-003ccb05c584ec782`. Needs the VPC owner's agreement.
4. **Billing-side attribution (gap 9) and cross-account roles.** Only worth building if finance
   needs Bedrock cost split in AWS billing, not only in LiteLLM.
5. **Second task in the POC.** About 20 USD a month more for the task; default stays 1.

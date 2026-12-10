# Security Policy

## Reporting a Vulnerability

Report a potential security issue privately to the repository owner and to the bank's
information security team, through the internal channels you already use for security
incidents. Include the commit, the steps to reproduce, and the impact you expect.

**Do not create a public issue for a security vulnerability**, and do not put keys, client
secrets, or account IDs in an issue, a pull request, or a chat message.

If the problem is in an upstream component (LiteLLM, NVIDIA Switchyard, or the AWS sample this
repository was forked from), the owner reports it to that project.

## Scope and Intent

This repository is the Afreximbank LLM gateway: LiteLLM with the NVIDIA Switchyard routing
plugin on Amazon ECS with AWS Fargate, in front of the EU inference profiles of Amazon Bedrock
and, when a Google key is stored, Google Vertex AI (Gemini and OCR). It was reworked from an AWS sample for a proof of concept run in production conditions.

**One deployment exists: the private POC of December 7, 2026** ([DEPLOY.md](DEPLOY.md)), in an
existing VPC behind an internal load balancer, without AWS WAF, with one task and a single-AZ
database. The controls below are in the code and are checked by stack tests, cdk-nag, and cfn-lint
on the synthesized template. On the POC, [DEPLOY.md](DEPLOY.md#verification) records these checks:
HTTPS on both names and the redirect from HTTP, no access from the internet, the API documentation
answering only from the admin networks, the SSO redirect to Auth0, and model calls through `eu.*`
and `global.*` profiles under the task role. Nothing else has been observed on deployed
infrastructure; "Known limitations" lists what was not. The [validation record](AUDIT.md#validation-record) lists what was
exercised, and [AUDIT.md](AUDIT.md) lists the findings and the open decisions. Review both with
your security team before a deployment.

The controls, by area:

- **Network exposure.** The load balancer's security group accepts traffic only from
  `allowedCidr` and `adminCidr`. Synth rejects `0.0.0.0/0` and any `/0` range for both. The
  load balancer forwards five API paths (`/v1/chat/completions`, `/v1/messages`,
  `/v1/messages/count_tokens`, `/v1/models`, `/health/liveliness`) and, with rules of their
  own, `/v1/ocr`, `/v1/embeddings`, and `/v1/responses` for every allowed source. Everything else LiteLLM serves (Admin UI, SSO callback, API docs, key and team management)
  is forwarded only for `adminCidr`; other sources get the load balancer's own `404`. The
  allowlists work at the network level: everyone behind an allowed address can reach the paths.
- **HTTPS by default.** Synth fails unless you pass `domainName` with either `hostedZone` (CDK
  creates the ACM certificate and the alias record) or `certificateArn` (an existing ACM
  certificate), or opt in to plain HTTP with `-c allowPlainHttp=true`. With the opt-in, CDK
  prints a synth warning, and keys, prompts, tool results, source code, and responses cross
  the network unencrypted between the client and the load balancer. Auth0 sign-in is refused
  over plain HTTP. Use the opt-in only for a short test with non-sensitive data.
- **Private tasks and endpoints.** The tasks run in private subnets with no public IP, and the
  database in isolated subnets. Calls to Amazon Bedrock Runtime, Secrets Manager, Systems
  Manager, CloudWatch Logs, and Amazon ECR use interface endpoints, and image layers use the
  S3 gateway endpoint. One NAT gateway remains for the Auth0 token and userinfo endpoints and
  for Google Vertex AI. A VPC flow log records rejected traffic.
- **Keys and users.** LiteLLM checks a key on every API request. The master key is the
  administrator key: use it to create per-user and per-application keys with model lists and
  budgets, and keep it out of clients. Keys, teams, and spend are stored in PostgreSQL.
- **Admin UI sign-in.** The Admin UI and the API docs are enabled, and reachable from
  `adminCidr` only. Sign-in is Auth0 through LiteLLM's generic OIDC SSO. Users with the Auth0
  role `LLM_GATEWAY_ADMIN` become `proxy_admin`; everyone else is `internal_user_viewer`.
  `allowedEmailDomains` can limit who may sign in. With an SSO client configured, password and
  master-key sign-in to the UI is off (`disable_env_credential_login: true`), and the login
  page goes straight to Auth0 (`AUTO_REDIRECT_UI_LOGIN_TO_SSO`, true by default).
  `-c uiAuth=password` uses a generated username and password instead.
- **Secrets.** Secrets Manager generates the master key suffix, the database password, and the
  password login when it is used. The Auth0 client secret is created outside the stack, so it
  never passes through CloudFormation. The Google service-account key is stored by hand in a
  secret the stack creates as `{}`. Settings that are not secret are SSM parameters under
  `/afxm-llm-gateway/<envName>/`. All of them reach the container through the task
  definition's `secrets`; none is in the template, the image, or this repository.
- **Encryption.** One customer managed KMS key with yearly rotation encrypts the secrets, the
  database and its Performance Insights data, the log groups, and the alarm topic. The
  database accepts TLS connections only. The access-log bucket uses SSE-S3, because load
  balancer log delivery supports nothing else, and refuses requests without TLS.
- **Database.** RDS PostgreSQL is not public, accepts connections from the task security group
  only, has deletion protection and seven days of backups, and leaves a final snapshot when
  the stack is deleted. A standby runs in a second Availability Zone unless `dbMultiAz=false`.
- **AWS WAF.** The web ACL has the Amazon IP reputation list, the known-bad-inputs rule group,
  a rate limit of 2,000 requests per five minutes per source address, and a size limit that
  answers `413` when `Content-Length` is 20 MB or more. It keeps no sampled requests, because
  each sample would store every request header, including the key, for three hours. If you
  add AWS WAF logging, redact the `authorization` header.
- **IAM.** The task role may call `bedrock:InvokeModel` and
  `bedrock:InvokeModelWithResponseStream` on the inference profiles of the catalog's ID
  prefixes by pattern (the 19 wildcard groups: EU profiles, and `global.*` profiles of models
  with no EU profile), on their foundation models only through those profiles
  (`ForAnyValue:StringLike` on `bedrock:InferenceProfileArn`; `eu-*` Regions for an EU profile,
  the stack's Region and the Region-less ARN for a global one), on the in-Region models of
  those prefixes in the stack's Region, and on the three embedding models by exact ID. It has
  no AWS Marketplace action. The policy is derived from `profiles/litellm.yaml` and any
  `GATEWAY_MODEL_<CATALOG_ID>` override at synth. On the POC, 58 of the 59 listed models
  answered through the gateway ([DEPLOY.md](DEPLOY.md#verification)).
- **EU first.** The catalog validator, at synth and again at container start, accepts a
  Bedrock model only when its ID starts with a prefix of one table (`BEDROCK_PREFIXES`): an
  `eu.*` inference profile, a model served in the stack's Region, or a `global.*` profile for
  a model the EU does not offer. It rejects `us.*` profiles, unknown vendors, a `global.*`
  entry whose `eu.*` twin is in the catalog, any stack Region that is not an EU Region, and
  any Vertex AI location that is not an EU location or `global`. The five priced models and
  every Claude and Nova model run in the EU; the README table
  [Where each model runs](README.md#where-each-model-runs) lists the `global` ones.
- **Caller credentials.** The gateway plugin rejects a request that carries its own `api_key`,
  AWS keys, or an `Authorization` entry in `extra_headers`, `headers`, or
  `provider_specific_header`, anywhere in the body (fallback targets included), with HTTP 400.
  Validation rejects the two LiteLLM settings that turn its request-body guard off,
  `allow_client_side_credentials` and `configurable_clientside_auth_params`. Every Bedrock
  call runs under the task role.
- **Data.** Prompts and completions pass through LiteLLM to the selected model.
  `turn_off_message_logging: true` and `store_prompts_in_spend_logs: false` keep them out of
  logs, callbacks, and the spend table, and validation requires both. The metrics callback
  writes one JSON line per model call with the request ID, model group, model, team, key
  alias, token counts, cost, and latency, and never prompt or response text. Load balancer
  access logs record the path, status, timing, and client address of each request, never a
  header or a body. Log groups keep three months; access logs keep 90 days.
- **Monitoring.** Alarms on 5xx responses, latency, Bedrock throttles, failed fallbacks,
  estimated daily cost, unhealthy tasks, database CPU, and database storage notify an
  encrypted SNS topic. Pass `alarmEmail`, or subscribe to the topic, or nobody is notified.
- **Image.** Every base image and package is pinned by digest or hash. CI scans the image
  with Trivy and fails on a High or Critical vulnerability that has a fix, and runs pip-audit
  over the image's Python packages. The container runs as the non-root user of the LiteLLM base image (uid 65532).
- **Coding demo.** The bench runner executes model-written Python. It removes AWS credentials
  from the subprocess environment and runs the tests on a temporary copy of the workspace
  with `HOME` set to that copy, which is not a sandbox. It saves model messages, tool results,
  and code in its local results directory; protect those artifacts as workload data.

## Known limitations

These items are accepted as they are. Each one is documented here instead of being changed in
code:

- **LiteLLM Lens (optional, `enableLens`) holds usage data outside the database.** Its ClickHouse
  keeps one spend record per model call (key, team, user, model, tokens, cost; no message text)
  for `lensRetentionDays`. With `lensStoreContent=true` it also keeps the prompts and replies of
  agent traces. Lens trusts the gateway: whoever holds the two shared secrets can read and write
  that data, and only the gateway tasks reach its listener. The Lens instance runs ClickHouse and
  Lens as two services on one EC2 host (only the Lens task reaches the ClickHouse port), which the owner patches by moving `lensAmiId`.
- **The Chat model logos are a patch of LiteLLM's UI.** The image adds one script tag to the
  exported UI pages. It reads the page and loads logo files from the gateway; it sends nothing.
  A LiteLLM upgrade can make it stop matching, and then the generic icons come back.
- **Every model of an allowed prefix is callable.** The 19 wildcard groups and the task role
  cover every model whose ID starts with a prefix of the catalog: EU profiles, in-Region
  models, and the `global.*` profiles. A key without a model list can call the most
  expensive of them, and the gateway's cost figure for those calls is an estimate from US list
  prices, or 0 for a model the pinned LiteLLM does not know. Give keys model lists and budgets.
- **Gemini and OCR leave AWS.** Both run on Google Vertex AI with a service-account key from
  Secrets Manager. Prompts and documents go to Google Cloud, in an EU location by default. Both
  are served only once the key is stored; `ocrEnabled=false` turns OCR off regardless. Neither was called
  during this work.
- **`global` is allowed where the EU does not offer a model.** The validators accept a
  `global.*` inference profile and the Vertex AI location `global`; such a request may be
  processed outside the EU. The catalog ships `global.*` entries (Ergo, GPT, Grok, GLM, Kimi);
  the README table [Where each model runs](README.md#where-each-model-runs) lists them. No
  shipped Vertex AI entry uses `global`.
- **The response cache is shared by all keys.** With `responseCacheTtlSeconds`, an answer is
  served to any caller who sends the same model group, messages, and parameters within the
  time to live, and Valkey holds answer text for that long. It is off by default. A caller
  keeps an answer out of it with `"cache": {"no-store": true}`.
- **The guardrail and the request log were never run.** `enableGuardrail` and
  `enableRequestLog` are covered by unit and stack tests only. The guardrail uses the
  AWS-owned key, masks a fixed list of data types (no names or addresses), and may hold back a
  streamed answer until it is complete. Check both on a deployment before relying on them.
- **Default key limits do not reach existing keys.** A key created before the limits keeps
  what it had, including no limit.
- **Embedding models are callable by any key without a model list**, like the other
  `bedrock/<ID>` groups.
- **OCR documents are held in memory**, up to `ocrMaxFileMb` each (15 MB by default). A
  document URL is downloaded by the gateway through the NAT gateway: only `https` on port 443,
  only public addresses, checked again on every redirect. A server that sends no
  `Content-Length` is read for up to 20 seconds before the size limit applies.
- **The OCR page limit is exact only with a `pages` list.** Without one, the gateway counts a
  PDF's page objects, which undercounts a PDF with compressed object streams.
- **Checked on one deployment only, and in part.** The private POC ([DEPLOY.md](DEPLOY.md)) is
  the only deployment. Not checked on deployed infrastructure: AWS WAF (off on the POC), the
  alarms (no subscriber), autoscaling, the Multi-AZ database, the shape with a new VPC and
  interface endpoints, the guardrail, the request log, and Gemini and OCR (they time out from
  the POC's VPC).
- **Auth0 sign-in checked in part.** On the POC the SSO path redirects to Auth0 with the
  application's client ID, and the owner signed in to the Admin UI in a browser
  ([DEPLOY.md](DEPLOY.md#verification)). No check of the role mapping (administrator against
  viewer) is recorded.
- **Auth0 application setup is manual in part.** Auth0 enables every connection for a new
  application, customer databases included. After `scripts/auth0-setup.sh`, switch off every
  connection except the staff identity provider and set `allowedEmailDomains`. The script
  assigns the role to nobody.
- **Five SSO users without a licence.** LiteLLM limits free SSO to five users. Beyond that it
  needs a LiteLLM licence or `-c uiAuth=password`.
- **`adminCidr` defaults to `allowedCidr`.** Unless you pass a narrower `adminCidr`, every
  client network can reach the Admin UI, the API docs, and the management API. LiteLLM answers
  some of those routes without a key.
- **Master key.** It is a full administrator key with no spend cap. With `uiAuth=password`
  it also signs in at the Admin UI. Hold it in Secrets Manager, use per-user keys with budgets,
  and rotate it as the [runbook](RUNBOOK.md#key-rotation) describes.
- **No automatic secret rotation.** LiteLLM reads its secrets only at start. The runbook has
  the manual steps for the master key, the Auth0 client secret, the database password, and
  the Google key.
- **Wide `allowedCidr` and `adminCidr` ranges.** The stack rejects only world-open ranges and
  accepts any narrower IPv4 CIDR.
- **Shared source addresses.** The AWS WAF rate limit counts per source address, so users
  behind one NAT address share it.
- **Size limit by header only.** AWS WAF inspects only the first 8 KB of a body behind an
  Application Load Balancer, so the size rule reads `Content-Length`. A chunked upload carries
  no `Content-Length` and is not limited.
- **Open egress through the NAT gateway.** The NAT gateway is there for Auth0 and Vertex AI,
  but nothing limits the tasks to those destinations.
- **Port 80 in HTTPS mode.** With a domain, port 80 stays open to redirect to HTTPS. A client
  configured with `http://` sends its key before the redirect, so always use the `https://`
  URL.
- **Path rule edge cases.** The load balancer's path rule has not been tested with
  dot-segment, percent-encoded, or mixed-case paths.
- **Cost figures are estimates.** The cost alarm, the dashboard, and the Admin UI multiply
  token counts by the prices in the catalog. Cache reads and writes and later price changes
  are not reflected. Create an AWS Budgets alert for Amazon Bedrock as well.
- **Log content.** The metric log lines were checked locally and carry no prompt text. Treat
  the LiteLLM log group as workload data anyway: it holds request IDs, key aliases, team
  names, and whatever LiteLLM itself writes at `LITELLM_LOG=INFO`.
- **Retained resources.** The KMS key and the access-log bucket outlive `cdk destroy`, and the
  database leaves a final snapshot. The log groups are deleted with the stack.
- **Credentials in the catalog.** Validation doesn't reject credentials in a deployment's
  `litellm_params`. Never put them there: the catalog text goes into the task definition and
  the template in plain text.
- **Local secrets.** `.env.local` holds the local master key, the database password, the
  Auth0 client secret, and the Google key when one is set. It is gitignored, and `scripts/auth0-setup.sh` refuses to write to a
  file that is not. Compose publishes the gateway on `127.0.0.1` only.
- **Key on command lines.** The README's and the runbook's commands pass keys on command lines
  and keep them in your shell's environment. Use a single-user machine.
- **No sandbox for the coding demo.** The runner executes model-written Python as your user,
  with your file-system and network access, outside any container or operating-system
  sandbox. Use a disposable environment with no long-lived AWS credentials on disk.
- **Image findings.** As of 2026-12-09, on the LiteLLM 1.113.0 base, Trivy reports no High or
  Critical vulnerability that has a fix, and pip-audit reports no known vulnerability in the
  image's Python packages; CI ignores none. The two Medium findings accepted on the 1.102.4
  base (`glibc` 2.44-r6, `opentelemetry-api` 1.28.0) went with that base. Lower severities were
  not listed again. Vulnerabilities without a fixed release stay until the base image moves.
  Scan the image before you deploy.
- **Node.js and the `openssl` command in the image.** LiteLLM's Prisma CLI needs both for the
  database migrations, so they stay, at the versions of the base image.
- **LiteLLM upgrades are manual.** Dependabot doesn't update the LiteLLM base image.
  [Design decisions](docs/DECISIONS.md#litellm-upgrades-are-manual) describes the upgrade.
- **Builder-stage maturin pin.** The image's builder stage installs maturin from PyPI by
  version, without a hash. That stage is discarded and does not ship.
- **Base images outside Amazon ECR Public.** LiteLLM publishes its image only on the GitHub
  Container Registry, and the Dockerfile frontend comes from Docker Hub. Both are pinned by
  digest, so a moved tag can't change the build.
- **PyO3 0.28 in the Switchyard extension.** Switchyard's manifests pin PyO3 0.28.3, which has
  GHSA-36hh-v3qg-5jq4 and GHSA-chgr-c6px-7xpp (fixed in 0.29.0). The extension doesn't call
  the affected APIs (`nth` and `nth_back` on list and tuple iterators, and
  `PyCFunction::new_closure`). The image build moves the other crates with advisories to
  fixed releases.
- **Version ranges in `package.json`.** `yarn install --immutable` installs the exact versions
  and checksums in `yarn.lock`, and fails if the lockfile would change. Use it instead of a
  plain `yarn install`.

See the [README](README.md) for the architecture and the configuration reference, the
[runbook](RUNBOOK.md) for key rotation and sign-in problems, and [AUDIT.md](AUDIT.md) for the
findings and their status.

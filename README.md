# Afreximbank LLM gateway

An OpenAI- and Anthropic-compatible gateway in front of Amazon Bedrock, for coding agents and
internal applications. It runs [LiteLLM](https://github.com/BerriAI/litellm) on ECS Fargate with
the [NVIDIA Switchyard](https://github.com/NVIDIA-NeMo/Switchyard) routing plugin, and calls the
**EU cross-Region inference profiles** (`eu.*`) of Claude and Amazon Nova from `eu-west-1`.
Gemini and OCR (`POST /v1/ocr`) on Google Vertex AI are optional and need a Google key. The
region rule for every model is EU first, and `global` only where the EU does not offer the model.

This repository started as a fork of the AWS sample
`sample-route-coding-agent-requests-Amazon-Bedrock-nemo-switchyard`.
[CHANGELOG.md](CHANGELOG.md#changes-compared-with-the-upstream-sample) sums up what the fork
changed, and [AUDIT.md](AUDIT.md) records the findings and what is still open.

- [Architecture](#architecture)
- [Models](#models)
- [Run it locally](#run-it-locally)
- [Deploy](#deploy)
- [Configuration reference](#configuration-reference)
- [Use the gateway](#use-the-gateway)
- [Connect Claude Code](#connect-claude-code)
- [Admin UI and Auth0](#admin-ui-and-auth0)
- [Dashboard and alarms](#dashboard-and-alarms)
- [Development](#development)
- [More documentation](#more-documentation)

## Architecture

```mermaid
flowchart LR
  subgraph clients[Allowed networks]
    agent[Coding agents and apps<br/>allowedCidr]
    admin[Administrators<br/>adminCidr]
  end
  auth0[(Auth0<br/>OIDC sign-in for the Admin UI)]
  vertex[Google Vertex AI, optional<br/>Gemini and Mistral OCR<br/>EU locations]

  subgraph aws[AWS eu-west-1]
    waf[AWS WAF<br/>reputation, rate limit, size limit]
    alb[Application Load Balancer<br/>HTTPS, path and source rules]
    subgraph vpc[VPC, two Availability Zones]
      subgraph private[Private subnets]
        tasks[ECS Fargate tasks x2..6<br/>LiteLLM + Switchyard plugin]
      end
      subgraph data[Isolated subnets]
        rds[(RDS PostgreSQL<br/>keys, teams, spend)]
      end
      vpce[VPC endpoints<br/>Bedrock, Secrets Manager, SSM,<br/>Logs, ECR, S3]
      nat[NAT gateway]
    end
    sm[Secrets Manager + SSM<br/>keys and settings]
    cw[CloudWatch<br/>logs, metrics, dashboard, alarms]
    sns[SNS alarm topic]
    bedrock[Amazon Bedrock<br/>EU inference profiles<br/>Claude and Nova]
  end

  agent -->|/v1/chat/completions, /v1/messages,<br/>/v1/models, /v1/ocr| waf
  admin -->|/ui, /sso, API docs, key management| waf
  waf --> alb --> tasks
  tasks --> rds
  tasks --> vpce
  vpce --> bedrock
  vpce --> sm
  vpce --> cw --> sns
  tasks --> nat
  nat -.->|token and userinfo| auth0
  nat -.->|Gemini and OCR, once a Google key is stored| vertex
```

Request flow:

1. A client sends a request with a LiteLLM key and a model group name: a tier (`simple`,
   `standard`, `complex`), the routed group `switchyard`, or a pinned model (`claude-sonnet`).
2. The load balancer forwards the five API paths (`/v1/chat/completions`, `/v1/messages`,
   `/v1/messages/count_tokens`, `/v1/models`, `/health/liveliness`), `/v1/ocr`,
   `/v1/embeddings`, and `/v1/responses` for every allowed network. Everything else LiteLLM serves (Admin UI, SSO callback, API docs, key management) is forwarded only for
   `adminCidr`; other sources get `404`.
3. LiteLLM checks the key. For a group with two models, the Switchyard plugin picks one from the
   request (profile `stage`) or at random by weight (profile `random`).
4. LiteLLM calls the chosen EU inference profile through the Bedrock Converse API. On a throttle,
   a server error, or a timeout it retries, then falls back to the next group. A prompt too long
   for the tier goes to a tier with a larger context window.
5. The response header `x-litellm-model-name` names the model that answered. One JSON log line per
   call feeds the CloudWatch metrics.

### Network

By default the stack creates its own VPC (`vpcCidr`, default `10.0.0.0/16`): two Availability
Zones, private subnets for the tasks, isolated subnets for the database and the cache, a flow log
of rejected traffic, and the S3 gateway endpoint. Nothing gets a public address: the public
subnets hold the NAT gateway (and a public load balancer, unless `internal=true`) and do not
assign one on launch. `vpcId` runs the stack in an existing VPC instead and creates no network
resource ([DEPLOY.md](DEPLOY.md)).

- **One NAT gateway.** It carries the calls to Auth0 and Vertex AI, and with `vpcEndpoints=false`
  every AWS call as well (Bedrock, ECR, Secrets Manager, CloudWatch Logs). The trade-off: when its
  Availability Zone fails, sign-in, Gemini, and OCR stop, and without the endpoints the tasks in
  the other zone lose AWS too. A second NAT gateway costs as much again; the POC accepts one.
- **Interface endpoints** (`vpcEndpoints`, default `true`): Bedrock Runtime, Secrets Manager, SSM,
  CloudWatch Logs, ECR (two), and STS, so the AWS traffic stays off the NAT gateway. Seven
  endpoints in two zones cost about USD 112 a month; a low-cost environment turns them off.
- **A network behind a transit gateway** (a VPN, an on-premises network): `transitGatewayId`
  attaches the private subnets to it, and `transitGatewayCidrs` names the ranges behind it. Only
  those ranges are routed there, and they must be private ranges (RFC 1918): a public range would
  take the traffic to an internet service away from the NAT gateway. It takes two deployments. The
  first creates the attachment and no route; the owner of a shared transit gateway then accepts
  it. The second, with `transitGatewayRoutes=true`, adds the routes. Until then the stack prints a
  warning at synth, and clients behind the transit gateway cannot reach the load balancer.
- **Names inside the VPC** (`privateDns=true`): one private hosted zone for each served name, with
  an alias record to the load balancer, so the tasks and Lens resolve the gateway's own names
  whatever the public records say.

The ECS services have fixed names: `llm-gateway`, and with Lens `llm-lens` and `llm-clickhouse`.
Their containers have the same names, their task definitions are `<service>-<envName>`, and their
log groups `/afxm-llm-gateway/<envName>/<service>`. A fixed name stops CloudFormation from
replacing a service in place; the [runbook](RUNBOOK.md) says how to replace one.

## Models

One catalog, [`profiles/litellm.yaml`](profiles/litellm.yaml), defines every model, its tier, its
EU price, and the fallbacks. The stack derives the IAM policy and the dashboard price table from it.

| Group you request                                                      | Models (first is preferred)         | Falls back to         |
| ---------------------------------------------------------------------- | ----------------------------------- | --------------------- |
| `simple`                                                               | Nova Lite, Nova Micro               | `standard`            |
| `standard`                                                             | Claude Haiku 5.5, Nova Pro          | `complex`             |
| `complex`                                                              | Claude Sonnet 5.5                   | `standard`            |
| `switchyard`                                                           | Claude Sonnet 5.5, Claude Haiku 5.5 | `complex`, `standard` |
| `nova-micro`, `nova-lite`, `nova-pro`, `claude-haiku`, `claude-sonnet` | that one model                      | none                  |

| Catalog entry   | Bedrock inference profile        | Tier     | Input USD / 1M tokens | Output USD / 1M tokens |
| --------------- | -------------------------------- | -------- | --------------------- | ---------------------- |
| `nova-micro`    | `eu.amazon.nova-micro-v1:0`      | simple   | 0.040                 | 0.160                  |
| `nova-lite`     | `eu.amazon.nova-lite-v1:0`       | simple   | 0.069                 | 0.276                  |
| `nova-pro`      | `eu.amazon.nova-pro-v1:0`        | standard | 0.920                 | 3.680                  |
| `claude-haiku`  | `eu.anthropic.claude-haiku-5-5`  | standard | 0.110                 | 0.550                  |
| `claude-sonnet` | `eu.anthropic.claude-sonnet-5-5` | complex  | 2.200                 | 11.000                 |

### Other Bedrock models

Beside the groups above, the catalog names every other Bedrock chat model that was verified in the
account: group `bedrock/<ID>` calls the model or inference profile `<ID>`. `GET /v1/models` lists
each of them once, and every listed name is callable.

```bash
curl -s "$GATEWAY/v1/chat/completions" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model": "bedrock/eu.anthropic.claude-opus-5-5", "messages": [{"role": "user", "content": "hello"}]}'
```

| Request                                                                                                       | Calls                                                                           | Runs in |
| ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------- |
| `bedrock/eu.anthropic.claude-<model>`, `bedrock/eu.amazon.nova-<model>`                                       | the EU inference profile of that Claude or Nova model                           | EU      |
| `bedrock/eu.meta.llama<model>`, `bedrock/eu.mistral.pixtral-<model>`                                          | the EU inference profile of that Llama or Pixtral model                         | EU      |
| `bedrock/mistral.<model>`, `bedrock/google.gemma-<model>`                                                     | the model in `eu-west-1` (Devstral, Magistral, Ministral, Mistral Large, Gemma) | EU      |
| `bedrock/minimax.minimax-<model>`, `bedrock/nvidia.nemotron-<model>`                                          | the model in `eu-west-1`                                                        | EU      |
| `bedrock/qwen.qwen3-<model>`, `bedrock/openai.gpt-oss-<model>`, `bedrock/zai.glm-4.7-flash`                   | the model in `eu-west-1`                                                        | EU      |
| `bedrock/global.amazon.ergo-1.0`                                                                              | the global inference profile of Ergo                                            | global  |
| `bedrock/global.openai.gpt-<model>`                                                                           | the global inference profile of that GPT model                                  | global  |
| `bedrock/global.xai.grok-<model>`, `bedrock/global.zai.glm-<model>`, `bedrock/global.moonshotai.kimi-<model>` | the global inference profile of that Grok, GLM, or Kimi model                   | global  |

The 59 IDs are in [`profiles/litellm.yaml`](profiles/litellm.yaml) and in
[docs/MODELS.md](docs/MODELS.md#other-bedrock-models-bedrockid). A model is listed only after a live
call to it succeeded from `eu-west-1`, and end-of-life models are removed; no Llama model is
listed at present, so the Llama row is served by its wildcard group. What to know:

- A model the catalog does not name yet is still callable when its ID starts with an allowed
  prefix: one wildcard group per prefix answers it (`bedrock/eu.anthropic.claude-opus-6`). The
  wildcard groups are not in the model list. A `us.` profile, an embedding model, and any other
  vendor match nothing.
- The task role may invoke every model of these prefixes, and nothing else. It has no AWS
  Marketplace permission: an administrator enables a model sold through AWS Marketplace once (the
  GPT models; see [Model access](docs/MODELS.md#model-access)). Limit a key to named groups
  (`models` on the key or team) when it should not reach the larger models.
- These groups have no tier, no fallback, and no price in the catalog. Cost uses LiteLLM's bundled
  list prices (US prices), and a model the pinned LiteLLM does not know shows a cost of 0. The
  five catalog entries keep their verified EU prices.
- A `global.*` model may be processed outside the EU: see
  [Where each model runs](#where-each-model-runs).
- A failed call through a wildcard group is logged and counted with `ModelGroup` `wildcard`,
  because the model name it carries may not exist.
- Routing and IAM for these models are checked in tests. On the POC, each listed model was called
  once through the gateway: 58 of 59 answered ([DEPLOY.md](DEPLOY.md#verification)). A model
  reached only through a wildcard group was not called.

### Embeddings and the Responses API

`POST /v1/embeddings` serves three embedding models, each called by its Bedrock ID. They were
checked with a live call from `eu-west-1` on December 9, 2026.

| Model you request                      | Runs on                              | Region |
| -------------------------------------- | ------------------------------------ | ------ |
| `bedrock/amazon.titan-embed-text-v2:0` | Amazon Titan Text Embeddings V2      | EU     |
| `bedrock/cohere.embed-multilingual-v3` | Cohere Embed Multilingual v3         | EU     |
| `bedrock/eu.cohere.embed-v4:0`         | the EU inference profile of Embed v4 | EU     |

```bash
curl -sS "$GATEWAY/v1/embeddings" -H "Authorization: Bearer <key>" -H 'Content-Type: application/json' \
  -d '{"model": "bedrock/amazon.titan-embed-text-v2:0", "input": "Trade finance in Africa"}'
```

The validators accept exactly these three (`EMBEDDING_MODELS`); the task role is granted each by
its exact ID. An embedding entry has no tier, no price in the catalog, and no fallback; cost uses
LiteLLM's bundled list price. Amazon Bedrock in `eu-west-1` has no rerank model and no model with
image output, so the gateway serves neither.

`POST /v1/responses` is the OpenAI Responses API over the same model groups, keys, routing, and
request guard as chat, with or without streaming. It is stateless: `GET /v1/responses/<id>` and
`previous_response_id` do not work with Amazon Bedrock, and the load balancer forwards the exact
path only.

### Limits on keys

A key created without limits gets the defaults of `default_key_generate_params` in the catalog:
USD 25 per 30 days, 60 requests and 200,000 tokens per minute, and 10 parallel requests. No key
may be created above `upperbound_key_generate_params`: USD 500, 600 requests and 2,000,000 tokens
per minute, and 50 parallel requests; LiteLLM answers `400`. One task serves at most 200 requests
at a time (`global_max_parallel_requests`). Both validators require these settings. Keys created
before the settings keep what they have.

### Optional features

Four features are off unless the deployment asks for them. The container applies each at start
(`docker/gateway/switchyard_gateway/features.py`) and stops when a value is wrong.
[UNUSED_FEATURES.md](UNUSED_FEATURES.md) says what each was checked with; the guardrail and the
request log were never run against AWS.

| Feature                  | Setting                               | What it does                                                                                                                                                   |
| ------------------------ | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Response cache           | `responseCacheTtlSeconds` (1 to 3600) | Answers an identical chat request from Valkey for that long. Shared by all keys. `"cache": {"no-cache": true}` skips it; `{"no-store": true}` keeps out.       |
| Bedrock guardrail        | `enableGuardrail=true`                | Creates a guardrail (content filters, prompt-attack filter, masking of contact, payment, bank, and credential data) and applies it to every prompt and answer. |
| Background health checks | `healthCheckIntervalSeconds` (300 up) | Calls each priced model once per interval, a billed one-token call, and serves the result on `GET /health` for the admin network.                              |
| Request log              | `enableRequestLog=true`               | Creates an encrypted S3 bucket and writes one record per request under `requests/`: key, team, model, tokens, cost, timings. No prompt, no answer.             |

### LiteLLM Lens (optional)

`enableLens=true` adds [LiteLLM Lens](https://docs.litellm.ai/docs/proxy/lens) to the stack: the
Lens service (0.15.0) and its ClickHouse as two ECS services (`llm-lens`, `llm-clickhouse`) on one
EC2 instance, in a private subnet. Lens finds ClickHouse by a name in a private namespace
(`llm-clickhouse.<envName>.afxm-llm-gateway.internal`); only the Lens task reaches its port.
Administrators open it in the dashboard at `/ui/lens/` with their dashboard session. Lens has no
address of its own: the gateway proxies it, and only the gateway tasks reach its listener.
Off by default; on in the POC since December 10, 2026. [docs/deploy-plan-lens.md](docs/deploy-plan-lens.md) has the design, the cost
(about USD 63 to 66 a month), what was verified locally, and what does not work.

- **What Lens stores.** One spend record per model call, without the messages and without the
  answer. An agent's own traces (`POST /v1/traces`, `/v1/logs`) carry prompts and replies; the
  gateway answers `403` on both, and the load balancer does not forward them, unless
  `lensStoreContent=true` (`LENS_STORE_CONTENT`). Lens keeps everything for `lensRetentionDays`.
- **Lens's own model calls** go through the gateway with a key the gateway creates when an
  administrator first opens Lens. The default key limits apply to it.
- **Not available:** background analysis and investigations. They need a model that serves
  LiteLLM's Decisions API, and no model on Amazon Bedrock or Vertex AI does.

Locally: `scripts/lens-env.sh` writes `.env.lens` (generated secrets, never printed), then

```bash
docker compose --env-file .env.local --env-file .env.lens --profile lens up --build --wait
```

### Gemini (optional)

Eleven Gemini models are in the catalog by name, each with the Vertex AI location that serves it:
`GET /v1/models` lists them, for example `gemini-2.5-flash`, and the older form
`gemini/gemini-2.5-flash` reaches the same model. Google does not serve every model from every
location, so one location for all of them fails: the newer models answer `404` in `europe-west1`
([Where each model runs](#where-each-model-runs) has the list, and
[docs/MODELS.md](docs/MODELS.md#gemini-on-vertex-ai-optional) how it was verified). Any other `gemini-<model>` name is
still accepted, through a wildcard, on the deployment's location; it is not listed, and it answers
only when Google serves that model there. Gemini runs on Google Vertex AI, outside
AWS, and is **off by default**. It turns on when `GOOGLE_CREDENTIALS_JSON` holds a Google
service-account key (role "Vertex AI User" on the project):

```bash
# AWS: the stack creates the secret with {}. Set the key, then restart the tasks.
aws secretsmanager put-secret-value --region eu-west-1 \
  --secret-id afxm-llm-gateway/poc/google-credentials --secret-string file://service-account.json
aws ecs update-service --cluster <ClusterName> --service <ServiceName> --force-new-deployment

# Local: one line in .env.local, in single quotes
GOOGLE_CREDENTIALS_JSON='{"type": "service_account", "project_id": "...", ...}'
```

The project comes from the key. The location of a model in the catalog is its `vertex_location`
there (`eu` or `global`); a model without one, and every model behind the wildcard, uses
`vertexLocation` (`VERTEXAI_LOCATION`): an EU location, or `global`. Set the secret back to
`{}` to turn Gemini off. Gemini cost uses LiteLLM's
bundled list prices, and there is no fallback between Gemini and the Bedrock groups. Each of the
eleven models answered one call from a local gateway on December 10, 2026; none was called through
a deployed gateway with these locations yet.

### OCR (optional)

`POST /v1/ocr` reads a PDF or an image and returns its text as Markdown, one entry per page. It is
LiteLLM's [OCR endpoint](https://docs.litellm.ai/docs/ocr) with the model group `afxm-ocr`, and it
is **on by default** (`ocrEnabled`, `OCR_ENABLED`): it answers as soon as the Google key is
stored, `503` until then, and `404` with `ocrEnabled=false`.

**Provider.** The pinned LiteLLM (v1.113.1) has OCR routes for Vertex AI, Mistral, Azure, Cohere
and Reducto, and none for Amazon Bedrock; Bedrock in `eu-west-1` lists no OCR model either. Of the
two allowed providers that leaves Vertex AI: `afxm-ocr` is Mistral OCR (`mistral-ocr-2505`), which
Google serves from `europe-west4` and `us-central1`. No other provider is configured, and the
validators refuse any other OCR model.

**Set it up.** OCR needs the same Google key as Gemini. Until the key is stored the container
removes the group, and a request answers `503` with
`OCR is not configured on this gateway: no Google service-account key is stored.`

```bash
# Google Cloud, once (you run these; nothing here was run against Google Cloud):
gcloud services enable aiplatform.googleapis.com --project <PROJECT_ID>
gcloud iam service-accounts create afxm-llm-gateway --project <PROJECT_ID> \
  --display-name "Afreximbank LLM gateway"
gcloud projects add-iam-policy-binding <PROJECT_ID> --role roles/aiplatform.user \
  --member serviceAccount:afxm-llm-gateway@<PROJECT_ID>.iam.gserviceaccount.com
gcloud iam service-accounts keys create service-account.json \
  --iam-account afxm-llm-gateway@<PROJECT_ID>.iam.gserviceaccount.com
# In the console, open Model Garden, "Mistral OCR (25.05)", and enable it for the project.

# AWS: store the key, then restart the tasks.
aws secretsmanager put-secret-value --region eu-west-1 \
  --secret-id afxm-llm-gateway/poc/google-credentials --secret-string file://service-account.json
aws ecs update-service --cluster <ClusterName> --service <ServiceName> --force-new-deployment

# Local: in .env.local
GOOGLE_CREDENTIALS_JSON='{"type": "service_account", "project_id": "...", ...}'
```

Then give a key or a team the model by name. A key with an empty model list can call every chat
model but **not** OCR:

```bash
curl -s "$GATEWAY/key/generate" -H "Authorization: Bearer $MASTER_KEY" -H 'Content-Type: application/json' \
  -d '{"key_alias": "ocr-team-a", "models": ["afxm-ocr"], "max_budget": 20}'
```

**Call it.** All three forms go through the same key check:

```bash
# 1. A document URL (https only; the gateway downloads it and sends it inline)
curl -s "$GATEWAY/v1/ocr" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"model": "afxm-ocr", "document": {"type": "document_url", "document_url": "https://example.org/report.pdf"}, "pages": [0, 1]}'

# 2. Base64 in the body (image_url for an image, document_url for a PDF)
curl -s "$GATEWAY/v1/ocr" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d "{\"model\": \"afxm-ocr\", \"document\": {\"type\": \"image_url\", \"image_url\": \"data:image/png;base64,$(base64 < scan.png | tr -d '\n')\"}}"

# 3. A file upload. Do not set Content-Type yourself; curl adds the boundary.
curl -s "$GATEWAY/v1/ocr" -H "Authorization: Bearer $KEY" \
  -F model=afxm-ocr -F 'pages=[0,1,2]' -F file=@report.pdf
```

The answer holds `pages[].index`, `pages[].markdown`, `pages[].images`, and
`usage_info.pages_processed`; the response header `x-litellm-response-cost` is the cost of the call.

| Parameter              | Type                             | Meaning                                                                                                                                                                         |
| ---------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`                | string, required                 | `afxm-ocr`. Any other model is refused on this endpoint.                                                                                                                        |
| `document`             | object, required (JSON)          | `{"type": "document_url", "document_url": ...}` or `{"type": "image_url", "image_url": ...}`; optional `mime_type`. The value is an `https` URL or a `data:<type>;base64,` URI. |
| `file`                 | multipart field                  | The upload, in place of `document`. `"type": "file"` in a JSON body is refused.                                                                                                 |
| `pages`                | list of integers, counted from 0 | Pages to read. Default: all.                                                                                                                                                    |
| `include_image_base64` | boolean                          | Return the images found in the document.                                                                                                                                        |
| `image_limit`          | integer, 0 to 1000               | Most images to return.                                                                                                                                                          |
| `image_min_size`       | integer                          | Smallest image side, in pixels, to return.                                                                                                                                      |

Any other parameter is refused with `400`.

| Limit         | Default                                              | Setting                                                                                           | Answer when exceeded |
| ------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------- | -------------------- |
| File size     | 15 MB                                                | `ocrMaxFileMb` (`OCR_MAX_FILE_MB`), at most 19                                                    | `413`                |
| Request body  | 20 MB                                                | AWS WAF rule on the load balancer                                                                 | `413`                |
| Pages         | 100 per request                                      | `ocrMaxPages` (`OCR_MAX_PAGES`), at most 1000                                                     | `413`                |
| File types    | PDF, PNG, JPEG, TIFF, WebP                           | fixed; checked on the file's first bytes                                                          | `415`                |
| Document URL  | `https`, port 443, public hosts                      | fixed; no credentials in the URL, no private, link-local or metadata addresses, on every redirect | `400`                |
| Time          | 120 s per call, 20 s to download a URL               | `timeout` on the catalog entry                                                                    | `408` or `504`       |
| Who           | keys or teams that list `afxm-ocr`, and proxy admins | key or team `models`                                                                              | `403`                |
| Flag off      |                                                      | `ocrEnabled` (`OCR_ENABLED`)                                                                      | `404`                |
| No Google key |                                                      | `GOOGLE_CREDENTIALS_JSON`                                                                         | `503`                |

A base64 body is a third larger than the file, so a 15 MB file is the most that fits under the
WAF limit in JSON form. The page count of a PDF is read from its page objects; a PDF that hides
them in compressed streams is counted low, and the provider's own count then decides.

**Cost.** USD 0.0005 per page (`ocr_cost_per_page`, from LiteLLM's bundled price for
`vertex_ai/mistral-ocr-2505`; check it against your Google price list). Spend is recorded per key
and team like any other call. The pinned LiteLLM has no batch OCR route and reads no
`ocr_cost_per_page_batches` field, so no batch price is set.

**Routing and logs.** `afxm-ocr` has no fallback and takes part in none, so an OCR request is never
answered by a chat model or another provider. Each call writes one `ocr_request` log line with the
request ID, model, region, key alias, team, file type, size, page count, latency, cost and status.
The document, its URL, and the extracted text are never logged.

OCR was exercised against a local mock provider only: no Google credentials were available, so no
real Vertex AI call was made.

### Where each model runs

The rule for every model: the EU first, and `global` only when the model is not offered in the EU.
The location is set per model and can be changed without editing the catalog.

| Model                                                                                                                    | Runs in                                                | Why                                                                              | Change it with                              |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------ | -------------------------------------------------------------------------------- | ------------------------------------------- |
| `bedrock/eu.*` (Claude, Nova, Llama, Pixtral)                                                                            | EU (`eu.*` inference profiles only)                    | Each has an EU profile. A `global.*` twin of a model in the catalog is refused.  | not changeable                              |
| `bedrock/<vendor>.<model>` without a geography (Mistral, Gemma, MiniMax, Nemotron, Qwen, `gpt-oss`, `zai.glm-4.7-flash`) | EU (the model in `eu-west-1`, no profile)              | Served in the Region itself.                                                     | `region`                                    |
| `bedrock/global.amazon.ergo-*`                                                                                           | global                                                 | Ergo has only a global inference profile.                                        | not changeable                              |
| `bedrock/global.openai.gpt-*`                                                                                            | global                                                 | The GPT models have only global inference profiles.                              | not changeable                              |
| `bedrock/global.xai.grok-*`                                                                                              | global                                                 | Grok has only global inference profiles.                                         | not changeable                              |
| `bedrock/global.zai.glm-*`                                                                                               | global                                                 | GLM 5.3 and 5.4 have only global inference profiles.                             | not changeable                              |
| `bedrock/global.moonshotai.kimi-*`                                                                                       | global                                                 | Kimi K3 and K3.1 have only global inference profiles.                            | not changeable                              |
| `nova-micro`, `nova-lite`, `nova-pro`                                                                                    | EU (`eu.*` inference profile, called from `eu-west-1`) | Each has an EU profile.                                                          | `GATEWAY_MODEL_<CATALOG_ID>`, `region`      |
| `claude-haiku`, `claude-sonnet`                                                                                          | EU (`eu.*` inference profile, called from `eu-west-1`) | Each has an EU profile.                                                          | `GATEWAY_MODEL_<CATALOG_ID>`, `region`      |
| `gemini-2.5-flash`, `gemini-2.5-flash-lite`, `gemini-2.5-pro`                                                            | EU (Vertex AI `europe-west1`)                          | Google serves them from the regional EU location.                                | `vertexLocation` (`VERTEXAI_LOCATION`)      |
| `gemini-3.1-flash-lite`, `gemini-3.5-flash`, `gemini-3.5-flash-lite`, `gemini-3.7-flash`, `gemini-3.8-flash`             | EU (Vertex AI multi-region `eu`)                       | Not served from `europe-west1`; the `eu` multi-region keeps them in the EU.      | `vertex_location` in the catalog            |
| `gemini-3-flash-preview`, `gemini-3.1-pro-preview`, `gemini-3.6-flash`                                                   | global                                                 | Google serves them from neither `europe-west1` nor `eu` (checked on 2026-12-10). | `vertex_location` in the catalog            |
| any other `gemini-<model>` (wildcard, not listed)                                                                        | EU (Vertex AI `europe-west1`)                          | The deployment's location. A model Google does not serve there answers `404`.    | `vertexLocation` (`VERTEXAI_LOCATION`)      |
| `afxm-ocr` (Mistral OCR)                                                                                                 | EU (Vertex AI `europe-west4`)                          | Google serves it from `europe-west4` and `us-central1`; not from `global`.       | `ocrVertexLocation` (`OCR_VERTEX_LOCATION`) |

The five priced models and every Claude and Nova model run in the EU. Each Gemini name also
exists with the prefix `gemini/`, in the same location. The `global` rows above are
the models with no EU profile and no in-Region offer in `eu-west-1` (checked on 2026-12-07 with
`aws bedrock list-inference-profiles` and `list-foundation-models`). To add another, its ID prefix
must be in the validators' table (they refuse `us.*`, unknown vendors, and a `global.*` ID whose
`eu.*` twin is in the catalog); add its row here with the reason. The IAM policy follows the ID. A `global`
profile or location means the request may be processed outside the EU. The start-up log line
`catalog_validated` and every `llm_request` line state the region (`eu` or `global`) in use.

Nova Premier has no EU inference profile, so it is not in the catalog. [docs/MODELS.md](docs/MODELS.md)
explains how the IDs and prices were verified, how to override a model with
`GATEWAY_MODEL_<CATALOG_ID>`, and how to add one.

## Run it locally

The local stack is the same image with PostgreSQL beside it. It calls Amazon Bedrock with your own
credentials, so requests are billed.

```bash
cp .env.example .env.local          # gitignored; fill in LITELLM_MASTER_KEY and POSTGRES_PASSWORD
scripts/auth0-setup.sh --base-url http://localhost:4000   # optional: Auth0 sign-in for the UI
eval "$(aws configure export-credentials --format env)"   # temporary AWS credentials
docker compose --env-file .env.local up --build --wait
```

- API: `http://localhost:4000/v1/chat/completions`
- Admin UI: `http://localhost:4000/ui/`
- Stop: `docker compose --env-file .env.local down` (add `-v` to delete the local database)

The first image build compiles Switchyard's Rust bindings and takes several minutes.

`up --build` needs BuildKit (the `buildx` plugin, part of Docker Desktop), because the image takes
the brand assets as a second build context. Without it, as with podman, build first and start
without `--build`:

```bash
docker build --build-context brand=assets/brand -t afxm-llm-gateway:local docker/gateway
docker compose --env-file .env.local up --wait
```

## Deploy

Two shapes. The steps below create a VPC and an internet-facing load balancer limited to
`allowedCidr`; they create billable resources (NAT gateway, load balancer, RDS, ElastiCache,
Fargate, VPC endpoints, WAF). [DEPLOY.md](DEPLOY.md) covers the private shape: an existing VPC, an
internal load balancer reached over the VPN, the image from the account's own ECR repository, and
smaller sizes. The POC runs in that shape; DEPLOY.md has its parameters, commands, outputs,
verification, and known issues.

Prerequisites: Node.js 22 or later, Docker, AWS CLI v2 with credentials for the target account,
`jq`, and the `auth0` CLI logged in to the tenant.

1. Install and check.

   ```bash
   yarn install --immutable
   yarn lint && yarn build && yarn test
   AWS_REGION=eu-west-1 scripts/preflight.sh      # read-only: toolchain, identity, bootstrap, model access
   ```

2. Bootstrap CDK once per account and Region (skip it when the `CDKToolkit` stack exists, as in
   the POC account).

   ```bash
   yarn cdk bootstrap "aws://$(aws sts get-caller-identity --query Account --output text)/eu-west-1"
   ```

3. Create the Auth0 application and store its client in Secrets Manager. The script changes only
   the application `afxm-llm-gateway-admin` and the role `LLM_GATEWAY_ADMIN`, writes the client
   secret to `.env.local`, and prints the `aws secretsmanager create-secret` command for you to run.
   Add `--dry-run` first to see what it would set: it then calls neither Auth0 nor AWS.

   ```bash
   scripts/auth0-setup.sh --base-url https://llm-gateway.poc.afreximbank.net \
     --base-url http://localhost:4000
   # then run the printed command, with <env> replaced by poc:
   #   aws secretsmanager create-secret --region eu-west-1 --name afxm-llm-gateway/poc/auth0 ...
   ```

4. Deploy. `allowedCidr` and a listener choice are required; synth fails without them.

   ```bash
   yarn cdk deploy AfxmLlmGateway-poc \
     -c envName=poc \
     -c allowedCidr=<network of the gateway's clients, e.g. 198.51.100.0/24> \
     -c adminCidr=<network of the administrators, e.g. 198.51.100.16/28> \
     -c domainName=llm-gateway.poc.afreximbank.net \
     -c hostedZone=poc.afreximbank.net \
     -c alarmEmail=<address that receives the alarms>
   ```

   With `hostedZone`, the stack creates the certificate and the DNS record. To reuse an existing
   certificate instead, pass `-c certificateArn=<ARN>` in place of `hostedZone` and point the name
   at the `LoadBalancerDnsName` output yourself.

5. After the deployment:
   - Confirm the SNS subscription e-mail.
   - In Auth0, under Applications > `afxm-llm-gateway-admin` > Connections, switch off every
     connection except the staff identity provider, then give administrators the role:
     `auth0 users roles assign <user-id> --roles <role-id>`.
   - Run the smoke test printed in the `SmokeTestCommand` output (it makes real model calls).

To update, run the same `cdk deploy` again. A change to `profiles/` or a setting rolls out as a new
task definition with no image rebuild. [RUNBOOK.md](RUNBOOK.md) covers rollback, key rotation,
sign-in problems, and `AccessDenied` errors.

## Configuration reference

### Deployment settings (CDK context, `-c key=value` or `cdk.json`)

| Key                                                                    | Default                                      | Meaning                                                                                                                    |
| ---------------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `allowedCidr`                                                          | required                                     | IPv4 network that may call the API paths, or a comma-separated list. Never `0.0.0.0/0`.                                    |
| `vpcId`, `internal`, `hostedZoneId`, `uiDomainName`, `imageTag`, sizes | see [DEPLOY.md](DEPLOY.md)                   | Existing VPC, internal load balancer, names, image from ECR, and the cost settings.                                        |
| `vpcCidr`                                                              | `10.0.0.0/16`                                | Without `vpcId`: the CIDR of the VPC the stack creates, `/16` to `/21`. With `vpcId`: the CIDR of that VPC.                |
| `vpcEndpoints`                                                         | `true` in a created VPC                      | Interface endpoints for Bedrock Runtime, Secrets Manager, SSM, Logs, ECR, and STS. Off: that traffic uses the NAT gateway. |
| `transitGatewayId`                                                     | none                                         | Attach the created VPC's private subnets to this transit gateway. Needs `transitGatewayCidrs`. Not with `vpcId`.           |
| `transitGatewayCidrs`                                                  | none                                         | Private ranges (RFC 1918) behind the transit gateway, comma-separated. They must not overlap `vpcCidr`.                    |
| `transitGatewayRoutes`                                                 | `false`                                      | Route `transitGatewayCidrs` to the transit gateway. Set it once the attachment is available.                               |
| `privateDns`                                                           | `false`                                      | A private hosted zone for each served name, in the created VPC, pointing at the load balancer. Needs `domainName`.         |
| `dbSnapshotId`                                                         | none                                         | Create the database from this RDS snapshot (name or ARN). Keep it for the life of the database.                            |
| `enableRedis`, `redisNodeType`                                         | `true`, `cache.t4g.micro`                    | Shared cache (ElastiCache Valkey) for rate limits, budgets, and spend counters across tasks.                               |
| `adminCidr`                                                            | `allowedCidr`                                | Network that may reach the Admin UI, SSO, API docs, and management API.                                                    |
| `domainName` + `hostedZone`                                            | none                                         | HTTPS with a certificate and DNS record created by the stack.                                                              |
| `domainName` + `certificateArn`                                        | none                                         | HTTPS with an existing ACM certificate in the stack Region.                                                                |
| `allowPlainHttp`                                                       | `false`                                      | Plain HTTP for a short test. Cannot be combined with HTTPS settings or `uiAuth=sso`.                                       |
| `envName`                                                              | `poc`                                        | Names the stack (`AfxmLlmGateway-<envName>`), the SSM path, and the secrets.                                               |
| `region`                                                               | `eu-west-1`                                  | Must be an EU Region.                                                                                                      |
| `routingProfile`                                                       | `stage`                                      | `stage`, `random`, or the example `capable-first` (`profiles/<name>/switchyard.toml`).                                     |
| `responseCacheTtlSeconds`                                              | `0` (off)                                    | Seconds an identical chat answer is served from the shared cache. Needs `enableRedis`.                                     |
| `healthCheckIntervalSeconds`                                           | `0` (off)                                    | Seconds between background health checks of the priced models; 300 at least.                                               |
| `enableGuardrail`                                                      | `false`                                      | Create an Amazon Bedrock guardrail and apply it to every prompt and answer.                                                |
| `enableRequestLog`                                                     | `false`                                      | Create an S3 bucket and write one metadata record per request to it.                                                       |
| `uiAuth`                                                               | `sso` with HTTPS, `password` with plain HTTP | Admin UI sign-in.                                                                                                          |
| `auth0Issuer`, `auth0TenantDomain`                                     | set in `cdk.json`                            | Token issuer and canonical tenant domain.                                                                                  |
| `auth0AdminRole`                                                       | `LLM_GATEWAY_ADMIN`                          | Auth0 role mapped to LiteLLM `proxy_admin`.                                                                                |
| `auth0SecretName`                                                      | `afxm-llm-gateway/<envName>/auth0`           | Secret with `client_id` and `client_secret`.                                                                               |
| `allowedEmailDomains`                                                  | none                                         | Comma-separated e-mail domains allowed to sign in.                                                                         |
| `litellmLicenseSecretName`                                             | none                                         | Secret holding a LiteLLM licence key (more than five SSO users).                                                           |
| `uiLogoUrl`, `uiFaviconUrl`                                            | the logo in the image                        | HTTPS URLs that replace the built-in Afreximbank logo and icon.                                                            |
| `enableChatUi`                                                         | `true`                                       | Show the Chat page in the Admin UI.                                                                                        |
| `vertexLocation`                                                       | `europe-west1`                               | Vertex AI location for a Gemini model without its own in the catalog: an EU location, or `global`.                         |
| `ocrEnabled`                                                           | `true`                                       | Serve `POST /v1/ocr`. Needs the Google key as well.                                                                        |
| `ocrVertexLocation`                                                    | `europe-west4`                               | Vertex AI location for the OCR model: an EU location, or `global`.                                                         |
| `ocrMaxFileMb`, `ocrMaxPages`                                          | `15`, `100`                                  | Largest OCR document and most pages per request.                                                                           |
| `ssoAutoRedirect`                                                      | `true`                                       | With `uiAuth=sso`, send the Admin UI login page straight to Auth0.                                                         |
| `desiredCount`, `maxCount`                                             | `2`, `6`                                     | Task count range. `desiredCount` is at least 1; one task is for a low-cost test only.                                      |
| `dbMultiAz`                                                            | `true`                                       | Standby database instance in a second Availability Zone.                                                                   |
| `alarmEmail`                                                           | none                                         | Address subscribed to the alarm topic.                                                                                     |
| `dailyCostAlarmUsd`                                                    | `50`                                         | Estimated spend per day that raises the cost alarm.                                                                        |
| `latencyAlarmSeconds`                                                  | `60`                                         | p95 response time that raises the latency alarm.                                                                           |
| `cpuArchitecture`                                                      | `arm64`                                      | `arm64` or `x86_64`.                                                                                                       |
| `enableLens`                                                           | `false`                                      | LiteLLM Lens beside the gateway. Needs `lensAmiId` and `arm64`.                                                            |
| `lensAmiId`                                                            | none                                         | Amazon ECS-optimized Amazon Linux 2023 image (arm64) of the Lens instance, pinned.                                         |
| `lensStoreContent`                                                     | `false`                                      | Accept agent traces, which carry prompts and replies, and store them in Lens.                                              |
| `lensRetentionDays`                                                    | `14`                                         | Days Lens keeps its data (1 to 365).                                                                                       |
| `lensInstanceType`, `lensDataVolumeGb`                                 | `t4g.large`, `30`                            | The Lens instance and its encrypted ClickHouse volume (20 to 500 GiB).                                                     |
| `lensDataSnapshotId`                                                   | none                                         | Create the ClickHouse volume from this snapshot (a restore).                                                               |

`GATEWAY_MODEL_<CATALOG_ID>` in the shell that runs `cdk` overrides a catalog entry's Bedrock ID,
for example `GATEWAY_MODEL_CLAUDE_SONNET=eu.anthropic.claude-sonnet-5`. The IAM policy and the
container follow it.

### Container settings

In AWS, each name below is an SSM parameter under `/afxm-llm-gateway/<envName>/` or a Secrets
Manager value, injected through the task definition's `secrets`. Locally they come from
`.env.local`. No value is hardcoded in the image.

| Variable                                                                                                 | Source in AWS                                                                                                                                                                      | Meaning                                                                                                                                |
| -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `LITELLM_MASTER_KEY`                                                                                     | Secrets Manager: the generated suffix arrives as `LITELLM_MASTER_KEY_SUFFIX`, and the start script sets the key to `sk-<suffix>`                                                   | Admin key. Use it to create per-user keys, not in clients.                                                                             |
| `DATABASE_URL`                                                                                           | Composed at start from the RDS secret (`DB_HOST`, `DB_PORT`, `DB_USERNAME`, `DB_PASSWORD`), `DB_NAME` (`litellm`, task environment), and `DB_SSLMODE` (not set; default `require`) | PostgreSQL connection.                                                                                                                 |
| `PROXY_BASE_URL`                                                                                         | SSM                                                                                                                                                                                | Public URL of the gateway; Auth0 calls back to `<url>/sso/callback`.                                                                   |
| `DISABLE_ADMIN_UI`, `NO_DOCS`, `NO_REDOC`, `NO_OPENAPI`                                                  | SSM, all `False`                                                                                                                                                                   | Admin UI and API docs are served; the load balancer limits them to `adminCidr`.                                                        |
| `LITELLM_CORS_ORIGINS`                                                                                   | SSM                                                                                                                                                                                | Browser origins allowed to call the API (the gateway's own URL).                                                                       |
| `GENERIC_CLIENT_ID`, `GENERIC_CLIENT_SECRET`                                                             | Secrets Manager (`auth0SecretName`)                                                                                                                                                | Auth0 application.                                                                                                                     |
| `GENERIC_AUTHORIZATION_ENDPOINT`, `GENERIC_TOKEN_ENDPOINT`, `GENERIC_USERINFO_ENDPOINT`, `GENERIC_SCOPE` | SSM                                                                                                                                                                                | Auth0 OIDC endpoints; scope `openid email profile`.                                                                                    |
| `GENERIC_USER_ID_ATTRIBUTE`                                                                              | SSM (`sub`)                                                                                                                                                                        | Claim that identifies the user.                                                                                                        |
| `GENERIC_ROLE_MAPPINGS_GROUP_CLAIM`, `GENERIC_ROLE_MAPPINGS_ROLES`, `GENERIC_ROLE_MAPPINGS_DEFAULT_ROLE` | SSM                                                                                                                                                                                | Auth0 role claim to LiteLLM role.                                                                                                      |
| `PROXY_LOGOUT_URL`, `ALLOWED_EMAIL_DOMAINS`                                                              | SSM                                                                                                                                                                                | Auth0 logout URL; optional e-mail domain allowlist.                                                                                    |
| `UI_USERNAME`, `UI_PASSWORD`                                                                             | Secrets Manager (generated), only with `uiAuth=password`                                                                                                                           | Admin UI login when there is no SSO client.                                                                                            |
| `LITELLM_LICENSE`                                                                                        | Secrets Manager, only with `litellmLicenseSecretName`                                                                                                                              | LiteLLM licence key.                                                                                                                   |
| `UI_LOGO_PATH`, `LITELLM_FAVICON_URL`                                                                    | SSM (default `/app/brand/afrxm.png`, in the image)                                                                                                                                 | Branding.                                                                                                                              |
| `GATEWAY_UI_SETTINGS`                                                                                    | SSM (`{"enable_chat_ui": true}`)                                                                                                                                                   | Admin UI switches the gateway applies at start.                                                                                        |
| `GOOGLE_CREDENTIALS_JSON`                                                                                | Secrets Manager (`afxm-llm-gateway/<envName>/google-credentials`, created as `{}`)                                                                                                 | Google service-account key for Gemini and OCR. `{}` keeps both off.                                                                    |
| `VERTEXAI_LOCATION`                                                                                      | SSM (`europe-west1`)                                                                                                                                                               | Vertex AI location for Gemini.                                                                                                         |
| `OCR_ENABLED`, `OCR_VERTEX_LOCATION`, `OCR_MAX_FILE_MB`, `OCR_MAX_PAGES`                                 | SSM (`true`, `europe-west4`, `15`, `100`)                                                                                                                                          | OCR switch, location, and limits.                                                                                                      |
| `RESPONSE_CACHE_TTL_SECONDS`, `HEALTH_CHECK_INTERVAL_SECONDS`                                            | SSM (`0`, `0`)                                                                                                                                                                     | Optional features: the response cache and the background health checks. `0` is off.                                                    |
| `GUARDRAIL_ID`, `GUARDRAIL_VERSION`, `REQUEST_LOG_BUCKET`                                                | Task environment, only with `enableGuardrail` or `enableRequestLog`                                                                                                                | Optional features: the Bedrock guardrail and the request-log bucket the stack created.                                                 |
| `AUTO_REDIRECT_UI_LOGIN_TO_SSO`                                                                          | SSM (`true`), only with `uiAuth=sso`                                                                                                                                               | The login page goes straight to Auth0. LiteLLM ignores it without an SSO client.                                                       |
| `GATEWAY_MODEL_<CATALOG_ID>`                                                                             | Task environment, from the deploying shell                                                                                                                                         | Model override.                                                                                                                        |
| `LITELLM_CONFIG_TEXT`, `SWITCHYARD_CONFIG_TEXT`                                                          | Task environment                                                                                                                                                                   | Text of the catalog and of the selected `switchyard.toml`; the start script writes them to `/tmp`.                                     |
| `AWS_REGION`, `JSON_LOGS`, `LITELLM_LOG`, `LITELLM_LOCAL_MODEL_COST_MAP`                                 | Task environment                                                                                                                                                                   | Region, JSON logs, log level, bundled cost map.                                                                                        |
| `REDIS_HOST`, `REDIS_PORT`, `REDIS_SSL`, `REDIS_PASSWORD`                                                | Task environment, and Secrets Manager for the password (`afxm-llm-gateway/<envName>/cache`); only with `enableRedis`                                                               | The shared cache LiteLLM uses for rate-limit, budget, and spend counters.                                                              |
| `TRUSTED_PROXY_CIDRS`                                                                                    | Task environment (the VPC CIDR)                                                                                                                                                    | The load balancer's network: the start script turns on `use_x_forwarded_for` for it, so the client address in LiteLLM is the caller's. |

An SSM value of `unset` means "not set": the start script drops the variable. After changing a
parameter or a secret, force a new deployment of the service (see the runbook).

The start script also passes through, and drops when `unset`, two LiteLLM settings the stack does
not set: `PROXY_ADMIN_ID` and `UI_LOGO_PATH_DARK`.

### Local settings (Compose)

`compose.yaml` reads the container settings above from `.env.local` and adds these:

| Variable                                                          | Default        | Meaning                                                                  |
| ----------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------ |
| `LITELLM_MASTER_KEY`                                              | required       | The complete local key, starting with `sk-`.                             |
| `POSTGRES_PASSWORD`                                               | required       | Password of the local PostgreSQL; Compose builds `DATABASE_URL` from it. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` | from the shell | Temporary credentials for Amazon Bedrock. The session token is optional. |
| `AWS_REGION`                                                      | `eu-west-1`    | Region the gateway calls.                                                |
| `ROUTING_PROFILE`                                                 | `stage`        | Selects `profiles/<name>/switchyard.toml`.                               |
| `LITELLM_PORT`                                                    | `4000`         | Host port, published on `127.0.0.1` only.                                |

Compose sets `LITELLM_CONFIG` and `SWITCHYARD_LITELLM_CONFIG` to the bind-mounted files under
`/config`, and defaults `UI_LOGO_PATH`, `LITELLM_FAVICON_URL`, `AUTO_REDIRECT_UI_LOGIN_TO_SSO`,
`GATEWAY_UI_SETTINGS`, and the four `OCR_*` variables to the values in the table above.

### Variables the scripts read

| Variable                            | Read by                                                       | Default                    | Meaning                                                                    |
| ----------------------------------- | ------------------------------------------------------------- | -------------------------- | -------------------------------------------------------------------------- |
| `CDK_DEFAULT_ACCOUNT`               | `cdk` (`bin/app.ts`)                                          | from the AWS credentials   | Target account; any 12 digits for an offline synth.                        |
| `STACK_NAME`                        | `cdk` (`bin/app.ts`), `scripts/smoke-test.sh`                 | `AfxmLlmGateway-<envName>` | Stack name.                                                                |
| `ENV_NAME`                          | `scripts/smoke-test.sh`                                       | `poc`                      | Names the stack when `STACK_NAME` is not set.                              |
| `AWS_REGION`, `AWS_DEFAULT_REGION`  | `scripts/preflight.sh`, `scripts/smoke-test.sh`               | CLI configuration          | Region of the stack.                                                       |
| `ROUTING_PROFILE`                   | `scripts/preflight.sh`, `scripts/smoke-test.sh`               | `stage`                    | Must match `-c routingProfile`.                                            |
| `CPU_ARCHITECTURE`                  | `scripts/preflight.sh`                                        | `arm64`                    | Must match `-c cpuArchitecture`.                                           |
| `CHECK_OPEN_MODELS`                 | `scripts/preflight.sh`                                        | unset                      | `1` also checks every `bedrock/<ID>` model and reports warnings.           |
| `CONTAINER_CLI`                     | `scripts/preflight.sh`                                        | `docker`                   | Container CLI whose daemon the preflight checks (`docker` or `podman`).    |
| `GATEWAY_URL`, `LITELLM_MASTER_KEY` | `scripts/smoke-test.sh`, `bench/run.py`, `bench/multiturn.py` | stack outputs (smoke test) | Gateway to call and the key to use. The bench needs both.                  |
| `SMOKE_ADMIN_PATHS`                 | `scripts/smoke-test.sh`                                       | unset                      | `closed` or `open`: whether this machine is outside or inside `adminCidr`. |
| `AUTH0_TENANT`                      | `scripts/auth0-setup.sh`                                      | the UAT tenant             | Auth0 tenant the script changes.                                           |

Variables used only by the tests and the development scripts are in
[CONTRIBUTING.md](CONTRIBUTING.md#development-checks). Every shell script in `scripts/` answers `--help`.

### Stack outputs

`GatewayUrl`, `AdminUiUrl`, `RoutingProfile`, `ClusterName`, `ServiceName`, `MasterKeySecretArn`,
`MasterKeyCommand`, `GoogleCredentialsSecretArn`, `SmokeTestCommand`, `DashboardUrl`, and
`AlarmTopicArn`. `LoadBalancerDnsName` exists with `certificateArn`, `UiUrl` with HTTPS and
`uiDomainName`, and `UiLoginSecretArn` with `uiAuth=password`. The registry stack
(`AfxmLlmGatewayRegistry-<envName>`) has `RepositoryUri` and `RepositoryName`.

## Use the gateway

Create a key per user or application; keep the master key for administration.

```bash
GATEWAY=https://llm-gateway.poc.afreximbank.net
MASTER_KEY=$(eval "$(aws cloudformation describe-stacks --region eu-west-1 --stack-name AfxmLlmGateway-poc \
  --query "Stacks[0].Outputs[?OutputKey=='MasterKeyCommand'].OutputValue" --output text)")

# From the admin network: create a key limited to some groups, with a budget.
curl -sS "$GATEWAY/key/generate" -H "Authorization: Bearer $MASTER_KEY" -H 'Content-Type: application/json' \
  -d '{"key_alias": "alice-laptop", "models": ["switchyard", "simple", "standard", "complex"], "max_budget": 25, "budget_duration": "30d"}'

# From any allowed network:
curl -sS -D - "$GATEWAY/v1/chat/completions" -H "Authorization: Bearer <key>" -H 'Content-Type: application/json' \
  -d '{"model": "simple", "messages": [{"role": "user", "content": "Say hello."}], "max_tokens": 50}'
```

The same keys can be created in the Admin UI. `GET /v1/models` lists the groups a key may use.

## Connect Claude Code

Claude Code talks to the Anthropic-compatible `/v1/messages` path.

```bash
export ANTHROPIC_BASE_URL=https://llm-gateway.poc.afreximbank.net
export ANTHROPIC_AUTH_TOKEN=<your gateway key>
export ANTHROPIC_MODEL=switchyard                    # Switchyard picks Sonnet or Haiku per request
export ANTHROPIC_DEFAULT_SONNET_MODEL=claude-sonnet
export ANTHROPIC_DEFAULT_HAIKU_MODEL=claude-haiku
export ANTHROPIC_DEFAULT_OPUS_MODEL=claude-sonnet    # the catalog has no Opus model
claude
```

Or put the same names under `env` in `~/.claude/settings.json`. Use `ANTHROPIC_MODEL=claude-sonnet`
to pin the model. `/v1/messages` was verified locally with `switchyard` and `claude-sonnet`; a full
Claude Code session against a deployed gateway has not been run yet (see [AUDIT.md](AUDIT.md)).

## Admin UI and Auth0

- URL: `<gateway>/ui/`, reachable from `adminCidr` only.
- Sign-in: Auth0 through LiteLLM's generic OIDC SSO. Users with the Auth0 role `LLM_GATEWAY_ADMIN`
  become `proxy_admin`; everyone else is `internal_user_viewer`. The tenant's existing post-login
  Action already adds the roles claim, so no tenant setting was changed.
- LiteLLM allows SSO for up to five users without a licence. Beyond that, store a licence key in
  Secrets Manager and deploy with `-c litellmLicenseSecretName=<name>`, or deploy with
  `-c uiAuth=password`.
- Password sign-in is off when SSO is on: `disable_env_credential_login: true` in the catalog means
  neither `UI_USERNAME`/`UI_PASSWORD` nor the master key opens the UI. The master key still works
  on the API. Without an SSO client (`uiAuth=password`, or a local run with no Auth0 settings) the
  container turns password sign-in back on.
- The login page redirects straight to Auth0 (`ssoAutoRedirect`, `AUTO_REDIRECT_UI_LOGIN_TO_SSO`,
  on by default). LiteLLM applies it only when an SSO client is configured.
- Chat: the Chat page is on (`enableChatUi`, `GATEWAY_UI_SETTINGS`). It runs in the signed-in
  user's browser, so it needs `adminCidr` access like the rest of the UI.
- Branding: the logo and favicon are `assets/brand/afrxm.svg`. LiteLLM serves a local logo only
  as PNG, JPEG, GIF, WebP, or ICO, so the image uses `assets/brand/afrxm.png`, rendered from the
  SVG by `scripts/render-brand.sh` (run it again when the SVG changes). Override with `uiLogoUrl`
  and `uiFaviconUrl`. The Auth0 Universal Login page is tenant-wide and was not changed.

## Dashboard and alarms

The stack creates the CloudWatch dashboard `afxm-llm-gateway-<envName>` (output `DashboardUrl`):
requests, latency p50/p95/p99, input and output tokens, cost by model, key, and team, errors,
throttles, which model answered each group, and fallbacks, for each model family, plus load
balancer, task, and database health. Two OCR rows show OCR requests, errors, pages processed,
latency, cost by key and by team, and the region served (EU or global). A table shows the model
calls by region served (requests, errors, tokens, cost), read from the same log lines. The figures come from one
JSON log line per model call (CloudWatch embedded metric format, namespace `AfxmLlmGateway`),
which carries the request ID and never the prompt or the response. The Admin UI's Usage page shows the same spend from the database.

Eight alarms notify the SNS topic (output `AlarmTopicArn`). The
[runbook](RUNBOOK.md#alarms) lists them with the first steps for each.

## Development

`make help` lists short names for the commands below and for the POC (`make check`, `make image`,
`make status`, `make health`). The environment targets take `ENV=<name>` (default `poc`) and read
`envs/<name>.sh`; the ones that write to AWS need `CONFIRM=deploy`.

The single commands (`yarn lint`, `yarn build`, `yarn test`, `yarn test:python`,
`yarn validate:profile <profile>`, the image build, the in-image tests, `yarn test:proxy`), the
offline synth, the local load test, and the opt-in live tests are in
[CONTRIBUTING.md](CONTRIBUTING.md#development-checks), with what each one runs.

Everything CI runs, in one command, and the dependency bump that ends with it:

```bash
scripts/sanity-check.sh            # --quick skips the image; ends with a pass/skip/FAIL summary
scripts/bump-deps.sh --check       # what would move: npm, Yarn, Python pins, images, CI actions
scripts/bump-deps.sh               # bump them all, then run the sanity check
```

Neither deploys or calls AWS. `.claude/skills/` holds the Claude Code skills for this repository:
`sanity-check`, `bump-deps`, `catalog-change`, `local-stack`, `synth-check`, and `gateway-image`.

CI (`.github/workflows/ci.yml`) runs the same checks without AWS credentials.
[CONTRIBUTING.md](CONTRIBUTING.md#what-ci-runs) lists its jobs and says how to bump the pinned
image.

## More documentation

- [AUDIT.md](AUDIT.md): findings, status, the [validation record](AUDIT.md#validation-record) (what has been exercised, and what has not), and open decisions.
- [UNUSED_FEATURES.md](UNUSED_FEATURES.md): LiteLLM and Switchyard features that are on, optional, or skipped, and what needs a deployment.
- [docs/lens.md](docs/lens.md): LiteLLM Lens in this gateway: parts, data, limits.
- [docs/status.md](docs/status.md): the state of the POC, with the commands that show it.
- [DEPLOY_PLAN.md](DEPLOY_PLAN.md): the plan to move the POC to a VPC of its own (environment `poc2`): root causes, resources, cost, cutover, rollback. Not deployed yet.
- [docs/deploy-plan-lens.md](docs/deploy-plan-lens.md): the plan for LiteLLM 1.113.1 and LiteLLM Lens, deployed to the POC on December 10, 2026.
- [RUNBOOK.md](RUNBOOK.md): rollback, key rotation, Auth0 problems, `AccessDenied`, alarms, Lens.
- [SECURITY.md](SECURITY.md): controls and known limitations.
- [docs/MODELS.md](docs/MODELS.md): catalog, verification, overrides, adding a model.
- [docs/DECISIONS.md](docs/DECISIONS.md): why each constraint exists.
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md): development, configuration, and local runs.
- [docs/CODING-TASKS.md](docs/CODING-TASKS.md): the coding-task bench.
- [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md).

## License

MIT-0, as the upstream sample. See [LICENSE](LICENSE) and [THIRD-PARTY-LICENSES](THIRD-PARTY-LICENSES).

# Model catalog

[`profiles/litellm.yaml`](../profiles/litellm.yaml) is the one place models are defined. Every
routing profile (`profiles/stage`, `profiles/random`, and the example `profiles/capable-first`)
shares it. Three things read it and apply the same rules:

- `lib/routing-config.ts` at synth, so a bad catalog fails `cdk synth`, `yarn test`, and
  `yarn validate:profile`;
- `lib/bedrock-policy.ts`, which turns the model IDs into the task role's IAM policy;
- `docker/gateway/switchyard_gateway/catalog.py` when the container starts, so a bad catalog or
  override stops the task before it serves a request.

## Rules

- Every Bedrock model is `bedrock/converse/<ID>`, called through the Converse API, with
  `aws_region_name: os.environ/AWS_REGION`. The ID must start with one of the prefixes in the table
  `BEDROCK_PREFIXES` (the same table in `lib/routing-config.ts` and `catalog.py`). A prefix is an
  EU inference profile (`eu.anthropic.claude-`), a model served in the Region with no profile
  (`qwen.qwen3-`), or a `global.*` profile for a model that has no EU profile, with a row in the
  README table "Where each model runs" that says why. A `us.` profile, an unknown vendor, and
  a `global.*` ID whose `eu.*` twin is in the catalog are rejected.
- An embedding model is not a Converse model and has its own rule: exactly the IDs of
  `EMBEDDING_MODELS` (the same list in both validators), each as group `bedrock/<ID>` on model
  `bedrock/<the same ID>`, with `catalog_family: embedding`, `mode: embedding`, and no tier,
  price, override, or fallback. Any other embedding model is rejected. To add one, check it with
  a live call from `eu-west-1`, add its ID to the list in both validators, and add the entry.
- A priced entry (the five below) is a Claude or Nova model with a tier, a price, and a pinned
  group. Every other Bedrock entry is a `bedrock/<ID>` group: see
  [Other Bedrock models](#other-bedrock-models-bedrockid).
- The Region must be an EU Region; the default is `eu-west-1`.
- Each priced entry carries `model_info.catalog_id`, `catalog_family` (a family of
  `BEDROCK_PREFIXES`; `claude` or `nova` for the five shipped entries), and
  `catalog_tier` (`simple`, `standard`, `complex`), plus `input_cost_per_token` and
  `output_cost_per_token`. One `catalog_id` always has the same model and prices. (`model_info.tier`
  is reserved by LiteLLM; a deployment that sets it to anything but `free` or `paid` is dropped
  without an error, which is why the startup check validates `model_info` against LiteLLM's own schema.)
- The groups `simple`, `standard`, `complex`, and `switchyard` must exist, a tier group holds only
  models of that tier, and every catalog entry has a pinned group named after it.
- `router_settings.fallbacks` must name a fallback for each of those four groups, and only groups
  that exist.

## Gemini on Vertex AI (optional)

The one family outside Amazon Bedrock. Google does not serve every Gemini model from every
location, so the catalog pins each verified model with the location that serves it, and keeps a
wildcard for the rest:

- **Pinned models** (eleven, each under two names). A caller may write `gemini-2.5-flash` or
  `gemini/gemini-2.5-flash`; both are groups on `vertex_ai/gemini-2.5-flash`, written with one YAML
  anchor so they cannot differ. A pinned entry may set `vertex_location`: `eu` (the EU
  multi-region), a `europe-*` location, or `global`. Without it the model uses the deployment's
  location (`VERTEXAI_LOCATION`). `GET /v1/models` lists these names.
- **Two wildcard groups**, `gemini-*` and `gemini/gemini-*`, both on `vertex_ai/gemini-*`, last in
  the list. They answer a model the catalog does not name, on the deployment's location, and must
  not set `vertex_location`. `GET /v1/models` lists nothing for them
  (`switchyard_gateway/model_listing.py`): LiteLLM would expand them from its bundled list, which
  holds models Google does not serve in the location, so a listed name could answer `404`.

The validators accept exactly these shapes for the family: both names for every pinned model, with
the same location; credentials only from `GOOGLE_CREDENTIALS_JSON`; no project, key, or endpoint in
the file; no Gemini group in a fallback.

At start the container looks at `GOOGLE_CREDENTIALS_JSON`:

- empty or `{}` (the default): the Gemini entries are removed, and the proxy lists no Gemini model;
- a complete service-account key: the project is taken from the key, and every entry without a
  `vertex_location` gets `VERTEXAI_LOCATION` (default `europe-west1`; anything but an EU location
  or `global` stops the container). The start-up log names the locations in use;
- anything else: the container stops with a `catalog_invalid` line.

Gemini has no tier, no `GATEWAY_MODEL_*` override, and no fallback. Cost uses
LiteLLM's bundled prices (list prices, not EU-specific). Requests leave AWS for Google through the
NAT gateway; the IAM policy grants nothing for it.

### Which location serves which model

Checked on December 10, 2026, with the POC's Google project, from a local gateway: one call of a
few tokens per model and location, for the 21 Gemini chat models of LiteLLM 1.113.1's list.
"yes" is an answer with HTTP 200; "no" is `404` from Vertex AI; a dash was not tried.
`europe-west4` was tried for a few of the models only; of those, `gemini-2.5-flash` alone answered.

| Model                                | `europe-west1` | `eu` | `global` | In the catalog      |
| ------------------------------------ | -------------- | ---- | -------- | ------------------- |
| `gemini-2.5-flash`                   | yes            | no   | yes      | deployment location |
| `gemini-2.5-flash-lite`              | yes            | no   | yes      | deployment location |
| `gemini-2.5-pro`                     | yes            | no   | yes      | deployment location |
| `gemini-3.1-flash-lite`              | no             | yes  | yes      | `eu`                |
| `gemini-3.5-flash`                   | no             | yes  | yes      | `eu`                |
| `gemini-3.5-flash-lite`              | no             | yes  | yes      | `eu`                |
| `gemini-3.7-flash`                   | no             | yes  | yes      | `eu`                |
| `gemini-3.8-flash`                   | no             | yes  | yes      | `eu`                |
| `gemini-3-flash-preview`             | no             | no   | yes      | `global`            |
| `gemini-3.1-pro-preview`             | no             | no   | yes      | `global`            |
| `gemini-3.6-flash`                   | no             | no   | yes      | `global`            |
| `gemini-3.1-pro-preview-customtools` | no             | -    | yes      | not pinned          |
| `gemini-robotics-er-2-preview`       | no             | -    | yes      | not pinned          |

Eight names of LiteLLM's list answered in no location, and are not in the catalog:
`gemini-2.5-computer-use-preview-10-2025`, `gemini-2.5-flash-lite-preview-09-2025`,
`gemini-2.5-flash-preview-09-2025`, `gemini-3.1-flash-lite-preview`, `gemini-3.8-flash-cyber`, and
`gemini-robotics-er-1.5-preview` (`404`: retired, or not open to the project),
`gemini-2.5-pro-preview-tts` (`400`: a speech model, not a chat model), and
`gemini-omni-flash-preview` (`400`: served by the Interactions API only).

The two `global`-only models that are not pinned (a tool-use variant and a robotics model) stay
behind the wildcard, where they answer only if the deployment's location is `global`. The table is
a record of one day; Google moves models between locations, so check again before relying on it.

### Add or move a Gemini model

1. Check where Google serves it, EU first: the regional location, then `eu`, then `global`. One
   call per location through a local gateway shows it (`x-litellm-model-api-base` names the host).
2. In `profiles/litellm.yaml`, before the two wildcard groups, add both names (`gemini-<model>` and
   `gemini/gemini-<model>`) on `vertex_ai/gemini-<model>` with one anchor, `catalog_id: gemini`,
   and `catalog_family: gemini`. Set `vertex_location` only when the regional location does not
   serve the model. To move a model, change that one value.
3. A model on `global` needs a row in the README table "Where each model runs", with the reason.
4. The rules are in both validators (`validateGemini` in `lib/routing-config.ts`, `_gemini_problems`
   in `catalog.py`); keep them in step if a rule changes. Update the lists of pinned names in
   `test/unit/routing-config.test.ts` (`GEMINI_PINNED`) and `docker/gateway/tests/test_gateway.py`.
5. Run `yarn validate:profile stage`, `yarn test`, `yarn test:python`, and the in-image tests.

## Other Bedrock models (`bedrock/<ID>`)

Beside the five priced entries, the catalog names every other chat model that was verified in the
account, each in a group of its own: group `bedrock/<ID>` on model `bedrock/converse/<the same ID>`.
These entries carry `catalog_id` and `catalog_family`, and nothing else: no tier, no price, no
override variable, no fallback. `GET /v1/models` lists each of them once, and each listed name is
callable. A model is listed only after a live call to it succeeded from `eu-west-1`, and a model
that Amazon Bedrock has retired (end of life) is removed from the list.

| Family     | IDs                                                                                       | Runs in |
| ---------- | ----------------------------------------------------------------------------------------- | ------- |
| `claude`   | 12 EU profiles, `eu.anthropic.claude-*` (Claude Haiku 4.5 to Opus 5.5)                    | EU      |
| `nova`     | `eu.amazon.nova-micro-v1:0`, `-lite-v1:0`, `-pro-v1:0`, `eu.amazon.nova-2-lite-v1:0`      | EU      |
| `meta`     | none listed; the wildcard group `bedrock/eu.meta.llama*` answers a later EU profile       | EU      |
| `mistral`  | `eu.mistral.pixtral-large-2502-v1:0`, and in-Region Devstral, Magistral, Ministral, Large | EU      |
| `gemma`    | `google.gemma-3-4b-it`, `-12b-it`, `-27b-it`                                              | EU      |
| `minimax`  | `minimax.minimax-m2`, `-m2.1`, `-m2.5`                                                    | EU      |
| `nvidia`   | four `nvidia.nemotron-*` models                                                           | EU      |
| `qwen`     | four `qwen.qwen3-*` models                                                                | EU      |
| `openai`   | `openai.gpt-oss-20b-1:0`, `openai.gpt-oss-120b-1:0`                                       | EU      |
| `zai`      | `zai.glm-4.7-flash`                                                                       | EU      |
| `ergo`     | `global.amazon.ergo-1.0`                                                                  | global  |
| `openai`   | 12 global profiles, `global.openai.gpt-5.4` to `global.openai.gpt-6.2-sol`                | global  |
| `xai`      | `global.xai.grok-4.6`, `global.xai.grok-4.7`                                              | global  |
| `zai`      | `global.zai.glm-5.3`, `global.zai.glm-5.4`                                                | global  |
| `moonshot` | `global.moonshotai.kimi-k3`, `global.moonshotai.kimi-k3.1`                                | global  |

The exact IDs are in [`profiles/litellm.yaml`](../profiles/litellm.yaml); `yarn validate:profile stage`
prints them as `openModels`. An ID with no geography prefix (`qwen.qwen3-32b-v1:0`) is a model
served in the gateway's own Region, `eu-west-1`, with no inference profile.

One wildcard group per ID prefix (19 of them, `BEDROCK_WILDCARDS`, derived from the prefix table)
answers a model of that prefix the catalog does not name yet: `bedrock/eu.anthropic.claude-opus-6`
calls the profile `eu.anthropic.claude-opus-6`. A wildcard group is **not** listed by
`GET /v1/models`. LiteLLM would expand it from its bundled list, which names models the account
does not have and misses others, so `model_listing.py` turns that expansion off; the proxy fails
to start if a LiteLLM upgrade removes the function it replaces. There is no wildcard for a
`global.*` prefix that has an `eu.*` twin (`global.anthropic.claude-`, `global.amazon.nova-`), and
none wider than one model prefix (`bedrock/*`, `bedrock/global.*`, `bedrock/eu.mistral.*` are
refused).

What to know:

- **Cost.** These models have no price in the catalog. Spend uses LiteLLM's bundled list prices
  (US prices), and is **0** for a model the pinned LiteLLM does not know. A budget on a key does
  not stop such a model. Give a model a price by making it a priced entry.
- **Outside the EU.** A `global.*` model may be processed in any commercial Region. The start-up
  log and every `llm_request` line say `global` for them.
- **Who can call them.** A key or team with no model list can call every group, these included.
  Set `models` on the key or team to limit it.
- **Called once.** On 2026-12-07 each of the 59 listed models was called from `eu-west-1`, and all
  answered except `global.openai.gpt-6.2-sol` (see [Model access](#model-access)). Four models
  answered "This model version has reached the end of its life" and were removed:
  `eu.anthropic.claude-3-haiku-20240307-v1:0`, `eu.anthropic.claude-3-sonnet-20240229-v1:0`,
  `eu.meta.llama3-2-1b-instruct-v1:0`, and `eu.meta.llama3-2-3b-instruct-v1:0`. [DEPLOY.md](../DEPLOY.md#verification)
  records the calls made through the POC gateway: 58 of 59 answered.

### Model access

Amazon Bedrock enables most models for an account on first use. The AWS documentation says the
first call to a model sold through AWS Marketplace starts the subscription, which can take up to
15 minutes, and that the caller needs `aws-marketplace:Subscribe`, `aws-marketplace:Unsubscribe`,
and `aws-marketplace:ViewSubscriptions` for it. It also says that someone with those permissions
can enable the model for the account once, and that after that the model can be invoked without
them. The same page lists the providers that are not sold through AWS Marketplace and need no
subscription: Amazon, DeepSeek, Google, Meta, MiniMax, Mistral AI, Moonshot AI, NVIDIA, Qwen, xAI,
Z.AI, and OpenAI's `gpt-oss` models. Anthropic asks for a one-time use-case form for models older
than Claude Opus 4.7.

The gateway's task role has **no** AWS Marketplace permission, on purpose. So, for each model that
is sold through AWS Marketplace (in this catalog: the `global.openai.gpt-*` models, and Anthropic
models not yet used in the account), an administrator with those permissions invokes it once, for
example from the Bedrock console playground, before the gateway can. Until then the gateway gets
an access-denied error for that model. `CHECK_OPEN_MODELS=1 scripts/preflight.sh` reports, as
warnings, which `bedrock/<ID>` models are not enabled; it makes read-only calls. On 2026-12-07
`global.openai.gpt-6.2-sol` answered HTTP 403: it stays listed, and answers 403 until an account
administrator completes its AWS Marketplace subscription.

### IAM for these models

The task role gets three statements, all `bedrock:InvokeModel` and
`bedrock:InvokeModelWithResponseStream`:

- the inference profiles in the calling Region, by pattern per ID prefix
  (`inference-profile/eu.anthropic.claude-*`, `inference-profile/global.openai.gpt-*`);
- the foundation models behind them, only through those profiles (`bedrock:InferenceProfileArn`):
  `arn:aws:bedrock:eu-*::foundation-model/<prefix>*` for an EU profile, and for a global profile
  the two ARNs the AWS documentation names, `arn:aws:bedrock:eu-west-1::foundation-model/<prefix>*`
  and `arn:aws:bedrock:::foundation-model/<prefix>*` (no Region);
- the in-Region models, called directly: `arn:aws:bedrock:eu-west-1::foundation-model/<prefix>*`.

A pattern replaces the exact ARNs it covers, because 59 exact ARNs do not fit the size limit of a
role's inline policy; synth fails if the grant grows past 9,000 characters. `zai.glm-*` is in both
the second and the third statement, because Z.AI has in-Region and global models.

## OCR on Vertex AI (optional)

`afxm-ocr` is the one OCR entry: `vertex_ai/mistral-ocr-2505`, with `model_info.mode: ocr`, a
`timeout`, and `ocr_cost_per_page` in both `litellm_params` and `model_info`. It uses the same
`GOOGLE_CREDENTIALS_JSON` reference as Gemini and must not set a project, location, key, or base
URL: the container fills in the project from the key and the location from `OCR_VERTEX_LOCATION`
(`europe-west4`; an EU location or `global`). The container removes the entry unless `OCR_ENABLED`
is true (the default) and a key is set; `/v1/ocr` then answers `404` (flag false) or `503` (no key). Both validators refuse any other OCR model, so a change of model is a
change to `OCR_MODELS` in `lib/routing-config.ts` and `catalog.py` as well.

The model ID and its locations come from Google's model page for Mistral OCR (`mistral-ocr-2505`,
`europe-west4` and `us-central1`), and the price from LiteLLM's bundled map. Neither was checked
with a call when this was written. On December 10, 2026, calls with the POC's Google project
answered `404` ("not found or your project does not have access") in `europe-west4`,
`europe-west1`, and `global`: the model is not enabled for that project in Model Garden (the
README's OCR section has the step). OCR has no tier, no override variable, and no fallback, and neither it nor a Gemini
group may appear in `router_settings.fallbacks`. The README's OCR section has the request rules.

## Tiers, routing, and fallback

| Group        | Members, in order               | Routing      | Fallback                   |
| ------------ | ------------------------------- | ------------ | -------------------------- |
| `simple`     | `nova-lite`, `nova-micro`       | Switchyard   | `standard`                 |
| `standard`   | `claude-haiku`, `nova-pro`      | Switchyard   | `complex`                  |
| `complex`    | `claude-sonnet`                 | single model | `standard`                 |
| `switchyard` | `claude-sonnet`, `claude-haiku` | Switchyard   | `complex`, then `standard` |

In a two-model group the first model is the capable one and the second the efficient one. With the
`stage` profile, Switchyard reads the conversation and sends planning and hard turns to the capable
model and routine turns to the efficient one. With `random`, it picks by the weights in
`profiles/random/switchyard.toml`.

A failed call is retried twice (`num_retries: 2`). If it still fails, on a throttle (429), a server
error (5xx), or a timeout, LiteLLM sends the request to the fallback group. A deployment that fails more than
three times in a minute is cooled down for 30 seconds. Each fallback writes an `llm_fallback` log
line and counts in the `Fallbacks` metric.

## How the IDs and prices were verified

IDs come from the account, never from memory:

```bash
aws bedrock list-inference-profiles --region eu-west-1 \
  --query "inferenceProfileSummaries[?starts_with(inferenceProfileId, 'eu.')].[inferenceProfileId, status]" --output table
```

On 2026-12-07 this listed, among others, `eu.amazon.nova-micro-v1:0`, `eu.amazon.nova-lite-v1:0`,
`eu.amazon.nova-pro-v1:0`, `eu.amazon.nova-2-lite-v1:0`, `eu.anthropic.claude-haiku-5-5`,
`eu.anthropic.claude-sonnet-5-5`, and `eu.anthropic.claude-opus-5-5`. There is **no Nova Premier
profile in the EU**, so it is not in the catalog. The Nova profiles route within `eu-west-1`,
`eu-west-3`, `eu-central-1`, and `eu-north-1`; the Claude profiles also use `eu-south-1` and
`eu-south-2`. The IAM policy allows the foundation models in `eu-*` and only through the
granted profiles (`ForAnyValue:StringLike` on `bedrock:InferenceProfileArn`).

The `bedrock/<ID>` models were checked the same way on 2026-12-07, with
`aws bedrock list-inference-profiles` (EU and global profiles) and
`aws bedrock list-foundation-models --region eu-west-1` (in-Region models, text output, on-demand).
`aws bedrock get-inference-profile` showed that a global profile names two model ARNs, one in
`eu-west-1` and one with no Region. The account also has global Claude profiles with no EU twin
(`global.anthropic.claude-fable-5`, `-5-1`, `-5-2`, `global.anthropic.claude-sonnet-4-20250514-v1:0`);
they are not in the catalog.

Prices are the EU on-demand prices from the AWS Price List API (service `AmazonBedrock`, USD), per
million tokens:

| Catalog entry   | Input | Output |
| --------------- | ----- | ------ |
| `nova-micro`    | 0.04  | 0.16   |
| `nova-lite`     | 0.069 | 0.276  |
| `nova-pro`      | 0.92  | 3.68   |
| `claude-haiku`  | 0.11  | 0.55   |
| `claude-sonnet` | 2.20  | 11.00  |

Cost on the dashboard and in the Admin UI is tokens multiplied by these prices. It is an estimate:
cache reads and writes, and any later price change, are not reflected. Check the bill.

Verified locally against Amazon Bedrock on 2026-12-07: all five models answer through every group;
streaming with usage on Nova and Claude; tool calls on Nova Micro, Nova Pro, and Claude Haiku; a
streamed tool call on Nova Pro; `/v1/messages` for `switchyard` and `claude-sonnet`.

## Override a model without editing the catalog

Set `GATEWAY_MODEL_<CATALOG_ID>` (upper case, `-` becomes `_`) to a bare Bedrock ID:

```bash
GATEWAY_MODEL_CLAUDE_SONNET=eu.anthropic.claude-sonnet-5 yarn cdk deploy ...   # AWS
GATEWAY_MODEL_NOVA_LITE=eu.amazon.nova-2-lite-v1:0                             # .env.local, then compose up
```

The override applies to every group that uses the entry. It passes the same checks as the catalog,
so a `us.` profile, a bare model ID, or an unknown family stops synth and stops the container. In AWS, set it in the shell
that runs `cdk deploy`: the stack writes it to the task and derives the IAM policy from it. Update
the entry's prices in the catalog if the new model costs something else.

## Add or replace a model

1. Confirm the ID with `aws bedrock list-inference-profiles --region eu-west-1`, and that model
   access is enabled (`scripts/preflight.sh`).
2. Add the deployment to its tier group and add a pinned group, with `catalog_id`, family, tier,
   and both prices. Follow the anchors in the file so the copies stay identical.
3. Add or adjust `router_settings.fallbacks` if you added a group.
4. Run `yarn validate:profile` for `stage`, `random`, and `capable-first`, and `yarn test`.
5. Deploy. IAM, the container catalog, and the dashboard price table follow the file.

To add a model without a tier or a price, add one `bedrock/<ID>` entry beside the others: group
`bedrock/<ID>`, model `bedrock/converse/<ID>`, `catalog_id`, and `catalog_family`. If its ID prefix
is new, add a row to `BEDROCK_PREFIXES` in both validators, the family to `BEDROCK_FAMILIES` in
`metrics.py`, and the wildcard entry the validator then asks for. A `global.*` model also needs a
row in the README table "Where each model runs".

A two-model group is routed by Switchyard; the `stage` algorithm needs exactly two models, capable
first. For three or more, use the `random` profile for that deployment.

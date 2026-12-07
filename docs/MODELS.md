# Model catalog

[`profiles/litellm.yaml`](../profiles/litellm.yaml) is the one place models are defined. Both
routing profiles (`profiles/stage`, `profiles/random`) share it. Three things read it and apply the
same rules:

- `lib/routing-config.ts` at synth, so a bad catalog fails `cdk synth`, `yarn test`, and
  `yarn validate:profile`;
- `lib/bedrock-policy.ts`, which turns the model IDs into the task role's IAM policy;
- `docker/gateway/switchyard_gateway/catalog.py` when the container starts, so a bad catalog or
  override stops the task before it serves a request.

## Rules

- Every Bedrock model is `bedrock/converse/<inference profile ID>`, called through the Converse
  API, with `aws_region_name: os.environ/AWS_REGION`. The profile is an EU one
  (`eu.anthropic.claude-*`, `eu.amazon.nova-*`) unless the model has no EU profile; then, and only
  then, a `global.*` profile, with a row in the README table "Where each model runs" that says why.
  A bare model ID, a `us.` profile, or another family is rejected.
- The Region must be an EU Region; the default is `eu-west-1`.
- Each entry carries `model_info.catalog_id`, `catalog_family` (`claude` or `nova`), and
  `catalog_tier` (`simple`, `standard`, `complex`), plus `input_cost_per_token` and
  `output_cost_per_token`. One `catalog_id` always has the same model and prices. (`model_info.tier`
  is reserved by LiteLLM; a deployment that sets it to anything but `free` or `paid` is dropped
  without an error, which is why the startup check validates `model_info` against LiteLLM's own schema.)
- The groups `simple`, `standard`, `complex`, and `switchyard` must exist, a tier group holds only
  models of that tier, and every catalog entry has a pinned group named after it.
- `router_settings.fallbacks` must name a fallback for each of those four groups, and only groups
  that exist.

## Gemini on Vertex AI (optional)

The one family outside Amazon Bedrock. The catalog holds a single wildcard entry, group
`gemini/gemini-*` on `vertex_ai/gemini-*`, so every Gemini model in the pinned LiteLLM is reachable
as `gemini/<model>` without listing IDs. The validators accept exactly this entry and nothing else
for the family: credentials only from `GOOGLE_CREDENTIALS_JSON`, no project, location, key, or
endpoint in the file.

At start the container looks at `GOOGLE_CREDENTIALS_JSON`:

- empty or `{}` (the default): the Gemini entry is removed, and the proxy does not list the group;
- a complete service-account key: the project is taken from the key and the location from
  `VERTEXAI_LOCATION` (default `europe-west1`; anything but an EU location or `global` stops the
  container);
- anything else: the container stops with a `catalog_invalid` line.

Gemini has no tier, no pinned groups, no `GATEWAY_MODEL_*` override, and no fallback. Cost uses
LiteLLM's bundled prices (list prices, not EU-specific). Requests leave AWS for Google through the
NAT gateway; the IAM policy grants nothing for it.

## Every model of a family (wildcards)

Two entries, and only these two, are wildcards: `bedrock/eu.anthropic.claude-*` on
`bedrock/converse/eu.anthropic.claude-*` and `bedrock/eu.amazon.nova-*` on
`bedrock/converse/eu.amazon.nova-*`. LiteLLM puts what the caller wrote after the prefix in place
of the `*`, so `bedrock/eu.anthropic.claude-opus-5-5` calls the profile
`eu.anthropic.claude-opus-5-5`. They carry `catalog_id` (`claude-any`, `nova-any`) and
`catalog_family`, and nothing else: no tier, no price, no override variable, no fallback. The IAM
policy grants `inference-profile/eu.anthropic.claude-*` and `eu.amazon.nova-*` for them. A model
that deserves an EU price, a tier, or a fallback gets a normal entry, which wins over the wildcard
because its group name is exact.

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
with a call. OCR has no tier, no override variable, and no fallback, and neither it nor the Gemini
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
4. Run `yarn validate:profile stage`, `yarn validate:profile random`, and `yarn test`.
5. Deploy. IAM, the container catalog, and the dashboard price table follow the file.

A two-model group is routed by Switchyard; the `stage` algorithm needs exactly two models, capable
first. For three or more, use the `random` profile for that deployment.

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

- Every model is `bedrock/converse/<EU inference profile ID>`: `eu.anthropic.claude-*` or
  `eu.amazon.nova-*`, called through the Converse API, with `aws_region_name: os.environ/AWS_REGION`.
  A bare model ID, a `global.` or `us.` profile, or another family is rejected.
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
`eu-south-2`. The IAM policy allows the catalog's model IDs in `eu-*` and only through the
catalog's profiles (`bedrock:InferenceProfileArn` condition).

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
so a non-EU or unknown-family ID stops synth and stops the container. In AWS, set it in the shell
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

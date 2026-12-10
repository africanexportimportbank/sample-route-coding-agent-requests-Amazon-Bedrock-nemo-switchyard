---
name: catalog-change
description: Add, swap, re-price, or re-route a model in the afxm-llm-gateway catalog (profiles/litellm.yaml and profiles/<name>/switchyard.toml), keeping the synth-time and container-start validators, IAM, tests, and docs in step. Use for any change to models, tiers, groups, fallbacks, prices, Gemini, or OCR.
---

# Change the model catalog

Read `docs/MODELS.md` first; it is the procedure. This skill is the checklist around it.

## Facts, never guesses

- Bedrock IDs come from `aws bedrock list-inference-profiles --region eu-west-1` (read-only). Prices come from the AWS Price List API. Ask before running AWS commands if the user has not asked for them in this session.
- Region policy: an `eu.*` inference profile first. A `global.*` profile only when the model has no EU profile, with a row in the README table "Where each model runs" saying why. `us.*` is rejected, and so is a bare model ID unless its prefix is a row of `BEDROCK_PREFIXES` (a model served in the Region without a profile).
- Vertex AI entries (Gemini wildcard, `afxm-ocr`) take an EU location, or `global` when the model is served from nowhere else. Allowed providers are Amazon Bedrock and Vertex AI only.

## Rules that are easy to trip over

- Every priced Bedrock deployment: `bedrock/converse/<id>`, `aws_region_name: os.environ/AWS_REGION`, `model_info.catalog_id`, `catalog_family`, `catalog_tier`, and positive prices. Use the YAML anchors so one `catalog_id` always carries the same model and prices.
- Every Bedrock ID starts with a prefix from `BEDROCK_PREFIXES` (the same table in `lib/routing-config.ts` and `catalog.py`; `metrics.py` holds the families). A new vendor or model line is a new row in all three, with tests. Never add `us.`, an embedding prefix (embedding models are named one by one in `EMBEDDING_MODELS`, in both validators), or a prefix wider than one model line.
- An unpriced model is one entry: group `bedrock/<ID>` on `bedrock/converse/<ID>`, with `catalog_id` and `catalog_family` only (no tier, price, override, or fallback). `GET /v1/models` lists it. Add one per verified model.
- The wildcard entries are exactly `BEDROCK_WILDCARDS`, derived from the table: one per prefix, not listed by `GET /v1/models` (`model_listing.py`). Do not add any other wildcard.
- A `global.*` entry is refused when its `eu.*` twin is in the catalog, and needs a row in the README table "Where each model runs".
- Gemini: each verified model is pinned under both names (`gemini-<model>` and `gemini/gemini-<model>`, one YAML anchor, on `vertex_ai/gemini-<model>`), with `vertex_location` (`eu`, `europe-*`, or `global`) only when the deployment's location does not serve it. The two wildcard groups `gemini-*` and `gemini/gemini-*` on `vertex_ai/gemini-*` stay last, without a location, and are not listed. `docs/MODELS.md`, "Add or move a Gemini model", has the steps; a `global` model needs a row in the README table.
- Never `model_info.tier`: LiteLLM reserves it and silently drops the deployment.
- Each catalog entry needs a pinned group named after its `catalog_id`.
- A group with two or more models is routed by Switchyard. Stage needs exactly two, capable first. Random needs one weight per model.
- `router_settings.fallbacks` covers `simple`, `standard`, `complex`, `switchyard`. The Gemini groups, `afxm-ocr`, and the `bedrock/` groups never appear in a fallback.
- The catalog lands in the CloudFormation template as plain text: no credentials in it.

## Two validators, kept in step

A rule changed in one must change in the other, with a test on each side:

| Where           | File                                           | Tests                                                                 |
| --------------- | ---------------------------------------------- | --------------------------------------------------------------------- |
| Synth           | `lib/routing-config.ts`                        | `test/unit/routing-config.test.ts`, fixtures in `test/stack/fixtures` |
| Container start | `docker/gateway/switchyard_gateway/catalog.py` | `test/python/test_catalog.py`, `docker/gateway/tests`                 |

IAM follows the catalog through `lib/bedrock-policy.ts`; `bench/run.py` reads prices from the catalog.

## Verify

```bash
yarn validate:profile stage && yarn validate:profile random
yarn test && yarn test:python
scripts/sanity-check.sh --quick
```

A change to `catalog.py` needs an image rebuild before the in-image tests see it (`gateway-image` skill). Update `docs/MODELS.md`, the README table, and the dashboard price table follows by itself. The Stage smoke test fixture assumes the shipped routing settings.

## Hard rule

Never run `cdk deploy`, `cdk destroy`, `cdk bootstrap`, or any AWS or Google Cloud create, update, or delete call (Secrets Manager and SSM writes included). Never read `.env.local` or `.env.example`. Deploy and setup commands go in the docs for the owner to run.

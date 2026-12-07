"""Resolve and validate the model catalog before LiteLLM starts.

`start.sh` runs this module on the profile's litellm.yaml. It applies the
`GATEWAY_MODEL_<CATALOG_ID>` overrides, checks the result, and writes the
resolved file that LiteLLM loads. A catalog that fails a check stops the
container before it serves a request.

The rules match lib/routing-config.ts, which runs the same checks at synth:

- every model is an EU inference profile on the Bedrock Converse API
  (`bedrock/converse/eu.*`), Claude or Nova, in an EU Region;
- every entry names its catalog_id, catalog_family, catalog_tier, and per-token
  prices (LiteLLM reserves model_info.tier for its own use), and one
  catalog_id always carries the same model and prices;
- the tier groups (simple, standard, complex) and the routed group exist, and
  every catalog entry has a one-model group of its own;
- fallbacks name groups that exist.

`apply_overrides` and `validate` take a parsed document and have no third-party
imports, so the host-side unit tests load this module on its own. `main` needs
PyYAML, which the image has.
"""

from __future__ import annotations

import json
import os
import re
import sys
from collections.abc import Mapping

CONVERSE_PREFIX = "bedrock/converse/"
REGION_REFERENCE = "os.environ/AWS_REGION"
OVERRIDE_PREFIX = "GATEWAY_MODEL_"
SKIP_CHECK = "GATEWAY_SKIP_CATALOG_CHECK"
TIERS = ("simple", "standard", "complex")
ROUTED_GROUP = "switchyard"
# Bedrock ID prefix of each model family the gateway may call.
FAMILIES = {"claude": "eu.anthropic.claude-", "nova": "eu.amazon.nova-"}
PRICES = ("input_cost_per_token", "output_cost_per_token")
EU_REGION = re.compile(r"eu-[a-z]+-\d+")
BEDROCK_ID = re.compile(r"[a-z0-9][a-z0-9.:-]*")


def override_variable(catalog_id: str) -> str:
    """Environment variable that overrides a catalog entry's Bedrock ID."""
    return OVERRIDE_PREFIX + re.sub(r"[^A-Za-z0-9]", "_", catalog_id).upper()


def _entries(doc: Mapping[str, object]) -> list[dict]:
    model_list = doc.get("model_list")
    return [entry for entry in model_list if isinstance(entry, dict)] if isinstance(model_list, list) else []


def _params(entry: Mapping[str, object]) -> dict:
    value = entry.get("litellm_params")
    return value if isinstance(value, dict) else {}


def _info(entry: Mapping[str, object]) -> dict:
    value = entry.get("model_info")
    return value if isinstance(value, dict) else {}


def apply_overrides(doc: Mapping[str, object], environ: Mapping[str, str]) -> dict[str, str]:
    """Replace Bedrock IDs from GATEWAY_MODEL_<CATALOG_ID>; return the overrides applied.

    The override is a bare Bedrock ID (`eu.anthropic.claude-sonnet-5`). It is
    applied to every deployment of that catalog entry, so the routed group, the
    tier group, and the pinned group stay the same model. `validate` checks the
    new ID like any other.
    """
    applied: dict[str, str] = {}
    for entry in _entries(doc):
        catalog_id = _info(entry).get("catalog_id")
        if not isinstance(catalog_id, str):
            continue
        value = (environ.get(override_variable(catalog_id)) or "").strip()
        if not value:
            continue
        _params(entry)["model"] = CONVERSE_PREFIX + value
        applied[catalog_id] = value
    return applied


def _group_names(doc: Mapping[str, object]) -> list[str]:
    return [str(entry.get("model_name")) for entry in _entries(doc)]


def validate(doc: Mapping[str, object]) -> list[str]:
    """Return every problem in a resolved catalog; an empty list means it is valid."""
    problems: list[str] = []
    entries = _entries(doc)
    if not entries:
        return ["model_list is empty"]

    seen: dict[str, tuple] = {}
    groups: dict[str, list[str]] = {}
    for entry in entries:
        group = str(entry.get("model_name") or "")
        params, info = _params(entry), _info(entry)
        model = str(params.get("model") or "")
        catalog_id = info.get("catalog_id")
        where = f"{group or '<unnamed>'}: {model or '<no model>'}"
        if not group:
            problems.append(f"{where}: model_name is required")
        groups.setdefault(group, []).append(str(catalog_id))

        bedrock_id = model.removeprefix(CONVERSE_PREFIX)
        if not model.startswith(CONVERSE_PREFIX) or not BEDROCK_ID.fullmatch(bedrock_id):
            problems.append(f"{where}: model must be {CONVERSE_PREFIX}<EU inference profile ID>")
        family = info.get("catalog_family")
        if family not in FAMILIES:
            problems.append(f"{where}: model_info.catalog_family must be one of {', '.join(FAMILIES)}")
        elif not bedrock_id.startswith(FAMILIES[family]):
            problems.append(f"{where}: a {family} model must be an EU inference profile ({FAMILIES[family]}*)")
        if info.get("catalog_tier") not in TIERS:
            problems.append(f"{where}: model_info.catalog_tier must be one of {', '.join(TIERS)}")
        if not isinstance(catalog_id, str) or not re.fullmatch(r"[a-z][a-z0-9-]*", catalog_id):
            problems.append(f"{where}: model_info.catalog_id must be a lowercase name such as claude-sonnet")
        if params.get("aws_region_name") != REGION_REFERENCE:
            problems.append(f"{where}: aws_region_name must be {REGION_REFERENCE}")
        prices = tuple(params.get(name) for name in PRICES)
        for name, price in zip(PRICES, prices):
            if isinstance(price, bool) or not isinstance(price, (int, float)) or price <= 0:
                problems.append(f"{where}: litellm_params.{name} must be a positive USD price per token")
        if isinstance(catalog_id, str):
            signature = (model, prices, family, info.get("catalog_tier"))
            if seen.setdefault(catalog_id, signature) != signature:
                problems.append(f"{where}: catalog entry {catalog_id} differs from its other deployments")

    for required in (*TIERS, ROUTED_GROUP):
        if required not in groups:
            problems.append(f'There is no "{required}" model group')
    for tier in TIERS:
        for entry in entries:
            if entry.get("model_name") == tier and _info(entry).get("catalog_tier") != tier:
                problems.append(f"Group {tier} holds {_info(entry).get('catalog_id')}, which is not a {tier}-tier model")
    for group, members in groups.items():
        if len(members) != len(set(members)):
            problems.append(f"Group {group} lists the same catalog entry twice")
    for catalog_id in seen:
        if groups.get(catalog_id) != [catalog_id]:
            problems.append(f"Catalog entry {catalog_id} needs a group named {catalog_id} with that one model")

    problems.extend(_fallback_problems(doc, groups))
    return problems


def _fallback_problems(doc: Mapping[str, object], groups: Mapping[str, list[str]]) -> list[str]:
    problems: list[str] = []
    router_settings = doc.get("router_settings")
    fallbacks = router_settings.get("fallbacks") if isinstance(router_settings, dict) else None
    if not isinstance(fallbacks, list):
        return ["router_settings.fallbacks must list a fallback for each tier group"]
    covered: set[str] = set()
    for item in fallbacks:
        if not isinstance(item, dict) or len(item) != 1:
            problems.append("Each router_settings.fallbacks entry must be one `group: [groups]` mapping")
            continue
        ((source, targets),) = item.items()
        covered.add(str(source))
        if source not in groups:
            problems.append(f"Fallback source {source} is not a model group")
        if not isinstance(targets, list) or not targets:
            problems.append(f"Fallback for {source} must list at least one group")
            continue
        for target in targets:
            if target not in groups:
                problems.append(f"Fallback target {target} (for {source}) is not a model group")
            if target == source:
                problems.append(f"Group {source} cannot fall back to itself")
    for required in (*TIERS, ROUTED_GROUP):
        if required in groups and required not in covered:
            problems.append(f"Group {required} has no fallback in router_settings.fallbacks")
    return problems


def _litellm_problems(doc: Mapping[str, object]) -> list[str]:
    """Problems LiteLLM itself would have with a deployment.

    The proxy drops a deployment whose model_info fails its own schema and keeps
    starting, so every request to that group then fails with "no healthy
    deployments". Check here, where a failure stops the container.
    """
    try:
        from litellm.types.router import ModelInfo
    except ImportError:
        return []
    problems = []
    for entry in _entries(doc):
        try:
            ModelInfo(**_info(entry))
        except Exception as error:  # pydantic.ValidationError, reported in full
            problems.append(f"{entry.get('model_name')}: LiteLLM rejects model_info: {error}")
    return problems


def summary(doc: Mapping[str, object], applied: Mapping[str, str]) -> dict:
    """What the container logs at start: the catalog it will serve."""
    catalog = {}
    for entry in _entries(doc):
        info = _info(entry)
        catalog[str(info.get("catalog_id"))] = {
            "model": str(_params(entry).get("model")),
            "family": info.get("catalog_family"),
            "tier": info.get("catalog_tier"),
        }
    return {
        "event": "catalog_validated",
        "groups": sorted(set(_group_names(doc))),
        "catalog": catalog,
        "overrides": dict(applied),
    }


def main(argv: list[str]) -> int:
    import yaml  # In the image; not needed by the functions the host tests load.

    if len(argv) != 3:
        print("usage: python -m switchyard_gateway.catalog <litellm.yaml> <resolved.yaml>", file=sys.stderr)
        return 2
    source, target = argv[1], argv[2]
    with open(source, encoding="utf-8") as handle:
        text = handle.read()
    # Test images route to a mock provider; the deployed stack never sets this.
    if os.environ.get(SKIP_CHECK) == "1":
        with open(target, "w", encoding="utf-8") as handle:
            handle.write(text)
        print(json.dumps({"event": "catalog_check_skipped", "reason": f"{SKIP_CHECK}=1"}))
        return 0
    doc = yaml.safe_load(text)
    if not isinstance(doc, dict):
        print(json.dumps({"event": "catalog_invalid", "problems": ["the file is not a YAML mapping"]}))
        return 1
    applied = apply_overrides(doc, os.environ)
    problems = validate(doc)
    region = os.environ.get("AWS_REGION", "")
    if not EU_REGION.fullmatch(region):
        problems.append(f"AWS_REGION must be an EU Region such as eu-west-1, got {region!r}")
    problems.extend(_litellm_problems(doc))
    if problems:
        print(json.dumps({"event": "catalog_invalid", "problems": problems}))
        return 1

    class Resolved(yaml.SafeDumper):
        """Write every deployment in full: LiteLLM adds an ID to each model_info it
        loads, so two deployments must never share one mapping through a YAML alias."""

        def ignore_aliases(self, data):
            return True

    with open(target, "w", encoding="utf-8") as handle:
        yaml.dump(doc, handle, Dumper=Resolved, sort_keys=False)
    print(json.dumps(summary(doc, applied)))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

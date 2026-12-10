"""Resolve and validate the model catalog before LiteLLM starts.

`start.sh` runs this module on the profile's litellm.yaml. It applies the
`GATEWAY_MODEL_<CATALOG_ID>` overrides, checks the result, and writes the
resolved file that LiteLLM loads. A catalog that fails a check stops the
container before it serves a request.

The rules match lib/routing-config.ts, which runs the same checks at synth:

- every Bedrock model is called through the Converse API from an EU Region,
  and its ID falls under a row of BEDROCK_PREFIXES: an EU inference profile,
  an in-Region model, or a global profile for a model with no EU profile;
- every priced entry names its catalog_id, catalog_family, catalog_tier, and
  per-token prices (LiteLLM reserves model_info.tier for its own use), and one
  catalog_id always carries the same model and prices;
- an open entry is group `bedrock/<ID>` on `bedrock/converse/<ID>`, a listed
  model or one of BEDROCK_WILDCARDS, with catalog_id and catalog_family only;
- the tier groups (simple, standard, complex) and the routed group exist, and
  every catalog entry has a one-model group of its own;
- fallbacks name groups that exist;
- no deployment sets configurable_clientside_auth_params, and the gateway
  settings keep authentication on, prompts out of the logs, and requests
  bounded (`settings_problems`);
- the optional Gemini entries are the wildcard groups `gemini/gemini-*` and
  `gemini-*` on `vertex_ai/gemini-*`, and pinned models under both of their
  names (`gemini-<model>`, `gemini/gemini-<model>`), which alone may name a
  `vertex_location`; all with their credentials read from
  GOOGLE_CREDENTIALS_JSON. `apply_gemini` drops them when no service-account
  key is set, and otherwise fills in the project and an EU Vertex AI location.

`apply_overrides` and `validate` take a parsed document and have no third-party
imports, so the host-side unit tests load this module on its own. `main` needs
PyYAML, which the image has.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
import importlib
import importlib.util
import ipaddress
import json
import math
import os
import re
import sys

CONVERSE_PREFIX = "bedrock/converse/"
REGION_REFERENCE = "os.environ/AWS_REGION"
OVERRIDE_PREFIX = "GATEWAY_MODEL_"
SKIP_CHECK = "GATEWAY_SKIP_CATALOG_CHECK"
TIERS = ("simple", "standard", "complex")
ROUTED_GROUP = "switchyard"
# The Bedrock IDs the gateway may call: ID prefix to family. A prefix starts with
# the geography of an inference profile (eu., global.), or with the vendor for a
# model called in the Region itself, which is EU processing. us. profiles, other
# vendors, and embedding models have no row. Use a global. row only for a model
# with no EU profile (README, "Where each model runs"). Keep in step with
# BEDROCK_PREFIXES in lib/routing-config.ts.
BEDROCK_PREFIXES = {
    "eu.anthropic.claude-": "claude",
    "global.anthropic.claude-": "claude",
    "eu.amazon.nova-": "nova",
    "global.amazon.nova-": "nova",
    "global.amazon.ergo-": "ergo",
    "global.openai.gpt-": "openai",
    "openai.gpt-oss-": "openai",
    "eu.meta.llama": "meta",
    "eu.mistral.pixtral-": "mistral",
    "mistral.devstral-": "mistral",
    "mistral.magistral-": "mistral",
    "mistral.ministral-": "mistral",
    "mistral.mistral-large-": "mistral",
    "global.xai.grok-": "xai",
    "global.zai.glm-": "zai",
    "zai.glm-": "zai",
    "global.moonshotai.kimi-": "moonshot",
    "qwen.qwen3-": "qwen",
    "nvidia.nemotron-": "nvidia",
    "minimax.minimax-": "minimax",
    "google.gemma-": "gemma",
}
BEDROCK_FAMILIES = tuple(dict.fromkeys(BEDROCK_PREFIXES.values()))
GLOBAL = "global."
# Group name prefix of an open entry: bedrock/<Bedrock ID> calls exactly
# bedrock/converse/<Bedrock ID>, with no tier, price, override, or fallback.
OPEN_PREFIX = "bedrock/"
# The one family served outside Amazon Bedrock: Gemini on Vertex AI, as a wildcard.
GEMINI_FAMILY = "gemini"
GEMINI_GROUP = "gemini/gemini-*"
# LiteLLM lists the models of gemini/gemini-* by their bare names; this group answers those.
GEMINI_BARE_GROUP = "gemini-*"
GEMINI_GROUPS = (GEMINI_GROUP, GEMINI_BARE_GROUP)
GEMINI_MODEL = "vertex_ai/gemini-*"
GEMINI_PREFIXED = "gemini/"
# A pinned Gemini model: vertex_ai/gemini-<model>, no wildcard.
GEMINI_PINNED_MODEL = re.compile(r"vertex_ai/(gemini-[a-z0-9][a-z0-9.-]*)")
GEMINI_CREDENTIALS = "GOOGLE_CREDENTIALS_JSON"
GEMINI_CREDENTIALS_REFERENCE = "os.environ/" + GEMINI_CREDENTIALS
GEMINI_LOCATION = "VERTEXAI_LOCATION"
DEFAULT_GEMINI_LOCATION = "europe-west1"
# An EU location, or `global` for a model Vertex AI serves from nowhere else.
VERTEX_LOCATION = re.compile(r"eu|europe-[a-z]+\d+|global")
# The wildcard groups: one per row of BEDROCK_PREFIXES, so a new model of a family
# works before the catalog lists it. A global. row has no wildcard when the
# family has an eu. row: each global model of such a family needs its own entry.
BEDROCK_WILDCARDS = {
    f"{OPEN_PREFIX}{prefix}*": (f"{CONVERSE_PREFIX}{prefix}*", family)
    for prefix, family in BEDROCK_PREFIXES.items()
    if not (prefix.startswith(GLOBAL) and "eu." + prefix.removeprefix(GLOBAL) in BEDROCK_PREFIXES)
}
# Embedding models on POST /v1/embeddings: group bedrock/<ID> on model bedrock/<ID>
# (the Converse API has no embeddings). The same list as EMBEDDING_MODELS in
# lib/routing-config.ts, read from Amazon Bedrock in eu-west-1 on 2026-12-09.
EMBEDDING_FAMILY = "embedding"
EMBEDDING_MODE = "embedding"
EMBEDDING_MODELS = ("amazon.titan-embed-text-v2:0", "cohere.embed-multilingual-v3", "eu.cohere.embed-v4:0")
OCR_FAMILY = "ocr"
OCR_GROUP = "afxm-ocr"
OCR_MODELS = ("vertex_ai/mistral-ocr-2505",)
OCR_ENABLED = "OCR_ENABLED"
OCR_LOCATION = "OCR_VERTEX_LOCATION"
DEFAULT_OCR_LOCATION = "europe-west4"
OCR_PRICE = "ocr_cost_per_page"
SERVICE_ACCOUNT_FIELDS = ("project_id", "client_email", "private_key")
PRICES = ("input_cost_per_token", "output_cost_per_token")
EU_REGION = re.compile(r"eu-[a-z]+-\d+")
# Gateway settings, as lib/routing-config.ts (validateSettings) checks them at synth.
PLUGIN = "switchyard_gateway.configured.ROUTING_PLUGIN"
METRICS_CALLBACK = "switchyard_gateway.metrics.METRICS"
UPSTREAM_PLUGIN = "switchyard_litellm.configuration.configured_plugin.ROUTING_PLUGIN"
MASTER_KEY_REFERENCE = "os.environ/LITELLM_MASTER_KEY"
MAX_REQUEST_TIMEOUT_SECONDS = 600
# Each turns off LiteLLM's request-body guard: the proxy-wide opt-in and the per-deployment one.
# Never in a Bedrock entry: the task role is the only credential. The same list
# as CREDENTIAL_PARAMS in lib/routing-config.ts.
CREDENTIAL_PARAMS = ("api_key", "api_base", "aws_access_key_id", "aws_secret_access_key")
CLIENT_SIDE_CREDENTIALS = "allow_client_side_credentials"
CLIENT_SIDE_AUTH_PARAMS = "configurable_clientside_auth_params"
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
        # The override is a Bedrock ID; the Gemini entry is not one (lib/routing-config.ts skips it too).
        if not isinstance(catalog_id, str) or _is_gemini(entry) or _is_ocr(entry) or _is_embedding(entry) or _is_open(entry):
            continue
        value = (environ.get(override_variable(catalog_id)) or "").strip()
        if not value:
            continue
        _params(entry)["model"] = CONVERSE_PREFIX + value
        applied[catalog_id] = value
    return applied


def apply_login_policy(doc: Mapping[str, object], environ: Mapping[str, str]) -> bool:
    """Keep env-credential login off only when SSO can replace it; return the setting in force.

    The catalog sets general_settings.disable_env_credential_login: true, so the
    Admin UI accepts no UI_USERNAME/UI_PASSWORD or master-key login. Without an
    SSO client (uiAuth=password, or a local run with no Auth0 settings) that
    would lock everyone out of the UI, so the setting is turned off there.
    """
    general = doc.get("general_settings")
    if not isinstance(general, dict):
        return False
    if (environ.get("GENERIC_CLIENT_ID") or "").strip() and (environ.get("GENERIC_CLIENT_SECRET") or "").strip():
        return general.get("disable_env_credential_login") is True
    general["disable_env_credential_login"] = False
    return False


TRUSTED_PROXY_CIDRS = "TRUSTED_PROXY_CIDRS"


def apply_trusted_proxies(doc: Mapping[str, object], environ: Mapping[str, str]) -> tuple[list[str], list[str]]:
    """Honor X-Forwarded-For from the load balancer; return the trusted networks and any problem.

    The gateway runs behind a load balancer, which appends the caller's address
    to X-Forwarded-For. LiteLLM reads that header only when
    general_settings.use_x_forwarded_for is true, and only from a peer inside
    mcp_trusted_proxy_ranges (trusted_proxy_ranges for the sign-in limit).
    TRUSTED_PROXY_CIDRS (the networks the load balancer sits in,
    comma-separated) sets all three. Unset: nothing changes, and
    LiteLLM sees the direct peer, which is right with no load balancer in front.
    """
    raw = [part.strip() for part in (environ.get(TRUSTED_PROXY_CIDRS) or "").split(",") if part.strip()]
    if not raw:
        return [], []
    for cidr in raw:
        try:
            network = ipaddress.ip_network(cidr, strict=True)
        except ValueError:
            return [], [f"{TRUSTED_PROXY_CIDRS}: {cidr!r} is not a network in CIDR form"]
        if network.prefixlen == 0:
            return [], [f"{TRUSTED_PROXY_CIDRS}: {cidr!r} would trust every address"]
    general = doc.get("general_settings")
    if not isinstance(general, dict):
        return [], []
    general["use_x_forwarded_for"] = True
    general["mcp_trusted_proxy_ranges"] = raw
    # LiteLLM 1.113: the same networks, for the limit on failed Admin UI sign-ins per source address.
    general["trusted_proxy_ranges"] = list(raw)
    return raw, []


def _is_gemini(entry: Mapping[str, object]) -> bool:
    return _info(entry).get("catalog_family") == GEMINI_FAMILY


def is_gemini_group(group: str) -> bool:
    """A group of the Gemini family, wildcard or pinned: it never takes part in a fallback."""
    return group.startswith(("gemini-", GEMINI_PREFIXED))


def _gemini_pinned(entry: Mapping[str, object]) -> str | None:
    """The model name of a pinned Gemini entry (`gemini-2.5-flash`), or None."""
    match = GEMINI_PINNED_MODEL.fullmatch(str(_params(entry).get("model") or ""))
    return match.group(1) if match else None


def _gemini_problems(entry: Mapping[str, object]) -> list[str]:
    params, info = _params(entry), _info(entry)
    group, model = entry.get("model_name"), params.get("model")
    where = f"{group}: {model}"
    problems = []
    wildcard = group in GEMINI_GROUPS and model == GEMINI_MODEL
    pinned = _gemini_pinned(entry)
    pinned_group = pinned is not None and group in (pinned, GEMINI_PREFIXED + pinned)
    if not wildcard and not pinned_group:
        problems.append(
            f"{where}: a Gemini entry must be group {' or '.join(GEMINI_GROUPS)} on model {GEMINI_MODEL}, "
            "or group gemini-<model> or gemini/gemini-<model> on model vertex_ai/gemini-<model>"
        )
    if params.get("vertex_credentials") != GEMINI_CREDENTIALS_REFERENCE:
        problems.append(f"{where}: vertex_credentials must be {GEMINI_CREDENTIALS_REFERENCE}")
    for name in ("api_key", "api_base", "vertex_project"):
        if name in params:
            problems.append(f"{where}: litellm_params.{name} must not be set; the container fills in the project")
    if "vertex_location" in params:
        location = params["vertex_location"]
        if wildcard:
            problems.append(f"{where}: litellm_params.vertex_location must not be set on a wildcard group; it runs in VERTEXAI_LOCATION")
        elif pinned_group and (not isinstance(location, str) or not VERTEX_LOCATION.fullmatch(location)):
            problems.append(f"{where}: litellm_params.vertex_location must be an EU Vertex AI location (eu, europe-west1, ...) or global")
    if info.get("catalog_id") != GEMINI_FAMILY:
        problems.append(f"{where}: model_info.catalog_id must be {GEMINI_FAMILY}")
    return problems


def _gemini_pair_problems(entries: Sequence[Mapping[str, object]]) -> list[str]:
    """A pinned Gemini model answers under both of its names, from one location."""
    pinned: dict[str, list[Mapping[str, object]]] = {}
    for entry in entries:
        name = _gemini_pinned(entry) if _is_gemini(entry) else None
        if name is not None:
            pinned.setdefault(name, []).append(entry)
    problems = []
    for name, found in pinned.items():
        groups = sorted(str(entry.get("model_name")) for entry in found)
        if groups != sorted((name, GEMINI_PREFIXED + name)):
            problems.append(f"Gemini model {name} must have exactly two entries, groups {name} and {GEMINI_PREFIXED}{name}; found {', '.join(groups)}")
        if len({str(_params(entry).get("vertex_location")) for entry in found}) > 1:
            problems.append(f"Gemini model {name} must run in one location under both of its names")
    return problems


def gemini_credentials(environ: Mapping[str, str]) -> tuple[dict | None, list[str]]:
    """The service-account key in GOOGLE_CREDENTIALS_JSON, or None when Gemini is off.

    Empty, `unset`, and `{}` (the default) mean off. Anything else must be a
    complete service-account key; a partial one is a problem, not a silent off.
    """
    text = (environ.get(GEMINI_CREDENTIALS) or "").strip()
    if not text or text == "unset":
        return None, []
    try:
        key = json.loads(text)
    except json.JSONDecodeError:
        return None, [f"{GEMINI_CREDENTIALS} is not valid JSON"]
    if key == {}:
        return None, []
    if not isinstance(key, dict):
        return None, [f"{GEMINI_CREDENTIALS} must be a service-account key (a JSON object)"]
    missing = [name for name in SERVICE_ACCOUNT_FIELDS if not isinstance(key.get(name), str) or not key[name]]
    if missing:
        return None, [f"{GEMINI_CREDENTIALS} is missing {', '.join(missing)}; paste the whole service-account key"]
    return key, []


def apply_gemini(doc: Mapping[str, object], environ: Mapping[str, str]) -> tuple[dict, list[str]]:
    """Serve Gemini only with a service-account key; return what was done and any problems.

    Without a key the Gemini entry is removed, so the proxy never advertises a
    group it cannot call. With one, the project comes from the key and the
    location from VERTEXAI_LOCATION, which must be an EU location.
    """
    entries = [entry for entry in _entries(doc) if _is_gemini(entry)]
    if not entries:
        return {"enabled": False, "reason": "not in the catalog"}, []
    key, problems = gemini_credentials(environ)
    if problems:
        return {"enabled": False, "reason": "invalid credentials"}, problems
    if key is None:
        doc["model_list"][:] = [entry for entry in doc["model_list"] if not (isinstance(entry, dict) and _is_gemini(entry))]  # type: ignore[index]
        return {"enabled": False, "reason": f"{GEMINI_CREDENTIALS} is empty"}, []
    location = (environ.get(GEMINI_LOCATION) or "").strip() or DEFAULT_GEMINI_LOCATION
    if not VERTEX_LOCATION.fullmatch(location):
        return {"enabled": False, "reason": "invalid location"}, [
            f"{GEMINI_LOCATION} must be an EU Vertex AI location such as {DEFAULT_GEMINI_LOCATION}, or global, got {location!r}"
        ]
    for entry in entries:
        _params(entry)["vertex_project"] = key["project_id"]
        # A pinned model keeps the location the catalog gives it.
        _params(entry).setdefault("vertex_location", location)
    locations = sorted({str(_params(entry)["vertex_location"]) for entry in entries})
    return {"enabled": True, "project": key["project_id"], "location": location, "region": region_of(location), "locations": locations}, []


def region_of(location_or_model: str) -> str:
    """`eu` or `global`, from a Vertex AI location or a Bedrock ID; an in-Region model is `eu`."""
    return "global" if location_or_model == "global" or location_or_model.startswith("global.") else "eu"


def bedrock_prefix(bedrock_id: str) -> str | None:
    """The row of BEDROCK_PREFIXES a Bedrock ID falls under, if any."""
    return next((prefix for prefix in BEDROCK_PREFIXES if bedrock_id.startswith(prefix)), None)


def _is_open(entry: Mapping[str, object]) -> bool:
    """An open entry: a group named bedrock/..., or a wildcard model in any group."""
    return str(entry.get("model_name") or "").startswith(OPEN_PREFIX) or "*" in str(_params(entry).get("model") or "")


def _open_problems(entry: Mapping[str, object]) -> list[str]:
    params, info = _params(entry), _info(entry)
    group, model, family = str(entry.get("model_name") or ""), str(params.get("model") or ""), info.get("catalog_family")
    where = f"{group}: {model}"
    problems = []
    bedrock_id = group.removeprefix(OPEN_PREFIX)
    if not group.startswith(OPEN_PREFIX) or model != CONVERSE_PREFIX + bedrock_id:
        problems.append(
            f"{where}: an entry without a tier and prices must be group {OPEN_PREFIX}<Bedrock ID> on model {CONVERSE_PREFIX}<the same ID>"
        )
    elif "*" in bedrock_id:
        if BEDROCK_WILDCARDS.get(group, (None, None))[1] != family or family is None:
            allowed = ", ".join(f"{name} ({wildcard_family})" for name, (_, wildcard_family) in BEDROCK_WILDCARDS.items())
            problems.append(f"{where}: a wildcard entry must be one of {allowed}")
    else:
        prefix = bedrock_prefix(bedrock_id) if BEDROCK_ID.fullmatch(bedrock_id) else None
        if prefix is None:
            problems.append(
                f"{where}: {bedrock_id} is not a Bedrock model the gateway may call; "
                f"the allowed ID prefixes are {', '.join(BEDROCK_PREFIXES)}"
            )
        elif BEDROCK_PREFIXES[prefix] != family:
            problems.append(f"{where}: model_info.catalog_family must be {BEDROCK_PREFIXES[prefix]}")
    if params.get("aws_region_name") != REGION_REFERENCE:
        problems.append(f"{where}: aws_region_name must be {REGION_REFERENCE}")
    catalog_id = info.get("catalog_id")
    if not isinstance(catalog_id, str) or not re.fullmatch(r"[a-z][a-z0-9-]*", catalog_id):
        problems.append(f"{where}: model_info.catalog_id must be a lowercase name such as claude-any")
    if "catalog_tier" in info:
        problems.append(f"{where}: a {OPEN_PREFIX}* entry has no catalog_tier and joins no tier group")
    for name in (*PRICES, *CREDENTIAL_PARAMS):
        if name in params:
            problems.append(f"{where}: litellm_params.{name} must not be set on a {OPEN_PREFIX}* entry")
    return problems


def _is_positive(value: object) -> bool:
    """A positive, finite number (a price, a limit); YAML's .inf and .nan are numbers too."""
    return not isinstance(value, bool) and isinstance(value, (int, float)) and math.isfinite(value) and value > 0


def _is_embedding(entry: Mapping[str, object]) -> bool:
    return _info(entry).get("catalog_family") == EMBEDDING_FAMILY


def _embedding_problems(entry: Mapping[str, object]) -> list[str]:
    """An embedding entry: one of EMBEDDING_MODELS, called by ID, unpriced, never in a tier or a fallback."""
    params, info = _params(entry), _info(entry)
    group, model = str(entry.get("model_name")), str(params.get("model"))
    where = f"{group}: {model}"
    problems = []
    bedrock_id = group[len(OPEN_PREFIX):]
    if not group.startswith(OPEN_PREFIX) or model != OPEN_PREFIX + bedrock_id or bedrock_id not in EMBEDDING_MODELS:
        problems.append(
            f"{where}: an embedding entry must be group {OPEN_PREFIX}<ID> on model {OPEN_PREFIX}<the same ID>, "
            f"for one of {', '.join(EMBEDDING_MODELS)}"
        )
    if info.get("mode") != EMBEDDING_MODE:
        problems.append(f"{where}: model_info.mode must be {EMBEDDING_MODE}")
    if params.get("aws_region_name") != REGION_REFERENCE:
        problems.append(f"{where}: aws_region_name must be {REGION_REFERENCE}")
    catalog_id = info.get("catalog_id")
    if not isinstance(catalog_id, str) or not re.fullmatch(r"[a-z][a-z0-9-]*", catalog_id):
        problems.append(f"{where}: model_info.catalog_id must be a lowercase name such as titan-embed")
    if "catalog_tier" in info:
        problems.append(f"{where}: an embedding entry has no catalog_tier and joins no tier group")
    if any(price in params for price in PRICES):
        problems.append(f"{where}: an embedding entry must not set prices")
    for name in CREDENTIAL_PARAMS:
        if name in params:
            problems.append(f"{where}: litellm_params.{name} must not be set")
    return problems


def _is_ocr(entry: Mapping[str, object]) -> bool:
    return _info(entry).get("catalog_family") == OCR_FAMILY


def _ocr_problems(entry: Mapping[str, object]) -> list[str]:
    params, info = _params(entry), _info(entry)
    where = f"{entry.get('model_name')}: {params.get('model')}"
    problems = []
    if entry.get("model_name") != OCR_GROUP or info.get("catalog_id") != OCR_GROUP:
        problems.append(f"{where}: the OCR entry must be group {OCR_GROUP} with model_info.catalog_id {OCR_GROUP}")
    if params.get("model") not in OCR_MODELS:
        problems.append(f"{where}: the OCR model must be one of {', '.join(OCR_MODELS)} (Vertex AI only)")
    if params.get("vertex_credentials") != GEMINI_CREDENTIALS_REFERENCE:
        problems.append(f"{where}: vertex_credentials must be {GEMINI_CREDENTIALS_REFERENCE}")
    for name in ("api_key", "api_base", "vertex_project", "vertex_location"):
        if name in params:
            problems.append(f"{where}: litellm_params.{name} must not be set; the container fills in project and location")
    if info.get("mode") != "ocr":
        problems.append(f"{where}: model_info.mode must be ocr")
    for holder, values in (("litellm_params", params), ("model_info", info)):
        price = values.get(OCR_PRICE)
        if not _is_positive(price):
            problems.append(f"{where}: {holder}.{OCR_PRICE} must be a positive USD price per page")
    if params.get(OCR_PRICE) != info.get(OCR_PRICE):
        problems.append(f"{where}: {OCR_PRICE} must be the same in litellm_params and model_info")
    timeout = params.get("timeout")
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not 1 <= timeout <= MAX_REQUEST_TIMEOUT_SECONDS:
        problems.append(f"{where}: litellm_params.timeout must be between 1 and {MAX_REQUEST_TIMEOUT_SECONDS} seconds")
    return problems


def apply_ocr(doc: Mapping[str, object], environ: Mapping[str, str]) -> tuple[dict, list[str]]:
    """Serve OCR when OCR_ENABLED is true (the default) and a service-account key is set.

    Otherwise the entry is removed, and `ocr.guard` answers on /v1/ocr: 404 when
    OCR is switched off, 503 when no key is stored. The project comes from the
    key and the location from OCR_VERTEX_LOCATION.
    """
    entries = [entry for entry in _entries(doc) if _is_ocr(entry)]
    if not entries:
        return {"enabled": False, "reason": "not in the catalog"}, []

    def drop(reason: str) -> tuple[dict, list[str]]:
        doc["model_list"][:] = [entry for entry in doc["model_list"] if not (isinstance(entry, dict) and _is_ocr(entry))]  # type: ignore[index]
        return {"enabled": False, "reason": reason}, []

    flag = (environ.get(OCR_ENABLED) or "").strip().lower() or "true"
    if flag not in ("true", "false"):
        return {"enabled": False, "reason": "invalid flag"}, [f"{OCR_ENABLED} must be true or false, got {flag!r}"]
    if flag == "false":
        return drop(f"{OCR_ENABLED} is false")
    key, problems = gemini_credentials(environ)
    if problems:
        return {"enabled": False, "reason": "invalid credentials"}, problems
    if key is None:
        return drop(f"{GEMINI_CREDENTIALS} is empty")
    location = (environ.get(OCR_LOCATION) or "").strip() or DEFAULT_OCR_LOCATION
    if not VERTEX_LOCATION.fullmatch(location):
        return {"enabled": False, "reason": "invalid location"}, [
            f"{OCR_LOCATION} must be an EU Vertex AI location such as {DEFAULT_OCR_LOCATION}, or global, got {location!r}"
        ]
    for entry in entries:
        _params(entry)["vertex_project"] = key["project_id"]
        _params(entry)["vertex_location"] = location
    return {
        "enabled": True,
        "model": str(_params(entries[0]).get("model")),
        "project": key["project_id"],
        "location": location,
        "region": region_of(location),
    }, []


def _group_names(doc: Mapping[str, object]) -> list[str]:
    return [str(entry.get("model_name")) for entry in _entries(doc)]


def validate(doc: Mapping[str, object]) -> list[str]:
    """Return every problem in a resolved catalog; an empty list means it is valid."""
    problems: list[str] = []
    entries = _entries(doc)
    if not entries:
        return ["model_list is empty"]
    if len(entries) != len(doc["model_list"]):  # type: ignore[arg-type]
        problems.append("Each model_list entry must be a mapping with model_name and litellm_params")

    seen: dict[str, tuple] = {}
    opened: dict[str, str] = {}
    groups: dict[str, list[str]] = {}
    problems.extend(_gemini_pair_problems(entries))
    for entry in entries:
        group = str(entry.get("model_name") or "")
        params, info = _params(entry), _info(entry)
        model = str(params.get("model") or "")
        catalog_id = info.get("catalog_id")
        where = f"{group or '<unnamed>'}: {model or '<no model>'}"
        if not group:
            problems.append(f"{where}: model_name is required")
        groups.setdefault(group, []).append(str(catalog_id))
        if params.get(CLIENT_SIDE_AUTH_PARAMS) is not None:
            problems.append(
                f"Model {model} must not set litellm_params.{CLIENT_SIDE_AUTH_PARAMS}; it lets a request body override credentials"
            )
        if _is_gemini(entry):
            problems.extend(_gemini_problems(entry))
            continue
        if _is_ocr(entry):
            problems.extend(_ocr_problems(entry))
            continue
        if _is_embedding(entry):
            problems.extend(_embedding_problems(entry))
            continue
        if _is_open(entry):
            problems.extend(_open_problems(entry))
            if isinstance(catalog_id, str) and opened.setdefault(catalog_id, model) != model:
                problems.append(f"{where}: catalog_id {catalog_id} already names {opened[catalog_id]}")
            continue

        bedrock_id = model.removeprefix(CONVERSE_PREFIX)
        if not model.startswith(CONVERSE_PREFIX) or not BEDROCK_ID.fullmatch(bedrock_id):
            problems.append(f"{where}: model must be {CONVERSE_PREFIX}<inference profile ID>")
        family = info.get("catalog_family")
        prefix = bedrock_prefix(bedrock_id)
        if family not in BEDROCK_FAMILIES:
            problems.append(f"{where}: model_info.catalog_family must be one of {', '.join(BEDROCK_FAMILIES)}")
        elif prefix is None or BEDROCK_PREFIXES[prefix] != family:
            allowed = " or ".join(name for name, value in BEDROCK_PREFIXES.items() if value == family)
            problems.append(
                f"{where}: a {family} model must have an ID that starts with {allowed}: an EU inference profile "
                "or an in-Region model, and a global profile only when the model has no EU profile"
            )
        if info.get("catalog_tier") not in TIERS:
            problems.append(f"{where}: model_info.catalog_tier must be one of {', '.join(TIERS)}")
        if not isinstance(catalog_id, str) or not re.fullmatch(r"[a-z][a-z0-9-]*", catalog_id):
            problems.append(f"{where}: model_info.catalog_id must be a lowercase name such as claude-sonnet")
        if params.get("aws_region_name") != REGION_REFERENCE:
            problems.append(f"{where}: aws_region_name must be {REGION_REFERENCE}")
        prices = tuple(params.get(name) for name in PRICES)
        for name, price in zip(PRICES, prices, strict=True):
            if not _is_positive(price):
                problems.append(f"{where}: litellm_params.{name} must be a positive USD price per token")
        problems.extend(f"{where}: litellm_params.{name} must not be set" for name in CREDENTIAL_PARAMS if name in params)
        if isinstance(catalog_id, str):
            signature = (model, prices, family, info.get("catalog_tier"))
            if seen.setdefault(catalog_id, signature) != signature:
                problems.append(f"{where}: catalog entry {catalog_id} differs from its other deployments")

    for catalog_id in opened:
        if catalog_id in seen:
            problems.append(
                f"catalog_id {catalog_id} names both a priced entry and a {OPEN_PREFIX}* entry; give the {OPEN_PREFIX}* entry its own"
            )
    # EU first: a global profile is refused while the catalog holds the model's EU profile.
    ids = dict.fromkeys(
        str(_params(entry).get("model")).removeprefix(CONVERSE_PREFIX)
        for entry in entries
        if not _is_gemini(entry) and not _is_ocr(entry) and str(_params(entry).get("model")).startswith(CONVERSE_PREFIX)
    )
    for bedrock_id in ids:
        if bedrock_id.startswith(GLOBAL) and "eu." + bedrock_id.removeprefix(GLOBAL) in ids:
            problems.append(
                f"{bedrock_id}: the catalog also holds eu.{bedrock_id.removeprefix(GLOBAL)}; use the EU profile and remove the global one"
            )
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


# Optional lists with the rules of router_settings.fallbacks: the prompt is too
# long for the model, or the provider refused the content.
OPTIONAL_FALLBACK_LISTS = ("context_window_fallbacks", "content_policy_fallbacks")


def _fallback_list_problems(name: str, fallbacks: object, groups: Mapping[str, list[str]]) -> tuple[list[str], set[str]]:
    """Problems of one fallback list, and the groups it gives a fallback."""
    problems: list[str] = []
    covered: set[str] = set()
    if not isinstance(fallbacks, list):
        return [f"router_settings.{name} must be a list of `group: [groups]` mappings"], covered
    for item in fallbacks:
        if not isinstance(item, dict) or len(item) != 1:
            problems.append(f"Each router_settings.{name} entry must be one `group: [groups]` mapping")
            continue
        ((source, targets),) = item.items()
        if str(source) in covered:
            problems.append(f"router_settings.{name} lists {source} twice")
        covered.add(str(source))
        for group in (source, *(targets if isinstance(targets, list) else [])):
            if isinstance(group, str) and (group == OCR_GROUP or is_gemini_group(group) or group.startswith(OPEN_PREFIX)):
                problems.append(f"Group {group} must not take part in a fallback: it never answers for, or hands over to, another group")
        if source not in groups:
            problems.append(f"Fallback source {source} is not a model group")
        if not isinstance(targets, list) or not targets:
            problems.append(f"Fallback for {source} must list at least one group")
            continue
        for target in targets:
            if not isinstance(target, str) or target not in groups:
                problems.append(f"Fallback target {target} (for {source}) is not a model group")
            if target == source:
                problems.append(f"Group {source} cannot fall back to itself")
    return problems, covered


def _fallback_problems(doc: Mapping[str, object], groups: Mapping[str, list[str]]) -> list[str]:
    problems: list[str] = []
    router_settings = doc.get("router_settings")
    router_settings = router_settings if isinstance(router_settings, dict) else {}
    fallbacks = router_settings.get("fallbacks")
    if not isinstance(fallbacks, list):
        return ["router_settings.fallbacks must list a fallback for each tier group"]
    if router_settings.get("default_fallbacks"):
        problems.append("router_settings.default_fallbacks must not be set: it would send OCR and Gemini requests to other groups")
    found, covered = _fallback_list_problems("fallbacks", fallbacks, groups)
    problems.extend(found)
    for required in (*TIERS, ROUTED_GROUP):
        if required in groups and required not in covered:
            problems.append(f"Group {required} has no fallback in router_settings.fallbacks")
    for name in OPTIONAL_FALLBACK_LISTS:
        if router_settings.get(name) is not None:
            problems.extend(_fallback_list_problems(name, router_settings[name], groups)[0])
    return problems


# The numeric limits every new virtual key gets, and may not pass.
KEY_LIMITS = ("max_budget", "rpm_limit", "tpm_limit", "max_parallel_requests")
DURATION = re.compile(r"[1-9]\d*(s|m|h|d|mo)")


def _key_limit_problems(litellm: Mapping[str, object], general: Mapping[str, object]) -> list[str]:
    """No virtual key is unlimited: the same rules as validateKeyLimits in lib/routing-config.ts."""
    problems: list[str] = []
    names = ("default_key_generate_params", "upperbound_key_generate_params")
    for name in names:
        value = litellm.get(name)
        if not isinstance(value, dict):
            problems.append(f"litellm_settings.{name} must set {', '.join(KEY_LIMITS)}, and budget_duration")
            continue
        for key in KEY_LIMITS:
            if not _is_positive(value.get(key)):
                problems.append(f"litellm_settings.{name}.{key} must be a number above 0")
        duration = value.get("budget_duration")
        if not isinstance(duration, str) or not DURATION.fullmatch(duration):
            problems.append(f"litellm_settings.{name}.budget_duration must be a duration such as 30d")
    defaults, upper = (litellm.get(name) for name in names)
    if isinstance(defaults, dict) and isinstance(upper, dict):
        for key in KEY_LIMITS:
            low, high = defaults.get(key), upper.get(key)
            if isinstance(low, (int, float)) and isinstance(high, (int, float)) and _is_positive(low) and _is_positive(high) and low > high:
                problems.append(f"litellm_settings.default_key_generate_params.{key} must not be above the upper bound")
    parallel = general.get("global_max_parallel_requests")
    if not _is_positive(parallel) or not isinstance(parallel, int):
        problems.append("general_settings.global_max_parallel_requests must be a whole number above 0")
    return problems


def settings_problems(doc: Mapping[str, object]) -> list[str]:
    """Problems in the gateway settings of the catalog file, as written (before `apply_login_policy`).

    The same rules as validateSettings in lib/routing-config.ts: authentication
    stays on, prompts and responses stay out of logs and the database, and
    requests stay bounded. Compose mounts the file without a synth, so the
    container checks it too.
    """

    def section(name: str) -> dict:
        value = doc.get(name)
        return value if isinstance(value, dict) else {}

    router, litellm, general = section("router_settings"), section("litellm_settings"), section("general_settings")
    problems: list[str] = []
    if general.get("master_key") != MASTER_KEY_REFERENCE:
        problems.append(f"general_settings.master_key must be {MASTER_KEY_REFERENCE}")
    for name, settings in (("general_settings", general), ("litellm_settings", litellm)):
        if settings.get(CLIENT_SIDE_CREDENTIALS, False) is not False:
            problems.append(f"{name}.{CLIENT_SIDE_CREDENTIALS} must be absent or false; it turns off LiteLLM's request-body guard")
    if litellm.get("drop_params") is not True:
        problems.append("drop_params must be true")
    if router.get("plugins") != [PLUGIN]:
        problems.append(f"router_settings.plugins must be exactly [{PLUGIN}]")
    callbacks = litellm.get("callbacks")
    callbacks = callbacks if isinstance(callbacks, list) else []
    for required in (PLUGIN, METRICS_CALLBACK):
        if required not in callbacks:
            problems.append(f"litellm_settings.callbacks must register {required}")
    if UPSTREAM_PLUGIN in callbacks:
        problems.append(f"litellm_settings.callbacks must not register {UPSTREAM_PLUGIN}; the gateway wrapper replaces it")
    if litellm.get("json_logs") is not True:
        problems.append("litellm_settings.json_logs must be true")
    if litellm.get("turn_off_message_logging") is not True:
        problems.append("litellm_settings.turn_off_message_logging must be true; prompts and responses stay out of logs")
    if general.get("store_prompts_in_spend_logs") is True:
        problems.append("general_settings.store_prompts_in_spend_logs must not be true")
    if general.get("disable_env_credential_login") is not True:
        problems.append(
            "general_settings.disable_env_credential_login must be true; admins sign in through SSO "
            "(the container turns it off when no SSO client is configured)"
        )
    if general.get("store_model_in_db") is True:
        problems.append("general_settings.store_model_in_db must not be true; models come from the catalog only")
    problems.extend(_key_limit_problems(litellm, general))
    timeout = litellm.get("request_timeout")
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not 0 < timeout <= MAX_REQUEST_TIMEOUT_SECONDS:
        problems.append(f"litellm_settings.request_timeout must be between 1 and {MAX_REQUEST_TIMEOUT_SECONDS} seconds")
    return problems


def _litellm_problems(doc: Mapping[str, object]) -> list[str]:
    """Problems LiteLLM itself would have with a deployment.

    The proxy drops a deployment whose model_info fails its own schema and keeps
    starting, so every request to that group then fails with "no healthy
    deployments". Check here, where a failure stops the container.
    """
    if importlib.util.find_spec("litellm") is None:
        # The host-side tests, which load this module without LiteLLM.
        return []
    try:
        from litellm.types.router import ModelInfo
    except ImportError as error:
        # In the image: a LiteLLM upgrade moved the type, and the check must not be skipped silently.
        return [f"LiteLLM's ModelInfo type could not be imported, so model_info was not checked: {error}"]
    problems = []
    for entry in _entries(doc):
        try:
            ModelInfo(**_info(entry))
        except Exception as error:  # noqa: BLE001 - pydantic.ValidationError, reported in full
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
            "region": region_of(str(_params(entry).get("vertex_location") or str(_params(entry).get("model")).rsplit("/", 1)[-1])),
        }
    return {
        "event": "catalog_validated",
        "groups": sorted(set(_group_names(doc))),
        "catalog": catalog,
        "overrides": dict(applied),
    }


def _sibling(module: str):
    """A module of this package, whether this file runs as a script (start.sh) or as part of the package."""
    try:
        return importlib.import_module(f".{module}", __package__) if __package__ else _load_sibling(module)
    except ImportError:
        return _load_sibling(module)


def _load_sibling(module: str):
    name = f"switchyard_gateway_{module}"
    if name not in sys.modules:
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), f"{module}.py")
        spec = importlib.util.spec_from_file_location(name, path)
        loaded = importlib.util.module_from_spec(spec)  # type: ignore[arg-type]
        sys.modules[name] = loaded
        spec.loader.exec_module(loaded)  # type: ignore[union-attr]
    return sys.modules[name]


def _ocr_guard():
    return _sibling("ocr_guard")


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
    # The settings are checked as written; the login policy then adjusts one of them.
    setting_problems = settings_problems(doc)
    env_login_disabled = apply_login_policy(doc, os.environ)
    problems = validate(doc) + setting_problems
    region = os.environ.get("AWS_REGION", "")
    if not EU_REGION.fullmatch(region):
        problems.append(f"AWS_REGION must be an EU Region such as eu-west-1, got {region!r}")
    problems.extend(_litellm_problems(doc))
    # After validation: the entry is checked as written, then resolved or dropped.
    gemini, gemini_problems = apply_gemini(doc, os.environ)
    problems.extend(gemini_problems)
    ocr, ocr_problems = apply_ocr(doc, os.environ)
    _, proxy_problems = apply_trusted_proxies(doc, os.environ)
    problems.extend(proxy_problems)
    # Gemini and OCR read the same key: report a bad one once.
    problems.extend(problem for problem in ocr_problems if problem not in problems)
    # Optional features of this environment: response cache, guardrail, health checks, request log.
    features, feature_problems = _sibling("features").apply(doc, os.environ)
    problems.extend(feature_problems)
    try:
        limits = _ocr_guard().settings(os.environ)
        ocr = {**ocr, "max_file_mb": limits.max_bytes // (1024 * 1024), "max_pages": limits.max_pages}
    except ValueError as error:
        problems.append(str(error))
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
    print(json.dumps({**summary(doc, applied), "env_credential_login": "off" if env_login_disabled else "on", "gemini": gemini, "ocr": ocr, "features": features}))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

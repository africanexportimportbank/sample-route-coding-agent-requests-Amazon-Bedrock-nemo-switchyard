"""Optional LiteLLM features, switched on by the environment when the container starts.

The catalog file holds what every deployment has. Four features depend on the
environment the task runs in, are off by default, and are added to the resolved
configuration here, after the catalog was validated as written:

- RESPONSE_CACHE_TTL_SECONDS: cache chat answers in the Valkey of REDIS_HOST.
- GUARDRAIL_ID and GUARDRAIL_VERSION: apply an Amazon Bedrock guardrail to every
  prompt and every answer.
- HEALTH_CHECK_INTERVAL_SECONDS: probe the priced models in the background.
- REQUEST_LOG_BUCKET: write one metadata record per request to Amazon S3.

Unset, empty, `unset`, and (for the two numbers) 0 all mean off. A value that
is set and wrong is a problem, which stops the container. This module has no
third-party imports, so the host-side tests load it on its own.
"""

from __future__ import annotations

from collections.abc import Mapping
import re

RESPONSE_CACHE_TTL = "RESPONSE_CACHE_TTL_SECONDS"
MAX_RESPONSE_CACHE_TTL_SECONDS = 3600
# Chat only: an OCR, embedding, or other call type is never cached.
CACHED_CALL_TYPES = ("acompletion", "completion")
CACHE_NAMESPACE = "afxm.response"

GUARDRAIL_ID = "GUARDRAIL_ID"
GUARDRAIL_VERSION = "GUARDRAIL_VERSION"
GUARDRAIL_NAME = "afxm-bedrock"
_GUARDRAIL_ID = re.compile(r"[a-z0-9]{4,64}")
_GUARDRAIL_VERSION = re.compile(r"DRAFT|[1-9][0-9]{0,7}")

HEALTH_CHECK_INTERVAL = "HEALTH_CHECK_INTERVAL_SECONDS"
MIN_HEALTH_CHECK_INTERVAL_SECONDS = 300
MAX_HEALTH_CHECK_INTERVAL_SECONDS = 86400

REQUEST_LOG_BUCKET = "REQUEST_LOG_BUCKET"
REQUEST_LOG_PREFIX = "requests"
REQUEST_LOG_CALLBACK = "s3_v2"
_BUCKET = re.compile(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]")

REGION_REFERENCE = "os.environ/AWS_REGION"


def _value(environ: Mapping[str, str], name: str) -> str:
    text = (environ.get(name) or "").strip()
    return "" if text == "unset" else text


def _seconds(environ: Mapping[str, str], name: str, low: int, high: int) -> tuple[int, list[str]]:
    """A whole number of seconds between low and high; 0 when the variable is off."""
    text = _value(environ, name)
    if not text or text == "0":
        return 0, []
    if not text.isascii() or not text.isdigit() or not low <= int(text) <= high:
        return 0, [f"{name} must be a whole number of seconds between {low} and {high}, or 0 for off; got {text!r}"]
    return int(text), []


def _section(doc: Mapping[str, object], name: str) -> dict:
    value = doc.get(name)
    return value if isinstance(value, dict) else {}


def apply_response_cache(doc: Mapping[str, object], environ: Mapping[str, str]) -> tuple[dict, list[str]]:
    """Cache chat answers in Valkey for RESPONSE_CACHE_TTL_SECONDS.

    An identical request (same model group, messages, and parameters) within
    the time to live gets the stored answer, whoever sends it: the cache is
    shared by all keys, so it is off unless the deployment asks for it. A
    request skips it with `"cache": {"no-cache": true}` and keeps its answer
    out of it with `"cache": {"no-store": true}`. The connection comes from
    the REDIS_* variables the stack already sets for LiteLLM's counters.
    """
    ttl, problems = _seconds(environ, RESPONSE_CACHE_TTL, 1, MAX_RESPONSE_CACHE_TTL_SECONDS)
    if problems or not ttl:
        return {"enabled": False}, problems
    if not _value(environ, "REDIS_HOST"):
        return {"enabled": False}, [f"{RESPONSE_CACHE_TTL} needs the Valkey cache (REDIS_HOST is not set)"]
    settings = _section(doc, "litellm_settings")
    settings["cache"] = True
    settings["cache_params"] = {
        "type": "redis",
        "host": "os.environ/REDIS_HOST",
        "port": "os.environ/REDIS_PORT",
        "ttl": ttl,
        "namespace": CACHE_NAMESPACE,
        "supported_call_types": list(CACHED_CALL_TYPES),
    }
    if _value(environ, "REDIS_PASSWORD"):
        settings["cache_params"]["password"] = "os.environ/REDIS_PASSWORD"
    if _value(environ, "REDIS_SSL").lower() == "true":
        settings["cache_params"]["ssl"] = True
    return {"enabled": True, "ttl_seconds": ttl}, []


def apply_guardrail(doc: dict, environ: Mapping[str, str]) -> tuple[dict, list[str]]:
    """Apply one Amazon Bedrock guardrail to every prompt (pre_call) and every answer (post_call).

    Both entries are `default_on`, so no key or request can skip them. The
    guardrail masks what its sensitive-information policy anonymizes and blocks
    the rest; LiteLLM answers a blocked request with HTTP 400. The call is
    `bedrock:ApplyGuardrail` in AWS_REGION and is independent of the model, so
    Gemini requests pass through the same guardrail.
    """
    identifier, version = _value(environ, GUARDRAIL_ID), _value(environ, GUARDRAIL_VERSION)
    if not identifier and not version:
        return {"enabled": False}, []
    problems = []
    if not _GUARDRAIL_ID.fullmatch(identifier):
        problems.append(f"{GUARDRAIL_ID} must be a Bedrock guardrail ID (set together with {GUARDRAIL_VERSION})")
    if not _GUARDRAIL_VERSION.fullmatch(version):
        problems.append(f"{GUARDRAIL_VERSION} must be a guardrail version number or DRAFT (set together with {GUARDRAIL_ID})")
    if doc.get("guardrails"):
        problems.append(f"The catalog must not define guardrails when {GUARDRAIL_ID} is set")
    if problems:
        return {"enabled": False}, problems

    def entry(mode: str, mask: str) -> dict:
        return {
            "guardrail_name": f"{GUARDRAIL_NAME}-{mode.replace('_', '-')}",
            "litellm_params": {
                "guardrail": "bedrock",
                "mode": mode,
                "guardrailIdentifier": identifier,
                "guardrailVersion": version,
                "aws_region_name": REGION_REFERENCE,
                "default_on": True,
                mask: True,
            },
        }

    doc["guardrails"] = [entry("pre_call", "mask_request_content"), entry("post_call", "mask_response_content")]
    return {"enabled": True, "id": identifier, "version": version}, []


def probe_groups(doc: Mapping[str, object]) -> list[str]:
    """The pinned groups of the priced models: the ones a background health check calls."""
    groups: list[str] = []
    entries = doc.get("model_list")
    for entry in entries if isinstance(entries, list) else []:
        info = entry.get("model_info") if isinstance(entry, dict) else None
        if isinstance(info, dict) and info.get("catalog_tier") and entry.get("model_name") == info.get("catalog_id"):
            groups.append(str(entry["model_name"]))
    return list(dict.fromkeys(groups))


def apply_health_checks(doc: Mapping[str, object], environ: Mapping[str, str]) -> tuple[dict, list[str]]:
    """Call each priced model once every HEALTH_CHECK_INTERVAL_SECONDS, in the background.

    LiteLLM sends a one-token request to every deployment of the listed groups
    and serves the result on `GET /health`. Only the pinned groups of the
    priced models are listed: a wildcard, Gemini, or OCR entry is never probed.
    Each probe is a real, billed call, which is why the interval has a floor.
    """
    interval, problems = _seconds(
        environ, HEALTH_CHECK_INTERVAL, MIN_HEALTH_CHECK_INTERVAL_SECONDS, MAX_HEALTH_CHECK_INTERVAL_SECONDS
    )
    if problems or not interval:
        return {"enabled": False}, problems
    groups = probe_groups(doc)
    general = _section(doc, "general_settings")
    general["background_health_checks"] = True
    general["health_check_interval"] = interval
    general["background_health_check_model_groups"] = groups
    return {"enabled": True, "interval_seconds": interval, "groups": groups}, []


def apply_request_log(doc: Mapping[str, object], environ: Mapping[str, str]) -> tuple[dict, list[str]]:
    """Write one record per request to s3://REQUEST_LOG_BUCKET/requests/.

    The record is LiteLLM's standard logging payload. The catalog keeps
    `turn_off_message_logging: true`, so it holds the key, team, model, token
    counts, cost, and timings, and no prompt or answer text.
    """
    bucket = _value(environ, REQUEST_LOG_BUCKET)
    if not bucket:
        return {"enabled": False}, []
    if not _BUCKET.fullmatch(bucket):
        return {"enabled": False}, [f"{REQUEST_LOG_BUCKET} must be an S3 bucket name; got {bucket!r}"]
    settings = _section(doc, "litellm_settings")
    if settings.get("turn_off_message_logging") is not True:
        return {"enabled": False}, [f"{REQUEST_LOG_BUCKET} needs litellm_settings.turn_off_message_logging: true"]
    callbacks = settings.get("callbacks")
    if isinstance(callbacks, list) and REQUEST_LOG_CALLBACK not in callbacks:
        callbacks.append(REQUEST_LOG_CALLBACK)
    settings["s3_callback_params"] = {
        "s3_bucket_name": bucket,
        "s3_region_name": REGION_REFERENCE,
        "s3_path": REQUEST_LOG_PREFIX,
    }
    return {"enabled": True, "bucket": bucket, "prefix": REQUEST_LOG_PREFIX}, []


def apply(doc: dict, environ: Mapping[str, str]) -> tuple[dict, list[str]]:
    """Apply every optional feature; returns what is on, for the start-up log line, and any problem."""
    summary: dict[str, dict] = {}
    problems: list[str] = []
    for name, function in (
        ("response_cache", apply_response_cache),
        ("guardrail", apply_guardrail),
        ("health_checks", apply_health_checks),
        ("request_log", apply_request_log),
    ):
        summary[name], found = function(doc, environ)
        problems.extend(found)
    return summary, problems

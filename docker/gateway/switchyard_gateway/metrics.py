"""One JSON log line per model call, in CloudWatch embedded metric format.

LiteLLM calls this logger after every success, failure, and fallback. Each line
carries the request ID, the model group the caller asked for, the model that
answered, latency, token counts, and cost, and never the prompt or the response.
CloudWatch Logs turns the `_aws` block into metrics in the `AfxmLlmGateway`
namespace; lib/observability.ts builds the dashboard and the alarms from them.

`record` and `fallback_record` take plain mappings and have no third-party
imports, so the host-side unit tests load them without LiteLLM.
"""

from __future__ import annotations

import json
import sys
import time
from collections.abc import Collection, Mapping

NAMESPACE = "AfxmLlmGateway"
UNKNOWN = "unknown"
WILDCARD_GROUP = "wildcard"
# CloudWatch bills per metric and dimension combination. Model and group come
# from the catalog; team and key alias are bounded by what admins create.
DIMENSION_SETS = [["ModelGroup", "Model"], ["Family"], ["Team"], ["KeyAlias"], []]
METRIC_DEFINITIONS = [
    ("Requests", "Count"),
    ("Errors", "Count"),
    ("Throttles", "Count"),
    ("LatencyMs", "Milliseconds"),
    ("InputTokens", "Count"),
    ("OutputTokens", "Count"),
    ("CostUSD", "None"),
]
FALLBACK_DIMENSION_SETS = [["ModelGroup"], []]
# OCR calls get a second line with their own metrics: pages are the unit of cost.
OCR_CALL_TYPES = ("ocr", "aocr")
OCR_DIMENSION_SETS = [["Region"], ["Team"], ["KeyAlias"], []]
OCR_METRIC_DEFINITIONS = [
    ("OcrRequests", "Count"),
    ("OcrErrors", "Count"),
    ("OcrPages", "Count"),
    ("OcrBytes", "Bytes"),
    ("OcrLatencyMs", "Milliseconds"),
    ("OcrCostUSD", "None"),
]
OCR_METADATA_KEY = "afxm_ocr"
THROTTLE_MARKERS = ("throttl", "ratelimit", "rate_limit", "too many requests", "toomanyrequests")


# Bedrock vendor prefix (after any eu. or global.) to the family on the dashboard.
# The names match catalog_family in profiles/litellm.yaml and FAMILY_NAMES in
# lib/observability.ts.
BEDROCK_FAMILIES = (
    ("anthropic.claude-", "claude"),
    ("amazon.nova-", "nova"),
    ("amazon.ergo-", "ergo"),
    ("openai.", "openai"),
    ("meta.", "meta"),
    ("mistral.", "mistral"),
    ("xai.", "xai"),
    ("zai.", "zai"),
    ("moonshotai.", "moonshot"),
    ("qwen.", "qwen"),
    ("nvidia.", "nvidia"),
    ("minimax.", "minimax"),
    ("google.gemma-", "gemma"),
)
FAMILY_NAMES = (*(name for _, name in BEDROCK_FAMILIES), "gemini")


def family(model: str) -> str:
    """Model family for the dashboard: one of FAMILY_NAMES, or other."""
    lowered = model.lower()
    bedrock_id = short_model(lowered)
    for geography in ("eu.", "global."):
        bedrock_id = bedrock_id.removeprefix(geography)
    for prefix, name in BEDROCK_FAMILIES:
        if bedrock_id.startswith(prefix):
            return name
    if "anthropic" in lowered or "claude" in lowered:
        return "claude"
    if "nova" in lowered:
        return "nova"
    if "gemini" in lowered:
        return "gemini"
    return "other"


def region(model: str, api_base: object = None) -> str:
    """Where a call was served: `global` for a global inference profile or Vertex AI location, else `eu`.

    A Bedrock model called by its bare ID runs in the calling Region, which is an EU Region.
    """
    host = str(api_base or "").split("://", 1)[-1].split("/", 1)[0].lower()
    if short_model(model).startswith("global.") or host == "aiplatform.googleapis.com" or "/locations/global/" in str(api_base or ""):
        return "global"
    return "eu"


def short_model(model: str) -> str:
    """`bedrock/converse/eu.amazon.nova-pro-v1:0` -> `eu.amazon.nova-pro-v1:0`."""
    return model.rsplit("/", 1)[-1] if model else UNKNOWN


def is_throttle(payload: Mapping[str, object]) -> bool:
    error = payload.get("error_information")
    error = error if isinstance(error, Mapping) else {}
    if str(error.get("error_code") or "") == "429":
        return True
    text = f"{error.get('error_class') or ''} {payload.get('error_str') or ''}".lower()
    return any(marker in text for marker in THROTTLE_MARKERS)


def _number(value: object) -> float:
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else 0.0


def _emf(dimension_sets: list[list[str]], metrics: list[tuple[str, str]], timestamp_ms: int) -> dict:
    return {
        "Timestamp": timestamp_ms,
        "CloudWatchMetrics": [
            {
                "Namespace": NAMESPACE,
                "Dimensions": dimension_sets,
                "Metrics": [{"Name": name, "Unit": unit} for name, unit in metrics],
            }
        ],
    }


def record(payload: Mapping[str, object], now_ms: int | None = None, groups: Collection[str] | None = None) -> dict:
    """The log line for one finished call, from LiteLLM's standard logging payload.

    `groups` are the router's model group names. With a wildcard group in the
    catalog, LiteLLM hands every model name to the router, so a name that
    matched no deployment still arrives as `model_group`; it is the caller's own
    text, and is reported as `unknown` like any other refused request.
    """
    metadata = payload.get("metadata")
    metadata = metadata if isinstance(metadata, Mapping) else {}
    hidden = payload.get("hidden_params")
    hidden = hidden if isinstance(hidden, Mapping) else {}
    error = payload.get("error_information")
    error = error if isinstance(error, Mapping) else {}

    group = payload.get("model_group")
    if groups is not None and group not in groups and not payload.get("model_id"):
        group = None
    # A request refused before the router picked a group (no key, unknown model,
    # request guard) has no model_group, and its `model` is the caller's own
    # text. That text must not become a metric dimension.
    model = str(hidden.get("litellm_model_name") or (payload.get("model") if group else "") or "")
    failed = payload.get("status") != "success"
    throttled = failed and is_throttle(payload)
    # A failed call through a wildcard group names a model that may not exist:
    # still the caller's text. Only a model that answered becomes a dimension.
    if failed and groups is not None and group is not None and group not in groups:
        group, model, model_family = WILDCARD_GROUP, "", family(model)
    else:
        model_family = family(model)
    line = {
        "_aws": _emf(DIMENSION_SETS, METRIC_DEFINITIONS, now_ms if now_ms is not None else int(time.time() * 1000)),
        "event": "llm_request",
        "request_id": str(payload.get("litellm_call_id") or payload.get("id") or UNKNOWN),
        "trace_id": payload.get("trace_id"),
        "status": "failure" if failed else "success",
        "call_type": payload.get("call_type"),
        "stream": bool(payload.get("stream")),
        "ModelGroup": str(group or UNKNOWN),
        "Model": short_model(model),
        "Family": model_family,
        "Region": region(model, payload.get("api_base")),
        "Team": str(metadata.get("user_api_key_team_alias") or metadata.get("user_api_key_team_id") or "none"),
        "KeyAlias": str(metadata.get("user_api_key_alias") or "none"),
        "Requests": 1,
        "Errors": 1 if failed else 0,
        "Throttles": 1 if throttled else 0,
        "LatencyMs": round(_number(payload.get("response_time")) * 1000, 1),
        "InputTokens": int(_number(payload.get("prompt_tokens"))),
        "OutputTokens": int(_number(payload.get("completion_tokens"))),
        "CostUSD": _number(payload.get("response_cost")),
    }
    if failed:
        line["error_code"] = str(error.get("error_code") or "")
        line["error_class"] = str(error.get("error_class") or "")
    return line


def ocr_record(line: Mapping[str, object], pages: object, document: object, now_ms: int | None = None) -> dict:
    """The OCR line for one finished OCR call, from its `record` line.

    `pages` is the page count the provider billed, and `document` is what
    `ocr.guard` noted about the request: size, type, and pages asked for. No
    part of the document or of the extracted text is in either.
    """
    document = document if isinstance(document, Mapping) else {}
    failed = line.get("status") != "success"
    result = {
        "_aws": _emf(OCR_DIMENSION_SETS, OCR_METRIC_DEFINITIONS, now_ms if now_ms is not None else int(time.time() * 1000)),
        "event": "ocr_request",
        "request_id": line.get("request_id"),
        "status": line.get("status"),
        "ModelGroup": line.get("ModelGroup"),
        "Model": line.get("Model"),
        "Region": line.get("Region"),
        "Team": line.get("Team"),
        "KeyAlias": line.get("KeyAlias"),
        "mime_type": str(document.get("mime_type") or UNKNOWN),
        "pages_requested": int(_number(document.get("pages_requested"))),
        "OcrRequests": 1,
        "OcrErrors": 1 if failed else 0,
        "OcrPages": 0 if failed else int(_number(pages)),
        "OcrBytes": int(_number(document.get("bytes"))),
        "OcrLatencyMs": line.get("LatencyMs"),
        "OcrCostUSD": line.get("CostUSD"),
    }
    for name in ("error_code", "error_class"):
        if name in line:
            result[name] = line[name]
    return result


def ocr_pages(response: object, raw: object = None) -> int:
    """Pages the provider processed, from the OCR response or from the provider's raw answer.

    The catalog sets turn_off_message_logging, so LiteLLM hands the callback a
    redacted response with no usage in it. The count is then read from the raw
    answer (`usage_info.pages_processed`); nothing else of that answer is kept.
    """

    def count(holder: object) -> object:
        usage = holder.get("usage_info") if isinstance(holder, Mapping) else getattr(holder, "usage_info", None)
        return usage.get("pages_processed") if isinstance(usage, Mapping) else getattr(usage, "pages_processed", None)

    pages = count(response)
    if pages is None and isinstance(raw, (str, bytes)):
        try:
            pages = count(json.loads(raw))
        except ValueError:
            pages = None
    return int(_number(pages))


def fallback_record(original_group: str, request_id: str, succeeded: bool, now_ms: int | None = None) -> dict:
    """The log line for a request that left its model group for a fallback."""
    return {
        "_aws": _emf(
            FALLBACK_DIMENSION_SETS,
            [("Fallbacks", "Count"), ("FallbackFailures", "Count")],
            now_ms if now_ms is not None else int(time.time() * 1000),
        ),
        "event": "llm_fallback",
        "request_id": request_id or UNKNOWN,
        "ModelGroup": original_group or UNKNOWN,
        "Fallbacks": 1,
        "FallbackFailures": 0 if succeeded else 1,
    }


def emit(line: Mapping[str, object]) -> None:
    """Write one line to stdout, where the awslogs driver picks it up."""
    sys.stdout.write(json.dumps(line, separators=(",", ":"), default=str) + "\n")
    sys.stdout.flush()


def _request_id(kwargs: Mapping[str, object]) -> str:
    return str(kwargs.get("litellm_call_id") or "")


try:
    from litellm.integrations.custom_logger import CustomLogger
except ImportError:  # The host-side unit tests run without LiteLLM.
    CustomLogger = object  # type: ignore[assignment,misc]


def _router_groups() -> frozenset[str] | None:
    """The proxy router's model group names, or None outside a running proxy."""
    try:
        from litellm.proxy import proxy_server

        names = getattr(proxy_server.llm_router, "model_names", None)
        return frozenset(str(name) for name in names) if names else None
    except Exception:  # noqa: BLE001 - metrics must never fail a request
        return None


class GatewayMetrics(CustomLogger):  # type: ignore[misc,valid-type]
    """LiteLLM callback: emit `record` for each call and `fallback_record` for each fallback."""

    def _log(self, kwargs: Mapping[str, object], response_obj: object = None) -> None:
        payload = kwargs.get("standard_logging_object")
        if not isinstance(payload, Mapping):
            return
        line = record(payload, groups=_router_groups())
        emit(line)
        if payload.get("call_type") in OCR_CALL_TYPES:
            params = kwargs.get("litellm_params")
            metadata = params.get("metadata") if isinstance(params, Mapping) else None
            document = metadata.get(OCR_METADATA_KEY) if isinstance(metadata, Mapping) else None
            emit(ocr_record(line, ocr_pages(response_obj, kwargs.get("original_response")), document))

    async def async_log_success_event(self, kwargs, response_obj, start_time, end_time):
        self._log(kwargs, response_obj)

    async def async_log_failure_event(self, kwargs, response_obj, start_time, end_time):
        self._log(kwargs)

    async def log_success_fallback_event(self, original_model_group, kwargs, original_exception):
        emit(fallback_record(str(original_model_group), _request_id(kwargs), succeeded=True))

    async def log_failure_fallback_event(self, original_model_group, kwargs, original_exception):
        emit(fallback_record(str(original_model_group), _request_id(kwargs), succeeded=False))


# The object litellm.yaml registers: switchyard_gateway.metrics.METRICS.
METRICS = GatewayMetrics()

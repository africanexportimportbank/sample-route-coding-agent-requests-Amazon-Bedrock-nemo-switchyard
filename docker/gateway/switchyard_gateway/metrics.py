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
from collections.abc import Mapping

NAMESPACE = "AfxmLlmGateway"
UNKNOWN = "unknown"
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
THROTTLE_MARKERS = ("throttl", "ratelimit", "rate_limit", "too many requests", "toomanyrequests")


def family(model: str) -> str:
    """Model family for the dashboard: claude, nova, or other."""
    lowered = model.lower()
    if "anthropic" in lowered or "claude" in lowered:
        return "claude"
    if "nova" in lowered:
        return "nova"
    return "other"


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


def record(payload: Mapping[str, object], now_ms: int | None = None) -> dict:
    """The log line for one finished call, from LiteLLM's standard logging payload."""
    metadata = payload.get("metadata")
    metadata = metadata if isinstance(metadata, Mapping) else {}
    hidden = payload.get("hidden_params")
    hidden = hidden if isinstance(hidden, Mapping) else {}
    error = payload.get("error_information")
    error = error if isinstance(error, Mapping) else {}

    group = payload.get("model_group")
    # A request refused before the router picked a group (no key, unknown model,
    # request guard) has no model_group, and its `model` is the caller's own
    # text. That text must not become a metric dimension.
    model = str(hidden.get("litellm_model_name") or (payload.get("model") if group else "") or "")
    failed = payload.get("status") != "success"
    throttled = failed and is_throttle(payload)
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
        "Family": family(model),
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


class GatewayMetrics(CustomLogger):  # type: ignore[misc,valid-type]
    """LiteLLM callback: emit `record` for each call and `fallback_record` for each fallback."""

    def _log(self, kwargs: Mapping[str, object]) -> None:
        payload = kwargs.get("standard_logging_object")
        if isinstance(payload, Mapping):
            emit(record(payload))

    async def async_log_success_event(self, kwargs, response_obj, start_time, end_time):
        self._log(kwargs)

    async def async_log_failure_event(self, kwargs, response_obj, start_time, end_time):
        self._log(kwargs)

    async def log_success_fallback_event(self, original_model_group, kwargs, original_exception):
        emit(fallback_record(str(original_model_group), _request_id(kwargs), succeeded=True))

    async def log_failure_fallback_event(self, original_model_group, kwargs, original_exception):
        emit(fallback_record(str(original_model_group), _request_id(kwargs), succeeded=False))


# The object litellm.yaml registers: switchyard_gateway.metrics.METRICS.
METRICS = GatewayMetrics()

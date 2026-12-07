"""Route multi-deployment model groups with Switchyard; pass single-model groups through.

LiteLLM runs routing plugins for every model group. Switchyard's Stage plugin
requires exactly two candidates and fails closed otherwise, so a baseline group
with one deployment (for example `claude-opus-5-5`) would reject every request.
This wrapper leaves groups with a single unique candidate untouched and hands
every other group to the configured Switchyard plugin.

The callback half (`async_pre_call_deployment_hook`, inherited) applies any
request patch Switchyard recorded in the request metadata after LiteLLM selects
the deployment. It reads the patch from metadata, not from instance state, so
it works unchanged for the wrapped plugin's decisions.

The same callback registration gives the proxy's pre-call hook, which runs on
every request before routing. The proxy calls `async_pre_call_hook` only when
the registered object's own class defines it, so it is defined here and not in
a base class. It rejects a request that carries its own credential anywhere in
its body (`api_key`, AWS keys, or an `Authorization` header in `extra_headers`,
`headers` or `provider_specific_header`; see `request_guard`): LiteLLM would
otherwise keep a body `api_key` as an extra deployment of the model group and
reuse it for other callers' requests, merge a fallback target's credentials into
the call, and send a caller's `Authorization` header in place of the task role's
signature.

A request that falls back to another model group runs the plugins again with
the same request metadata. LiteLLM writes the narrowed candidate list to that
metadata only when a plugin narrows, and never removes it, so the list chosen
for the first group would still filter the next one: a fallback from a routed
group to a single-model group (`standard` to `complex`, `switchyard` to
`complex`) then fails with "No deployments left after routing-plugin
filtering". `run` records whether this group was narrowed, and
`async_filter_deployments`, which LiteLLM calls just before it applies the
list, drops a list this group did not produce.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import TYPE_CHECKING

from fastapi import HTTPException
from litellm.types.router import RoutingContext
from switchyard_litellm.configuration.loader import RoutingPlugin
from switchyard_litellm.plugins.lite_llm_request_rewriter import LiteLLMRequestRewriter

from . import ocr
from .ocr_guard import OCR_GROUP
from .request_guard import REJECTION, credential_field

if TYPE_CHECKING:
    from litellm.caching.caching import DualCache
    from litellm.proxy._types import UserAPIKeyAuth
    from litellm.types.utils import CallTypesLiteral


# Where LiteLLM's Router keeps the candidate list its plugins narrowed to.
NARROWED_CANDIDATES = "_routing_plugin_candidate_models"
# This wrapper's entry in metadata["routing_plugin_signals"].
SIGNAL = "switchyard_gateway"


class MultiCandidateRouting(LiteLLMRequestRewriter):
    """Apply a Switchyard routing plugin only where there is a choice to make."""

    def __init__(self, inner: RoutingPlugin) -> None:
        super().__init__()
        self._inner = inner

    async def run(self, context: RoutingContext) -> RoutingContext:
        offered = len(context.candidate_models)
        if len(set(context.candidate_models)) >= 2:
            context = await self._inner.run(context)
        # LiteLLM stores the candidate list under the same condition.
        context.signals[SIGNAL] = {"narrowed": len(context.candidate_models) < offered}
        return context

    async def async_filter_deployments(
        self,
        model: str,
        healthy_deployments: list,
        messages: list | None,
        request_kwargs: dict | None = None,
        parent_otel_span: object | None = None,
    ) -> list:
        """Remove a candidate list that an earlier model group of this request left behind."""
        del model, messages, parent_otel_span
        for key in ("litellm_metadata", "metadata"):
            metadata = (request_kwargs or {}).get(key)
            if not isinstance(metadata, dict):
                continue
            signals = metadata.get("routing_plugin_signals")
            signal = signals.get(SIGNAL) if isinstance(signals, Mapping) else None
            if isinstance(signal, Mapping) and signal.get("narrowed") is False:
                metadata.pop(NARROWED_CANDIDATES, None)
        return healthy_deployments

    async def async_pre_call_hook(
        self,
        user_api_key_dict: UserAPIKeyAuth,
        cache: DualCache,
        data: dict,
        call_type: CallTypesLiteral,
    ) -> dict | None:
        """Reject a request that carries a caller credential; apply the OCR rules to an OCR request."""
        del cache
        field = credential_field(data)
        if field is not None:
            raise HTTPException(status_code=400, detail=REJECTION.format(field=field))
        if ocr.is_ocr_call(call_type):
            return await ocr.guard(user_api_key_dict, data)
        if data.get("model") == OCR_GROUP:
            raise HTTPException(status_code=400, detail=f"The model {OCR_GROUP} answers on /v1/ocr only.")
        return None

"""Apply `ocr_guard` to `POST /v1/ocr` requests inside the proxy.

`plugin.MultiCandidateRouting.async_pre_call_hook` calls `guard` for every OCR
call, before the router picks a deployment. It refuses what `ocr_guard` refuses,
answers 503 when the router has no OCR deployment (no Google key is stored),
and it fetches an https document itself: Mistral OCR on Vertex AI takes only
inline documents, and fetching here puts the size, type and page limits on the
downloaded bytes too. The fetch goes through LiteLLM's `async_safe_get`, which
validates every redirect hop and connects to the address it validated.

The request leaves with the document as a base64 data URI and with
`metadata.afxm_ocr` holding its size, type and page count for `metrics`. The
document itself is never logged.
"""

from __future__ import annotations

import asyncio
import os
import socket

from fastapi import HTTPException
import litellm
from litellm.litellm_core_utils.url_utils import SSRFError, async_safe_get

from . import ocr_guard
from .ocr_guard import Rejected

CALL_TYPES = frozenset({"ocr", "aocr"})
METADATA_KEY = "afxm_ocr"
FETCH_TIMEOUT_SECONDS = 20
# What LiteLLM adds to the request before the hook runs; everything else came from the caller.
PROXY_FIELDS = frozenset({"litellm_call_id", "litellm_logging_obj", "metadata", "proxy_server_request", "secret_fields"})
DISABLED = f"OCR is disabled on this gateway ({ocr_guard.ENABLED}=false)."
# The container drops the OCR deployment while GOOGLE_CREDENTIALS_JSON holds no service-account key.
NOT_CONFIGURED = "OCR is not configured on this gateway: no Google service-account key is stored."
FORBIDDEN = (
    f"This key may not use OCR. An admin has to add the model {ocr_guard.OCR_GROUP} to the key or to its team by name."
)


def router_serves_ocr() -> bool | None:
    """Whether the proxy's router has the OCR group; None outside a running proxy.

    The answer comes from the router and not from the environment: the router
    holds exactly the deployments `catalog.apply_ocr` kept at start.
    """
    try:
        from litellm.proxy import proxy_server

        router = getattr(proxy_server, "llm_router", None)
        if router is None:
            return None
        return ocr_guard.OCR_GROUP in router.get_model_names()
    except Exception:  # noqa: BLE001 - an unreadable router must not refuse a request the router can serve
        return None


async def _resolves_to_public(host: str) -> bool:
    try:
        found = await asyncio.get_running_loop().getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    except OSError:
        return False
    return bool(found) and all(ocr_guard.is_public_address(str(item[4][0])) for item in found)


async def fetch(url: str) -> tuple[bytes, str | None]:
    """Download a document URL that `ocr_guard.check_url` accepted; returns its bytes and stated type."""
    host = ocr_guard.check_url(url)
    if not await _resolves_to_public(host):
        raise Rejected(400, "The document URL host is not allowed.")
    try:
        # The httpx timeout is per connect and per read, so a server that sends a
        # byte now and then would never reach it: the deadline bounds the whole fetch.
        async with asyncio.timeout(FETCH_TIMEOUT_SECONDS):
            response = await async_safe_get(litellm.module_level_aclient, url, timeout=FETCH_TIMEOUT_SECONDS)
    except SSRFError:
        raise Rejected(400, "The document URL host is not allowed.") from None
    except Exception:  # noqa: BLE001 - timeouts, TLS and connection errors: the caller gets one answer for all
        raise Rejected(400, "The document URL could not be fetched.") from None
    if response.status_code != 200:
        raise Rejected(400, f"The document URL answered HTTP {response.status_code}.")
    if str(response.url).split(":", 1)[0] != "https":
        raise Rejected(400, "The document URL redirected away from https.")
    content = response.content
    stated = (response.headers.get("content-type") or "").split(";", 1)[0].strip().lower() or None
    # Servers often send a generic type; the first bytes decide.
    return content, stated if stated in ocr_guard.MIME_TYPES else None


async def guard(user_api_key_dict: object, data: dict) -> dict:
    """Check one OCR request and return it with an inline document; raises HTTPException to refuse it."""
    try:
        limits = ocr_guard.settings(os.environ)
        if not limits.enabled:
            raise Rejected(404, DISABLED)
        if router_serves_ocr() is False:
            raise Rejected(503, NOT_CONFIGURED)
        role = getattr(user_api_key_dict, "user_role", None)
        if not ocr_guard.may_use_ocr(
            getattr(user_api_key_dict, "models", None),
            getattr(user_api_key_dict, "team_models", None),
            getattr(role, "value", role),
        ):
            raise Rejected(403, FORBIDDEN)
        document = ocr_guard.check_request(data, set(data) - PROXY_FIELDS, limits)
        content, mime_type = document.content, document.mime_type
        if document.url is not None:
            content, stated = await fetch(document.url)
            mime_type = ocr_guard.check_content(content, document.mime_type or stated, document.field, limits)
        assert content is not None and mime_type is not None
        pages = ocr_guard.check_pages(content, mime_type, data.get("pages"), limits)
    except Rejected as rejected:
        raise HTTPException(status_code=rejected.status, detail=rejected.message) from None
    data["document"] = {"type": document.field, document.field: ocr_guard.data_uri(content, mime_type)}
    metadata = data.get("metadata")
    if not isinstance(metadata, dict):
        metadata = data["metadata"] = {}
    metadata[METADATA_KEY] = {"bytes": len(content), "mime_type": mime_type, "pages_requested": pages}
    return data


def is_ocr_call(call_type: object) -> bool:
    return str(getattr(call_type, "value", call_type)) in CALL_TYPES

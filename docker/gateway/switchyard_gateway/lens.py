"""Agent traces reach LiteLLM Lens only when `LENS_STORE_CONTENT` is true.

With Lens connected (`LITELLM_LENS_URL`), LiteLLM sends Lens two kinds of data:

- one spend record per model call, without the messages and without the answer
  (LiteLLM's `LensExporter` leaves both fields out);
- whatever an agent posts to `POST /v1/traces` and `POST /v1/logs`: its own
  OpenTelemetry spans and log events, forwarded unchanged. For a coding agent
  these hold prompts, replies, tool arguments and results, and file contents.

The second kind is prompt logging, which this gateway keeps off unless the owner
turns it on. So both routes answer `403` unless `LENS_STORE_CONTENT` is `true`.
Nothing is read from the body and nothing is stored. Lens has no setting that
removes content from spans, so the choice is all or nothing.

`install` runs at proxy start and fails the start when LiteLLM's function is
gone or the setting is not a boolean, so an upgrade cannot open the routes
silently. Revisit it on a LiteLLM upgrade.
"""

from __future__ import annotations

from collections.abc import Mapping
import os

SETTING = "LENS_STORE_CONTENT"
FUNCTION = "_forward_to_lens"
REFUSAL = (
    "This gateway does not accept agent traces: they carry prompts and replies, "
    "and storing them in Lens is turned off (LENS_STORE_CONTENT)."
)
_OFF = frozenset({"", "unset", "false", "0"})
_ON = frozenset({"true", "1"})
_INSTALLED = "_afxm_lens_content"


def store_content(environ: Mapping[str, str]) -> bool:
    """Whether agent traces may be forwarded to Lens. Unset, empty, `unset`, and false mean no."""
    value = environ.get(SETTING, "").strip().lower()
    if value in _ON:
        return True
    if value in _OFF:
        return False
    raise ValueError(f"{SETTING} must be true or false")


def install(environ: Mapping[str, str] = os.environ) -> None:
    """Put the rule in front of LiteLLM's forwarding of agent traces and logs."""
    from litellm.integrations.lens.proxy import tracing_endpoints

    original = getattr(tracing_endpoints, FUNCTION)  # AttributeError stops the proxy: see the module text.
    if getattr(original, _INSTALLED, False):
        return
    allowed = store_content(environ)

    async def forward(path, request, auth, tracing):  # LiteLLM's own signature
        # Lens off: LiteLLM's own answer (501) says so.
        if allowed or tracing is None:
            return await original(path, request, auth, tracing)
        return tracing_endpoints._otlp_error(request.headers.get("content-type"), 403, REFUSAL)

    setattr(forward, _INSTALLED, True)
    setattr(tracing_endpoints, FUNCTION, forward)

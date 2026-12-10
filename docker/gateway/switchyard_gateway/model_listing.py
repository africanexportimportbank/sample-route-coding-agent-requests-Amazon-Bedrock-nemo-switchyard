"""Make `GET /v1/models` list names a caller can use.

LiteLLM expands a wildcard group for the model list from its bundled cost map,
not from the provider. For the catalog that goes wrong in two ways:

- A Bedrock wildcard group (`bedrock/eu.anthropic.claude-*`) lists every model
  of that prefix the map knows, including models with no inference profile in
  the account, and misses models the map does not know. A prefix the map does
  not know at all lists every Bedrock model under that prefix. The catalog
  names each verified model in its own `bedrock/<ID>` group, so the wildcard
  groups list nothing here; they still answer.
- The two Gemini groups (`gemini/gemini-*` and `gemini-*`) each list every
  Gemini model the map knows: each model twice, with embedding, image, and
  realtime models beside the chat models, and with models Google does not
  serve from the configured location (they answer 404). The catalog names each
  verified Gemini model in its own two groups, with the location that serves
  it, so the wildcard groups list nothing here either; they still answer.

`listed` holds the rule and has no third-party imports. `install` replaces
LiteLLM's expansion function with it at proxy start, and fails the start when
that function is gone, so a LiteLLM upgrade cannot change the list silently.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence

BEDROCK_PREFIX = "bedrock/"
GEMINI_GROUPS = ("gemini/gemini-*", "gemini-*")
EXPANSION = "get_known_models_from_wildcard"
_INSTALLED = "_afxm_model_listing"


def listed(group: str, names: Callable[[], Sequence[str]]) -> list[str]:
    """The names to list for one wildcard group; `names` returns LiteLLM's own expansion."""
    if group.startswith(BEDROCK_PREFIX) or group in GEMINI_GROUPS:
        return []
    return list(names())


def install() -> None:
    """Replace LiteLLM's wildcard expansion for the model list with `listed`."""
    from litellm.proxy.auth import model_checks

    original = getattr(model_checks, EXPANSION)  # AttributeError stops the proxy: see the module text.
    if getattr(original, _INSTALLED, False):
        return

    # LiteLLM 1.113 passes more keyword arguments (routes_to_model, rival_patterns); hand them on.
    def expansion(wildcard_model: str, litellm_params: object = None, **options: object) -> list[str]:
        return listed(
            wildcard_model,
            lambda: original(wildcard_model=wildcard_model, litellm_params=litellm_params, **options),
        )

    setattr(expansion, _INSTALLED, True)
    setattr(model_checks, EXPANSION, expansion)

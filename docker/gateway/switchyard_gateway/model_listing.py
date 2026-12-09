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
  Gemini model the map knows, the first with the `gemini/` prefix: each model
  twice, with embedding, image, and realtime models beside the chat models.
  The bare group lists the chat models, once, as `gemini-<model>`; the
  prefixed group lists nothing. Both names still answer.

`listed` holds the rule and has no third-party imports. `install` replaces
LiteLLM's expansion function with it at proxy start, and fails the start when
that function is gone, so a LiteLLM upgrade cannot change the list silently.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence

BEDROCK_PREFIX = "bedrock/"
GEMINI_GROUP = "gemini/gemini-*"
GEMINI_BARE_GROUP = "gemini-*"
GEMINI_PREFIX = "gemini/"
CHAT_MODE = "chat"
EXPANSION = "get_known_models_from_wildcard"
_INSTALLED = "_afxm_model_listing"


def listed(group: str, names: Callable[[], Sequence[str]], mode: Callable[[str], object]) -> list[str]:
    """The names to list for one wildcard group.

    `names` returns LiteLLM's own expansion, and `mode` gives a model name's
    mode in LiteLLM's cost map (`chat`, `embedding`, ...).
    """
    if group.startswith(BEDROCK_PREFIX) or group == GEMINI_GROUP:
        return []
    expanded = list(names())
    if group == GEMINI_BARE_GROUP:
        bare = dict.fromkeys(name.removeprefix(GEMINI_PREFIX) for name in expanded)
        return [name for name in bare if mode(name) == CHAT_MODE]
    return expanded


def install() -> None:
    """Replace LiteLLM's wildcard expansion for the model list with `listed`."""
    import litellm
    from litellm.proxy.auth import model_checks

    original = getattr(model_checks, EXPANSION)  # AttributeError stops the proxy: see the module text.
    if getattr(original, _INSTALLED, False):
        return

    # LiteLLM 1.113 passes more keyword arguments (routes_to_model, rival_patterns); hand them on.
    def expansion(wildcard_model: str, litellm_params: object = None, **options: object) -> list[str]:
        return listed(
            wildcard_model,
            lambda: original(wildcard_model=wildcard_model, litellm_params=litellm_params, **options),
            lambda name: (litellm.model_cost.get(name) or {}).get("mode"),
        )

    setattr(expansion, _INSTALLED, True)
    setattr(model_checks, EXPANSION, expansion)

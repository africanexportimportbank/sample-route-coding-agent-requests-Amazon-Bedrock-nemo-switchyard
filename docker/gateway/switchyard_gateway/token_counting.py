"""Answer `POST /v1/messages/count_tokens` with LiteLLM's local estimate.

From LiteLLM 1.113 the proxy asks Amazon Bedrock's CountTokens API first for a
Bedrock deployment, and for a Claude model the Bedrock Mantle endpoint after
that. Bedrock answers "The provided model doesn't support counting tokens" for
the catalog's models, the task role has neither permission, and LiteLLM returns
the provider's error to the caller. Before 1.113 the same request got the local
tokenizer estimate. Coding agents call this route often, so the gateway keeps
that behaviour: the Bedrock counter reports that it has no counting API, and
LiteLLM falls through to its local estimate without a call to AWS.

`install` runs at proxy start and fails the start when LiteLLM's class or
method is gone, so an upgrade cannot change the behaviour silently.
"""

from __future__ import annotations

METHOD = "should_use_token_counting_api"
_INSTALLED = "_afxm_token_counting"


def no_counting_api(self: object, custom_llm_provider: str | None = None) -> bool:
    """LiteLLM's question "does this provider count tokens?": no, estimate locally."""
    del self, custom_llm_provider
    return False


def install() -> None:
    """Make LiteLLM estimate Bedrock token counts locally."""
    from litellm.llms.bedrock.count_tokens.bedrock_token_counter import BedrockTokenCounter

    original = getattr(BedrockTokenCounter, METHOD)  # AttributeError stops the proxy: see the module text.
    if getattr(original, _INSTALLED, False):
        return
    setattr(no_counting_api, _INSTALLED, True)
    setattr(BedrockTokenCounter, METHOD, no_counting_api)

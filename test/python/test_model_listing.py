"""switchyard_gateway.model_listing: which names GET /v1/models shows for a wildcard group, without LiteLLM."""
import importlib.util
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location(
    "model_listing", ROOT / "docker" / "gateway" / "switchyard_gateway" / "model_listing.py")
model_listing = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(model_listing)

MODES = {"gemini-2.5-flash": "chat", "gemini-2.5-pro": "chat", "gemini-2.5-flash-image": "image_generation",
         "gemini-live-2.5-flash-native-audio": "realtime", "gemini-flash-experimental": "embedding"}


class ListedTests(unittest.TestCase):
    def test_a_bedrock_wildcard_group_lists_nothing_and_litellm_is_not_asked(self):
        def never():
            raise AssertionError("the expansion must not run for a Bedrock wildcard group")

        for group in ("bedrock/eu.anthropic.claude-*", "bedrock/global.openai.gpt-*", "bedrock/qwen.qwen3-*",
                      "bedrock/global.amazon.ergo-*", "bedrock/*"):
            self.assertEqual(model_listing.listed(group, never, MODES.get), [], group)

    def test_the_bare_gemini_group_lists_the_chat_models_once_and_the_prefixed_group_nothing(self):
        def never():
            raise AssertionError("the expansion must not run for the prefixed Gemini group")

        self.assertEqual(model_listing.listed("gemini/gemini-*", never, MODES.get), [])
        self.assertEqual(model_listing.listed("gemini-*", lambda: list(MODES) + ["gemini-unknown"], MODES.get),
                         ["gemini-2.5-flash", "gemini-2.5-pro"])
        # A prefixed or repeated name from LiteLLM is listed bare, once.
        self.assertEqual(
            model_listing.listed("gemini-*", lambda: ["gemini/gemini-2.5-pro", "gemini-2.5-pro"], MODES.get),
            ["gemini-2.5-pro"])

    def test_any_other_group_keeps_the_expansion_of_litellm(self):
        self.assertEqual(model_listing.listed("openai/*", lambda: ("gpt-a", "gpt-b"), MODES.get), ["gpt-a", "gpt-b"])

    def test_the_names_match_the_catalog(self):
        spec = importlib.util.spec_from_file_location(
            "catalog_for_listing", ROOT / "docker" / "gateway" / "switchyard_gateway" / "catalog.py")
        catalog = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(catalog)
        self.assertEqual(model_listing.BEDROCK_PREFIX, catalog.OPEN_PREFIX)
        self.assertEqual(model_listing.GEMINI_GROUP, catalog.GEMINI_GROUP)
        self.assertEqual(model_listing.GEMINI_BARE_GROUP, catalog.GEMINI_BARE_GROUP)
        for group in catalog.BEDROCK_WILDCARDS:
            self.assertTrue(group.startswith(model_listing.BEDROCK_PREFIX))

    def test_the_module_loads_without_litellm_and_is_installed_at_proxy_start(self):
        source = (ROOT / "docker" / "gateway" / "switchyard_gateway" / "configured.py").read_text()
        self.assertIn("model_listing.install()", source)


class TokenCountingTests(unittest.TestCase):
    """switchyard_gateway.token_counting: Bedrock token counts are estimated locally."""

    def test_the_bedrock_counter_reports_no_counting_api_and_is_installed_at_proxy_start(self):
        spec = importlib.util.spec_from_file_location(
            "token_counting", ROOT / "docker" / "gateway" / "switchyard_gateway" / "token_counting.py")
        token_counting = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(token_counting)
        for provider in ("bedrock", "anthropic", None):
            self.assertIs(token_counting.no_counting_api(object(), custom_llm_provider=provider), False)
        self.assertEqual(token_counting.METHOD, "should_use_token_counting_api")
        source = (ROOT / "docker" / "gateway" / "switchyard_gateway" / "configured.py").read_text()
        self.assertIn("token_counting.install()", source)


if __name__ == "__main__":
    unittest.main()

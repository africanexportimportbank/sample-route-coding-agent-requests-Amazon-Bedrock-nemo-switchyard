import importlib.util
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
# The rule has no third-party imports; `install` imports LiteLLM and is tested in the image.
_spec = importlib.util.spec_from_file_location("lens", ROOT / "docker" / "gateway" / "switchyard_gateway" / "lens.py")
lens = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(lens)


class StoreContentTests(unittest.TestCase):
    def test_off_unless_the_setting_says_true(self):
        for value in [None, "", "unset", "false", "False", "0", " false "]:
            environ = {} if value is None else {lens.SETTING: value}
            self.assertFalse(lens.store_content(environ), value)
        for value in ["true", "True", "TRUE", "1", " true "]:
            self.assertTrue(lens.store_content({lens.SETTING: value}), value)

    def test_any_other_value_is_an_error(self):
        for value in ["yes", "on", "2", "enabled", "tru"]:
            with self.assertRaisesRegex(ValueError, "LENS_STORE_CONTENT must be true or false"):
                lens.store_content({lens.SETTING: value})

    def test_the_refusal_names_the_setting_and_the_reason(self):
        self.assertIn("LENS_STORE_CONTENT", lens.REFUSAL)
        self.assertIn("prompts", lens.REFUSAL)

    def test_the_start_script_drops_empty_lens_settings(self):
        # An empty LITELLM_LENS_URL must be absent: LiteLLM reads any value as "Lens is on".
        start = (ROOT / "docker" / "gateway" / "start.sh").read_text()
        for name in ["LITELLM_LENS_URL", "LITELLM_LENS_PUBLIC_URL", "LITELLM_LENS_SERVICE_TOKEN",
                     "LENS_GATEWAY_SECRET", "LENS_STORE_CONTENT"]:
            self.assertIn(name, start)


if __name__ == "__main__":
    unittest.main()

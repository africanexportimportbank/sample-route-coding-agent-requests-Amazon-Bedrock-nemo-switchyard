import importlib.util
from pathlib import Path
import re
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
GATEWAY = ROOT / "docker" / "gateway"
_spec = importlib.util.spec_from_file_location("ui_patch", GATEWAY / "switchyard_gateway" / "ui_patch.py")
ui_patch = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ui_patch)

SCRIPT = GATEWAY / "ui" / "chat-model-logos.js"
PAGE = "<html><head></head><body><div id=root></div><script>1</script></body></html>"


class PatchPageTests(unittest.TestCase):
    def test_the_tag_goes_before_the_end_of_the_body_once(self):
        patched = ui_patch.patch_page(PAGE)
        self.assertTrue(patched.endswith(f"{ui_patch.TAG}</body></html>"))
        self.assertEqual(ui_patch.patch_page(patched), patched)
        self.assertEqual(patched.count("chat-model-logos.js"), 1)

    def test_a_page_without_a_body_end_is_an_error(self):
        with self.assertRaisesRegex(ValueError, "no </body>"):
            ui_patch.patch_page("<html></html>")

    def test_the_tag_loads_the_script_from_the_gateway_itself(self):
        self.assertEqual(ui_patch.TAG, '<script src="/ui/assets/afxm/chat-model-logos.js" defer></script>')


class PatchUiTests(unittest.TestCase):
    def test_every_page_gets_the_tag_and_the_script_is_copied(self):
        with tempfile.TemporaryDirectory() as tmp:
            ui = Path(tmp)
            (ui / "chat").mkdir()
            (ui / "index.html").write_text(PAGE)
            (ui / "chat" / "index.html").write_text(PAGE)
            (ui / "fragment.html").write_text("<p>no body</p>")
            self.assertEqual(ui_patch.patch_ui(SCRIPT, ui), 2)
            self.assertEqual(ui_patch.patch_ui(SCRIPT, ui), 2)
            self.assertEqual((ui / "assets" / "afxm" / "chat-model-logos.js").read_bytes(), SCRIPT.read_bytes())
            self.assertEqual((ui / "chat" / "index.html").read_text().count(ui_patch.TAG), 1)
            self.assertEqual((ui / "fragment.html").read_text(), "<p>no body</p>")

    def test_a_ui_without_the_chat_page_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "index.html").write_text(PAGE)
            with self.assertRaisesRegex(FileNotFoundError, "chat/index.html"):
                ui_patch.patch_ui(SCRIPT, Path(tmp))


class ScriptTests(unittest.TestCase):
    def test_the_script_loads_nothing_from_outside_the_gateway(self):
        text = SCRIPT.read_text()
        self.assertIsNone(re.search(r"https?://", text))
        self.assertIn("/ui/assets/logos/", text)

    def test_the_dockerfile_patches_both_ui_directories(self):
        dockerfile = (GATEWAY / "Dockerfile").read_text()
        self.assertIn("ui_patch.py /app/switchyard-gateway/ui/chat-model-logos.js", dockerfile)
        self.assertIn("litellm/proxy/_experimental/out /var/lib/litellm/ui", dockerfile)


if __name__ == "__main__":
    unittest.main()

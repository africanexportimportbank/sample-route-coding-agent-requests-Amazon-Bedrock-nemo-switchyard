"""switchyard_gateway.ui_settings: GATEWAY_UI_SETTINGS parsing and merging, without LiteLLM."""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
# desired and merge have no third-party imports, so the module loads on the host.
_spec = importlib.util.spec_from_file_location(
    "ui_settings", ROOT / "docker" / "gateway" / "switchyard_gateway" / "ui_settings.py")
ui_settings = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ui_settings)


def desired(text):
    return ui_settings.desired({"GATEWAY_UI_SETTINGS": text})


class DesiredTests(unittest.TestCase):
    def test_the_variable_the_row_and_the_managed_switches(self):
        self.assertEqual(ui_settings.VARIABLE, "GATEWAY_UI_SETTINGS")
        self.assertEqual(ui_settings.ROW_ID, "ui_settings")
        self.assertEqual(ui_settings.MANAGED, frozenset({"enable_chat_ui"}))

    def test_absent_empty_and_unset_ask_for_nothing(self):
        self.assertEqual(ui_settings.desired({}), {})
        self.assertEqual(ui_settings.desired({"OTHER": '{"enable_chat_ui": true}'}), {})
        for text in ("", "   ", "\n", "unset", " unset "):
            self.assertEqual(desired(text), {}, repr(text))

    def test_an_empty_object_asks_for_nothing(self):
        self.assertEqual(desired("{}"), {})

    def test_the_chat_page_switch_is_read_as_a_boolean(self):
        self.assertEqual(desired('{"enable_chat_ui": true}'), {"enable_chat_ui": True})
        self.assertEqual(desired('{"enable_chat_ui": false}'), {"enable_chat_ui": False})
        # What the stack writes (JSON.stringify) and what compose.yaml defaults to.
        self.assertEqual(desired('{"enable_chat_ui":true}'), {"enable_chat_ui": True})
        self.assertEqual(desired(' {"enable_chat_ui": true}\n'), {"enable_chat_ui": True})
        self.assertIs(desired('{"enable_chat_ui": false}')["enable_chat_ui"], False)

    def test_text_that_is_not_json_is_refused(self):
        for text in ("enable_chat_ui=true", "{enable_chat_ui: true}", "{'enable_chat_ui': true}", "{"):
            with self.assertRaisesRegex(ValueError, r"^GATEWAY_UI_SETTINGS must be a JSON object: "):
                desired(text)

    def test_json_that_is_not_an_object_is_refused(self):
        for text in ("true", "1", "null", '"enable_chat_ui"', '["enable_chat_ui"]', "[]"):
            with self.assertRaisesRegex(ValueError, r"^GATEWAY_UI_SETTINGS must be a JSON object$"):
                desired(text)

    def test_only_managed_switches_are_accepted(self):
        for key in ("disable_model_add_for_internal_users", "enable_chat", "ENABLE_CHAT_UI", "store_model_in_db", ""):
            with self.assertRaises(ValueError) as raised:
                desired(json.dumps({key: True}))
            self.assertEqual(str(raised.exception),
                             f"GATEWAY_UI_SETTINGS: {key} is not a managed UI switch (enable_chat_ui)")
        # One unmanaged key beside a managed one refuses the whole value.
        with self.assertRaisesRegex(ValueError, "other is not a managed UI switch"):
            desired('{"enable_chat_ui": true, "other": true}')

    def test_only_booleans_are_accepted(self):
        for value in ("true", "false", 1, 0, None, [], {}, 1.0, "on"):
            with self.assertRaises(ValueError) as raised:
                desired(json.dumps({"enable_chat_ui": value}))
            self.assertEqual(str(raised.exception), "GATEWAY_UI_SETTINGS: enable_chat_ui must be true or false")

    def test_other_variables_are_not_read(self):
        environ = {"GATEWAY_UI_SETTINGS": '{"enable_chat_ui": false}', "ENABLE_CHAT_UI": "true",
                   "LITELLM_MASTER_KEY": "sk-not-read"}
        self.assertEqual(ui_settings.desired(environ), {"enable_chat_ui": False})


class MergeTests(unittest.TestCase):
    def test_a_first_write_creates_the_switch(self):
        self.assertEqual(ui_settings.merge({}, {"enable_chat_ui": True}), ({"enable_chat_ui": True}, True))

    def test_other_stored_switches_are_kept(self):
        existing = {"disable_model_add_for_internal_users": True, "enable_chat_ui": False}
        merged, changed = ui_settings.merge(existing, {"enable_chat_ui": True})
        self.assertEqual(merged, {"disable_model_add_for_internal_users": True, "enable_chat_ui": True})
        self.assertTrue(changed)
        # The stored mapping is not edited.
        self.assertEqual(existing, {"disable_model_add_for_internal_users": True, "enable_chat_ui": False})
        self.assertIsNot(merged, existing)

    def test_nothing_changes_when_the_switch_is_already_stored(self):
        for value in (True, False):
            existing = {"enable_chat_ui": value, "other": 1}
            self.assertEqual(ui_settings.merge(existing, {"enable_chat_ui": value}), (existing, False))

    def test_nothing_wanted_changes_nothing(self):
        self.assertEqual(ui_settings.merge({"other": True}, {}), ({"other": True}, False))
        self.assertEqual(ui_settings.merge({}, {}), ({}, False))

    def test_the_switch_can_be_turned_off(self):
        self.assertEqual(ui_settings.merge({"enable_chat_ui": True}, {"enable_chat_ui": False}),
                         ({"enable_chat_ui": False}, True))


class ScheduleTests(unittest.TestCase):
    def test_nothing_to_do_schedules_nothing_and_logs_nothing(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            for environ in ({}, {"GATEWAY_UI_SETTINGS": ""}, {"GATEWAY_UI_SETTINGS": "unset"},
                            {"GATEWAY_UI_SETTINGS": "{}"}):
                self.assertFalse(ui_settings.schedule(environ))
        self.assertEqual(output.getvalue(), "")

    def test_without_a_running_event_loop_it_skips_with_one_log_line(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertFalse(ui_settings.schedule({"GATEWAY_UI_SETTINGS": '{"enable_chat_ui": true}'}))
        self.assertEqual(json.loads(output.getvalue()),
                         {"event": "ui_settings_skipped", "reason": "no running event loop"})

    def test_a_malformed_value_fails_at_import_time_of_the_plugin(self):
        # configured.py calls schedule(os.environ) at import: the proxy does not start.
        with self.assertRaises(ValueError):
            ui_settings.schedule({"GATEWAY_UI_SETTINGS": '{"enable_chat_ui": "yes"}'})


if __name__ == "__main__":
    unittest.main()

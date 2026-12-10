import contextlib
import importlib.util
import io
from pathlib import Path
import re
import unittest
from unittest import mock
import urllib.error

ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location("smoke_test", ROOT / "scripts" / "smoke-test.py")
smoke = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(smoke)


REMOTE = "https://llm-gateway.example.com"
LB_404 = (404, "Not found")


class SmokeAdminPathTests(unittest.TestCase):
    def check(self, fetch, url=REMOTE, expect=None):
        with contextlib.redirect_stdout(io.StringIO()):
            return smoke.check_admin_paths(url, fetch, expect)

    @staticmethod
    def forwarded(url, path):
        """LiteLLM's answers when the load balancer forwards every path."""
        return {"/key/list": (401, '{"error":{}}'), "/health": (401, '{"error":{}}'),
                "/sso/key/generate": (404, '{"detail":"Not Found"}')}.get(path, (200, "<html></html>"))

    def test_local_gateway_urls_are_recognized(self):
        for url in ["http://localhost:4000", "http://127.0.0.1:4000/", "http://[::1]:4000",
                    "http://host.docker.internal:4000", "http://LOCALHOST"]:
            self.assertTrue(smoke.is_local_gateway(url), url)
        for url in ["http://gw-123.eu-west-1.elb.amazonaws.com", REMOTE]:
            self.assertFalse(smoke.is_local_gateway(url), url)

    def test_admin_paths_cover_admin_docs_and_billable_health(self):
        self.assertEqual(smoke.ADMIN_PATHS, ["/ui", "/redoc", "/openapi.json", "/key/list",
                                             "/sso/key/generate", "/health", "/health/readiness"])
        self.assertLessEqual(set(smoke.KEY_PROTECTED_ADMIN_PATHS), set(smoke.ADMIN_PATHS))
        self.assertFalse(set(smoke.ADMIN_PATHS) & set(smoke.API_PATHS))

    def test_api_paths_match_the_load_balancer_rule(self):
        source = (ROOT / "lib" / "gateway-service.ts").read_text()
        block = re.search(r"API_PATHS\s*=\s*\[(.*?)\]", source, re.DOTALL)
        self.assertIsNotNone(block, "API_PATHS not found in lib/gateway-service.ts")
        self.assertEqual(re.findall(r"'([^']+)'", block[1]), smoke.API_PATHS)

    def test_outside_the_admin_cidr_every_path_is_a_load_balancer_404(self):
        seen = []

        def fetch(url, path):
            seen.append(path)
            return LB_404

        self.assertEqual(self.check(fetch), "closed")
        self.assertEqual(seen, smoke.ADMIN_PATHS)
        self.assertEqual(self.check(fetch, expect="closed"), "closed")

    def test_inside_the_admin_cidr_every_path_is_forwarded_and_keys_are_required(self):
        self.assertEqual(self.check(self.forwarded), "open")
        self.assertEqual(self.check(self.forwarded, expect="open"), "open")

    def test_a_mix_of_closed_and_forwarded_paths_fails(self):
        def fetch(url, path):
            return (200, "<html>ReDoc</html>") if path == "/redoc" else LB_404

        with self.assertRaisesRegex(AssertionError, "forwards /redoc"):
            self.check(fetch)

    def test_litellm_404_is_not_mistaken_for_the_load_balancer(self):
        def fetch(url, path):
            return (404, '{"detail":"Not Found"}') if path == "/ui" else LB_404

        with self.assertRaisesRegex(AssertionError, "forwards /ui"):
            self.check(fetch)

    def test_the_expected_state_is_enforced(self):
        with self.assertRaisesRegex(AssertionError, "inside adminCidr.*expected closed"):
            self.check(self.forwarded, expect="closed")
        with self.assertRaisesRegex(AssertionError, "expected open"):
            self.check(lambda url, path: LB_404, expect="open")

    def test_forwarded_key_management_must_refuse_a_request_without_a_key(self):
        def fetch(url, path):
            return (200, "[]") if path == "/key/list" else self.forwarded(url, path)

        with self.assertRaisesRegex(AssertionError, "/key/list: expected LiteLLM to refuse"):
            self.check(fetch)

    def test_local_gateway_skips_admin_path_checks(self):
        def fetch(url, path):
            raise AssertionError("must not be called for a local gateway")

        self.assertIsNone(self.check(fetch, url="http://127.0.0.1:4000", expect="closed"))

    def test_unreachable_gateway_reports_a_clear_failure(self):
        def refuse(url, timeout):
            raise urllib.error.URLError(ConnectionRefusedError(61, "Connection refused"))

        original = smoke.urllib.request.urlopen
        smoke.urllib.request.urlopen = refuse
        try:
            with self.assertRaisesRegex(AssertionError, "/ui: gateway unreachable"):
                smoke.check_admin_paths(REMOTE)
        finally:
            smoke.urllib.request.urlopen = original


class SmokeGatewaySourceTests(unittest.TestCase):
    def stack(self, calls):
        def read(stack_name):
            calls.append(stack_name)
            return "https://stack.example.com", "sk-from-stack"
        return read

    def test_url_and_key_from_the_environment_skip_the_stack(self):
        calls = []
        url, key, source = smoke.resolve_gateway(
            {"GATEWAY_URL": "http://127.0.0.1:4000", "LITELLM_MASTER_KEY": "sk-local"},
            self.stack(calls))
        self.assertEqual((url, key), ("http://127.0.0.1:4000", "sk-local"))
        self.assertEqual(calls, [])
        self.assertIn("environment", source)

    def test_url_from_the_environment_without_a_key_reads_the_key_from_the_stack(self):
        calls = []
        url, key, source = smoke.resolve_gateway({"GATEWAY_URL": "http://127.0.0.1:4000"},
                                                 self.stack(calls))
        self.assertEqual((url, key), ("http://127.0.0.1:4000", "sk-from-stack"))
        self.assertEqual(calls, ["AfxmLlmGateway-poc"])
        self.assertIn("AfxmLlmGateway-poc", source)

    def test_the_default_stack_follows_the_environment_name(self):
        calls = []
        smoke.resolve_gateway({"ENV_NAME": "uat"}, self.stack(calls))
        smoke.resolve_gateway({"ENV_NAME": "uat", "STACK_NAME": "MyGateway"}, self.stack(calls))
        self.assertEqual(calls, ["AfxmLlmGateway-uat", "MyGateway"])
        with self.assertRaisesRegex(ValueError, "ENV_NAME"):
            smoke.resolve_gateway({"ENV_NAME": "UAT;id"}, self.stack(calls))

    def test_without_a_url_an_exported_key_is_ignored(self):
        calls = []
        url, key, source = smoke.resolve_gateway(
            {"LITELLM_MASTER_KEY": "sk-local", "STACK_NAME": "MyGateway"}, self.stack(calls))
        self.assertEqual((url, key), ("https://stack.example.com", "sk-from-stack"))
        self.assertEqual(calls, ["MyGateway"])
        self.assertIn("MyGateway", source)
        self.assertIn("ignored", source)


class SmokeInputFormatTests(unittest.TestCase):
    GOOD = {
        "AWS Region": ["eu-west-1", "eu-central-1", "ap-southeast-2", "us-gov-west-1"],
        "STACK_NAME": ["AfxmLlmGateway-poc", "My-Gateway-2", "a" * 128],
        "ENV_NAME": ["poc", "uat", "prod-2"],
        "SMOKE_ADMIN_PATHS": ["closed", "open"],
        "ROUTING_PROFILE": ["stage", "random", "my-profile-2"],
        "MasterKeySecretArn": [
            "arn:aws:secretsmanager:eu-west-1:123456789012:secret:AfxmLlmGatewayMasterKey-AbCdEf",
            "arn:aws-us-gov:secretsmanager:us-gov-west-1:123456789012:secret:team/key_1+=.@-x"],
    }
    BAD = {
        "AWS Region": ["", "EU-WEST-1", "eu-west-1 ", "eu-west-1\n", "eu-west-1;id", "--region"],
        "STACK_NAME": ["", "1stack", "-stack", "my stack", "stack;id", "a" * 129,
                       "arn:aws:cloudformation:eu-west-1:123456789012:stack/AfxmLlmGateway-poc/id"],
        "ENV_NAME": ["", "p", "POC", "poc uat", "-poc", "a" * 21, "poc;id"],
        "SMOKE_ADMIN_PATHS": ["", "Closed", "either", "open "],
        "ROUTING_PROFILE": ["", "Stage", "../stage", "stage profile", "-x"],
        "MasterKeySecretArn": [
            "", "--secret-id", "arn:aws:s3:::bucket", "arn:aws:secretsmanager:eu-west-1:12345:secret:x",
            "arn:aws:secretsmanager:eu-west-1:123456789012:secret:x;id"],
    }

    def test_values_in_the_expected_format_pass_through(self):
        for setting, values in self.GOOD.items():
            for value in values:
                self.assertEqual(smoke.validated(setting, value), value, setting)

    def test_other_values_are_rejected_with_the_setting_name(self):
        for setting, values in self.BAD.items():
            for value in values:
                with self.assertRaisesRegex(ValueError, setting, msg=f"{setting}={value!r}"):
                    smoke.validated(setting, value)

    def test_invalid_region_stops_before_the_aws_cli_runs(self):
        with mock.patch.dict(smoke.os.environ, {"AWS_REGION": "eu-west-1 --profile admin"}), \
                mock.patch.object(smoke, "executable", return_value="/usr/local/bin/aws"), \
                mock.patch.object(smoke.subprocess, "check_output") as check_output, self.assertRaisesRegex(ValueError, "AWS Region"):
            smoke.aws("sts", "get-caller-identity")
        check_output.assert_not_called()

    def test_a_command_missing_from_path_is_a_clear_failure(self):
        with mock.patch.object(smoke.shutil, "which", return_value=None), self.assertRaisesRegex(RuntimeError, "aws is not on PATH"):
            smoke.executable("aws")


SONNET = "bedrock/converse/eu.anthropic.claude-sonnet-5-5"
HAIKU = "bedrock/converse/eu.anthropic.claude-haiku-5-5"
NOVA_PRO = "bedrock/converse/eu.amazon.nova-pro-v1:0"


class SmokeArgumentTests(unittest.TestCase):
    def test_help_prints_the_settings_and_makes_no_call(self):
        for flag in ("-h", "--help"):
            with mock.patch("builtins.print") as printed:
                self.assertEqual(smoke.arguments([flag]), 0)
            text = "\n".join(str(call.args[0]) for call in printed.call_args_list)
            for setting in ("GATEWAY_URL", "STACK_NAME", "SMOKE_ADMIN_PATHS", "LITELLM_MASTER_KEY"):
                self.assertIn(setting, text)

    def test_any_other_argument_is_refused_before_any_call(self):
        # The script used to ignore its arguments: `--help` went on to read the stack outputs.
        with mock.patch("builtins.print"):
            self.assertEqual(smoke.arguments(["--url", "https://x"]), 2)
            self.assertEqual(smoke.arguments(["--help", "extra"]), 2)

    def test_no_argument_runs_the_checks(self):
        self.assertIsNone(smoke.arguments([]))


class SmokeGroupTests(unittest.TestCase):
    MANIFEST = {
        "modelGroup": "switchyard",
        "models": [SONNET, HAIKU],
        "groups": {"standard": [HAIKU, NOVA_PRO], "complex": [SONNET], "switchyard": [SONNET, HAIKU],
                   "nova-pro": [NOVA_PRO], "claude-haiku": [HAIKU], "claude-sonnet": [SONNET]},
    }

    def check(self, select):
        with contextlib.redirect_stdout(io.StringIO()):
            smoke.check_groups(self.MANIFEST, select)

    def test_every_tier_and_pinned_group_gets_one_request_and_the_routed_group_none(self):
        asked = []

        def select(group):
            asked.append(group)
            return self.MANIFEST["groups"][group][-1]

        self.check(select)
        self.assertEqual(asked, ["standard", "complex", "nova-pro", "claude-haiku", "claude-sonnet"])

    def test_a_tier_group_may_answer_with_any_of_its_models(self):
        for model in (HAIKU, NOVA_PRO):
            self.check(lambda group: model if group == "standard" else self.MANIFEST["groups"][group][0])

    def test_a_group_answered_by_a_model_outside_it_fails(self):
        with self.assertRaisesRegex(AssertionError, "Group standard: expected .*claude-haiku-5-5 or .*nova-pro"):
            self.check(lambda group: SONNET)
        with self.assertRaisesRegex(AssertionError, "Group nova-pro"):
            self.check(lambda group: HAIKU if group == "nova-pro" else self.MANIFEST["groups"][group][0])

    def test_header_prefixes_do_not_matter(self):
        self.check(lambda group: self.MANIFEST["groups"][group][0].removeprefix("bedrock/converse/"))

    def test_the_real_manifest_has_the_keys_the_smoke_test_reads(self):
        node = smoke.shutil.which("node")
        if not node or not (ROOT / "node_modules").is_dir():
            self.skipTest("node and node_modules are needed to print the manifest")
        manifest = smoke.json.loads(smoke.subprocess.check_output(
            [node, "--import", "tsx", str(ROOT / "scripts" / "validate-profile.ts"), "stage"], text=True, cwd=ROOT))
        self.assertEqual(manifest["modelGroup"], "switchyard")
        self.assertEqual(manifest["groups"]["switchyard"], manifest["models"])
        self.assertEqual(len(manifest["models"]), 2)
        self.assertLessEqual({"simple", "standard", "complex"}, set(smoke.other_groups(manifest)))
        self.assertNotIn("switchyard", smoke.other_groups(manifest))
        # Gemini and OCR are optional and outside AWS: the smoke test calls the Bedrock groups only.
        self.assertEqual(manifest["optionalGroups"][-3:], ["gemini/gemini-*", "gemini-*", "afxm-ocr"])
        # Before them, each pinned Gemini model under both of its names.
        pinned = manifest["optionalGroups"][:-3]
        self.assertEqual(pinned[:2], ["gemini-2.5-flash", "gemini/gemini-2.5-flash"])
        self.assertEqual(pinned[1::2], [f"gemini/{name}" for name in pinned[0::2]])
        self.assertFalse(set(manifest["optionalGroups"]) & set(manifest["groups"]))
        # The family wildcards name no single model, so the smoke test calls none of them.
        self.assertEqual(manifest["wildcardGroups"][:2], ["bedrock/eu.anthropic.claude-*", "bedrock/eu.amazon.nova-*"])
        self.assertEqual(len(manifest["wildcardGroups"]), 19)
        self.assertFalse(set(manifest["wildcardGroups"]) & set(manifest["groups"]))
        # Nor the bedrock/<ID> groups: 59 unpriced models, some of them not enabled in every account.
        self.assertEqual(len(manifest["openModels"]), 59)
        self.assertEqual(manifest["openModels"][0], {
            "group": "bedrock/eu.anthropic.claude-haiku-4-5-20251001-v1:0",
            "bedrockId": "eu.anthropic.claude-haiku-4-5-20251001-v1:0", "family": "claude", "region": "eu"})
        self.assertFalse({model["group"] for model in manifest["openModels"]} & set(manifest["groups"]))
        self.assertEqual(sorted(manifest["groups"]), sorted(["simple", "standard", "complex", "switchyard", "nova-micro",
                                                             "nova-lite", "nova-pro", "claude-haiku", "claude-sonnet"]))
        self.assertNotIn("*", smoke.json.dumps([manifest["groups"], manifest["models"], manifest["catalog"],
                                                 manifest["fallbacks"]]))
        bedrock_only = smoke.json.dumps([manifest["groups"], manifest["models"], manifest["catalog"]])
        self.assertNotIn("gemini", bedrock_only)
        self.assertNotIn("ocr", bedrock_only)


if __name__ == "__main__":
    unittest.main()

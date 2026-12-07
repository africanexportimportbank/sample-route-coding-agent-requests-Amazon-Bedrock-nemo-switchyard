"""scripts/preflight.sh against stub `aws` and `docker` commands: no AWS call is made."""
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts" / "preflight.sh"
READ_ONLY_VERB = re.compile(r"(get|list|describe)-[a-z-]+")
CATALOG_MODELS = ["eu.amazon.nova-lite-v1:0", "eu.amazon.nova-micro-v1:0", "eu.amazon.nova-pro-v1:0",
                  "eu.anthropic.claude-haiku-5-5", "eu.anthropic.claude-sonnet-5-5"]

# Logs each invocation, then answers the calls preflight.sh makes with canned JSON.
AWS_STUB = """#!/bin/sh
printf '%s\\n' "$*" >> "$AWS_STUB_LOG"
case "$1 $2" in
  "--version "*) echo "aws-cli/2.0.0 stub" ;;
  "configure get") echo "eu-west-1" ;;
  "sts get-caller-identity") echo '{"Account": "123456789012", "Arn": "arn:aws:iam::123456789012:user/tester"}' ;;
  "cloudformation describe-stacks") echo '{"Stacks": []}' ;;
  "bedrock get-inference-profile")
    echo '{"status": "ACTIVE", "models": [{"modelArn": "arn:aws:bedrock:eu-west-1::foundation-model/base.model-v1:0"}]}' ;;
  "bedrock get-foundation-model-availability")
    # The profile stub resolves every profile to base.model-v1:0; an in-Region model is asked for by its own ID.
    case "$*" in
      *"--model-id base.model-v1:0"*) AGREEMENT=AVAILABLE ;;
      *) AGREEMENT="${AWS_STUB_OPEN_AGREEMENT:-AVAILABLE}" ;;
    esac
    echo '{"authorizationStatus": "'"${AWS_STUB_AUTHORIZATION:-AUTHORIZED}"'", "agreementAvailability": {"status": "'"$AGREEMENT"'"}, "entitlementAvailability": "AVAILABLE", "regionAvailability": "AVAILABLE"}' ;;
  *) echo "unexpected aws call: $*" >&2; exit 97 ;;
esac
"""
DOCKER_STUB = """#!/bin/sh
case "$1" in
  info) exit 0 ;;
  version) echo "0.0.0-stub" ;;
  *) exit 97 ;;
esac
"""


def aws_invocations():
    """Each `aws <service> <operation>` the script can run, read from its text."""
    text = "\n".join(line.split(" # ")[0] for line in SCRIPT.read_text().splitlines()
                     if not line.lstrip().startswith("#"))
    return re.findall(r"\baws\s+([a-z][a-z-]*)\s+([a-z][a-z-]*(?:\s+[a-z]+)?)", text)


class PreflightReadOnlyTests(unittest.TestCase):
    def test_every_aws_call_in_the_script_is_a_get_list_or_describe(self):
        calls = aws_invocations()
        self.assertGreaterEqual(len(calls), 4, calls)
        for service, operation in calls:
            if service == "configure":
                self.assertTrue(operation.startswith("get"), f"aws configure {operation}")
            else:
                self.assertRegex(operation.split()[0], READ_ONLY_VERB, f"aws {service} {operation}")

    def test_the_script_reads_the_shared_catalog(self):
        text = SCRIPT.read_text()
        self.assertIn('LITELLM_YAML="$ROOT/profiles/litellm.yaml"', text)
        self.assertNotIn("profiles/$ROUTING_PROFILE/litellm.yaml", text)
        self.assertNotIn("profiles/<profile>/litellm.yaml", text)


@unittest.skipUnless(shutil.which("node") and (ROOT / "node_modules").is_dir() and shutil.which("bash"),
                     "preflight.sh needs bash, node, and node_modules to print the catalog manifest")
class PreflightStubRunTests(unittest.TestCase):
    def run_preflight(self, **overrides):
        directory = tempfile.TemporaryDirectory(prefix="preflight-test-")
        self.addCleanup(directory.cleanup)
        stubs = Path(directory.name)
        for name, body in (("aws", AWS_STUB), ("docker", DOCKER_STUB)):
            (stubs / name).write_text(body)
            (stubs / name).chmod(stat.S_IRWXU)
        log = stubs / "aws.log"
        log.write_text("")
        # The stubs come first on PATH, and no credential or profile reaches a real CLI.
        env = {"PATH": f"{stubs}{os.pathsep}{os.environ['PATH']}", "HOME": directory.name,
               "AWS_STUB_LOG": str(log), "AWS_REGION": "eu-west-1",
               "AWS_CONFIG_FILE": os.devnull, "AWS_SHARED_CREDENTIALS_FILE": os.devnull,
               "AWS_EC2_METADATA_DISABLED": "true", "COREPACK_ENABLE_DOWNLOAD_PROMPT": "0", **overrides}
        result = subprocess.run(["bash", str(SCRIPT)], env=env, capture_output=True, text=True, timeout=300)
        return result, [line for line in log.read_text().splitlines() if line]

    def test_an_authorized_eu_catalog_passes_with_read_only_calls(self):
        result, calls = self.run_preflight()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("Preflight passed", result.stdout)
        profiles = [call.split("--inference-profile-identifier ")[1].split()[0]
                    for call in calls if call.startswith("bedrock get-inference-profile")]
        self.assertEqual(profiles, CATALOG_MODELS)
        availability = [call for call in calls if call.startswith("bedrock get-foundation-model-availability")]
        self.assertEqual(len(availability), len(CATALOG_MODELS))
        # The optional Gemini group runs on Vertex AI: no AWS call is made for it.
        self.assertNotIn("gemini", "\n".join(calls))
        for call in calls:
            words = call.split()
            if words[0] in ("--version", "configure"):
                continue
            self.assertRegex(words[1], READ_ONLY_VERB, call)
            self.assertNotIn("unexpected aws call", result.stderr)

    def test_the_open_models_are_checked_only_on_request_and_only_warn(self):
        result, calls = self.run_preflight(CHECK_OPEN_MODELS="1", AWS_STUB_OPEN_AGREEMENT="NOT_AVAILABLE")
        # A model that is not enabled does not fail the preflight: the gateway starts without it.
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("6. Open models", result.stdout)
        self.assertIn("qwen.qwen3-32b-v1:0: not enabled for this account", result.stdout)
        self.assertRegex(result.stdout, r"Preflight passed with \d+ warning")
        profiles = [call.split("--inference-profile-identifier ")[1].split()[0]
                    for call in calls if call.startswith("bedrock get-inference-profile")]
        self.assertEqual(profiles[:len(CATALOG_MODELS)], CATALOG_MODELS)
        # 18 EU Claude and Nova profiles, 3 other EU profiles, 19 global ones; 26 in-Region models have no profile.
        self.assertEqual(len(profiles) - len(CATALOG_MODELS), 40)
        self.assertIn("global.amazon.ergo-1.0", profiles)
        availability = [call for call in calls if call.startswith("bedrock get-foundation-model-availability")]
        self.assertEqual(len(availability), len(CATALOG_MODELS) + 63)
        self.assertIn("--model-id qwen.qwen3-32b-v1:0", "\n".join(availability))
        self.assertNotIn("unexpected aws call", result.stderr)
        for call in calls:
            words = call.split()
            if words[0] not in ("--version", "configure"):
                self.assertRegex(words[1], READ_ONLY_VERB, call)

    def test_without_the_request_no_open_model_is_checked(self):
        result, calls = self.run_preflight()
        self.assertNotIn("6. Open models", result.stdout)
        self.assertNotIn("ergo", "\n".join(calls))

    def test_a_model_override_is_what_gets_checked(self):
        result, calls = self.run_preflight(GATEWAY_MODEL_CLAUDE_SONNET="eu.anthropic.claude-sonnet-5")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        joined = "\n".join(calls)
        self.assertIn("--inference-profile-identifier eu.anthropic.claude-sonnet-5 ", joined + " ")
        self.assertNotIn("eu.anthropic.claude-sonnet-5-5", joined)

    def test_a_region_outside_the_eu_fails(self):
        result, _ = self.run_preflight(AWS_REGION="us-east-1")
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("not an EU Region", result.stdout)

    def test_a_model_without_access_fails(self):
        result, _ = self.run_preflight(AWS_STUB_AUTHORIZATION="NOT_AUTHORIZED")
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("not authorized or unavailable", result.stdout)
        self.assertIn("profiles/litellm.yaml", result.stdout)

    def test_an_invalid_profile_name_stops_before_any_aws_call(self):
        result, calls = self.run_preflight(ROUTING_PROFILE="../stage")
        self.assertEqual(result.returncode, 2)
        self.assertEqual(calls, [])


if __name__ == "__main__":
    unittest.main()

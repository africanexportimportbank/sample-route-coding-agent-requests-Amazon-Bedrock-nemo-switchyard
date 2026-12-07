"""Catalog, routing, fallbacks, metrics, and authentication inside the image: no AWS calls.

Run inside the image, with the repository mounted read-only and no network:

  docker run --rm --network none --entrypoint python \
    -e REPO_ROOT=/repo -e AWS_REGION=eu-west-1 -e PYTHONDONTWRITEBYTECODE=1 \
    -v "$PWD:/repo:ro" afxm-llm-gateway:local \
    -m unittest discover -s /repo/docker/gateway/tests -v

Every model call is answered by LiteLLM's `mock_response`, including the
throttles (429) and server errors (500) that drive the fallback tests.
"""

from __future__ import annotations

import asyncio
import contextlib
import io
import json
import os
import stat
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

import litellm
import yaml
from fastapi import HTTPException
from litellm import Router
from litellm.caching.caching import DualCache
from litellm.litellm_core_utils.logging_worker import GLOBAL_LOGGING_WORKER
from litellm.proxy._types import LitellmUserRoles, UserAPIKeyAuth
from switchyard_litellm import StageRoutingPlugin
from switchyard_litellm.configuration.loader import load_routing_plugin
from switchyard_litellm.plugins.random_routing_plugin import RandomRoutingPlugin

from switchyard_gateway import MultiCandidateRouting, catalog, metrics
from switchyard_gateway.plugin import NARROWED_CANDIDATES
from switchyard_gateway.request_guard import REJECTION

REPO = Path(os.environ.get("REPO_ROOT", "/repo"))
PROFILES = REPO / "profiles"
CATALOG = PROFILES / "litellm.yaml"
START_SCRIPT = REPO / "docker" / "gateway" / "start.sh"
FIXTURE = REPO / "scripts" / "fixtures" / "stage-escalation.json"
PLUGIN = "switchyard_gateway.configured.ROUTING_PLUGIN"
METRICS = "switchyard_gateway.metrics.METRICS"
ROUTED = "switchyard"
TIERS = ("simple", "standard", "complex")
CATALOG_IDS = ("nova-micro", "nova-lite", "nova-pro", "claude-haiku", "claude-sonnet")
REPEATS = 10
PLAIN = [{"role": "user", "content": "Reply with pong."}]
PROMPT = "PROMPT-TEXT-MUST-NOT-BE-LOGGED"
# LiteLLM raises these from a mock deployment, as Bedrock's 429 and 500 would surface.
THROTTLED = "litellm.RateLimitError"
SERVER_ERROR = "litellm.InternalServerError"

SONNET = "bedrock/converse/eu.anthropic.claude-sonnet-5-5"
HAIKU = "bedrock/converse/eu.anthropic.claude-haiku-5-5"
NOVA_PRO = "bedrock/converse/eu.amazon.nova-pro-v1:0"
NOVA_LITE = "bedrock/converse/eu.amazon.nova-lite-v1:0"
NOVA_MICRO = "bedrock/converse/eu.amazon.nova-micro-v1:0"


def load_catalog() -> dict:
    return yaml.safe_load(CATALOG.read_text())


def mock_model_list(doc: dict, failing: dict[str, str] | None = None) -> list[dict]:
    """The catalog's model list with every provider call replaced by a mock reply.

    Every deployment of a group named in `failing` raises that error instead.
    """
    out = []
    for entry in doc["model_list"]:
        params = {k: v for k, v in entry["litellm_params"].items() if k != "aws_region_name"}
        params["mock_response"] = (failing or {}).get(entry["model_name"]) or f"served by {params['model']}"
        out.append({"model_name": entry["model_name"], "litellm_params": params,
                    "model_info": dict(entry["model_info"])})
    return out


def router_settings(doc: dict) -> dict:
    """The shipped router_settings as Router arguments; the plugin is passed as an object."""
    settings = dict(doc["router_settings"])
    settings.pop("plugins")
    return settings


def group(doc: dict, name: str) -> list[str]:
    return [e["litellm_params"]["model"] for e in doc["model_list"] if e["model_name"] == name]


def served(response) -> str:
    return response.choices[0].message.content.removeprefix("served by ")


def metric_lines(text: str) -> list[dict]:
    return [json.loads(line) for line in text.splitlines() if line.startswith('{"_aws"')]


# LiteLLM copies a registered callback from `callbacks` into these lists on the first call.
CALLBACK_LISTS = ("callbacks", "input_callback", "success_callback", "failure_callback", "service_callback",
                  "_async_input_callback", "_async_success_callback", "_async_failure_callback")


def callback_snapshot() -> dict[str, list]:
    return {name: list(getattr(litellm, name)) for name in CALLBACK_LISTS if isinstance(getattr(litellm, name, None), list)}


def restore_callbacks(snapshot: dict[str, list]) -> None:
    """Leave no callback of one test registered for the next."""
    for name, saved in snapshot.items():
        getattr(litellm, name)[:] = saved


class ProfileRouter(unittest.IsolatedAsyncioTestCase):
    """One event loop per test, so LiteLLM's logging worker never changes loops."""

    profile = "stage"

    def setUp(self) -> None:
        self.doc = load_catalog()
        self._callbacks = callback_snapshot()
        self.plugin = MultiCandidateRouting(load_routing_plugin(PROFILES / self.profile / "switchyard.toml"))
        self.router = self.routed_by(self.plugin)

    async def asyncTearDown(self) -> None:
        await asyncio.wait_for(GLOBAL_LOGGING_WORKER.flush(), timeout=30)
        restore_callbacks(self._callbacks)

    def routed_by(self, plugin, failing: dict[str, str] | None = None, **settings) -> Router:
        """A Router over the catalog's mock model list, with `plugin` registered in both places."""
        if plugin not in litellm.callbacks:
            litellm.callbacks.append(plugin)
        return Router(model_list=mock_model_list(self.doc, failing), plugins=[plugin], **settings)

    async def ask(self, model: str, messages: list[dict], router: Router | None = None) -> str:
        return served(await (router or self.router).acompletion(model=model, messages=messages))

    def single_model_groups(self) -> list[str]:
        names = {e["model_name"] for e in self.doc["model_list"]}
        return sorted(name for name in names if len(group(self.doc, name)) == 1)


class ShippedCatalog(unittest.TestCase):
    def test_the_catalog_registers_the_wrapper_and_the_metrics_and_both_profiles_load(self) -> None:
        doc = load_catalog()
        self.assertEqual(doc["router_settings"]["plugins"], [PLUGIN])
        self.assertEqual(doc["litellm_settings"]["callbacks"], [PLUGIN, METRICS])
        self.assertIs(doc["litellm_settings"]["turn_off_message_logging"], True)
        self.assertIs(doc["general_settings"]["store_prompts_in_spend_logs"], False)
        for name in ("stage", "random"):
            load_routing_plugin(PROFILES / name / "switchyard.toml")
            self.assertFalse((PROFILES / name / "litellm.yaml").exists(), "the catalog is shared, not per profile")

    def test_the_shipped_catalog_validates(self) -> None:
        doc = load_catalog()
        self.assertEqual(catalog.validate(doc), [])
        # LiteLLM's own model_info schema, which would silently drop a deployment at start.
        self.assertEqual(catalog._litellm_problems(doc), [])

    def test_the_catalog_holds_the_eu_models_tiers_and_fallbacks(self) -> None:
        doc = load_catalog()
        self.assertEqual(group(doc, "simple"), [NOVA_LITE, NOVA_MICRO])
        self.assertEqual(group(doc, "standard"), [HAIKU, NOVA_PRO])
        self.assertEqual(group(doc, "complex"), [SONNET])
        self.assertEqual(group(doc, ROUTED), [SONNET, HAIKU])  # capable first, efficient second
        for catalog_id in CATALOG_IDS:
            (model,) = group(doc, catalog_id)
            self.assertTrue(model.startswith("bedrock/converse/eu."), model)
        self.assertEqual({e["model_name"] for e in doc["model_list"]}, {*TIERS, ROUTED, *CATALOG_IDS})
        self.assertEqual(doc["router_settings"]["fallbacks"], [
            {"simple": ["standard"]}, {"standard": ["complex"]}, {"complex": ["standard"]},
            {ROUTED: ["complex", "standard"]}])
        for entry in doc["model_list"]:
            self.assertGreater(entry["litellm_params"]["input_cost_per_token"], 0)
            self.assertGreater(entry["litellm_params"]["output_cost_per_token"], entry["litellm_params"]["input_cost_per_token"])

    def test_a_broken_catalog_is_refused(self) -> None:
        doc = load_catalog()
        # The shipped file shares one mapping per catalog entry through YAML aliases.
        doc["model_list"][0]["litellm_params"]["model"] = "bedrock/converse/us.amazon.nova-lite-v1:0"
        problems = catalog.validate(doc)
        self.assertTrue(any("must be an EU inference profile" in problem for problem in problems), problems)
        bad_info = load_catalog()
        bad_info["model_list"][0]["model_info"]["tier"] = "simple"  # LiteLLM reserves `tier`
        self.assertTrue(catalog._litellm_problems(bad_info))


class CatalogMain(unittest.TestCase):
    """`python catalog.py <litellm.yaml> <resolved.yaml>`, as start.sh runs it."""

    def run_main(self, environ: dict[str, str], text: str | None = None):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        source, target = Path(directory.name) / "litellm.yaml", Path(directory.name) / "resolved.yaml"
        source.write_text(CATALOG.read_text() if text is None else text)
        output = io.StringIO()
        with mock.patch.dict(os.environ, environ, clear=True), contextlib.redirect_stdout(output):
            code = catalog.main(["catalog.py", str(source), str(target)])
        return code, json.loads(output.getvalue()), target.read_text() if target.exists() else None

    def test_main_writes_the_resolved_catalog_without_yaml_aliases(self) -> None:
        code, line, resolved = self.run_main({"AWS_REGION": "eu-west-1"})
        self.assertEqual(code, 0, line)
        self.assertEqual(line["event"], "catalog_validated")
        self.assertEqual(line["overrides"], {})
        self.assertEqual(sorted(line["catalog"]), sorted(CATALOG_IDS))
        self.assertEqual(line["groups"], sorted({*TIERS, ROUTED, *CATALOG_IDS}))
        # No anchor and no alias: LiteLLM adds an ID to each model_info it loads,
        # so two deployments must not share one mapping.
        for token in yaml.scan(resolved):
            self.assertNotIsInstance(token, (yaml.AnchorToken, yaml.AliasToken))
        self.assertNotIn("&", resolved)
        self.assertNotIn("*", resolved)
        doc = yaml.safe_load(resolved)
        self.assertEqual(doc, load_catalog())
        infos = [id(entry["model_info"]) for entry in doc["model_list"]]
        params = [id(entry["litellm_params"]) for entry in doc["model_list"]]
        self.assertEqual(len(set(infos)), len(doc["model_list"]))
        self.assertEqual(len(set(params)), len(doc["model_list"]))
        # The source file does use aliases; this is what the resolved file removes.
        self.assertIn("*claude-sonnet", CATALOG.read_text())

    def test_an_override_reaches_every_deployment_of_the_entry(self) -> None:
        code, line, resolved = self.run_main({"AWS_REGION": "eu-central-1",
                                              "GATEWAY_MODEL_CLAUDE_SONNET": "eu.anthropic.claude-sonnet-5"})
        self.assertEqual(code, 0, line)
        self.assertEqual(line["overrides"], {"claude-sonnet": "eu.anthropic.claude-sonnet-5"})
        doc = yaml.safe_load(resolved)
        replaced = "bedrock/converse/eu.anthropic.claude-sonnet-5"
        self.assertEqual(group(doc, "complex"), [replaced])
        self.assertEqual(group(doc, "claude-sonnet"), [replaced])
        self.assertEqual(group(doc, ROUTED), [replaced, HAIKU])
        self.assertEqual(group(doc, "standard"), [HAIKU, NOVA_PRO])

    def test_an_invalid_override_or_region_stops_the_start(self) -> None:
        for environ, expected in [
            ({"AWS_REGION": "eu-west-1", "GATEWAY_MODEL_CLAUDE_SONNET": "us.anthropic.claude-sonnet-5"},
             "must be an EU inference profile"),
            ({"AWS_REGION": "eu-west-1", "GATEWAY_MODEL_NOVA_PRO": "eu.anthropic.claude-haiku-5-5"},
             "a nova model must be an EU inference profile"),
            ({"AWS_REGION": "us-east-1"}, "AWS_REGION must be an EU Region"),
            ({}, "AWS_REGION must be an EU Region"),
        ]:
            code, line, resolved = self.run_main(environ)
            self.assertEqual((code, line["event"], resolved), (1, "catalog_invalid", None), environ)
            self.assertTrue(any(expected in problem for problem in line["problems"]), line)

    def test_a_file_that_is_not_a_catalog_stops_the_start(self) -> None:
        code, line, resolved = self.run_main({"AWS_REGION": "eu-west-1"}, text="- just\n- a list\n")
        self.assertEqual((code, line["problems"], resolved), (1, ["the file is not a YAML mapping"], None))
        code, line, resolved = self.run_main({"AWS_REGION": "eu-west-1"}, text="model_list: []\n")
        self.assertEqual((code, resolved), (1, None))
        self.assertIn("model_list is empty", line["problems"])

    def test_the_mock_provider_bypass_copies_the_file_unchanged(self) -> None:
        text = "model_list:\n  - model_name: switchyard\n    litellm_params: {model: openai/capable}\n"
        code, line, resolved = self.run_main({"GATEWAY_SKIP_CATALOG_CHECK": "1"}, text=text)
        self.assertEqual((code, line["event"], resolved), (0, "catalog_check_skipped", text))
        # Only the exact value 1 skips the check.
        code, line, resolved = self.run_main({"GATEWAY_SKIP_CATALOG_CHECK": "true", "AWS_REGION": "eu-west-1"},
                                             text=text)
        self.assertEqual((code, line["event"], resolved), (1, "catalog_invalid", None))

    def test_wrong_arguments_print_the_usage(self) -> None:
        with contextlib.redirect_stderr(io.StringIO()) as errors:
            self.assertEqual(catalog.main(["catalog.py"]), 2)
        self.assertIn("usage:", errors.getvalue())


class StartScript(unittest.TestCase):
    """start.sh up to the point where it execs LiteLLM, which a stub replaces."""

    def start(self, **environ: str) -> tuple[subprocess.CompletedProcess, dict[str, str]]:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        stub = Path(directory.name) / "litellm"
        # Prints the arguments and the environment LiteLLM would have started with.
        stub.write_text('#!/bin/sh\nexec python -c \'import json, os, sys; '
                        'print("STUB " + json.dumps({"argv": sys.argv[1:], "env": dict(os.environ)}))\' "$@"\n')
        stub.chmod(stat.S_IRWXU)
        env = {"PATH": f"{directory.name}:{os.environ['PATH']}", "HOME": directory.name,
               "PYTHONPATH": os.environ.get("PYTHONPATH", ""), "PYTHONDONTWRITEBYTECODE": "1",
               "LITELLM_MASTER_KEY": "sk-start-test", "AWS_REGION": "eu-west-1",
               "LITELLM_CONFIG": str(CATALOG),
               "SWITCHYARD_LITELLM_CONFIG": str(PROFILES / "stage" / "switchyard.toml"), **environ}
        result = subprocess.run(["sh", str(START_SCRIPT)], env=env, capture_output=True, text=True, timeout=120)
        started = [line for line in result.stdout.splitlines() if line.startswith("STUB ")]
        return result, json.loads(started[0].removeprefix("STUB ")) if started else {}

    def test_litellm_starts_on_the_resolved_catalog(self) -> None:
        result, started = self.start()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(started["argv"], ["--config", "/tmp/litellm.resolved.yaml", "--host", "0.0.0.0",
                                           "--port", "4000"])
        self.assertEqual(started["env"]["LITELLM_CONFIG"], "/tmp/litellm.resolved.yaml")
        self.assertIn('"event": "catalog_validated"', result.stdout)
        self.assertEqual(yaml.safe_load(Path("/tmp/litellm.resolved.yaml").read_text()), load_catalog())
        self.assertNotIn("DATABASE_URL", started["env"])

    def test_an_invalid_catalog_stops_before_litellm(self) -> None:
        result, started = self.start(GATEWAY_MODEL_CLAUDE_HAIKU="us.anthropic.claude-haiku-5-5")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(started, {})
        self.assertIn('"event": "catalog_invalid"', result.stdout)
        result, started = self.start(AWS_REGION="us-east-1")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(started, {})

    def test_the_master_key_is_built_from_the_suffix_and_required(self) -> None:
        result, started = self.start(LITELLM_MASTER_KEY="", LITELLM_MASTER_KEY_SUFFIX="generated")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(started["env"]["LITELLM_MASTER_KEY"], "sk-generated")
        self.assertNotIn("LITELLM_MASTER_KEY_SUFFIX", started["env"])
        result, started = self.start(LITELLM_MASTER_KEY="")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(started, {})
        self.assertIn("master key is required", result.stderr)

    def test_the_database_url_is_composed_from_the_secret_fields(self) -> None:
        result, started = self.start(DB_HOST="db.internal", DB_USERNAME="litellm", DB_PASSWORD="generated-password")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(started["env"]["DATABASE_URL"],
                         "postgresql://litellm:generated-password@db.internal:5432/litellm?sslmode=require")
        self.assertNotIn("DB_PASSWORD", started["env"])
        logged = "".join(line for line in result.stdout.splitlines() if not line.startswith("STUB ")) + result.stderr
        self.assertNotIn("generated-password", logged)
        result, started = self.start(DB_HOST="db.internal", DB_USERNAME="u", DB_PASSWORD="p", DB_PORT="6432",
                                     DB_NAME="gateway", DB_SSLMODE="verify-full")
        self.assertEqual(started["env"]["DATABASE_URL"], "postgresql://u:p@db.internal:6432/gateway?sslmode=verify-full")
        # Compose supplies the URL itself; it is left as it is.
        result, started = self.start(DATABASE_URL="postgresql://litellm:x@postgres:5432/litellm", DB_HOST="other")
        self.assertEqual(started["env"]["DATABASE_URL"], "postgresql://litellm:x@postgres:5432/litellm")
        result, started = self.start(DB_HOST="db.internal", DB_USERNAME="litellm")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("DB_PASSWORD is required", result.stderr)

    def test_empty_and_unset_optional_settings_are_removed(self) -> None:
        result, started = self.start(GENERIC_CLIENT_ID="", GENERIC_CLIENT_SECRET="unset", UI_USERNAME="unset",
                                     UI_PASSWORD="", PROXY_LOGOUT_URL="unset", ALLOWED_EMAIL_DOMAINS="unset",
                                     GENERIC_ROLE_MAPPINGS_DEFAULT_ROLE="internal_user_viewer",
                                     GENERIC_SCOPE="openid email profile", PROXY_BASE_URL="unset-is-kept-here")
        self.assertEqual(result.returncode, 0, result.stderr)
        for name in ("GENERIC_CLIENT_ID", "GENERIC_CLIENT_SECRET", "UI_USERNAME", "UI_PASSWORD",
                     "PROXY_LOGOUT_URL", "ALLOWED_EMAIL_DOMAINS", "value", "name"):
            self.assertNotIn(name, started["env"])
        self.assertEqual(started["env"]["GENERIC_ROLE_MAPPINGS_DEFAULT_ROLE"], "internal_user_viewer")
        self.assertEqual(started["env"]["GENERIC_SCOPE"], "openid email profile")
        self.assertEqual(started["env"]["PROXY_BASE_URL"], "unset-is-kept-here")

    def test_the_logout_url_gets_the_client_id(self) -> None:
        template = "https://id.example.net/v2/logout?client_id=__CLIENT_ID__&returnTo=https%3A%2F%2Fgw.example.net%2Fui%2F"
        result, started = self.start(PROXY_LOGOUT_URL=template, GENERIC_CLIENT_ID="abc123")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(started["env"]["PROXY_LOGOUT_URL"], template.replace("__CLIENT_ID__", "abc123"))
        plain = "https://id.example.net/v2/logout?client_id=fixed"
        result, started = self.start(PROXY_LOGOUT_URL=plain, GENERIC_CLIENT_ID="abc123")
        self.assertEqual(started["env"]["PROXY_LOGOUT_URL"], plain)

    def test_configuration_text_from_the_task_definition_is_written_to_files(self) -> None:
        toml = (PROFILES / "random" / "switchyard.toml").read_text()
        result, started = self.start(LITELLM_CONFIG="", SWITCHYARD_LITELLM_CONFIG="",
                                     LITELLM_CONFIG_TEXT=CATALOG.read_text(), SWITCHYARD_CONFIG_TEXT=toml)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(started["env"]["SWITCHYARD_LITELLM_CONFIG"], "/tmp/switchyard.toml")
        self.assertEqual(Path("/tmp/switchyard.toml").read_text(), toml)
        self.assertEqual(Path("/tmp/litellm.yaml").read_text(), CATALOG.read_text())
        result, started = self.start(LITELLM_CONFIG="", SWITCHYARD_LITELLM_CONFIG="")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(started, {})


class StageProfile(ProfileRouter):
    profile = "stage"

    async def test_plain_prompt_goes_to_the_efficient_model(self) -> None:
        capable, efficient = group(self.doc, ROUTED)
        self.assertEqual((capable, efficient), (SONNET, HAIKU))
        picks = {await self.ask(ROUTED, PLAIN) for _ in range(REPEATS)}
        self.assertEqual(picks, {efficient})

    async def test_repeated_failures_escalate_to_the_capable_model(self) -> None:
        capable, _ = group(self.doc, ROUTED)
        messages = json.loads(FIXTURE.read_text())["messages"]
        picks = {await self.ask(ROUTED, messages) for _ in range(REPEATS)}
        self.assertEqual(picks, {capable})

    async def test_single_model_groups_pass_through_to_their_one_model(self) -> None:
        self.assertEqual(self.single_model_groups(), sorted(["complex", *CATALOG_IDS]))
        for name in self.single_model_groups():
            (model,) = group(self.doc, name)
            self.assertEqual(await self.ask(name, [{"role": "user", "content": "hi"}]), model)
        # The fixture would escalate on a routed group; a single-model group ignores it.
        messages = json.loads(FIXTURE.read_text())["messages"]
        self.assertEqual(await self.ask("claude-haiku", messages), HAIKU)

    async def test_two_model_tier_groups_are_routed_like_the_routed_group(self) -> None:
        # Stage reads roles from declaration order: capable first, efficient second.
        escalation = json.loads(FIXTURE.read_text())["messages"]
        for name in ("simple", "standard"):
            capable, efficient = group(self.doc, name)
            self.assertEqual({await self.ask(name, PLAIN) for _ in range(REPEATS)}, {efficient}, name)
            self.assertEqual({await self.ask(name, escalation) for _ in range(REPEATS)}, {capable}, name)

    async def test_without_the_wrapper_stage_rejects_a_single_model_group(self) -> None:
        raw = StageRoutingPlugin(picker="efficient_first", confidence_threshold=0.5)
        router = Router(model_list=mock_model_list(self.doc), plugins=[raw])
        with self.assertRaisesRegex(ValueError, "exactly two unique"):
            await router.acompletion(model="complex", messages=[{"role": "user", "content": "hi"}])


class Fallbacks(ProfileRouter):
    """The shipped router_settings: a throttled or failing group hands the request to the next group."""

    profile = "stage"

    async def call(self, model: str, failing: dict[str, str], plugin=None):
        """Ask `model` with the groups in `failing` raising; return (model that answered or the error, lines)."""
        litellm.callbacks.append(metrics.METRICS)
        router = self.routed_by(plugin or self.plugin, failing, **router_settings(self.doc))
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            try:
                response = await router.acompletion(model=model, messages=[{"role": "user", "content": PROMPT}])
                answer = served(response)
                self.answered_group = response._hidden_params["additional_headers"].get("x-litellm-model-group")
            except Exception as error:  # the test asserts on the type
                answer = error
            await asyncio.wait_for(GLOBAL_LOGGING_WORKER.flush(), timeout=30)
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                lines = metric_lines(output.getvalue())
                if isinstance(answer, Exception) or any(line.get("status") == "success" for line in lines):
                    break
                await asyncio.sleep(0.05)
        text = output.getvalue()
        self.assertNotIn(PROMPT, text)
        return answer, metric_lines(text)

    def fallbacks(self, lines: list[dict]) -> list[tuple[str, int]]:
        return [(line["ModelGroup"], line["FallbackFailures"]) for line in lines if line["event"] == "llm_fallback"]

    def requests(self, lines: list[dict], status: str) -> list[dict]:
        return [line for line in lines if line["event"] == "llm_request" and line["status"] == status]

    def test_the_router_is_built_from_the_shipped_settings(self) -> None:
        settings = router_settings(self.doc)
        self.assertEqual(settings, {"fallbacks": [{"simple": ["standard"]}, {"standard": ["complex"]},
                                                  {"complex": ["standard"]}, {ROUTED: ["complex", "standard"]}],
                                    "num_retries": 2, "retry_after": 1, "allowed_fails": 3, "cooldown_time": 30})
        router = self.routed_by(self.plugin, **settings)
        self.assertEqual(router.fallbacks, settings["fallbacks"])
        self.assertEqual(router.num_retries, 2)

    async def test_a_healthy_group_answers_without_a_fallback(self) -> None:
        answer, lines = await self.call("simple", {})
        self.assertIn(answer, group(self.doc, "simple"))
        self.assertEqual(self.fallbacks(lines), [])
        (line,) = self.requests(lines, "success")
        self.assertEqual((line["ModelGroup"], line["Family"], line["Errors"]), ("simple", "nova", 0))
        # The catalog's EU prices: 10 prompt tokens and 20 completion tokens of the mock reply.
        params = next(e["litellm_params"] for e in self.doc["model_list"]
                      if e["litellm_params"]["model"].endswith(line["Model"]))
        self.assertAlmostEqual(line["CostUSD"], line["InputTokens"] * params["input_cost_per_token"]
                               + line["OutputTokens"] * params["output_cost_per_token"])
        self.assertGreater(line["CostUSD"], 0)

    async def test_a_throttled_simple_group_is_answered_by_standard(self) -> None:
        answer, lines = await self.call("simple", {"simple": THROTTLED})
        self.assertIn(answer, group(self.doc, "standard"))
        self.assertEqual(self.answered_group, "standard")
        self.assertEqual(self.fallbacks(lines), [("simple", 0)])
        failed = self.requests(lines, "failure")
        self.assertTrue(failed)
        for line in failed:
            self.assertEqual((line["ModelGroup"], line["Throttles"], line["Errors"], line["error_code"]),
                             ("simple", 1, 1, "429"))
            self.assertIn(line["Model"], [model.rsplit("/", 1)[-1] for model in group(self.doc, "simple")])
        (line,) = self.requests(lines, "success")
        self.assertEqual(line["ModelGroup"], "standard")
        # Every line of one request shares the trace ID.
        self.assertEqual(len({entry["trace_id"] for entry in lines if entry["event"] == "llm_request"}), 1)

    async def test_a_failing_standard_group_is_answered_by_complex(self) -> None:
        # The routed choice made for `standard` must not filter the single-model `complex` group.
        answer, lines = await self.call("standard", {"standard": SERVER_ERROR})
        self.assertEqual(answer, SONNET)
        self.assertEqual(self.answered_group, "complex")
        self.assertEqual(self.fallbacks(lines), [("standard", 0)])
        failed = self.requests(lines, "failure")
        self.assertEqual(len(failed), 3, "one call and the two retries of num_retries")
        for line in failed:
            self.assertEqual((line["ModelGroup"], line["Throttles"], line["Errors"], line["error_code"]),
                             ("standard", 0, 1, "500"))

    async def test_a_throttled_routed_group_is_answered_by_complex(self) -> None:
        for error in (THROTTLED, SERVER_ERROR):
            answer, lines = await self.call(ROUTED, {ROUTED: error})
            self.assertEqual(answer, SONNET, error)
            self.assertEqual(self.answered_group, "complex")
            self.assertEqual(self.fallbacks(lines), [(ROUTED, 0)])

    async def test_the_routed_group_reaches_its_second_fallback(self) -> None:
        answer, lines = await self.call(ROUTED, {ROUTED: THROTTLED, "complex": SERVER_ERROR})
        self.assertIn(answer, group(self.doc, "standard"))
        self.assertEqual(self.answered_group, "standard")
        self.assertIn((ROUTED, 0), self.fallbacks(lines))

    async def test_a_failing_complex_group_is_answered_by_standard(self) -> None:
        answer, lines = await self.call("complex", {"complex": THROTTLED})
        self.assertIn(answer, group(self.doc, "standard"))
        self.assertEqual(self.fallbacks(lines), [("complex", 0)])

    async def test_a_request_that_fails_everywhere_counts_a_fallback_failure(self) -> None:
        failing = {"simple": SERVER_ERROR, "standard": SERVER_ERROR, "complex": SERVER_ERROR}
        answer, lines = await self.call("simple", failing)
        self.assertIsInstance(answer, litellm.InternalServerError)
        self.assertIn(("simple", 1), self.fallbacks(lines))
        self.assertEqual(self.requests(lines, "success"), [])
        self.assertEqual({line["ModelGroup"] for line in self.requests(lines, "failure")},
                         {"simple", "standard", "complex"})

    async def test_throttling_everywhere_fails_the_request_and_counts_the_throttles(self) -> None:
        # A 429 cools the deployment down at once. A retry that Stage sends to the
        # same deployment then finds no deployment left, and that error (not the
        # 429) is what moves the request on to the next group.
        failing = {"simple": THROTTLED, "standard": THROTTLED, "complex": THROTTLED}
        answer, lines = await self.call("simple", failing)
        self.assertIsInstance(answer, Exception)
        self.assertIn(("simple", 1), self.fallbacks(lines))
        self.assertEqual(self.requests(lines, "success"), [])
        throttled = self.requests(lines, "failure")
        self.assertGreaterEqual(len(throttled), 3)
        self.assertTrue(all(line["Throttles"] == 1 for line in throttled), throttled)

    async def test_a_pinned_group_has_no_fallback(self) -> None:
        answer, lines = await self.call("claude-haiku", {"claude-haiku": THROTTLED})
        self.assertIsInstance(answer, litellm.RateLimitError)
        self.assertEqual(self.fallbacks(lines), [])
        self.assertTrue(all(line["Model"] == "eu.anthropic.claude-haiku-5-5" and line["Throttles"] == 1
                            for line in self.requests(lines, "failure")), lines)

    async def test_the_random_profile_falls_back_the_same_way(self) -> None:
        plugin = MultiCandidateRouting(load_routing_plugin(PROFILES / "random" / "switchyard.toml"))
        for _ in range(4):  # either candidate may have been picked before the fallback
            answer, lines = await self.call(ROUTED, {ROUTED: THROTTLED}, plugin)
            self.assertEqual(answer, SONNET)
            self.assertEqual(self.fallbacks(lines), [(ROUTED, 0)])

    async def test_the_metrics_fallback_hooks_fire(self) -> None:
        events = []

        class Recording(metrics.GatewayMetrics):
            async def log_success_fallback_event(self, original_model_group, kwargs, original_exception):
                events.append(("success", original_model_group, type(original_exception).__name__))

            async def log_failure_fallback_event(self, original_model_group, kwargs, original_exception):
                events.append(("failure", original_model_group, type(original_exception).__name__))

        litellm.callbacks.append(Recording())
        await self.call("simple", {"simple": SERVER_ERROR})
        self.assertEqual(events, [("success", "simple", "InternalServerError")])
        events.clear()
        await self.call("complex", {"complex": SERVER_ERROR, "standard": SERVER_ERROR})
        self.assertIn(("failure", "complex", "InternalServerError"), events)

    async def test_a_stale_candidate_list_is_dropped_only_when_this_group_was_not_narrowed(self) -> None:
        stale = {"routing_plugin_signals": {"switchyard_gateway": {"narrowed": False}},
                 NARROWED_CANDIDATES: [NOVA_PRO]}
        kwargs = {"metadata": dict(stale)}
        deployments = [{"litellm_params": {"model": SONNET}}]
        self.assertIs(await self.plugin.async_filter_deployments("complex", deployments, None, kwargs), deployments)
        self.assertNotIn(NARROWED_CANDIDATES, kwargs["metadata"])
        fresh = {"litellm_metadata": {"routing_plugin_signals": {"switchyard_gateway": {"narrowed": True}},
                                      NARROWED_CANDIDATES: [HAIKU]}}
        await self.plugin.async_filter_deployments(ROUTED, deployments, None, fresh)
        self.assertEqual(fresh["litellm_metadata"][NARROWED_CANDIDATES], [HAIKU])
        # Another plugin's list, with no signal from this wrapper, is left alone.
        foreign = {"metadata": {NARROWED_CANDIDATES: [HAIKU]}}
        await self.plugin.async_filter_deployments(ROUTED, deployments, None, foreign)
        self.assertEqual(foreign["metadata"][NARROWED_CANDIDATES], [HAIKU])
        self.assertIs(await self.plugin.async_filter_deployments(ROUTED, deployments, None, None), deployments)


class RequestBodyCredentials(unittest.IsolatedAsyncioTestCase):
    """The wrapper's proxy pre-call hook rejects caller credentials before routing."""

    def setUp(self) -> None:
        self.plugin = MultiCandidateRouting(load_routing_plugin(PROFILES / "stage" / "switchyard.toml"))

    async def hook(self, body: dict):
        return await self.plugin.async_pre_call_hook(
            user_api_key_dict=UserAPIKeyAuth(),
            cache=DualCache(),
            data={"model": ROUTED, "messages": PLAIN, **body},
            call_type="completion",
        )

    def test_the_proxy_dispatches_the_hook(self) -> None:
        # The proxy runs async_pre_call_hook only when the registered object's own class defines it.
        self.assertIn("async_pre_call_hook", vars(MultiCandidateRouting))

    async def test_plain_requests_and_accepted_overrides_pass(self) -> None:
        self.assertIsNone(await self.hook({}))
        self.assertIsNone(await self.hook({"aws_region_name": "eu-west-1", "extra_headers": {"x-id": "1"}}))
        self.assertIsNone(await self.hook({"headers": {"x-id": "1"}, "provider_specific_header": [
            {"custom_llm_provider": "bedrock", "extra_headers": {"x-id": "1"}}]}))
        # Fallback chains of model names, and a tool schema that describes an api_key parameter, are content.
        self.assertIsNone(await self.hook({"fallbacks": ["claude-sonnet", {ROUTED: ["claude-sonnet"]}]}))
        self.assertIsNone(await self.hook({"tools": [{"type": "function", "function": {
            "name": "connect", "parameters": {"type": "object", "properties": {"api_key": {"type": "string"}}}}}]}))

    async def test_body_credentials_get_http_400(self) -> None:
        bearer = {"Authorization": "Bearer caller-key-placeholder"}
        for body in (
            {"api_key": "caller-key-placeholder"},
            {"aws_access_key_id": "caller-id-placeholder", "aws_secret_access_key": "caller-secret-placeholder"},
            {"aws_session_token": "caller-token-placeholder"},
            {"extra_body": {"api_key": "caller-key-placeholder"}},
            {"extra_headers": {"authorization": "Bearer caller-key-placeholder"}},
            # LiteLLM merges these two into the same outbound header dict as extra_headers.
            {"headers": bearer},
            {"provider_specific_header": {"custom_llm_provider": "bedrock", "extra_headers": bearer}},
            {"provider_specific_header": [{"custom_llm_provider": "bedrock", "extra_headers": bearer}]},
            # dict() accepts a list of [name, value] pairs as a header container too.
            {"extra_headers": [["Authorization", "Bearer caller-key-placeholder"]]},
            {"headers": [["authorization", "Bearer caller-key-placeholder"]]},
            # The router merges a fallback dict target into the call with kwargs.update().
            {"fallbacks": [{ROUTED: [{"model": ROUTED, "api_key": "caller-key-placeholder"}]}]},
            {"context_window_fallbacks": [{"model": ROUTED, "aws_access_key_id": "caller-id-placeholder"}]},
            {"content_policy_fallbacks": [{ROUTED: [{"model": ROUTED, "extra_headers": bearer}]}]},
        ):
            with self.assertRaises(HTTPException) as rejected:
                await self.hook(body)
            self.assertEqual(rejected.exception.status_code, 400, body)
            self.assertIn("Rejected Request", str(rejected.exception.detail), body)


class RandomProfile(ProfileRouter):
    profile = "random"

    async def test_selections_stay_in_the_pool_and_vary(self) -> None:
        pool = group(self.doc, ROUTED)
        picks = [await self.ask(ROUTED, [{"role": "user", "content": f"request {i}"}]) for i in range(30)]
        self.assertTrue(set(picks) <= set(pool), picks)
        self.assertGreater(len(set(picks)), 1, picks)

    async def test_switchyard_weights_decide_the_pick(self) -> None:
        pool = group(self.doc, ROUTED)
        weights = [0] * (len(pool) - 1) + [1]
        router = self.routed_by(MultiCandidateRouting(RandomRoutingPlugin(weights=weights)))
        last = pool[-1]
        picks = [await self.ask(ROUTED, [{"role": "user", "content": f"request {i}"}], router) for i in range(20)]
        self.assertEqual(set(picks), {last}, picks)

    async def test_tier_groups_stay_inside_their_own_models(self) -> None:
        for name in ("simple", "standard"):
            picks = {await self.ask(name, [{"role": "user", "content": f"request {i}"}]) for i in range(20)}
            self.assertTrue(picks <= set(group(self.doc, name)), (name, picks))

    async def test_single_model_groups_pass_through_to_their_one_model(self) -> None:
        for name in self.single_model_groups():
            (model,) = group(self.doc, name)
            self.assertEqual(await self.ask(name, [{"role": "user", "content": "hi"}]), model)


class MetricsCallback(unittest.TestCase):
    def test_the_registered_object_is_a_litellm_custom_logger(self) -> None:
        from litellm.integrations.custom_logger import CustomLogger

        self.assertIsInstance(metrics.METRICS, CustomLogger)
        self.assertIsInstance(metrics.METRICS, metrics.GatewayMetrics)
        for hook in ("async_log_success_event", "async_log_failure_event",
                     "log_success_fallback_event", "log_failure_fallback_event"):
            self.assertIn(hook, vars(metrics.GatewayMetrics))
            self.assertTrue(hasattr(CustomLogger, hook), f"LiteLLM no longer calls {hook}")


MASTER_KEY = "sk-in-image-test-master-key"
ROLE_CLAIM = "https://id.uat.afreximbank.net/roles"
ROLE_MAPPING_ENVIRONMENT = {
    # Dots are escaped because LiteLLM reads a dotted name as a path into the payload.
    "GENERIC_ROLE_MAPPINGS_GROUP_CLAIM": r"https://id\.uat\.afreximbank\.net/roles",
    "GENERIC_ROLE_MAPPINGS_ROLES": '{"proxy_admin": ["LLM_GATEWAY_ADMIN"]}',
    "GENERIC_ROLE_MAPPINGS_DEFAULT_ROLE": "internal_user_viewer",
}


class ProxyAuthentication(unittest.TestCase):
    """The LiteLLM proxy application on the resolved catalog, through FastAPI's TestClient.

    No database and no network: a call that got past authentication to Bedrock
    would fail to find credentials, so nothing here can reach a model.
    """

    @classmethod
    def setUpClass(cls) -> None:
        from fastapi.testclient import TestClient

        cls.stack = contextlib.ExitStack()
        cls.addClassCleanup(cls.stack.close)
        directory = Path(cls.stack.enter_context(tempfile.TemporaryDirectory()))
        cls.stack.callback(restore_callbacks, callback_snapshot())
        cls.stack.enter_context(mock.patch.dict(os.environ, {
            "LITELLM_MASTER_KEY": MASTER_KEY,
            "AWS_REGION": "eu-west-1",
            "SWITCHYARD_LITELLM_CONFIG": str(PROFILES / "stage" / "switchyard.toml"),
            "CONFIG_FILE_PATH": str(directory / "litellm.resolved.yaml"),
            "LITELLM_LOCAL_MODEL_COST_MAP": "True",
            **ROLE_MAPPING_ENVIRONMENT,
        }))
        for name in ("DATABASE_URL", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE"):
            os.environ.pop(name, None)
        with contextlib.redirect_stdout(io.StringIO()):
            code = catalog.main(["catalog.py", str(CATALOG), str(directory / "litellm.resolved.yaml")])
        assert code == 0, "the shipped catalog must resolve"
        from litellm.proxy import proxy_server

        cls.proxy_server = proxy_server
        with contextlib.redirect_stdout(io.StringIO()):  # the start banner
            cls.client = cls.stack.enter_context(TestClient(proxy_server.app))

    def setUp(self) -> None:
        # Keep the metrics lines of these requests out of the test report.
        self.stdout = io.StringIO()
        redirect = contextlib.redirect_stdout(self.stdout)
        redirect.__enter__()
        self.addCleanup(redirect.__exit__, None, None, None)

    def post(self, path: str, body: dict | None = None, key: str | None = None, **overrides):
        payload = {"model": ROUTED, "max_tokens": 8, "messages": PLAIN, **(body or {}), **overrides}
        headers = {"Authorization": f"Bearer {key}"} if key else {}
        return self.client.post(path, json=payload, headers=headers)

    def test_the_proxy_started_on_the_resolved_catalog_with_the_master_key(self) -> None:
        self.assertEqual(self.proxy_server.master_key, MASTER_KEY)
        self.assertIsNone(self.proxy_server.prisma_client)
        names = {deployment["model_name"] for deployment in self.proxy_server.llm_router.model_list}
        self.assertEqual(names, {*TIERS, ROUTED, *CATALOG_IDS})
        self.assertEqual(len(self.proxy_server.llm_router.model_list), len(load_catalog()["model_list"]))
        self.assertEqual(self.proxy_server.llm_router.fallbacks, load_catalog()["router_settings"]["fallbacks"])
        registered = [type(callback).__name__ for callback in litellm.callbacks]
        self.assertIn("MultiCandidateRouting", registered)
        self.assertIn("GatewayMetrics", registered)

    def test_liveliness_answers_without_a_key(self) -> None:
        response = self.client.get("/health/liveliness")
        self.assertEqual(response.status_code, 200)
        self.assertIn("alive", response.text)

    def test_inference_without_a_key_is_rejected(self) -> None:
        for path in ("/v1/chat/completions", "/chat/completions", "/v1/messages"):
            response = self.post(path)
            self.assertEqual(response.status_code, 401, path)
            self.assertIn("No api key passed in", response.text)
            self.assertNotIn("x-litellm-model-name", response.headers)

    def test_other_routes_without_a_key_are_rejected(self) -> None:
        # /health calls every model when it is given a key; without one it must stop here.
        for path in ("/v1/models", "/health", "/key/list", "/model/info", "/spend/logs"):
            self.assertEqual(self.client.get(path).status_code, 401, path)
        self.assertEqual(self.post("/key/generate").status_code, 401)

    def test_a_wrong_key_is_rejected(self) -> None:
        for key in ("sk-wrong", MASTER_KEY + "x", "Bearer", "sk-"):
            response = self.post("/v1/chat/completions", key=key)
            # Without a database, an unknown key cannot be looked up: 400 or 401, never an answer.
            self.assertIn(response.status_code, (400, 401), key)
            self.assertNotIn("choices", response.text)
            self.assertEqual(self.client.get("/v1/models", headers={"Authorization": f"Bearer {key}"}).status_code
                             in (400, 401), True, key)

    def test_the_master_key_lists_the_catalog_groups(self) -> None:
        response = self.client.get("/v1/models", headers={"Authorization": f"Bearer {MASTER_KEY}"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(sorted(entry["id"] for entry in response.json()["data"]),
                         sorted([*TIERS, ROUTED, *CATALOG_IDS]))

    def test_the_request_guard_runs_for_an_authenticated_request(self) -> None:
        for path in ("/v1/chat/completions", "/v1/messages"):
            response = self.post(path, key=MASTER_KEY, api_key="caller-key-placeholder")
            self.assertEqual(response.status_code, 400, path)
            self.assertIn(REJECTION.format(field="api_key"), response.text)

    def test_a_model_outside_the_catalog_is_refused(self) -> None:
        for model in ("gpt-4o", "eu.anthropic.claude-sonnet-5-5", "bedrock/eu.amazon.nova-lite-v1:0",
                      "bedrock/converse/eu.amazon.nova-premier-v1:0", "bedrock/converse/us.anthropic.claude-sonnet-5-5",
                      "bedrock/converse/anthropic.claude-sonnet-5-5"):
            response = self.post("/v1/chat/completions", key=MASTER_KEY, model=model)
            self.assertEqual(response.status_code, 400, model)
            self.assertIn("Invalid model name", response.text)

    def test_an_authenticated_request_gets_as_far_as_the_missing_aws_credentials(self) -> None:
        # Offline proof that authentication and routing passed: the Bedrock call has no credentials.
        response = self.post("/v1/chat/completions", key=MASTER_KEY, model="nova-lite")
        self.assertEqual(response.status_code, 401)
        self.assertIn("Unable to locate credentials", response.text)
        # The routed group walks its fallback chain first, and every group fails the same way.
        response = self.post("/v1/chat/completions", key=MASTER_KEY, model=ROUTED)
        self.assertGreaterEqual(response.status_code, 400)
        self.assertNotIn("choices", response.text)
        # LiteLLM also accepts the exact model string of a catalog deployment as a name.
        response = self.post("/v1/chat/completions", key=MASTER_KEY, model=NOVA_LITE)
        self.assertIn("Unable to locate credentials", response.text)

    def test_a_refused_request_is_measured_without_the_caller_text(self) -> None:
        marker = "zzz-caller-model-text"
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(self.post("/v1/chat/completions", model=marker,
                                       messages=[{"role": "user", "content": PROMPT}]).status_code, 401)
            self.assertEqual(self.post("/v1/chat/completions", key=MASTER_KEY, model=marker + "-2",
                                       messages=[{"role": "user", "content": PROMPT}]).status_code, 400)
            deadline = time.monotonic() + 10
            while len(metric_lines(output.getvalue())) < 2 and time.monotonic() < deadline:
                time.sleep(0.05)
        lines = metric_lines(output.getvalue())
        self.assertEqual(len(lines), 2, output.getvalue()[-2000:])
        for line in lines:
            self.assertEqual((line["status"], line["Errors"], line["ModelGroup"], line["Model"], line["Family"]),
                             ("failure", 1, "unknown", "unknown", "other"))
            self.assertNotIn(marker, json.dumps(line))
            self.assertNotIn(PROMPT, json.dumps(line))

    def role_for(self, userinfo: dict) -> LitellmUserRoles | None:
        from litellm.proxy.management_endpoints import ui_sso

        mappings = asyncio.run(ui_sso._setup_role_mappings())
        self.assertIsNotNone(mappings, "GENERIC_ROLE_MAPPINGS_ROLES was not read")
        # The function the generic SSO callback runs on the userinfo payload.
        user = ui_sso.generic_response_convertor(
            response=userinfo, jwt_handler=self.proxy_server.jwt_handler, role_mappings=mappings)
        return user.user_role

    def test_role_mappings_are_read_from_the_environment(self) -> None:
        from litellm.proxy.management_endpoints import ui_sso

        mappings = asyncio.run(ui_sso._setup_role_mappings())
        self.assertEqual(mappings.provider, "generic")
        self.assertEqual(mappings.group_claim, ROLE_MAPPING_ENVIRONMENT["GENERIC_ROLE_MAPPINGS_GROUP_CLAIM"])
        self.assertEqual(mappings.default_role, LitellmUserRoles.INTERNAL_USER_VIEW_ONLY)
        self.assertEqual(mappings.roles, {LitellmUserRoles.PROXY_ADMIN: ["LLM_GATEWAY_ADMIN"]})

    def test_the_admin_role_claim_maps_to_proxy_admin(self) -> None:
        base = {"sub": "auth0|admin", "email": "Admin@afreximbank.com"}
        self.assertEqual(self.role_for({**base, ROLE_CLAIM: ["LLM_GATEWAY_ADMIN"]}), LitellmUserRoles.PROXY_ADMIN)
        self.assertEqual(self.role_for({**base, ROLE_CLAIM: ["STAFF", "LLM_GATEWAY_ADMIN"]}),
                         LitellmUserRoles.PROXY_ADMIN)
        self.assertEqual(LitellmUserRoles.PROXY_ADMIN.value, "proxy_admin")

    def test_a_payload_without_the_admin_role_maps_to_the_viewer_role(self) -> None:
        base = {"sub": "auth0|staff", "email": "staff@afreximbank.com"}
        for userinfo in (
            base,
            {**base, ROLE_CLAIM: []},
            {**base, ROLE_CLAIM: ["STAFF"]},
            {**base, ROLE_CLAIM: ["llm_gateway_admin"]},  # role names are case-sensitive
            {**base, "roles": ["LLM_GATEWAY_ADMIN"]},  # another claim does not count
            {**base, "role": "proxy_admin"},  # the user cannot name a LiteLLM role itself
            {**base, "https://id": {"uat": {"afreximbank": {"net/roles": ["LLM_GATEWAY_ADMIN"]}}}},
        ):
            self.assertEqual(self.role_for(userinfo), LitellmUserRoles.INTERNAL_USER_VIEW_ONLY, userinfo)
        self.assertEqual(LitellmUserRoles.INTERNAL_USER_VIEW_ONLY.value, "internal_user_viewer")

    def test_an_unescaped_claim_name_would_not_find_the_roles(self) -> None:
        # Why scripts/auth0-setup.sh escapes the dots of the claim name.
        from litellm.proxy.management_endpoints import ui_sso

        with mock.patch.dict(os.environ, {"GENERIC_ROLE_MAPPINGS_GROUP_CLAIM": ROLE_CLAIM}):
            mappings = asyncio.run(ui_sso._setup_role_mappings())
        user = ui_sso.generic_response_convertor(
            response={"sub": "auth0|admin", "email": "admin@afreximbank.com", ROLE_CLAIM: ["LLM_GATEWAY_ADMIN"]},
            jwt_handler=self.proxy_server.jwt_handler, role_mappings=mappings)
        self.assertEqual(user.user_role, LitellmUserRoles.INTERNAL_USER_VIEW_ONLY)


if __name__ == "__main__":
    unittest.main()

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
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import time
import tomllib
import unittest
from unittest import mock

from fastapi import HTTPException
import litellm
from litellm import Router
from litellm.caching.caching import DualCache
from litellm.litellm_core_utils.logging_worker import GLOBAL_LOGGING_WORKER
from litellm.proxy._types import LitellmUserRoles, UserAPIKeyAuth
from litellm.proxy.auth.jwt import ClaimReading
from switchyard_gateway import MultiCandidateRouting, catalog, metrics, ocr, ocr_guard, ui_settings
from switchyard_gateway.plugin import NARROWED_CANDIDATES
from switchyard_gateway.request_guard import REJECTION
from switchyard_litellm import StageRoutingPlugin
from switchyard_litellm.configuration.loader import load_routing_plugin
from switchyard_litellm.plugins.random_routing_plugin import RandomRoutingPlugin
import yaml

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
# The optional wildcard group on Vertex AI, served only with a service-account key.
GEMINI_GROUP = "gemini/gemini-*"
GEMINI_BARE_GROUP = "gemini-*"
GEMINI_GROUPS = (GEMINI_GROUP, GEMINI_BARE_GROUP)
GEMINI_MODEL = "vertex_ai/gemini-*"
# The pinned Gemini models and the location each runs in; None is VERTEXAI_LOCATION.
GEMINI_PINNED = {"gemini-2.5-flash": None, "gemini-2.5-flash-lite": None, "gemini-2.5-pro": None,
                 "gemini-3.1-flash-lite": "eu", "gemini-3.5-flash": "eu", "gemini-3.5-flash-lite": "eu",
                 "gemini-3.7-flash": "eu", "gemini-3.8-flash": "eu", "gemini-3-flash-preview": "global",
                 "gemini-3.1-pro-preview": "global", "gemini-3.6-flash": "global"}
# Each under both of its names, in catalog order.
GEMINI_PINNED_GROUPS = tuple(group for name in GEMINI_PINNED for group in (name, "gemini/" + name))
OCR_GROUP = "afxm-ocr"
OCR_MODEL = "vertex_ai/mistral-ocr-2505"
# OCR is on by default and needs the Google key; OCR_ENABLED=false switches it off.
OCR_NO_KEY = {"enabled": False, "reason": "GOOGLE_CREDENTIALS_JSON is empty", "max_file_mb": 15, "max_pages": 100}
OCR_OFF = {"enabled": False, "reason": "OCR_ENABLED is false", "max_file_mb": 15, "max_pages": 100}
# One wildcard group per Bedrock family: "bedrock/<EU inference profile ID>" calls that profile.
CLAUDE_ANY = "bedrock/eu.anthropic.claude-*"
NOVA_ANY = "bedrock/eu.amazon.nova-*"
OPEN_PREFIX = "bedrock/"
# An obviously fake service-account key. Nothing parses it or signs with it: no call leaves the container.
FAKE_GOOGLE_KEY = {"type": "service_account", "project_id": "fake-project-for-tests",
                   "client_email": "fake-robot@fake-project-for-tests.iam.gserviceaccount.com",
                   "private_key": "NOT-A-REAL-PRIVATE-KEY-for-tests-only"}
FAKE_GOOGLE_CREDENTIALS = json.dumps(FAKE_GOOGLE_KEY)


def load_catalog() -> dict:
    return yaml.safe_load(CATALOG.read_text())


def is_gemini(entry: dict) -> bool:
    return entry["model_info"].get("catalog_family") == "gemini"


def is_gemini_wildcard(entry: dict) -> bool:
    return is_gemini(entry) and entry["model_name"] in GEMINI_GROUPS


def gemini_location(entry: dict, default: str) -> str:
    """Where a Gemini entry runs: its pinned location, or the default one."""
    return GEMINI_PINNED.get(entry["litellm_params"]["model"].removeprefix("vertex_ai/")) or default


def is_ocr(entry: dict) -> bool:
    return entry["model_info"].get("catalog_family") == "ocr"


def is_embedding(entry: dict) -> bool:
    return entry["model_info"].get("catalog_family") == "embedding"


def is_open(entry: dict) -> bool:
    """A `bedrock/<ID>` chat group: one listed model, or a wildcard."""
    return entry["model_name"].startswith(OPEN_PREFIX) and not is_embedding(entry)


def is_wildcard(entry: dict) -> bool:
    return is_open(entry) and "*" in entry["model_name"]


# The unpriced Bedrock groups of the shipped catalog: one per listed model, then one wildcard per ID prefix.
OPEN_GROUPS = tuple(e["model_name"] for e in load_catalog()["model_list"] if is_open(e) and not is_wildcard(e))
WILDCARD_GROUPS = tuple(e["model_name"] for e in load_catalog()["model_list"] if is_wildcard(e))
BEDROCK_ID_GROUPS = (*OPEN_GROUPS, *WILDCARD_GROUPS)
# The embedding models of POST /v1/embeddings: called by ID, never a chat group.
EMBEDDING_GROUPS = tuple(e["model_name"] for e in load_catalog()["model_list"] if is_embedding(e))
OPEN_IDS = tuple(e["model_info"]["catalog_id"] for e in load_catalog()["model_list"] if is_open(e))
EMBEDDING_IDS = tuple(e["model_info"]["catalog_id"] for e in load_catalog()["model_list"] if is_embedding(e))


def is_vertex(entry: dict) -> bool:
    return is_gemini(entry) or is_ocr(entry)


def chat_catalog() -> dict:
    """The shipped catalog without the OCR entry, which no chat call may reach."""
    doc = load_catalog()
    doc["model_list"] = [entry for entry in doc["model_list"] if not is_ocr(entry)]
    return doc


def resolved_catalog(sso: bool = False) -> dict:
    """What catalog.main writes with no Google key: the Bedrock entries, and the login policy applied."""
    doc = load_catalog()
    doc["model_list"] = [entry for entry in doc["model_list"] if not is_vertex(entry)]
    doc["general_settings"]["disable_env_credential_login"] = sso
    return doc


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
        self.doc = chat_catalog()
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
        for name in ("stage", "random", "capable-first"):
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
        self.assertEqual({e["model_name"] for e in doc["model_list"]},
                         {*TIERS, ROUTED, *CATALOG_IDS, *BEDROCK_ID_GROUPS, *EMBEDDING_GROUPS, *GEMINI_PINNED_GROUPS,
                          *GEMINI_GROUPS, OCR_GROUP})
        self.assertEqual(doc["router_settings"]["fallbacks"], [
            {"simple": ["standard"]}, {"standard": ["complex"]}, {"complex": ["standard"]},
            {ROUTED: ["complex", "standard"]}])
        bedrock = [entry for entry in doc["model_list"] if not is_vertex(entry) and not is_embedding(entry)]
        self.assertEqual(len(bedrock), len(doc["model_list"]) - 3 - len(GEMINI_PINNED_GROUPS) - len(EMBEDDING_GROUPS))
        self.assertEqual(len(EMBEDDING_GROUPS), 3)
        priced = [entry for entry in bedrock if not is_open(entry)]
        self.assertEqual(len(priced), len(bedrock) - len(BEDROCK_ID_GROUPS))
        self.assertEqual(len(priced), 12)
        for entry in priced:
            self.assertGreater(entry["litellm_params"]["input_cost_per_token"], 0)
            self.assertGreater(entry["litellm_params"]["output_cost_per_token"], entry["litellm_params"]["input_cost_per_token"])

    def test_the_catalog_holds_one_wildcard_group_per_allowed_id_prefix(self) -> None:
        doc = load_catalog()
        self.assertEqual([entry for entry in doc["model_list"] if is_wildcard(entry)][:2], [
            {"model_name": CLAUDE_ANY,
             "litellm_params": {"model": "bedrock/converse/eu.anthropic.claude-*", "aws_region_name": "os.environ/AWS_REGION"},
             "model_info": {"catalog_id": "claude-any", "catalog_family": "claude"}},
            {"model_name": NOVA_ANY,
             "litellm_params": {"model": "bedrock/converse/eu.amazon.nova-*", "aws_region_name": "os.environ/AWS_REGION"},
             "model_info": {"catalog_id": "nova-any", "catalog_family": "nova"}}])
        self.assertEqual(WILDCARD_GROUPS, tuple(catalog.BEDROCK_WILDCARDS))
        self.assertEqual(len(WILDCARD_GROUPS), 19)
        for entry in doc["model_list"]:
            if is_wildcard(entry):
                model, family = catalog.BEDROCK_WILDCARDS[entry["model_name"]]
                self.assertEqual((entry["litellm_params"], entry["model_info"]["catalog_family"]),
                                 ({"model": model, "aws_region_name": "os.environ/AWS_REGION"}, family))
        # Never a US profile, a whole vendor, or a whole geography.
        self.assertNotRegex(json.dumps(WILDCARD_GROUPS), r"bedrock/(us|apac)\.|bedrock/\*|\.\*")
        # Never a fallback source or target.
        self.assertNotIn("*", json.dumps(doc["router_settings"]["fallbacks"]))

    def test_the_catalog_names_each_listed_bedrock_model_in_its_own_group(self) -> None:
        doc = load_catalog()
        self.assertEqual(len(OPEN_GROUPS), 59)
        self.assertEqual(len(set(OPEN_GROUPS)), 59)
        for entry in doc["model_list"]:
            if not is_open(entry) or is_wildcard(entry):
                continue
            bedrock_id = entry["model_name"].removeprefix(OPEN_PREFIX)
            self.assertEqual(entry["litellm_params"], {"model": "bedrock/converse/" + bedrock_id,
                                                       "aws_region_name": "os.environ/AWS_REGION"})
            self.assertEqual(sorted(entry["model_info"]), ["catalog_family", "catalog_id"])
            self.assertEqual(entry["model_info"]["catalog_family"],
                             catalog.BEDROCK_PREFIXES[catalog.bedrock_prefix(bedrock_id)])
            # The metrics callback reports the same family, and where the model runs.
            self.assertEqual(metrics.family(entry["litellm_params"]["model"]), entry["model_info"]["catalog_family"])
            self.assertEqual(metrics.region(entry["litellm_params"]["model"]), catalog.region_of(bedrock_id))
        self.assertEqual(len(set(OPEN_IDS)), len(OPEN_IDS))
        # The models that run outside the EU: global.* profiles of families with no EU profile.
        outside = sorted({name.split(".")[1] + "." + name.split(".")[2].split("-")[0]
                          for name in OPEN_GROUPS if name.startswith("bedrock/global.")})
        self.assertEqual(outside, ["amazon.ergo", "moonshotai.kimi", "openai.gpt", "xai.grok", "zai.glm"])
        self.assertNotRegex(json.dumps(OPEN_GROUPS), r"bedrock/us\.|embed|voxtral|safeguard|twelvelabs")
        self.assertNotIn(OPEN_PREFIX, json.dumps(doc["router_settings"]["fallbacks"]))

    def test_the_catalog_holds_one_optional_gemini_wildcard_and_keeps_env_login_off(self) -> None:
        doc = load_catalog()
        # Two groups on one model: gemini/<model>, and the bare <model> that LiteLLM lists.
        self.assertEqual([entry for entry in doc["model_list"] if is_gemini_wildcard(entry)], [{
            "model_name": name,
            "litellm_params": {"model": GEMINI_MODEL, "vertex_credentials": "os.environ/GOOGLE_CREDENTIALS_JSON"},
            "model_info": {"catalog_id": "gemini", "catalog_family": "gemini"}} for name in GEMINI_GROUPS])
        # Before them, each verified model under both of its names, with the location that serves it.
        self.assertEqual([entry for entry in doc["model_list"] if is_gemini(entry) and not is_gemini_wildcard(entry)], [{
            "model_name": group,
            "litellm_params": {"model": "vertex_ai/" + name, "vertex_credentials": "os.environ/GOOGLE_CREDENTIALS_JSON",
                               **({"vertex_location": location} if location else {})},
            "model_info": {"catalog_id": "gemini", "catalog_family": "gemini"}}
            for name, location in GEMINI_PINNED.items() for group in (name, "gemini/" + name)])
        self.assertEqual((catalog.GEMINI_GROUPS, catalog.GEMINI_MODEL), (GEMINI_GROUPS, GEMINI_MODEL))
        # As written, the file allows no UI_USERNAME/UI_PASSWORD or master-key login to the Admin UI.
        self.assertIs(doc["general_settings"]["disable_env_credential_login"], True)
        self.assertIs(doc["general_settings"]["store_model_in_db"], False)

    def test_the_catalog_holds_one_optional_ocr_group_on_vertex_ai_priced_per_page(self) -> None:
        doc = load_catalog()
        (entry,) = [entry for entry in doc["model_list"] if is_ocr(entry)]
        self.assertEqual(entry, {
            "model_name": OCR_GROUP,
            "litellm_params": {"model": OCR_MODEL, "vertex_credentials": "os.environ/GOOGLE_CREDENTIALS_JSON",
                               "timeout": 120, "ocr_cost_per_page": 0.0005},
            "model_info": {"catalog_id": OCR_GROUP, "catalog_family": "ocr", "mode": "ocr",
                           "ocr_cost_per_page": 0.0005}})
        self.assertEqual((catalog.OCR_GROUP, catalog.OCR_MODELS, ocr_guard.OCR_GROUP), (OCR_GROUP, (OCR_MODEL,), OCR_GROUP))
        # The price is the one LiteLLM's bundled map has for the model, and the map knows it as an OCR model.
        known = litellm.model_cost[OCR_MODEL]
        self.assertEqual((known["mode"], known["litellm_provider"], known["ocr_cost_per_page"]),
                         ("ocr", "vertex_ai", entry["litellm_params"]["ocr_cost_per_page"]))
        # Provider allowlist: LiteLLM has OCR routes for other providers; none is in the catalog.
        providers = {e["litellm_params"]["model"].split("/", 1)[0] for e in doc["model_list"]}
        self.assertEqual(providers, {"bedrock", "vertex_ai"})
        # OCR never falls back, and nothing falls back to it.
        fallbacks = json.dumps(doc["router_settings"]["fallbacks"])
        self.assertNotIn(OCR_GROUP, fallbacks)
        self.assertNotIn("default_fallbacks", doc["router_settings"])
        for name in catalog.OPTIONAL_FALLBACK_LISTS:
            self.assertNotIn(OCR_GROUP, json.dumps(doc["router_settings"][name]))

    def test_a_broken_catalog_is_refused(self) -> None:
        doc = load_catalog()
        # The shipped file shares one mapping per catalog entry through YAML aliases.
        doc["model_list"][0]["litellm_params"]["model"] = "bedrock/converse/us.amazon.nova-lite-v1:0"
        problems = catalog.validate(doc)
        self.assertTrue(any("a nova model must have an ID that starts with eu.amazon.nova-" in problem
                            for problem in problems), problems)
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
        self.assertEqual(sorted(line["catalog"]), sorted([*CATALOG_IDS, *OPEN_IDS, *EMBEDDING_IDS]))
        self.assertEqual(line["groups"], sorted({*TIERS, ROUTED, *CATALOG_IDS, *BEDROCK_ID_GROUPS, *EMBEDDING_GROUPS}))
        self.assertEqual(line["catalog"]["global-openai-gpt-5-4"], {"model": "bedrock/converse/global.openai.gpt-5.4",
                                                                    "family": "openai", "tier": None, "region": "global"})
        self.assertEqual(line["catalog"]["qwen-qwen3-32b-v1-0"], {"model": "bedrock/converse/qwen.qwen3-32b-v1:0",
                                                                  "family": "qwen", "tier": None, "region": "eu"})
        self.assertEqual(line["catalog"]["claude-any"], {"model": "bedrock/converse/eu.anthropic.claude-*",
                                                         "family": "claude", "tier": None, "region": "eu"})
        self.assertEqual(line["catalog"]["nova-any"], {"model": "bedrock/converse/eu.amazon.nova-*",
                                                       "family": "nova", "tier": None, "region": "eu"})
        # No anchor and no alias: LiteLLM adds an ID to each model_info it loads,
        # so two deployments must not share one mapping.
        for token in yaml.scan(resolved):
            self.assertNotIsInstance(token, (yaml.AnchorToken, yaml.AliasToken))
        self.assertNotIn("&", resolved)
        # The only `*` left are the wildcard groups, not YAML aliases.
        self.assertEqual(sorted(text.strip() for text in resolved.splitlines() if "*" in text), sorted(
            line for name in WILDCARD_GROUPS
            for line in (f"- model_name: {name}", "model: " + name.replace("bedrock/", "bedrock/converse/", 1))))
        doc = yaml.safe_load(resolved)
        # No Gemini key and no SSO client: the Gemini entry is dropped and env login stays possible.
        self.assertEqual(doc, resolved_catalog())
        self.assertEqual(line["env_credential_login"], "on")
        self.assertEqual(line["gemini"], {"enabled": False, "reason": "GOOGLE_CREDENTIALS_JSON is empty"})
        # OCR is on by default but not served without a Google key; the limits are logged either way.
        self.assertEqual(line["ocr"], OCR_NO_KEY)
        self.assertNotIn(OCR_GROUP, line["groups"])
        # The priced entries, and every Claude and Nova model, run in the EU; the global.* groups are named as such.
        for catalog_id, row in line["catalog"].items():
            self.assertEqual(row["region"], "global" if row["model"].startswith("bedrock/converse/global.") else "eu")
            if catalog_id in CATALOG_IDS or row["family"] in ("claude", "nova"):
                self.assertEqual(row["region"], "eu", catalog_id)
        infos = [id(entry["model_info"]) for entry in doc["model_list"]]
        params = [id(entry["litellm_params"]) for entry in doc["model_list"]]
        self.assertEqual(len(set(infos)), len(doc["model_list"]))
        self.assertEqual(len(set(params)), len(doc["model_list"]))
        # The source file does use aliases; this is what the resolved file removes.
        self.assertIn("*claude-sonnet", CATALOG.read_text())

    def test_without_a_google_key_the_resolved_catalog_has_no_gemini_group(self) -> None:
        for value in (None, "", "   ", "unset", "{}", " {} "):
            environ = {"AWS_REGION": "eu-west-1", **({} if value is None else {"GOOGLE_CREDENTIALS_JSON": value})}
            # A location without a key changes nothing, not even an invalid one.
            for location in ({}, {"VERTEXAI_LOCATION": "europe-west4"}, {"VERTEXAI_LOCATION": "us-central1"}):
                code, line, resolved = self.run_main({**environ, **location})
                self.assertEqual((code, line["event"]), (0, "catalog_validated"), (value, line))
                self.assertEqual(line["gemini"], {"enabled": False, "reason": "GOOGLE_CREDENTIALS_JSON is empty"})
                self.assertNotIn(GEMINI_GROUP, line["groups"])
                self.assertNotIn("gemini", line["catalog"])
                doc = yaml.safe_load(resolved)
                self.assertEqual(doc, resolved_catalog(), value)
                self.assertEqual(group(doc, GEMINI_GROUP), [])
                for word in ("gemini", "vertex", "GOOGLE_CREDENTIALS_JSON", "ocr"):
                    self.assertNotIn(word, resolved)

    def test_with_a_google_key_gemini_gets_the_project_and_an_eu_location_and_the_key_stays_out(self) -> None:
        for location, expected in ((None, "europe-west1"), ("", "europe-west1"), ("europe-west4", "europe-west4"),
                                   ("eu", "eu"), ("global", "global")):
            environ = {"AWS_REGION": "eu-west-1", "GOOGLE_CREDENTIALS_JSON": FAKE_GOOGLE_CREDENTIALS,
                       **({} if location is None else {"VERTEXAI_LOCATION": location})}
            code, line, resolved = self.run_main(environ)
            self.assertEqual((code, line["event"]), (0, "catalog_validated"), line)
            region = "global" if expected == "global" else "eu"
            self.assertEqual(line["gemini"], {"enabled": True, "project": "fake-project-for-tests", "location": expected,
                                              "region": region, "locations": sorted({expected, "eu", "global"})})
            for name in (*GEMINI_GROUPS, *GEMINI_PINNED_GROUPS):
                self.assertIn(name, line["groups"])
            self.assertEqual(line["catalog"]["gemini"], {"model": GEMINI_MODEL, "family": "gemini", "tier": None,
                                                         "region": region})
            # OCR is on by default: the same key serves it, in its own location (not VERTEXAI_LOCATION).
            self.assertEqual(line["ocr"], {"enabled": True, "model": OCR_MODEL, "project": "fake-project-for-tests",
                                           "location": "europe-west4", "region": "eu", "max_file_mb": 15,
                                           "max_pages": 100})
            self.assertIn(OCR_GROUP, line["groups"])
            doc = yaml.safe_load(resolved)
            entries = [entry for entry in doc["model_list"] if is_gemini(entry)]
            self.assertEqual([entry["model_name"] for entry in entries], [*GEMINI_PINNED_GROUPS, *GEMINI_GROUPS])
            for entry in entries:
                self.assertEqual(entry["litellm_params"], {
                    "model": entry["litellm_params"]["model"],
                    # Still the reference: LiteLLM reads the key from the environment when it calls Vertex AI.
                    "vertex_credentials": "os.environ/GOOGLE_CREDENTIALS_JSON",
                    "vertex_project": "fake-project-for-tests",
                    # A pinned model keeps its own location; the others run in VERTEXAI_LOCATION.
                    "vertex_location": gemini_location(entry, expected)})
            # Everything else is what a start without a key writes (OCR, on by default, is served too).
            doc["model_list"] = [other for other in doc["model_list"] if not is_vertex(other)]
            self.assertEqual(doc, resolved_catalog())
            for text in (resolved, json.dumps(line)):
                self.assertNotIn(FAKE_GOOGLE_KEY["private_key"], text)
                self.assertNotIn("private_key", text)
                self.assertNotIn(FAKE_GOOGLE_KEY["client_email"], text)
            # LiteLLM's own schema accepts the resolved entry.
            self.assertEqual(catalog._litellm_problems(yaml.safe_load(resolved)), [])

    def test_a_location_outside_the_eu_or_a_broken_key_stops_the_start(self) -> None:
        key = {"AWS_REGION": "eu-west-1", "GOOGLE_CREDENTIALS_JSON": FAKE_GOOGLE_CREDENTIALS}
        for location in ("us-central1", "Global", "asia-northeast1", "eu-west-1", "europe", "us"):
            code, line, resolved = self.run_main({**key, "VERTEXAI_LOCATION": location})
            self.assertEqual((code, line["event"], resolved), (1, "catalog_invalid", None), location)
            self.assertEqual(line["problems"], [
                f"VERTEXAI_LOCATION must be an EU Vertex AI location such as europe-west1, or global, got {location!r}"])
        partial = json.dumps({"type": "service_account", "project_id": "fake-project-for-tests"})
        for value, expected in ((partial, "GOOGLE_CREDENTIALS_JSON is missing client_email, private_key"),
                                ("not json", "GOOGLE_CREDENTIALS_JSON is not valid JSON"),
                                ("[]", "GOOGLE_CREDENTIALS_JSON must be a service-account key")):
            code, line, resolved = self.run_main({"AWS_REGION": "eu-west-1", "GOOGLE_CREDENTIALS_JSON": value})
            self.assertEqual((code, line["event"], resolved), (1, "catalog_invalid", None), value)
            self.assertEqual(len(line["problems"]), 1, line)
            self.assertIn(expected, line["problems"][0])
        # A problem line never repeats key material.
        code, line, _ = self.run_main({**key, "VERTEXAI_LOCATION": "us-central1"})
        self.assertNotIn(FAKE_GOOGLE_KEY["private_key"], json.dumps(line))

    def test_ocr_is_served_unless_switched_off_and_only_with_a_google_key(self) -> None:
        base = {"AWS_REGION": "eu-west-1"}
        key = {"GOOGLE_CREDENTIALS_JSON": FAKE_GOOGLE_CREDENTIALS}
        # Flag off, with or without a key: no OCR group.
        for environ in ({"OCR_ENABLED": "false"}, {"OCR_ENABLED": "false", **key}, {"OCR_ENABLED": " FALSE ", **key}):
            code, line, resolved = self.run_main({**base, **environ})
            self.assertEqual((code, line["ocr"]), (0, OCR_OFF), environ)
            self.assertEqual([e for e in yaml.safe_load(resolved)["model_list"] if is_ocr(e)], [])
        # On by default (unset or blank), and still not served without a key.
        for environ in ({}, {"OCR_ENABLED": ""}, {"OCR_ENABLED": "  "}, {"GOOGLE_CREDENTIALS_JSON": "{}"}):
            code, line, resolved = self.run_main({**base, **environ})
            self.assertEqual((code, line["ocr"]), (0, OCR_NO_KEY), environ)
            self.assertEqual([e for e in yaml.safe_load(resolved)["model_list"] if is_ocr(e)], [])
        # On by default with a key: served without setting the flag.
        for environ in (key, {"OCR_ENABLED": "", **key}):
            code, line, resolved = self.run_main({**base, **environ})
            self.assertEqual((code, line["ocr"]["enabled"], line["ocr"]["location"]), (0, True, "europe-west4"), environ)
            self.assertEqual(len([e for e in yaml.safe_load(resolved)["model_list"] if is_ocr(e)]), 1)
        # Flag on without a key: still no OCR group, and the reason is logged.
        code, line, resolved = self.run_main({**base, "OCR_ENABLED": "true"})
        self.assertEqual((code, line["ocr"]["enabled"], line["ocr"]["reason"]),
                         (0, False, "GOOGLE_CREDENTIALS_JSON is empty"))
        self.assertEqual(yaml.safe_load(resolved), resolved_catalog())
        # Flag on with a key: the entry gets the project and its own location, per model.
        for location, expected, region in ((None, "europe-west4", "eu"), ("europe-west1", "europe-west1", "eu"),
                                           ("global", "global", "global")):
            environ = {**base, **key, "OCR_ENABLED": "true", "VERTEXAI_LOCATION": "europe-north1",
                       "OCR_MAX_FILE_MB": "8", "OCR_MAX_PAGES": "40",
                       **({} if location is None else {"OCR_VERTEX_LOCATION": location})}
            code, line, resolved = self.run_main(environ)
            self.assertEqual((code, line["event"]), (0, "catalog_validated"), line)
            self.assertEqual(line["ocr"], {"enabled": True, "model": OCR_MODEL, "project": "fake-project-for-tests",
                                           "location": expected, "region": region, "max_file_mb": 8, "max_pages": 40})
            self.assertIn(OCR_GROUP, line["groups"])
            self.assertEqual(line["catalog"][OCR_GROUP]["region"], region)
            doc = yaml.safe_load(resolved)
            (entry,) = [entry for entry in doc["model_list"] if is_ocr(entry)]
            self.assertEqual(entry["litellm_params"], {
                "model": OCR_MODEL, "vertex_credentials": "os.environ/GOOGLE_CREDENTIALS_JSON", "timeout": 120,
                "ocr_cost_per_page": 0.0005, "vertex_project": "fake-project-for-tests", "vertex_location": expected})
            # Gemini keeps its own location: one variable does not move the other model.
            for gemini in [entry for entry in doc["model_list"] if is_gemini(entry)]:
                self.assertEqual(gemini["litellm_params"]["vertex_location"], gemini_location(gemini, "europe-north1"))
            self.assertEqual(catalog._litellm_problems(doc), [])
            self.assertNotIn(FAKE_GOOGLE_KEY["private_key"], resolved + json.dumps(line))

    def test_a_bad_ocr_setting_stops_the_start(self) -> None:
        base = {"AWS_REGION": "eu-west-1", "GOOGLE_CREDENTIALS_JSON": FAKE_GOOGLE_CREDENTIALS, "OCR_ENABLED": "true"}
        for environ, expected in (({"OCR_ENABLED": "yes"}, "OCR_ENABLED must be true or false"),
                                  ({"OCR_VERTEX_LOCATION": "us-central1"},
                                   "OCR_VERTEX_LOCATION must be an EU Vertex AI location such as europe-west4, or global"),
                                  ({"OCR_MAX_FILE_MB": "0"}, "OCR_MAX_FILE_MB='0' must be between 1 and 19"),
                                  ({"OCR_MAX_PAGES": "many"}, "OCR_MAX_PAGES='many' must be a whole number")):
            code, line, resolved = self.run_main({**base, **environ})
            self.assertEqual((code, line["event"], resolved), (1, "catalog_invalid", None), environ)
            self.assertTrue(any(expected in problem for problem in line["problems"]), line)

    def test_gateway_model_gemini_is_not_an_override(self) -> None:
        code, line, resolved = self.run_main({"AWS_REGION": "eu-west-1", "GOOGLE_CREDENTIALS_JSON": FAKE_GOOGLE_CREDENTIALS,
                                              "GATEWAY_MODEL_GEMINI": "eu.anthropic.claude-sonnet-5"})
        self.assertEqual((code, line["overrides"]), (0, {}), line)
        self.assertEqual(group(yaml.safe_load(resolved), GEMINI_GROUP), [GEMINI_MODEL])

    def test_env_credential_login_is_off_only_when_an_sso_client_is_configured(self) -> None:
        sso = {"GENERIC_CLIENT_ID": "client-id", "GENERIC_CLIENT_SECRET": "client-secret"}
        code, line, resolved = self.run_main({"AWS_REGION": "eu-west-1", **sso})
        self.assertEqual((code, line["env_credential_login"]), (0, "off"), line)
        self.assertEqual(yaml.safe_load(resolved), resolved_catalog(sso=True))
        self.assertIs(yaml.safe_load(resolved)["general_settings"]["disable_env_credential_login"], True)
        for environ in ({}, {"GENERIC_CLIENT_ID": "client-id"}, {"GENERIC_CLIENT_SECRET": "client-secret"},
                        {"GENERIC_CLIENT_ID": "client-id", "GENERIC_CLIENT_SECRET": " "},
                        {"UI_USERNAME": "admin", "UI_PASSWORD": "generated"}):
            code, line, resolved = self.run_main({"AWS_REGION": "eu-west-1", **environ})
            self.assertEqual((code, line["env_credential_login"]), (0, "on"), environ)
            self.assertIs(yaml.safe_load(resolved)["general_settings"]["disable_env_credential_login"], False)
        # The client secret is not written anywhere.
        self.assertNotIn("client-secret", resolved + json.dumps(line))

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
             "a claude model must have an ID that starts with eu.anthropic.claude-"),
            ({"AWS_REGION": "eu-west-1", "GATEWAY_MODEL_NOVA_PRO": "eu.anthropic.claude-haiku-5-5"},
             "a nova model must have an ID that starts with eu.amazon.nova-"),
            # EU first: not the global profile of a model the catalog has in the EU.
            ({"AWS_REGION": "eu-west-1", "GATEWAY_MODEL_CLAUDE_SONNET": "global.anthropic.claude-sonnet-5"},
             "the catalog also holds eu.anthropic.claude-sonnet-5; use the EU profile"),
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

    def test_main_refuses_settings_and_deployments_that_weaken_the_gateway(self) -> None:
        shipped = CATALOG.read_text()
        self.assertEqual(catalog.settings_problems(load_catalog()), [])
        for old, new, expected in (
                ("turn_off_message_logging: true", "turn_off_message_logging: false",
                 "litellm_settings.turn_off_message_logging must be true"),
                ("store_prompts_in_spend_logs: false", "store_prompts_in_spend_logs: true",
                 "general_settings.store_prompts_in_spend_logs must not be true"),
                ("store_model_in_db: false", "store_model_in_db: true",
                 "general_settings.store_model_in_db must not be true"),
                ("store_model_in_db: false", "store_model_in_db: false\n  allow_client_side_credentials: true",
                 "general_settings.allow_client_side_credentials must be absent or false"),
                ("master_key: os.environ/LITELLM_MASTER_KEY", "master_key: sk-written-in-the-file",
                 "general_settings.master_key must be os.environ/LITELLM_MASTER_KEY"),
                ("request_timeout: 600", "request_timeout: 3600",
                 "litellm_settings.request_timeout must be between 1 and 600 seconds"),
                ("    - switchyard_gateway.metrics.METRICS\n", "",
                 "litellm_settings.callbacks must register switchyard_gateway.metrics.METRICS"),
                ("      timeout: 120", "      timeout: 120\n      configurable_clientside_auth_params: [api_base]",
                 "must not set litellm_params.configurable_clientside_auth_params")):
            self.assertIn(old, shipped)
            code, line, resolved = self.run_main({"AWS_REGION": "eu-west-1"}, text=shipped.replace(old, new))
            self.assertEqual((code, line["event"], resolved), (1, "catalog_invalid", None), expected)
            self.assertEqual(len(line["problems"]), 1, line["problems"])
            self.assertIn(expected, line["problems"][0])
        # The check runs on the file as written: without an SSO client the login policy
        # switches disable_env_credential_login off afterwards, and that is not a problem.
        code, line, _ = self.run_main({"AWS_REGION": "eu-west-1"})
        self.assertEqual((code, line["env_credential_login"]), (0, "on"))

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
        self.assertEqual(yaml.safe_load(Path("/tmp/litellm.resolved.yaml").read_text()), resolved_catalog())
        self.assertNotIn("DATABASE_URL", started["env"])
        self.assertIn('"env_credential_login": "on"', result.stdout)

    def test_an_sso_client_keeps_env_credential_login_off_in_the_resolved_catalog(self) -> None:
        result, _ = self.start(GENERIC_CLIENT_ID="client-id", GENERIC_CLIENT_SECRET="client-secret")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('"env_credential_login": "off"', result.stdout)
        self.assertEqual(yaml.safe_load(Path("/tmp/litellm.resolved.yaml").read_text()), resolved_catalog(sso=True))
        # "unset" is how an SSM setting says "not configured": start.sh drops it before the catalog is resolved.
        result, _ = self.start(GENERIC_CLIENT_ID="unset", GENERIC_CLIENT_SECRET="unset")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('"env_credential_login": "on"', result.stdout)
        self.assertEqual(yaml.safe_load(Path("/tmp/litellm.resolved.yaml").read_text()), resolved_catalog())

    def test_empty_and_unset_google_credentials_are_dropped_and_gemini_is_not_served(self) -> None:
        for value in ("", "unset"):
            result, started = self.start(GOOGLE_CREDENTIALS_JSON=value, VERTEXAI_LOCATION=value,
                                         GATEWAY_UI_SETTINGS=value)
            self.assertEqual(result.returncode, 0, result.stderr)
            for name in ("GOOGLE_CREDENTIALS_JSON", "VERTEXAI_LOCATION", "GATEWAY_UI_SETTINGS"):
                self.assertNotIn(name, started["env"], value)
            self.assertIn('"gemini": {"enabled": false, "reason": "GOOGLE_CREDENTIALS_JSON is empty"}', result.stdout)
            self.assertEqual(yaml.safe_load(Path("/tmp/litellm.resolved.yaml").read_text()), resolved_catalog())
        # The stack creates the secret with {}: it reaches LiteLLM as it is, and Gemini stays off.
        result, started = self.start(GOOGLE_CREDENTIALS_JSON="{}", VERTEXAI_LOCATION="europe-west1",
                                     GATEWAY_UI_SETTINGS='{"enable_chat_ui":true}')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(started["env"]["GOOGLE_CREDENTIALS_JSON"], "{}")
        self.assertEqual(started["env"]["VERTEXAI_LOCATION"], "europe-west1")
        self.assertEqual(started["env"]["GATEWAY_UI_SETTINGS"], '{"enable_chat_ui":true}')
        self.assertEqual(yaml.safe_load(Path("/tmp/litellm.resolved.yaml").read_text()), resolved_catalog())

    def test_a_google_key_reaches_litellm_and_the_resolved_catalog_serves_gemini(self) -> None:
        result, started = self.start(GOOGLE_CREDENTIALS_JSON=FAKE_GOOGLE_CREDENTIALS, VERTEXAI_LOCATION="europe-west4")
        self.assertEqual(result.returncode, 0, result.stderr)
        # LiteLLM reads the key from its environment when it calls Vertex AI.
        self.assertEqual(started["env"]["GOOGLE_CREDENTIALS_JSON"], FAKE_GOOGLE_CREDENTIALS)
        resolved = Path("/tmp/litellm.resolved.yaml").read_text()
        entries = [entry for entry in yaml.safe_load(resolved)["model_list"] if is_gemini(entry)]
        self.assertEqual([entry["model_name"] for entry in entries], [*GEMINI_PINNED_GROUPS, *GEMINI_GROUPS])
        for entry in entries:
            self.assertEqual((entry["litellm_params"]["vertex_project"], entry["litellm_params"]["vertex_location"]),
                             ("fake-project-for-tests", gemini_location(entry, "europe-west4")))
        logged = "".join(line for line in result.stdout.splitlines() if not line.startswith("STUB ")) + result.stderr
        for text in (resolved, logged):
            self.assertNotIn(FAKE_GOOGLE_KEY["private_key"], text)
        # The resolved file is private to the container user (umask 077).
        self.assertEqual(stat.S_IMODE(Path("/tmp/litellm.resolved.yaml").stat().st_mode) & 0o077, 0)

    def test_a_vertex_location_outside_the_eu_stops_before_litellm(self) -> None:
        result, started = self.start(GOOGLE_CREDENTIALS_JSON=FAKE_GOOGLE_CREDENTIALS, VERTEXAI_LOCATION="us-central1")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(started, {})
        self.assertIn('"event": "catalog_invalid"', result.stdout)
        self.assertIn("VERTEXAI_LOCATION must be an EU Vertex AI location", result.stdout)
        self.assertNotIn(FAKE_GOOGLE_KEY["private_key"], result.stdout + result.stderr)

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
        # The chat groups; OCR is not one.
        self.assertEqual(self.single_model_groups(),
                         sorted(["complex", *CATALOG_IDS, *BEDROCK_ID_GROUPS, *EMBEDDING_GROUPS, *GEMINI_PINNED_GROUPS,
                                 *GEMINI_GROUPS]))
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


class CapableFirstProfile(ProfileRouter):
    """The example profile: the same Stage algorithm, starting on the capable model."""

    profile = "capable-first"

    async def test_plain_prompt_goes_to_the_capable_model(self) -> None:
        capable, _ = group(self.doc, ROUTED)
        picks = {await self.ask(ROUTED, PLAIN) for _ in range(REPEATS)}
        self.assertEqual(picks, {capable})

    async def test_repeated_failures_stay_on_the_capable_model(self) -> None:
        capable, _ = group(self.doc, ROUTED)
        messages = json.loads(FIXTURE.read_text())["messages"]
        self.assertEqual({await self.ask(ROUTED, messages) for _ in range(REPEATS)}, {capable})

    def test_the_profile_sets_the_optional_stage_keys(self) -> None:
        settings = tomllib.loads((PROFILES / self.profile / "switchyard.toml").read_text())
        self.assertEqual(settings["picker"], "capable_first")
        self.assertTrue(settings["escalation_note"].strip())
        self.assertTrue(settings["deescalation_note"].strip())
        # The default profile is unchanged: efficient first, no notes.
        default = tomllib.loads((PROFILES / "stage" / "switchyard.toml").read_text())
        self.assertEqual(default, {"algorithm": "stage", "picker": "efficient_first", "confidence_threshold": 0.5,
                                   "recent_window": 3, "only_on_wrong_signal_escalation": True})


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
            except Exception as error:  # noqa: BLE001 - the test asserts on the type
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
        fallbacks = [{"simple": ["standard"]}, {"standard": ["complex"]},
                     {"complex": ["standard"]}, {ROUTED: ["complex", "standard"]}]
        self.assertEqual(settings, {"fallbacks": fallbacks,
                                    # A prompt too long for the tier goes to a tier with a larger window.
                                    "context_window_fallbacks": [{"simple": ["standard", "complex"]},
                                                                 {"standard": ["complex"]}],
                                    "content_policy_fallbacks": fallbacks,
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


class BedrockWildcards(ProfileRouter):
    """The family wildcard groups behind the wrapper plugin: `bedrock/<EU profile ID>` calls that profile."""

    profile = "stage"
    HI = [{"role": "user", "content": "hi"}]

    async def call(self, model: str, messages: list[dict] | None = None):
        """(deployment group, model sent to the provider, deployment ID) for one request."""
        response = await self.router.acompletion(model=model, messages=messages or self.HI)
        hidden = response._hidden_params
        deployment = self.router.get_deployment(model_id=hidden["model_id"])
        return deployment.model_name, hidden["litellm_model_name"], hidden["model_id"]

    async def test_a_family_model_resolves_to_its_eu_inference_profile_on_the_converse_api(self) -> None:
        # A model the catalog does not list yet: the wildcard of its ID prefix answers.
        for requested, wildcard in (("bedrock/eu.anthropic.claude-opus-6", CLAUDE_ANY),
                                    ("bedrock/eu.anthropic.claude-x", CLAUDE_ANY),
                                    ("bedrock/eu.amazon.nova-3-lite-v1:0", NOVA_ANY),
                                    ("bedrock/eu.amazon.nova-premier-v1:0", NOVA_ANY),
                                    ("bedrock/global.openai.gpt-7", "bedrock/global.openai.gpt-*"),
                                    ("bedrock/global.amazon.ergo-2.0", "bedrock/global.amazon.ergo-*"),
                                    ("bedrock/qwen.qwen3-coder-next", "bedrock/qwen.qwen3-*"),
                                    ("bedrock/eu.meta.llama4-maverick-17b-instruct-v1:0", "bedrock/eu.meta.llama*"),
                                    ("bedrock/zai.glm-5", "bedrock/zai.glm-*")):
            served_group, model, _ = await self.call(requested)
            self.assertEqual(served_group, wildcard, requested)
            self.assertEqual(model, requested.replace("bedrock/", "bedrock/converse/", 1), requested)

    async def test_every_listed_model_is_answered_by_its_own_group_with_exactly_its_id(self) -> None:
        self.assertEqual(len(OPEN_GROUPS), 59)
        for requested in OPEN_GROUPS:
            served_group, model, _ = await self.call(requested)
            self.assertEqual(served_group, requested)
            self.assertEqual(model, requested.replace("bedrock/", "bedrock/converse/", 1))
        # LiteLLM also matches the bare EU profile ID, without the provider prefix: same profile, same API.
        for requested, wildcard in (("eu.anthropic.claude-opus-5-5", CLAUDE_ANY), ("eu.amazon.nova-2-lite-v1:0", NOVA_ANY)):
            self.assertEqual((await self.call(requested))[:2], (wildcard, "bedrock/converse/" + requested))

    async def test_whatever_a_wildcard_matches_is_called_as_an_eu_profile_of_its_family(self) -> None:
        # The model string sent on is always the family's EU prefix plus the caller's suffix, which is
        # what the task role's two family resources allow. Bedrock refuses a name that is no model.
        for requested, prefix in (("bedrock/eu.anthropic.claude-", "bedrock/converse/eu.anthropic.claude-"),
                                  ("bedrock/eu.anthropic.claude-a/b", "bedrock/converse/eu.anthropic.claude-"),
                                  ("bedrock/eu.amazon.nova-global.anthropic.claude-x", "bedrock/converse/eu.amazon.nova-"),
                                  (CLAUDE_ANY, "bedrock/converse/eu.anthropic.claude-")):
            served_group, model, _ = await self.call(requested)
            self.assertIn(served_group, WILDCARD_GROUPS)
            self.assertTrue(model.startswith(prefix), (requested, model))

    async def test_the_pinned_groups_still_win_over_the_wildcard(self) -> None:
        wildcard_ids = {(await self.call("bedrock/eu.anthropic.claude-opus-6"))[2],
                        (await self.call("bedrock/eu.amazon.nova-3-lite-v1:0"))[2]}
        self.assertEqual(len(wildcard_ids), 2)
        for catalog_id in CATALOG_IDS:
            (pinned,) = group(self.doc, catalog_id)
            served_group, model, model_id = await self.call(catalog_id)
            self.assertEqual((served_group, model), (catalog_id, pinned))
            self.assertNotIn(model_id, wildcard_ids)
            # The exact model string of a catalog deployment is a name too, and stays on the priced entries.
            served_group, model, model_id = await self.call(pinned)
            self.assertEqual(model, pinned)
            self.assertNotIn("*", served_group)
            self.assertNotIn(model_id, wildcard_ids)
        # The tier and routed groups never reach a wildcard deployment.
        for name in (*TIERS, ROUTED):
            for _ in range(REPEATS):
                served_group, model, model_id = await self.call(name, PLAIN)
                self.assertEqual(served_group, name)
                self.assertIn(model, group(self.doc, name))
                self.assertNotIn(model_id, wildcard_ids)

    async def test_the_wildcard_group_is_a_single_candidate_so_switchyard_passes_it_through(self) -> None:
        seen: list = []
        inner = self.plugin._inner.run

        async def recording(context):
            seen.append(list(context.candidate_models))
            return await inner(context)

        with mock.patch.object(self.plugin._inner, "run", recording):
            escalation = json.loads(FIXTURE.read_text())["messages"]
            _, model, _ = await self.call("bedrock/eu.anthropic.claude-opus-6", escalation)
            _, listed, _ = await self.call("bedrock/global.openai.gpt-5.4", escalation)
        self.assertEqual(model, "bedrock/converse/eu.anthropic.claude-opus-6")
        self.assertEqual(listed, "bedrock/converse/global.openai.gpt-5.4")
        self.assertEqual(seen, [], "Stage must not see a one-model group")

    async def test_names_outside_the_allowed_id_prefixes_match_nothing(self) -> None:
        for model in ("bedrock/global.anthropic.claude-opus-5-5", "bedrock/us.anthropic.claude-opus-5-5",
                      "bedrock/anthropic.claude-opus-5-5", "bedrock/eu.meta.other-x", "bedrock/eu.anthropic.titan-x",
                      "bedrock/us.amazon.ergo-1.0", "bedrock/us.openai.gpt-5.4", "bedrock/openai.gpt-5.4",
                      "bedrock/eu.cohere.embed-english-v3", "bedrock/global.cohere.embed-v4:0", "bedrock/amazon.nova-pro-v1:0",
                      "bedrock/mistral.voxtral-mini-3b-2507", "bedrock/global.amazon.nova-2-lite-v1:0",
                      "bedrock/converse/eu.anthropic.claude-opus-6", "bedrock/invoke/eu.anthropic.claude-opus-5-5",
                      "BEDROCK/eu.anthropic.claude-opus-5-5", "vertex_ai/eu.anthropic.claude-opus-5-5",
                      "anthropic.claude-opus-5-5", "us.anthropic.claude-opus-5-5", "global.anthropic.claude-opus-5-5",
                      "eu.meta.other-x", "claude-opus-5-5", "anthropic/claude-opus-5-5", "gpt-4o"):
            with self.assertRaises(litellm.BadRequestError, msg=model) as refused:
                await self.router.acompletion(model=model, messages=self.HI)
            self.assertIn("no healthy deployments", str(refused.exception), model)
        # LiteLLM also answers to the model string of a listed entry: the same group, model, and API.
        self.assertEqual((await self.call("bedrock/converse/eu.anthropic.claude-opus-5-5"))[:2],
                         ("bedrock/eu.anthropic.claude-opus-5-5", "bedrock/converse/eu.anthropic.claude-opus-5-5"))

    async def test_a_wildcard_never_takes_a_fallback_and_never_is_one(self) -> None:
        doc = chat_catalog()
        self.doc = doc
        router = self.routed_by(self.plugin, failing={CLAUDE_ANY: SERVER_ERROR, "complex": SERVER_ERROR},
                                **router_settings(doc))
        # A failing wildcard call fails: no other group answers for it.
        with self.assertRaises(litellm.InternalServerError):
            await router.acompletion(model="bedrock/eu.anthropic.claude-opus-6", messages=self.HI)
        # A failing tier group goes to its own fallback, a priced catalog model, not to the wildcard.
        self.assertIn(await self.ask("complex", self.HI, router), group(doc, "standard"))


class MetricsCallback(unittest.TestCase):
    def test_the_registered_object_is_a_litellm_custom_logger(self) -> None:
        from litellm.integrations.custom_logger import CustomLogger

        self.assertIsInstance(metrics.METRICS, CustomLogger)
        self.assertIsInstance(metrics.METRICS, metrics.GatewayMetrics)
        for hook in ("async_log_success_event", "async_log_failure_event",
                     "log_success_fallback_event", "log_failure_fallback_event"):
            self.assertIn(hook, vars(metrics.GatewayMetrics))
            self.assertTrue(hasattr(CustomLogger, hook), f"LiteLLM no longer calls {hook}")


PDF_BYTES = (b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] "
             b"/Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n")
PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
DOCUMENT_MARKER = "JVBERi0xLjQK"


class FakeFetch:
    """What litellm's async_safe_get returns: an httpx-like response."""

    def __init__(self, content: bytes = PDF_BYTES, status_code: int = 200, content_type: str | None = "application/pdf",
                 url: str = "https://files.example.com/a.pdf") -> None:
        self.content, self.status_code, self.url = content, status_code, url
        self.headers = {} if content_type is None else {"content-type": content_type}


class OcrGuard(unittest.IsolatedAsyncioTestCase):
    """switchyard_gateway.ocr.guard, as the plugin's pre-call hook runs it for POST /v1/ocr."""

    ADMIN = UserAPIKeyAuth(user_role=LitellmUserRoles.PROXY_ADMIN)
    OCR_KEY = UserAPIKeyAuth(models=["complex", OCR_GROUP], user_role=LitellmUserRoles.INTERNAL_USER)
    OCR_TEAM = UserAPIKeyAuth(models=[], team_models=[OCR_GROUP], user_role=LitellmUserRoles.INTERNAL_USER)
    URL = "https://files.example.com/a.pdf"

    def setUp(self) -> None:
        self.plugin = MultiCandidateRouting(load_routing_plugin(PROFILES / "stage" / "switchyard.toml"))
        self.environ = mock.patch.dict(os.environ, {"OCR_ENABLED": "true", "OCR_MAX_FILE_MB": "1", "OCR_MAX_PAGES": "5"})
        self.environ.start()
        self.addCleanup(self.environ.stop)
        # No proxy router here, whatever an earlier test class left behind: the guard's
        # "is OCR configured" check asks the router, and has a test of its own below.
        from litellm.proxy import proxy_server

        router = mock.patch.object(proxy_server, "llm_router", None)
        router.start()
        self.addCleanup(router.stop)

    @staticmethod
    def body(**overrides) -> dict:
        data = {"model": OCR_GROUP,
                "document": {"type": "document_url", "document_url": ocr_guard.data_uri(PDF_BYTES, "application/pdf")},
                # What the proxy adds before the hook runs.
                "litellm_call_id": "call-1", "litellm_logging_obj": object(), "proxy_server_request": {"body": {}},
                "secret_fields": {}, "metadata": {"user_api_key_alias": "ocr-ci"}}
        data.update(overrides)
        return data

    async def hook(self, data: dict, key: UserAPIKeyAuth | None = None, call_type: str = "aocr"):
        return await self.plugin.async_pre_call_hook(
            user_api_key_dict=key or self.OCR_KEY, cache=DualCache(), data=data, call_type=call_type)

    async def refused(self, status: int, text: str, data: dict, key: UserAPIKeyAuth | None = None) -> HTTPException:
        with self.assertRaises(HTTPException) as rejected:
            await self.hook(data, key)
        self.assertEqual(rejected.exception.status_code, status, rejected.exception.detail)
        self.assertIn(text, str(rejected.exception.detail))
        return rejected.exception

    def fetching(self, response: FakeFetch | Exception, public: bool = True):
        """Patch the two network steps: the resolver check and LiteLLM's SSRF-safe GET."""
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(mock.patch.object(ocr, "_resolves_to_public", mock.AsyncMock(return_value=public)))
        get = mock.AsyncMock(side_effect=response) if isinstance(response, Exception) else mock.AsyncMock(return_value=response)
        stack.enter_context(mock.patch.object(ocr, "async_safe_get", get))
        return get

    def url_body(self, url: str | None = None, **document) -> dict:
        return self.body(document={"type": "document_url", "document_url": url or self.URL, **document})

    async def test_the_hook_knows_the_ocr_call_types_and_the_proxy_fields(self) -> None:
        self.assertEqual(ocr.CALL_TYPES, {"ocr", "aocr"})
        self.assertTrue(ocr.is_ocr_call("aocr"))
        self.assertFalse(ocr.is_ocr_call("acompletion"))
        self.assertEqual(ocr.METADATA_KEY, metrics.OCR_METADATA_KEY)
        self.assertEqual(ocr.PROXY_FIELDS, {"litellm_call_id", "litellm_logging_obj", "metadata", "proxy_server_request",
                                            "secret_fields"})

    async def test_disabled_answers_404_before_anything_else(self) -> None:
        for flag in ("false", " FALSE "):
            with mock.patch.dict(os.environ, {"OCR_ENABLED": flag}):
                for key in (self.ADMIN, self.OCR_KEY, UserAPIKeyAuth()):
                    for data in (self.body(), self.body(model="complex"), {"model": OCR_GROUP}, {}):
                        error = await self.refused(404, "OCR is disabled on this gateway (OCR_ENABLED=false).", data, key)
                        self.assertEqual(error.detail, ocr.DISABLED)
        # Unset or blank is the default, and the default is on.
        for flag in (None, "", "  "):
            with mock.patch.dict(os.environ, {} if flag is None else {"OCR_ENABLED": flag}):
                if flag is None:
                    os.environ.pop("OCR_ENABLED")
                data = await self.hook(self.body(), self.ADMIN)
                self.assertEqual(data["metadata"][ocr.METADATA_KEY]["mime_type"], "application/pdf")
                await self.refused(403, "This key may not use OCR.", self.body(), UserAPIKeyAuth())

    async def test_a_router_without_the_ocr_group_answers_503_not_configured(self) -> None:
        from litellm.proxy import proxy_server

        message = "OCR is not configured on this gateway: no Google service-account key is stored."
        self.assertEqual(ocr.NOT_CONFIGURED, message)
        chat_only = Router(model_list=[{"model_name": "complex", "litellm_params": {"model": SONNET, "mock_response": "pong"}}])
        with_ocr = Router(model_list=[
            {"model_name": "complex", "litellm_params": {"model": SONNET, "mock_response": "pong"}},
            {"model_name": OCR_GROUP, "litellm_params": {"model": OCR_MODEL, "api_key": "offline-provider-key"}}])
        # Outside a running proxy there is no router to ask, and the guard goes on.
        with mock.patch.object(proxy_server, "llm_router", None):
            self.assertIsNone(ocr.router_serves_ocr())
            self.assertIsNotNone(await self.hook(self.body(), self.ADMIN))
        # The answer comes from the router, whatever the environment says about a Google key.
        for google_key in ("", "{}", FAKE_GOOGLE_CREDENTIALS):
            with mock.patch.dict(os.environ, {"GOOGLE_CREDENTIALS_JSON": google_key}):
                with mock.patch.object(proxy_server, "llm_router", chat_only):
                    self.assertIs(ocr.router_serves_ocr(), False)
                    # Before the key's own rights and before the body is read: nothing here can succeed.
                    for key in (self.ADMIN, self.OCR_KEY, UserAPIKeyAuth()):
                        for data in (self.body(), self.body(model="complex"), {"model": OCR_GROUP}):
                            error = await self.refused(503, message, data, key)
                            self.assertEqual(error.detail, message)
                with mock.patch.object(proxy_server, "llm_router", with_ocr):
                    self.assertIs(ocr.router_serves_ocr(), True)
                    self.assertIsNotNone(await self.hook(self.body(), self.OCR_KEY))
                    await self.refused(403, "This key may not use OCR.", self.body(), UserAPIKeyAuth())
        # Switched off wins: 404, with or without the deployment.
        with mock.patch.dict(os.environ, {"OCR_ENABLED": "false"}), mock.patch.object(proxy_server, "llm_router", chat_only):
            await self.refused(404, "OCR is disabled on this gateway", self.body(), self.ADMIN)
        # A router that cannot be read never refuses a request.
        broken = mock.Mock()
        broken.get_model_names.side_effect = RuntimeError("router is reloading")
        with mock.patch.object(proxy_server, "llm_router", broken):
            self.assertIsNone(ocr.router_serves_ocr())
            self.assertIsNotNone(await self.hook(self.body(), self.ADMIN))

    async def test_a_key_without_the_group_gets_403(self) -> None:
        for key in (UserAPIKeyAuth(), UserAPIKeyAuth(models=[], team_models=[]),
                    UserAPIKeyAuth(models=["complex", "claude-sonnet"], user_role=LitellmUserRoles.INTERNAL_USER),
                    UserAPIKeyAuth(models=["all-proxy-models"], user_role=LitellmUserRoles.INTERNAL_USER),
                    UserAPIKeyAuth(team_models=["simple"], user_role=LitellmUserRoles.INTERNAL_USER_VIEW_ONLY),
                    UserAPIKeyAuth(user_role=LitellmUserRoles.PROXY_ADMIN_VIEW_ONLY)):
            error = await self.refused(403, "This key may not use OCR.", self.body(), key)
            self.assertIn("add the model afxm-ocr to the key or to its team by name", str(error.detail))

    async def test_the_group_on_the_key_or_the_team_or_a_proxy_admin_passes(self) -> None:
        for key in (self.OCR_KEY, self.OCR_TEAM, self.ADMIN):
            self.assertIsNotNone(await self.hook(self.body(), key))

    async def test_a_chat_call_to_the_ocr_group_gets_400(self) -> None:
        for call_type in ("acompletion", "completion", "anthropic_messages", "aembedding"):
            with self.assertRaises(HTTPException) as rejected:
                await self.hook({"model": OCR_GROUP, "messages": PLAIN}, self.ADMIN, call_type)
            self.assertEqual(rejected.exception.status_code, 400, call_type)
            self.assertEqual(rejected.exception.detail, "The model afxm-ocr answers on /v1/ocr only.")
        # Chat calls to chat groups are untouched by the OCR rules, flag on or off.
        self.assertIsNone(await self.hook({"model": ROUTED, "messages": PLAIN}, UserAPIKeyAuth(), "acompletion"))

    async def test_a_data_uri_pdf_passes_and_its_facts_go_to_the_metadata(self) -> None:
        data = self.body(pages=[0], include_image_base64=False, image_limit=3, image_min_size=10)
        result = await self.hook(data)
        self.assertIs(result, data)
        self.assertEqual(result["document"], {"type": "document_url",
                                              "document_url": ocr_guard.data_uri(PDF_BYTES, "application/pdf")})
        self.assertEqual(result["metadata"]["afxm_ocr"],
                         {"bytes": len(PDF_BYTES), "mime_type": "application/pdf", "pages_requested": 1})
        # What was there stays; the caller's parameters are forwarded as sent.
        self.assertEqual(result["metadata"]["user_api_key_alias"], "ocr-ci")
        self.assertEqual((result["pages"], result["image_limit"], result["image_min_size"]), ([0], 3, 10))
        # The note holds no part of the document.
        self.assertNotIn(DOCUMENT_MARKER, json.dumps(result["metadata"]["afxm_ocr"]))

    async def test_an_image_and_a_multipart_upload_pass(self) -> None:
        image = self.body(document={"type": "image_url", "image_url": ocr_guard.data_uri(PNG_BYTES, "image/png")})
        result = await self.hook(image)
        self.assertEqual(result["metadata"]["afxm_ocr"], {"bytes": len(PNG_BYTES), "mime_type": "image/png",
                                                          "pages_requested": 1})
        # LiteLLM turns an uploaded file into this document before the hook runs.
        from litellm.proxy.ocr_endpoints.endpoints import _build_document_from_upload

        uploaded = _build_document_from_upload(PDF_BYTES, "scan.pdf", "application/pdf")
        result = await self.hook(self.body(document=uploaded))
        self.assertEqual(result["metadata"]["afxm_ocr"]["mime_type"], "application/pdf")
        # An upload named .pdf that is something else is refused by its bytes.
        disguised = _build_document_from_upload(b"MZ\x90\x00 not a pdf", "scan.pdf", "application/pdf")
        await self.refused(415, "must be a PDF, PNG, JPEG, TIFF or WebP file", self.body(document=disguised))

    async def test_the_request_rules_are_applied(self) -> None:
        await self.refused(400, "Unknown OCR parameter: api_base.", self.body(api_base="https://evil.example.com"))
        await self.refused(400, "Unknown OCR parameter: req_format.", self.body(req_format="native"))
        await self.refused(400, "The OCR endpoint serves the model afxm-ocr only.", self.body(model="complex"))
        await self.refused(400, "Send a file as multipart/form-data",
                           self.body(document={"type": "file", "file": "/etc/passwd"}))
        await self.refused(413, "pages lists more than 5 pages.", self.body(pages=list(range(6))))
        big = b"%PDF-1.4\n" + b"\n" * (1024 * 1024)
        await self.refused(413, "The document is larger than 1 MB.", self.body(
            document={"type": "document_url", "document_url": ocr_guard.data_uri(big, "application/pdf")}))
        many = b"%PDF-1.4\n" + b"<< /Type /Page >>\n" * 6
        await self.refused(413, "The document has more than 5 pages; send a `pages` list.", self.body(
            document={"type": "document_url", "document_url": ocr_guard.data_uri(many, "application/pdf")}))
        # A caller credential in the body is refused by the request guard first.
        with self.assertRaises(HTTPException) as rejected:
            await self.hook(self.body(api_key="caller-key-placeholder"))
        self.assertIn("Rejected Request", str(rejected.exception.detail))

    async def test_an_https_url_is_fetched_and_sent_inline(self) -> None:
        get = self.fetching(FakeFetch())
        result = await self.hook(self.url_body())
        get.assert_awaited_once()
        self.assertEqual(get.await_args.args[1], self.URL)
        self.assertIs(get.await_args.args[0], litellm.module_level_aclient)
        self.assertEqual(get.await_args.kwargs, {"timeout": ocr.FETCH_TIMEOUT_SECONDS})
        # Vertex AI gets the bytes, never the URL.
        self.assertEqual(result["document"], {"type": "document_url",
                                              "document_url": ocr_guard.data_uri(PDF_BYTES, "application/pdf")})
        self.assertEqual(result["metadata"]["afxm_ocr"],
                         {"bytes": len(PDF_BYTES), "mime_type": "application/pdf", "pages_requested": 1})
        self.assertNotIn("files.example.com", json.dumps(result["document"]) + json.dumps(result["metadata"]["afxm_ocr"]))

    async def test_the_fetched_bytes_decide_the_type_not_the_server(self) -> None:
        for content_type in ("application/octet-stream", "binary/octet-stream", "text/html; charset=utf-8", None):
            self.fetching(FakeFetch(content_type=content_type))
            result = await self.hook(self.url_body())
            self.assertEqual(result["metadata"]["afxm_ocr"]["mime_type"], "application/pdf", content_type)
        self.fetching(FakeFetch(content=PNG_BYTES, content_type="image/png"))
        result = await self.hook(self.body(document={"type": "image_url", "image_url": "https://files.example.com/a.png"}))
        self.assertEqual(result["document"], {"type": "image_url", "image_url": ocr_guard.data_uri(PNG_BYTES, "image/png")})

    async def test_a_host_that_resolves_to_a_private_address_is_refused_without_a_request(self) -> None:
        get = self.fetching(FakeFetch(), public=False)
        await self.refused(400, "The document URL host is not allowed.", self.url_body())
        get.assert_not_awaited()

    async def test_the_resolver_check_refuses_private_mixed_and_unresolvable_hosts(self) -> None:
        def answers(*addresses: str):
            return mock.AsyncMock(return_value=[(2, 1, 6, "", (address, 443)) for address in addresses])

        loop = asyncio.get_running_loop()
        for addresses, expected in ((("93.184.216.34",), True), (("93.184.216.34", "2606:2800:220:1::1"), True),
                                    (("10.0.0.7",), False), (("169.254.169.254",), False), (("127.0.0.1",), False),
                                    (("::1",), False), (("fd00:ec2::254",), False),
                                    # One private answer among public ones is enough to refuse (DNS rebinding).
                                    (("93.184.216.34", "10.0.0.7"), False), ((), False)):
            with mock.patch.object(loop, "getaddrinfo", answers(*addresses)):
                self.assertIs(await ocr._resolves_to_public("files.example.com"), expected, addresses)
        with mock.patch.object(loop, "getaddrinfo", mock.AsyncMock(side_effect=OSError("no such host"))):
            self.assertIs(await ocr._resolves_to_public("files.example.com"), False)
        # This container has no network: a real lookup fails, and the URL is refused.
        await self.refused(400, "The document URL host is not allowed.", self.url_body())

    async def test_urls_the_guard_refuses_are_never_fetched(self) -> None:
        get = self.fetching(FakeFetch())
        for url, text in (("http://files.example.com/a.pdf", "must use https"),
                          ("https://169.254.169.254/latest/meta-data/", "host is not allowed"),
                          ("https://10.0.0.7/a.pdf", "host is not allowed"),
                          ("https://localhost/a.pdf", "host is not allowed"),
                          ("https://[::1]/a.pdf", "host is not allowed"),
                          ("https://postgres/a.pdf", "host is not allowed"),
                          ("https://user:pass@files.example.com/a.pdf", "must not carry credentials"),
                          ("https://files.example.com:8443/a.pdf", "must use port 443"),
                          ("file:///etc/passwd", "must use https"),
                          ("reducto://file-id", "must use https")):
            await self.refused(400, text, self.url_body(url))
        get.assert_not_awaited()

    async def test_litellms_own_ssrf_verdict_and_fetch_errors_are_refusals(self) -> None:
        from litellm.litellm_core_utils.url_utils import SSRFError

        self.fetching(SSRFError("redirect to a blocked address"))
        await self.refused(400, "The document URL host is not allowed.", self.url_body())
        for error in (TimeoutError("slow"), ConnectionError("refused"), RuntimeError("tls")):
            self.fetching(error)
            failed = await self.refused(400, "The document URL could not be fetched.", self.url_body())
            self.assertNotIn(str(error), str(failed.detail))

    async def test_a_fetch_that_never_finishes_is_refused_at_the_deadline(self) -> None:
        # A server that keeps sending a byte now and then never reaches the per-read timeout.
        async def drip(*_arguments, **_options):
            await asyncio.sleep(30)

        get = self.fetching(FakeFetch())
        get.side_effect = drip
        with mock.patch.object(ocr, "FETCH_TIMEOUT_SECONDS", 0.05):
            await self.refused(400, "The document URL could not be fetched.", self.url_body())
        get.assert_awaited_once()

    async def test_a_non_200_answer_is_refused(self) -> None:
        for status in (301, 403, 404, 500):
            self.fetching(FakeFetch(status_code=status, content=b"<html>secret page</html>", content_type="text/html"))
            failed = await self.refused(400, f"The document URL answered HTTP {status}.", self.url_body())
            self.assertNotIn("secret page", str(failed.detail))

    async def test_a_redirect_away_from_https_is_refused(self) -> None:
        self.fetching(FakeFetch(url="http://files.example.com/a.pdf"))
        await self.refused(400, "The document URL redirected away from https.", self.url_body())

    async def test_an_oversized_download_is_refused(self) -> None:
        self.fetching(FakeFetch(content=b"%PDF-1.4\n" + b"\n" * (1024 * 1024)))
        await self.refused(413, "The document is larger than 1 MB.", self.url_body())
        self.fetching(FakeFetch(content=b""))
        await self.refused(400, "The document is empty.", self.url_body())

    async def test_a_download_of_the_wrong_type_is_refused(self) -> None:
        for content, content_type in ((b"<html><body>login</body></html>", "text/html"),
                                      (b"<html><body>login</body></html>", "application/pdf"),
                                      (b"GIF89a" + b"\x00" * 16, "image/gif"), (b"PK\x03\x04" + b"\x00" * 16, None)):
            self.fetching(FakeFetch(content=content, content_type=content_type))
            await self.refused(415, "The document must be a PDF, PNG, JPEG, TIFF or WebP file.", self.url_body())
        # The server says PDF, the bytes are a PNG.
        self.fetching(FakeFetch(content=PNG_BYTES, content_type="application/pdf"))
        await self.refused(415, "The document is image/png, not the application/pdf the request states.", self.url_body())
        # The caller says PNG, the bytes are a PDF.
        self.fetching(FakeFetch())
        await self.refused(415, "not the image/png the request states", self.url_body(mime_type="image/png"))
        # A PDF behind an image_url.
        self.fetching(FakeFetch())
        await self.refused(415, "An image_url document must be a PNG, JPEG, TIFF or WebP image.",
                           self.body(document={"type": "image_url", "image_url": self.URL}))

    async def test_a_long_pdf_behind_a_url_is_held_to_the_page_limit(self) -> None:
        many = b"%PDF-1.4\n" + b"<< /Type /Page >>\n" * 6
        self.fetching(FakeFetch(content=many))
        await self.refused(413, "The document has more than 5 pages; send a `pages` list.", self.url_body())
        self.fetching(FakeFetch(content=many))
        result = await self.hook(self.url_body(None) | {"pages": [0, 5]})
        self.assertEqual(result["metadata"]["afxm_ocr"]["pages_requested"], 2)


class OcrMetrics(unittest.TestCase):
    def test_the_ocr_line_is_built_from_litellms_own_response_type(self) -> None:
        from litellm.llms.base_llm.ocr.transformation import OCRResponse

        fields = OCRResponse.model_fields
        self.assertIn("usage_info", fields)
        self.assertIn("pages", fields)
        self.assertTrue({"aocr", "ocr"} <= {call_type.value for call_type in litellm.types.utils.CallTypes})
        self.assertEqual(metrics.OCR_CALL_TYPES, ("ocr", "aocr"))


class GeminiWildcard(unittest.IsolatedAsyncioTestCase):
    """The resolved catalog with a (fake) service-account key: the wildcard group, behind the wrapper plugin.

    `mock_response` answers every call, so nothing reaches Vertex AI and the key is never used to sign.
    """

    def setUp(self) -> None:
        self._callbacks = callback_snapshot()
        environment = mock.patch.dict(os.environ, {"AWS_REGION": "eu-west-1", "VERTEXAI_LOCATION": "europe-west4",
                                                   "GOOGLE_CREDENTIALS_JSON": FAKE_GOOGLE_CREDENTIALS})
        environment.start()
        self.addCleanup(environment.stop)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        target = Path(directory.name) / "resolved.yaml"
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(catalog.main(["catalog.py", str(CATALOG), str(target)]), 0)
        self.doc = yaml.safe_load(target.read_text())

    async def asyncTearDown(self) -> None:
        await asyncio.wait_for(GLOBAL_LOGGING_WORKER.flush(), timeout=30)
        restore_callbacks(self._callbacks)

    def router(self, profile: str) -> tuple[Router, MultiCandidateRouting, list]:
        """A Router on the resolved catalog, the wrapper registered in both places, and the contexts it saw."""
        plugin = MultiCandidateRouting(load_routing_plugin(PROFILES / profile / "switchyard.toml"))
        seen: list = []
        run, inner = plugin.run, plugin._inner.run

        async def recording_run(context):
            seen.append(("wrapper", list(context.candidate_models)))
            return await run(context)

        async def recording_inner(context):
            seen.append(("switchyard", list(context.candidate_models)))
            return await inner(context)

        plugin.run = recording_run
        plugin._inner.run = recording_inner
        litellm.callbacks.append(plugin)
        return Router(model_list=mock_model_list(self.doc), plugins=[plugin], **router_settings(self.doc)), plugin, seen

    async def test_the_wildcard_group_routes_to_the_named_model_on_vertex_ai(self) -> None:
        for profile in ("stage", "random"):
            router, _, seen = self.router(profile)
            calls: list[dict] = []
            real = litellm.acompletion

            async def spy(*args, **kwargs):
                calls.append({name: kwargs.get(name) for name in ("model", "vertex_project", "vertex_location")})
                return await real(*args, **kwargs)

            with mock.patch.object(litellm, "acompletion", spy):
                for name in ("gemini-9-flash", "gemini-9-pro"):
                    response = await router.acompletion(model=f"gemini/{name}", messages=PLAIN)
                    self.assertEqual(served(response), GEMINI_MODEL)  # the mock reply of the one deployment
                    self.assertEqual(response._hidden_params["litellm_model_name"], f"vertex_ai/{name}")
                    self.assertEqual(response.model, name)
            # The model the caller named, on Vertex AI, in the project of the key and the EU location.
            self.assertEqual(calls, [
                {"model": f"vertex_ai/{name}", "vertex_project": "fake-project-for-tests", "vertex_location": "europe-west4"}
                for name in ("gemini-9-flash", "gemini-9-pro")], profile)
            # The wrapper saw one candidate each time, the named model, and left Switchyard out of it.
            self.assertEqual(seen, [("wrapper", ["vertex_ai/gemini-9-flash"]),
                                    ("wrapper", ["vertex_ai/gemini-9-pro"])], profile)

    async def test_a_pinned_model_runs_in_its_own_location_under_both_names(self) -> None:
        router, _, seen = self.router("stage")
        calls: list[dict] = []
        real = litellm.acompletion

        async def spy(*args, **kwargs):
            calls.append({name: kwargs.get(name) for name in ("model", "vertex_project", "vertex_location")})
            return await real(*args, **kwargs)

        with mock.patch.object(litellm, "acompletion", spy):
            for name in GEMINI_PINNED:
                for requested in (name, "gemini/" + name):
                    response = await router.acompletion(model=requested, messages=PLAIN)
                    self.assertEqual(served(response), "vertex_ai/" + name, requested)
        # EU first: europe-west4 here is VERTEXAI_LOCATION; `eu` and `global` are what the catalog pins.
        self.assertEqual(calls, [
            {"model": "vertex_ai/" + name, "vertex_project": "fake-project-for-tests", "vertex_location": location or "europe-west4"}
            for name, location in GEMINI_PINNED.items() for _ in range(2)])
        self.assertNotIn("switchyard", [who for who, _ in seen])

    async def test_the_escalation_fixture_does_not_move_a_gemini_request_to_another_model(self) -> None:
        router, _, seen = self.router("stage")
        messages = json.loads(FIXTURE.read_text())["messages"]
        response = await router.acompletion(model="gemini/gemini-2.5-flash", messages=messages)
        self.assertEqual(response._hidden_params["litellm_model_name"], "vertex_ai/gemini-2.5-flash")
        self.assertNotIn("switchyard", [who for who, _ in seen])

    async def test_the_list_names_the_pinned_models_only_and_each_name_answers(self) -> None:
        """The wildcard groups list nothing: a name in the list is a model verified in its location."""
        from litellm.proxy.auth.model_checks import get_complete_model_list
        from switchyard_gateway import model_listing

        model_listing.install()  # what loading switchyard_gateway.configured does at proxy start
        router, _, seen = self.router("stage")
        names = get_complete_model_list(key_models=[], team_models=[], proxy_model_list=router.get_model_names(),
                                        user_model=None, infer_model_from_keys=False, llm_router=router)
        listed = [name for name in names if "gemini" in name]
        self.assertEqual(sorted(listed), sorted(GEMINI_PINNED_GROUPS))
        self.assertEqual(len(listed), len(set(listed)), "no name twice")
        for hidden in ("gemini-2.5-flash-image", "gemini-flash-experimental", "gemini-live-2.5-flash-native-audio"):
            self.assertIn(hidden, litellm.models_by_provider["vertex_ai"])
            self.assertNotIn(hidden, listed)
        for requested in listed:
            response = await router.acompletion(model=requested, messages=PLAIN)
            self.assertEqual(response._hidden_params["litellm_model_name"],
                             "vertex_ai/" + requested.removeprefix("gemini/"), requested)
        self.assertNotIn("switchyard", [who for who, _ in seen])

    async def test_only_gemini_models_match_the_wildcard(self) -> None:
        router, _, _ = self.router("stage")
        for model in ("gemini/claude-sonnet-4-5", "gemini/text-embedding-005", "vertex_ai/gemini-9-unknown",
                      "gemma-3-27b-it", "geminix-2.5-flash", "vertex_ai/claude-sonnet-4-5", "gemini/"):
            with self.assertRaises(litellm.BadRequestError, msg=model) as refused:
                await router.acompletion(model=model, messages=PLAIN)
            self.assertIn("no healthy deployments", str(refused.exception))

    async def test_the_bedrock_groups_route_as_before_beside_the_wildcard(self) -> None:
        router, _, seen = self.router("stage")
        self.assertEqual(served(await router.acompletion(model=ROUTED, messages=PLAIN)), HAIKU)
        escalation = json.loads(FIXTURE.read_text())["messages"]
        self.assertEqual(served(await router.acompletion(model=ROUTED, messages=escalation)), SONNET)
        self.assertEqual(served(await router.acompletion(model="complex", messages=PLAIN)), SONNET)
        self.assertEqual(seen, [("wrapper", [SONNET, HAIKU]), ("switchyard", [SONNET, HAIKU])] * 2
                         + [("wrapper", [SONNET])])
        # A failing Bedrock group never falls back to Gemini: no fallback names the group.
        self.assertNotIn("gemini", json.dumps(self.doc["router_settings"]["fallbacks"]))

    async def test_a_gemini_call_is_measured_in_the_gemini_family(self) -> None:
        router, _, _ = self.router("stage")
        litellm.callbacks.append(metrics.METRICS)
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            await router.acompletion(model="gemini/gemini-2.5-flash", messages=[{"role": "user", "content": PROMPT}])
            await asyncio.wait_for(GLOBAL_LOGGING_WORKER.flush(), timeout=30)
            deadline = time.monotonic() + 10
            while not metric_lines(output.getvalue()) and time.monotonic() < deadline:
                await asyncio.sleep(0.05)
        (line,) = metric_lines(output.getvalue())
        self.assertEqual((line["status"], line["Family"], line["ModelGroup"], line["Errors"]),
                         ("success", "gemini", "gemini/gemini-2.5-flash", 0), line)
        self.assertIn("gemini-2.5-flash", line["Model"])
        for secret in (PROMPT, FAKE_GOOGLE_KEY["private_key"], FAKE_GOOGLE_KEY["client_email"]):
            self.assertNotIn(secret, output.getvalue())

    async def test_a_caller_cannot_bring_its_own_google_credentials(self) -> None:
        _, plugin, _ = self.router("stage")
        for body in ({"api_key": "caller-key-placeholder"},
                     {"extra_headers": {"Authorization": "Bearer caller-token-placeholder"}}):
            with self.assertRaises(HTTPException) as rejected:
                await plugin.async_pre_call_hook(
                    user_api_key_dict=UserAPIKeyAuth(), cache=DualCache(), call_type="completion",
                    data={"model": "gemini/gemini-2.5-flash", "messages": PLAIN, **body})
            self.assertEqual(rejected.exception.status_code, 400)


class FakeUISettingsTable:
    """The two Prisma actions ui_settings.apply uses on LiteLLM_UISettings."""

    def __init__(self, stored: object = None, failures: int = 0) -> None:
        self.row = None if stored is None else mock.Mock(ui_settings=stored)
        self.failures = failures
        self.finds: list[dict] = []
        self.upserts: list[dict] = []

    async def find_unique(self, where: dict):
        self.finds.append(where)
        if self.failures:
            self.failures -= 1
            raise RuntimeError("relation \"LiteLLM_UISettings\" does not exist")
        return self.row

    async def upsert(self, where: dict, data: dict):
        self.upserts.append({"where": where, "data": data})
        self.row = mock.Mock(ui_settings=data["update"]["ui_settings"])
        return self.row


class UISettings(unittest.IsolatedAsyncioTestCase):
    """ui_settings.apply against a stand-in for the proxy's Prisma client: no database."""

    def setUp(self) -> None:
        from litellm.proxy import proxy_server
        from litellm.proxy.ui_crud_endpoints import proxy_setting_endpoints as endpoints

        self.proxy_server, self.endpoints = proxy_server, endpoints
        self.output = io.StringIO()
        redirect = contextlib.redirect_stdout(self.output)
        redirect.__enter__()
        self.addCleanup(redirect.__exit__, None, None, None)

    async def asyncSetUp(self) -> None:
        await self.proxy_server.ui_settings_cache.async_delete_cache(self.endpoints.UI_SETTINGS_CACHE_KEY)
        self.addAsyncCleanup(self.proxy_server.ui_settings_cache.async_delete_cache,
                             self.endpoints.UI_SETTINGS_CACHE_KEY)

    async def apply(self, table: FakeUISettingsTable | None, wanted: dict, **options) -> bool:
        # UISettingsRepository(client).table reads client.db.litellm_uisettings.
        client = None if table is None else mock.Mock(db=mock.Mock(spec_set=["litellm_uisettings"], litellm_uisettings=table))
        with mock.patch.object(self.proxy_server, "prisma_client", client):
            return await ui_settings.apply(wanted, **{"attempts": 3, "delay": 0, **options})

    def events(self) -> list[dict]:
        return [json.loads(line) for line in self.output.getvalue().splitlines() if line.startswith('{"event"')]

    async def cached(self):
        return await self.proxy_server.ui_settings_cache.async_get_cache(key=self.endpoints.UI_SETTINGS_CACHE_KEY)

    def test_litellm_reads_the_row_and_the_switch_this_module_writes(self) -> None:
        from litellm.repositories.table_repositories import UISettingsRepository

        self.assertEqual(UISettingsRepository.table_name, "litellm_uisettings")
        self.assertEqual(ui_settings.ROW_ID, "ui_settings")
        # LiteLLM drops a stored switch it does not know, so every managed one must be on its list.
        self.assertLessEqual(ui_settings.MANAGED, set(self.endpoints.ALLOWED_UI_SETTINGS_FIELDS))
        self.assertIn("enable_chat_ui", ui_settings.MANAGED)

    async def test_the_first_start_creates_the_row_with_the_chat_page_on(self) -> None:
        table = FakeUISettingsTable()
        self.assertTrue(await self.apply(table, {"enable_chat_ui": True}))
        self.assertEqual(table.finds, [{"id": "ui_settings"}])
        stored = json.dumps({"enable_chat_ui": True})
        self.assertEqual(table.upserts, [{"where": {"id": "ui_settings"},
                                          "data": {"create": {"id": "ui_settings", "ui_settings": stored},
                                                   "update": {"ui_settings": stored}}}])
        self.assertEqual(self.events(), [{"event": "ui_settings_applied", "settings": {"enable_chat_ui": True},
                                          "changed": True}])
        self.assertEqual(await self.cached(), {"enable_chat_ui": True})

    async def test_stored_switches_are_kept_whether_the_row_holds_text_or_a_mapping(self) -> None:
        existing = {"disable_custom_api_keys": True, "enable_chat_ui": False}
        for stored in (json.dumps(existing), dict(existing)):
            table = FakeUISettingsTable(stored)
            self.assertTrue(await self.apply(table, {"enable_chat_ui": True}))
            (upsert,) = table.upserts
            self.assertEqual(upsert["where"], {"id": "ui_settings"})
            self.assertEqual(upsert["data"]["create"]["ui_settings"], upsert["data"]["update"]["ui_settings"])
            self.assertEqual(json.loads(upsert["data"]["update"]["ui_settings"]),
                             {"disable_custom_api_keys": True, "enable_chat_ui": True})
            self.assertEqual(await self.cached(), {"disable_custom_api_keys": True, "enable_chat_ui": True})

    async def test_nothing_is_written_when_the_switch_is_already_stored(self) -> None:
        for stored in (json.dumps({"enable_chat_ui": True, "disable_custom_api_keys": True}),
                       {"enable_chat_ui": True}):
            table = FakeUISettingsTable(stored)
            self.assertTrue(await self.apply(table, {"enable_chat_ui": True}))
            self.assertEqual(table.finds, [{"id": "ui_settings"}])
            self.assertEqual(table.upserts, [])
        self.assertEqual([event["changed"] for event in self.events()], [False, False])
        # The cache is refreshed all the same: a copy from before the restart may be stale.
        self.assertEqual(await self.cached(), {"enable_chat_ui": True})

    async def test_the_chat_page_can_be_switched_off(self) -> None:
        table = FakeUISettingsTable(json.dumps({"enable_chat_ui": True}))
        self.assertTrue(await self.apply(table, {"enable_chat_ui": False}))
        self.assertEqual(json.loads(table.upserts[0]["data"]["update"]["ui_settings"]), {"enable_chat_ui": False})
        self.assertEqual(await self.cached(), {"enable_chat_ui": False})

    async def test_a_stored_switch_litellm_does_not_know_is_kept_in_the_row_and_out_of_the_cache(self) -> None:
        table = FakeUISettingsTable(json.dumps({"some_future_switch": True}))
        self.assertTrue(await self.apply(table, {"enable_chat_ui": True}))
        self.assertEqual(json.loads(table.upserts[0]["data"]["update"]["ui_settings"]),
                         {"some_future_switch": True, "enable_chat_ui": True})
        self.assertEqual(await self.cached(), {"enable_chat_ui": True})

    async def test_it_waits_for_the_tables_and_then_writes_once(self) -> None:
        table = FakeUISettingsTable(failures=2)
        self.assertTrue(await self.apply(table, {"enable_chat_ui": True}, attempts=5))
        self.assertEqual(len(table.finds), 3)
        self.assertEqual(len(table.upserts), 1)

    async def test_without_a_database_it_gives_up_with_one_log_line_and_no_exception(self) -> None:
        self.assertFalse(await self.apply(None, {"enable_chat_ui": True}))
        self.assertEqual(self.events(), [{"event": "ui_settings_failed", "settings": {"enable_chat_ui": True},
                                          "error": "the database client never became ready"}])
        table = FakeUISettingsTable(failures=10)
        self.assertFalse(await self.apply(table, {"enable_chat_ui": True}))
        self.assertEqual(table.upserts, [])
        self.assertIn("RuntimeError", self.events()[-1]["error"])

    async def test_schedule_starts_the_write_on_the_running_loop(self) -> None:
        self.assertFalse(ui_settings.schedule({}))
        self.assertFalse(ui_settings.schedule({"GATEWAY_UI_SETTINGS": "unset"}))
        with self.assertRaises(ValueError):
            ui_settings.schedule({"GATEWAY_UI_SETTINGS": '{"store_model_in_db": true}'})
        table = FakeUISettingsTable()
        client = mock.Mock(db=mock.Mock(spec_set=["litellm_uisettings"], litellm_uisettings=table))
        with mock.patch.object(self.proxy_server, "prisma_client", client):
            self.assertTrue(ui_settings.schedule({"GATEWAY_UI_SETTINGS": '{"enable_chat_ui": true}'}))
            (task,) = ui_settings._tasks
            self.assertTrue(await asyncio.wait_for(task, timeout=30))
        self.assertEqual(json.loads(table.upserts[0]["data"]["update"]["ui_settings"]), {"enable_chat_ui": True})
        await asyncio.sleep(0)
        self.assertEqual(ui_settings._tasks, set())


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
        # No GOOGLE_CREDENTIALS_JSON here: the Gemini and OCR groups are not served.
        self.assertEqual(names, {*TIERS, ROUTED, *CATALOG_IDS, *BEDROCK_ID_GROUPS, *EMBEDDING_GROUPS})
        self.assertEqual(len(self.proxy_server.llm_router.model_list), len(resolved_catalog()["model_list"]))
        self.assertEqual(len(self.proxy_server.llm_router.model_list), len(load_catalog()["model_list"]) - 3 - len(GEMINI_PINNED_GROUPS))
        # No SSO client either, so the resolved catalog leaves env-credential login possible.
        self.assertIs(self.proxy_server.general_settings["disable_env_credential_login"], False)
        self.assertEqual(self.proxy_server.llm_router.fallbacks, load_catalog()["router_settings"]["fallbacks"])
        registered = [type(callback).__name__ for callback in litellm.callbacks]
        self.assertIn("MultiCandidateRouting", registered)
        self.assertIn("GatewayMetrics", registered)

    def test_liveliness_answers_without_a_key(self) -> None:
        response = self.client.get("/health/liveliness")
        self.assertEqual(response.status_code, 200)
        self.assertIn("alive", response.text)

    def test_inference_without_a_key_is_rejected(self) -> None:
        # Every inference path the load balancer forwards for all clients (API_PATHS in lib/gateway-service.ts).
        for path in ("/v1/chat/completions", "/chat/completions", "/v1/messages", "/v1/messages/count_tokens"):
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
        ids = [entry["id"] for entry in response.json()["data"]]
        # The list is the catalog: the tier, routed, and pinned groups, and one name per listed Bedrock
        # model. Each appears once. No wildcard group is expanded from LiteLLM's bundled map, which
        # names models with no inference profile in the account and misses others.
        self.assertEqual(len(ids), len(set(ids)))
        self.assertEqual(sorted(ids), sorted([*TIERS, ROUTED, *CATALOG_IDS, *OPEN_GROUPS, *EMBEDDING_GROUPS]))
        self.assertEqual(len(ids), 9 + 59 + 3)
        # The proxy start installed the rule (switchyard_gateway.configured), in place of LiteLLM's expansion.
        from litellm.proxy.auth import model_checks
        self.assertTrue(getattr(model_checks.get_known_models_from_wildcard, "_afxm_model_listing", False))
        for name in ("bedrock/global.amazon.ergo-1.0", "bedrock/global.openai.gpt-5.4", "bedrock/global.openai.gpt-6.2-sol",
                     "bedrock/global.xai.grok-4.7", "bedrock/eu.anthropic.claude-opus-5-5",
                     "bedrock/eu.anthropic.claude-sonnet-5-5", "bedrock/eu.amazon.nova-2-lite-v1:0",
                     "bedrock/eu.mistral.pixtral-large-2502-v1:0", "bedrock/qwen.qwen3-32b-v1:0",
                     "bedrock/openai.gpt-oss-120b-1:0", "bedrock/google.gemma-3-27b-it"):
            self.assertIn(name, ids)
        chat = [name for name in ids if name not in EMBEDDING_GROUPS]
        self.assertNotRegex(json.dumps(chat), r"\*|gemini|vertex|ocr|bedrock/us\.|embed")
        # Names LiteLLM's map has under the Claude prefix, for profiles the account does not have.
        for name in ("bedrock/eu.anthropic.claude-fable-5", "bedrock/eu.anthropic.claude-3-5-sonnet-20240620-v1:0"):
            self.assertNotIn(name, ids)
        # Models Bedrock has retired are not listed. Llama has no listed model now; its wildcard group stays.
        for name in ("bedrock/eu.anthropic.claude-3-haiku-20240307-v1:0", "bedrock/eu.anthropic.claude-3-sonnet-20240229-v1:0",
                     "bedrock/eu.meta.llama3-2-1b-instruct-v1:0", "bedrock/eu.meta.llama3-2-3b-instruct-v1:0"):
            self.assertNotIn(name, ids)

    def test_token_counts_are_a_local_estimate_with_no_call_to_bedrock(self) -> None:
        """LiteLLM 1.113 would ask Bedrock's CountTokens API, which refuses the catalog's models."""
        from litellm.llms.bedrock.count_tokens.bedrock_token_counter import BedrockTokenCounter

        # The proxy start installed the rule (switchyard_gateway.configured).
        self.assertTrue(getattr(BedrockTokenCounter.should_use_token_counting_api, "_afxm_token_counting", False))
        self.assertIs(BedrockTokenCounter().should_use_token_counting_api(custom_llm_provider="bedrock"), False)
        with mock.patch.object(BedrockTokenCounter, "count_tokens",
                               side_effect=AssertionError("Bedrock must not be asked")) as provider:
            for model in ("claude-haiku", "complex", "nova-micro", "bedrock/eu.anthropic.claude-haiku-5-5"):
                response = self.client.post("/v1/messages/count_tokens",
                                            headers={"Authorization": f"Bearer {MASTER_KEY}"},
                                            json={"model": model, "messages": [{"role": "user", "content": PROMPT}]})
                self.assertEqual(response.status_code, 200, (model, response.text))
                self.assertGreater(response.json()["input_tokens"], 0, model)
        provider.assert_not_called()

    def test_agent_traces_are_refused_unless_lens_may_store_content(self) -> None:
        """Agent spans carry prompts and replies; LENS_STORE_CONTENT (default off) decides whether Lens gets them."""
        from litellm.integrations.lens.proxy import tracing_endpoints
        from switchyard_gateway import lens

        # The proxy start installed the rule (switchyard_gateway.configured). Lens is off here: LiteLLM's own answer.
        installed = tracing_endpoints._forward_to_lens
        self.assertTrue(getattr(installed, "_afxm_lens_content", False))
        for path in ("/v1/traces", "/v1/logs"):
            response = self.client.post(path, headers={"Authorization": f"Bearer {MASTER_KEY}"}, json={})
            self.assertEqual(response.status_code, 501, (path, response.text))

        calls: list[str] = []

        async def original(path, request, auth, tracing):
            calls.append(path)
            return "forwarded"

        request = mock.Mock(headers={"content-type": "application/json"})
        try:
            for setting, expected in (({}, 403), ({"LENS_STORE_CONTENT": "false"}, 403),
                                      ({"LENS_STORE_CONTENT": "true"}, "forwarded")):
                tracing_endpoints._forward_to_lens = original
                lens.install(setting)
                for path in ("/v1/traces", "/v1/logs"):
                    answer = asyncio.run(tracing_endpoints._forward_to_lens(path, request, None, object()))
                    self.assertEqual(getattr(answer, "status_code", answer), expected, (setting, path))
                    if expected == 403:
                        self.assertIn(b"LENS_STORE_CONTENT", answer.body)
                # With Lens off the question does not arise: LiteLLM answers.
                self.assertEqual(asyncio.run(tracing_endpoints._forward_to_lens("/v1/traces", request, None, None)),
                                 "forwarded")
            # Off twice: only the Lens-off call got through. On: both routes, then the Lens-off call.
            self.assertEqual(calls, ["/v1/traces", "/v1/traces", "/v1/traces", "/v1/logs", "/v1/traces"])
            tracing_endpoints._forward_to_lens = original
            with self.assertRaisesRegex(ValueError, "LENS_STORE_CONTENT must be true or false"):
                lens.install({"LENS_STORE_CONTENT": "yes"})
        finally:
            tracing_endpoints._forward_to_lens = installed

    def test_the_chat_model_list_gets_its_logos_from_the_gateway(self) -> None:
        """The Chat page's model list has no logo code; every UI page loads the gateway's script, and its logos exist."""
        import re

        from switchyard_gateway import ui_patch

        script = (REPO / "docker" / "gateway" / "ui" / "chat-model-logos.js").read_text()
        logos = set(re.findall(r"'([a-z0-9_-]+\.(?:svg|png))'", script))
        self.assertGreaterEqual(logos, {"bedrock.svg", "google.svg", "claude.svg", "aws.svg"})
        for ui in (Path(litellm.__file__).parent / "proxy" / "_experimental" / "out", Path("/var/lib/litellm/ui")):
            self.assertEqual((ui / ui_patch.SCRIPT_PATH).read_text(), script, ui)
            self.assertIn(ui_patch.TAG, (ui / "chat" / "index.html").read_text(), ui)
            self.assertIn(ui_patch.TAG, (ui / "index.html").read_text(), ui)
            for logo in sorted(logos):
                self.assertTrue((ui / "assets" / "logos" / logo).is_file(), (ui, logo))

    def test_every_listed_bedrock_name_reaches_its_model_on_the_converse_api(self) -> None:
        """A listed name is callable: each gets as far as signing the call to exactly its Bedrock ID."""
        seen: list[tuple[str, str]] = []
        real = litellm.acompletion

        async def spy(*args, **kwargs):
            seen.append((kwargs.get("model"), kwargs.get("aws_region_name")))
            return await real(*args, **kwargs)

        response = self.client.get("/v1/models", headers={"Authorization": f"Bearer {MASTER_KEY}"})
        listed = [entry["id"] for entry in response.json()["data"]
                  if entry["id"].startswith(OPEN_PREFIX) and entry["id"] not in EMBEDDING_GROUPS]
        self.assertEqual(len(listed), 59)
        # A failed call cools its deployment down: start from, and leave, a router with none cooling.
        store = self.proxy_server.llm_router.health().cooldowns.cooldown_store

        def no_cooldowns() -> None:
            store.flush_local()
            store.flush_local_counters()

        no_cooldowns()
        self.addCleanup(no_cooldowns)
        with mock.patch.object(litellm, "acompletion", spy), \
                mock.patch.object(self.proxy_server.llm_router, "num_retries", 0):
            for name in listed:
                response = self.post("/v1/chat/completions", key=MASTER_KEY, model=name)
                self.assertEqual(response.status_code, 401, (name, response.text))
                self.assertIn("Unable to locate credentials", response.text, name)
        called = {model for model, _ in seen}
        self.assertEqual(called, {name.replace("bedrock/", "bedrock/converse/", 1) for name in listed})
        self.assertEqual({region for _, region in seen}, {"eu-west-1"})

    def test_the_request_guard_runs_for_an_authenticated_request(self) -> None:
        for path in ("/v1/chat/completions", "/v1/messages"):
            response = self.post(path, key=MASTER_KEY, api_key="caller-key-placeholder")
            self.assertEqual(response.status_code, 400, path)
            self.assertIn(REJECTION.format(field="api_key"), response.text)

    # With a wildcard group in the catalog LiteLLM hands every name to the router, which finds no deployment.
    NO_DEPLOYMENT = "There are no healthy deployments for this model"

    def test_a_model_outside_the_catalog_is_refused(self) -> None:
        for model in ("gpt-4o", "anthropic.claude-sonnet-5-5", "global.anthropic.claude-sonnet-5-5",
                      "bedrock/global.anthropic.claude-sonnet-5-5",
                      "bedrock/us.anthropic.claude-sonnet-5-5", "bedrock/eu.meta.other-x", "bedrock/*",
                      "bedrock/us.amazon.ergo-1.0", "bedrock/cohere.embed-english-v3", "bedrock/global.amazon.nova-pro-v1:0",
                      "bedrock/converse/eu.amazon.nova-premier-v1:0", "bedrock/converse/us.anthropic.claude-sonnet-5-5",
                      "bedrock/converse/anthropic.claude-sonnet-5-5"):
            response = self.post("/v1/chat/completions", key=MASTER_KEY, model=model)
            self.assertEqual(response.status_code, 400, model)
            self.assertIn(self.NO_DEPLOYMENT, response.text)
            self.assertNotIn("Unable to locate credentials", response.text, model)

    def test_a_family_wildcard_model_gets_as_far_as_the_missing_aws_credentials(self) -> None:
        # Offline proof that the wildcard matched and the Bedrock call was built: it has no credentials.
        for model in ("bedrock/eu.anthropic.claude-opus-6", "bedrock/eu.amazon.nova-3-lite-v1:0",
                      "bedrock/global.openai.gpt-7", "bedrock/qwen.qwen3-coder-next", "eu.anthropic.claude-sonnet-5-5"):
            for path in ("/v1/chat/completions", "/v1/messages"):
                response = self.post(path, key=MASTER_KEY, model=model)
                self.assertEqual(response.status_code, 401, (path, model, response.text))
                self.assertIn("Unable to locate credentials", response.text)

    def test_a_wildcard_call_is_measured_under_its_model_and_family(self) -> None:
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(self.post("/v1/chat/completions", key=MASTER_KEY,
                                       model="bedrock/eu.anthropic.claude-opus-6").status_code, 401)
            deadline = time.monotonic() + 10
            while not metric_lines(output.getvalue()) and time.monotonic() < deadline:
                time.sleep(0.05)
        (line,) = metric_lines(output.getvalue())
        self.assertEqual((line["status"], line["ModelGroup"], line["Model"], line["Family"], line["Region"]),
                         ("failure", "wildcard", "unknown", "claude", "eu"))  # a failed wildcard call: no caller text

    def test_a_listed_model_is_measured_under_its_group_family_and_region(self) -> None:
        for model, family, region in (("bedrock/global.openai.gpt-5.4", "openai", "global"),
                                      ("bedrock/qwen.qwen3-32b-v1:0", "qwen", "eu")):
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                self.assertEqual(self.post("/v1/chat/completions", key=MASTER_KEY, model=model).status_code, 401)
                deadline = time.monotonic() + 10
                while not metric_lines(output.getvalue()) and time.monotonic() < deadline:
                    time.sleep(0.05)
            line = metric_lines(output.getvalue())[-1]
            # The group is a catalog name, not caller text, so it is a dimension value.
            self.assertEqual((line["status"], line["ModelGroup"], line["Model"], line["Family"], line["Region"]),
                             ("failure", model, model.removeprefix("bedrock/"), family, region))

    def test_gemini_is_not_served_without_a_google_key(self) -> None:
        for model in ("gemini/gemini-2.5-flash", *GEMINI_GROUPS, "vertex_ai/gemini-2.5-flash", "gemini-2.5-flash",
                      "gemini-3.6-flash", "gemini/gemini-3.6-flash", "gemini-9-unknown"):
            response = self.post("/v1/chat/completions", key=MASTER_KEY, model=model)
            self.assertEqual(response.status_code, 400, model)
            self.assertIn(self.NO_DEPLOYMENT, response.text)

    def test_ocr_needs_a_key_answers_404_while_disabled_and_503_without_a_google_key(self) -> None:
        document = {"type": "document_url", "document_url": "data:application/pdf;base64,JVBERi0xLjQK"}
        body = {"model": OCR_GROUP, "document": document}
        admin = {"Authorization": f"Bearer {MASTER_KEY}"}
        with mock.patch.dict(os.environ, {"OCR_ENABLED": "false"}):
            for path in ("/v1/ocr", "/ocr"):
                self.assertEqual(self.client.post(path, json=body).status_code, 401, path)
                response = self.client.post(path, json=body, headers=admin)
                self.assertEqual(response.status_code, 404, response.text)
                self.assertIn("OCR is disabled on this gateway (OCR_ENABLED=false).", response.text)
            # The flag answers before anything else is looked at: no model, a chat model, a file upload.
            for payload in ({}, {"model": "complex", "document": document}):
                response = self.client.post("/v1/ocr", json=payload, headers=admin)
                self.assertEqual(response.status_code, 404, response.text)
            response = self.client.post("/v1/ocr", data={"model": OCR_GROUP}, files={"file": ("a.pdf", b"%PDF-1.4\n")},
                                        headers=admin)
            self.assertEqual(response.status_code, 404, response.text)
        # On by default, but this proxy has no GOOGLE_CREDENTIALS_JSON, so the container dropped the
        # OCR deployment: an authenticated request gets a clear 503 and nothing is called.
        self.assertNotIn("OCR_ENABLED", os.environ)
        for path in ("/v1/ocr", "/ocr"):
            self.assertEqual(self.client.post(path, json=body).status_code, 401, path)
        missing = "OCR is not configured on this gateway: no Google service-account key is stored."
        for response in (self.client.post("/v1/ocr", json=body, headers=admin),
                         self.client.post("/ocr", json=body, headers=admin),
                         self.client.post("/v1/ocr", json={**body, "prompt": "x"}, headers=admin),
                         self.client.post("/v1/ocr", json={**body, "model": "complex"}, headers=admin),
                         self.client.post("/v1/ocr", data={"model": OCR_GROUP},
                                          files={"file": ("a.pdf", b"%PDF-1.4\n", "application/pdf")}, headers=admin)):
            self.assertEqual(response.status_code, 503, response.text)
            self.assertIn(missing, response.text)
            self.assertNotIn(self.NO_DEPLOYMENT, response.text)
            self.assertNotIn("pages", response.json())
        # The group is not a chat model either.
        response = self.post("/v1/chat/completions", key=MASTER_KEY, model=OCR_GROUP)
        self.assertEqual(response.status_code, 400, response.text)
        self.assertIn("The model afxm-ocr answers on /v1/ocr only.", response.text)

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
            response=userinfo, jwt_handler=ClaimReading(self.proxy_server.litellm_jwtauth), role_mappings=mappings)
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
            jwt_handler=ClaimReading(self.proxy_server.litellm_jwtauth), role_mappings=mappings)
        self.assertEqual(user.user_role, LitellmUserRoles.INTERNAL_USER_VIEW_ONLY)


# Runs in its own interpreter: the proxy keeps its settings in module globals, so one
# process holds one configuration. Starts the proxy on the catalog resolved for this
# environment and posts the Admin UI login forms. LiteLLM needs a database to issue the
# UI session key, so the two database calls behind a successful login are stubbed; the
# credential check before them is LiteLLM's own.
LOGIN_PROBE = r"""
import contextlib, io, json, os, sys, tempfile
from pathlib import Path
from unittest import mock

from switchyard_gateway import catalog

directory = Path(tempfile.mkdtemp())
os.environ["CONFIG_FILE_PATH"] = str(directory / "litellm.resolved.yaml")
output = io.StringIO()
with contextlib.redirect_stdout(output):
    code = catalog.main(["catalog.py", sys.argv[1], os.environ["CONFIG_FILE_PATH"]])
assert code == 0, output.getvalue()
resolved = json.loads(output.getvalue())

from fastapi.testclient import TestClient
from litellm.proxy import proxy_server
from litellm.proxy.auth import login_utils

attempts = json.loads(sys.argv[2])
results = []
with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
    with TestClient(proxy_server.app) as client, \
            mock.patch.object(login_utils, "user_update", mock.AsyncMock()) as user_update, \
            mock.patch.object(login_utils, "generate_key_helper_fn",
                              mock.AsyncMock(return_value={"token": "sk-ui-session-for-tests"})) as session_key, \
            mock.patch.dict(os.environ, {"DATABASE_URL": "postgresql://stubbed.invalid/none"}):
        setting = proxy_server.general_settings.get("disable_env_credential_login")
        for path, username, password in attempts:
            before = session_key.await_count
            form = {"username": username, "password": password}
            response = (client.post(path, data=form, follow_redirects=False) if path == "/login"
                        else client.post(path, json=form, follow_redirects=False))
            results.append({"path": path, "username": username, "status": response.status_code,
                            "location": response.headers.get("location"),
                            "session_cookie": "token" in response.cookies,
                            "session_keys_issued": session_key.await_count - before,
                            "error": response.text[:300] if response.status_code >= 400 else None})
        key = {"Authorization": "Bearer " + os.environ["LITELLM_MASTER_KEY"]}
        api = client.get("/v1/models", headers=key).status_code
print("PROBE " + json.dumps({"env_credential_login": resolved["env_credential_login"], "setting": setting,
                             "results": results, "api_with_master_key": api}))
"""


class AdminLogin(unittest.TestCase):
    """POST /login and /v2/login on the proxy, with and without an SSO client configured."""

    UI_LOGIN = {"UI_USERNAME": "ui-admin", "UI_PASSWORD": "ui-generated-password"}
    SSO = {"GENERIC_CLIENT_ID": "client-id-for-tests", "GENERIC_CLIENT_SECRET": "client-secret-for-tests",
           "GENERIC_AUTHORIZATION_ENDPOINT": "https://id.example.net/authorize",
           "GENERIC_TOKEN_ENDPOINT": "https://id.example.net/oauth/token",
           "GENERIC_USERINFO_ENDPOINT": "https://id.example.net/userinfo"}

    def probe(self, environ: dict[str, str], attempts: list[tuple[str, str, str]]) -> dict:
        env = {"PATH": os.environ["PATH"], "HOME": tempfile.gettempdir(), "PYTHONDONTWRITEBYTECODE": "1",
               "PYTHONPATH": os.environ.get("PYTHONPATH", ""),
               "LITELLM_MASTER_KEY": MASTER_KEY, "AWS_REGION": "eu-west-1", "LITELLM_LOCAL_MODEL_COST_MAP": "True",
               "SWITCHYARD_LITELLM_CONFIG": str(PROFILES / "stage" / "switchyard.toml"), **environ}
        result = subprocess.run([sys.executable, "-c", LOGIN_PROBE, str(CATALOG), json.dumps(attempts)],
                                env=env, capture_output=True, text=True, timeout=180, cwd=tempfile.gettempdir())
        lines = [line for line in result.stdout.splitlines() if line.startswith("PROBE ")]
        self.assertEqual(len(lines), 1, result.stdout[-2000:] + result.stderr[-4000:])
        return json.loads(lines[0].removeprefix("PROBE "))

    def attempts(self, *logins: tuple[str, str]) -> list[tuple[str, str, str]]:
        return [(path, username, password) for path in ("/login", "/v2/login") for username, password in logins]

    def test_with_an_sso_client_no_env_credential_or_master_key_login_is_accepted(self) -> None:
        probe = self.probe({**self.SSO, **self.UI_LOGIN}, self.attempts(
            ("admin", MASTER_KEY), ("ui-admin", "ui-generated-password"), ("ui-admin", MASTER_KEY),
            ("admin", "wrong-password")))
        self.assertEqual((probe["env_credential_login"], probe["setting"]), ("off", True))
        self.assertEqual(len(probe["results"]), 8)
        for result in probe["results"]:
            self.assertEqual(result["status"], 401, result)
            self.assertIn("Invalid credentials used to access UI", result["error"])
            self.assertEqual((result["location"], result["session_cookie"], result["session_keys_issued"]),
                             (None, False, 0), result)
        # The master key still administers the proxy over the API.
        self.assertEqual(probe["api_with_master_key"], 200)

    def test_without_an_sso_client_the_generated_ui_login_is_accepted(self) -> None:
        probe = self.probe(self.UI_LOGIN, self.attempts(
            ("ui-admin", "ui-generated-password"), ("ui-admin", MASTER_KEY), ("ui-admin", "wrong-password"),
            ("admin", "ui-generated-password")))
        self.assertEqual((probe["env_credential_login"], probe["setting"]), ("on", False))
        by_path: dict[str, list[dict]] = {}
        for result in probe["results"]:
            by_path.setdefault(result["path"], []).append(result)
        for path, (ui_login, master_key, wrong_password, wrong_user) in by_path.items():
            self.assertEqual((ui_login["session_keys_issued"], ui_login["session_cookie"]), (1, True), ui_login)
            # With UI_PASSWORD set, LiteLLM does not take the master key as the password.
            for refused in (master_key, wrong_password, wrong_user):
                self.assertEqual((refused["status"], refused["session_keys_issued"], refused["session_cookie"]),
                                 (401, 0, False), (path, refused))
        # The form login redirects to the Admin UI; the JSON login returns where to go.
        self.assertEqual(by_path["/login"][0]["status"], 303, by_path["/login"][0])
        self.assertTrue(by_path["/login"][0]["location"].endswith("/ui?login=success"), by_path["/login"][0])
        self.assertEqual(by_path["/v2/login"][0]["status"], 200, by_path["/v2/login"][0])
        self.assertEqual(probe["api_with_master_key"], 200)

    def test_without_an_sso_client_and_without_ui_credentials_admin_and_the_master_key_sign_in(self) -> None:
        # A local run with no Auth0 settings and no UI_USERNAME: LiteLLM's default login.
        probe = self.probe({}, [("/login", "admin", MASTER_KEY), ("/login", "admin", "wrong-password")])
        self.assertEqual((probe["env_credential_login"], probe["setting"]), ("on", False))
        accepted, refused = probe["results"]
        self.assertEqual((accepted["status"], accepted["session_keys_issued"], accepted["session_cookie"]),
                         (303, 1, True), accepted)
        self.assertEqual((refused["status"], refused["session_keys_issued"]), (401, 0), refused)

    def test_half_an_sso_client_does_not_lock_the_admin_ui(self) -> None:
        # apply_login_policy needs both the client ID and the secret before it keeps env login off.
        probe = self.probe({"GENERIC_CLIENT_ID": "client-id-for-tests"}, [("/login", "admin", MASTER_KEY)])
        self.assertEqual((probe["env_credential_login"], probe["setting"]), ("on", False))
        (accepted,) = probe["results"]
        self.assertEqual((accepted["status"], accepted["session_keys_issued"]), (303, 1), accepted)


if __name__ == "__main__":
    unittest.main()

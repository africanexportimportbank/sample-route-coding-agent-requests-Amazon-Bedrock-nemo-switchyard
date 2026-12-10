"""switchyard_gateway.catalog: overrides and validation, without LiteLLM or PyYAML."""
import contextlib
import copy
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
# apply_overrides and validate have no third-party imports, so the module loads on the host.
_spec = importlib.util.spec_from_file_location(
    "catalog", ROOT / "docker" / "gateway" / "switchyard_gateway" / "catalog.py")
catalog = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(catalog)

try:
    import yaml
except ImportError:  # The in-image tests cover the shipped file when the host has no PyYAML.
    yaml = None

SHIPPED = ROOT / "profiles" / "litellm.yaml"
# catalog_id -> (Bedrock ID, family, tier, input price, output price), as in profiles/litellm.yaml.
ENTRIES = {
    "nova-micro": ("eu.amazon.nova-micro-v1:0", "nova", "simple", 0.00000004, 0.00000016),
    "nova-lite": ("eu.amazon.nova-lite-v1:0", "nova", "simple", 0.000000069, 0.000000276),
    "nova-pro": ("eu.amazon.nova-pro-v1:0", "nova", "standard", 0.00000092, 0.00000368),
    "claude-haiku": ("eu.anthropic.claude-haiku-5-5", "claude", "standard", 0.00000011, 0.00000055),
    "claude-sonnet": ("eu.anthropic.claude-sonnet-5-5", "claude", "complex", 0.0000022, 0.000011),
}
GROUPS = [("simple", "nova-lite"), ("simple", "nova-micro"), ("standard", "claude-haiku"),
          ("standard", "nova-pro"), ("complex", "claude-sonnet"), ("switchyard", "claude-sonnet"),
          ("switchyard", "claude-haiku"), *((catalog_id, catalog_id) for catalog_id in ENTRIES)]
FALLBACKS = [{"simple": ["standard"]}, {"standard": ["complex"]}, {"complex": ["standard"]},
             {"switchyard": ["complex", "standard"]}]


ABSENT = object()


def deployment(group, catalog_id):
    bedrock_id, family, tier, price_in, price_out = ENTRIES[catalog_id]
    return {"model_name": group,
            "litellm_params": {"model": "bedrock/converse/" + bedrock_id, "aws_region_name": "os.environ/AWS_REGION",
                               "input_cost_per_token": price_in, "output_cost_per_token": price_out},
            "model_info": {"catalog_id": catalog_id, "catalog_family": family, "catalog_tier": tier}}


def document():
    """A catalog shaped like the shipped one, with one mapping per deployment (no shared objects)."""
    return {"model_list": [deployment(group, catalog_id) for group, catalog_id in GROUPS],
            "router_settings": {"fallbacks": copy.deepcopy(FALLBACKS)}}


# The two family wildcard groups, as profiles/litellm.yaml writes them: group -> (model, catalog_id, family).
WILDCARDS = {
    "bedrock/eu.anthropic.claude-*": ("bedrock/converse/eu.anthropic.claude-*", "claude-any", "claude"),
    "bedrock/eu.amazon.nova-*": ("bedrock/converse/eu.amazon.nova-*", "nova-any", "nova"),
}
CLAUDE_ANY, NOVA_ANY = WILDCARDS
WILDCARD_RULE = "a wildcard entry must be one of " + ", ".join(
    f"{group} ({family})" for group, (_, family) in catalog.BEDROCK_WILDCARDS.items())
OPEN_RULE = ("an entry without a tier and prices must be group bedrock/<Bedrock ID> "
             "on model bedrock/converse/<the same ID>")
CLAUDE_RULE = ("a claude model must have an ID that starts with eu.anthropic.claude- or global.anthropic.claude-: "
               "an EU inference profile or an in-Region model, and a global profile only when the model has no EU profile")
NOVA_RULE = CLAUDE_RULE.replace("claude model", "nova model").replace("anthropic.claude-", "amazon.nova-")
FAMILY_RULE = "model_info.catalog_family must be one of " + ", ".join(catalog.BEDROCK_FAMILIES)


def open_entry(bedrock_id, family, catalog_id="added", **params):
    """An open entry as profiles/litellm.yaml writes it: group bedrock/<ID> on bedrock/converse/<ID>."""
    return {"model_name": "bedrock/" + bedrock_id,
            "litellm_params": {"model": "bedrock/converse/" + bedrock_id, "aws_region_name": "os.environ/AWS_REGION",
                               **params},
            "model_info": {"catalog_id": catalog_id, "catalog_family": family}}


def wildcard_entry(group, **params):
    model, catalog_id, family = WILDCARDS[group]
    return {"model_name": group,
            "litellm_params": {"model": model, "aws_region_name": "os.environ/AWS_REGION", **params},
            "model_info": {"catalog_id": catalog_id, "catalog_family": family}}


def document_with_wildcards():
    doc = document()
    doc["model_list"].extend(wildcard_entry(group) for group in WILDCARDS)
    return doc


def deployments(doc, catalog_id):
    return [entry for entry in doc["model_list"] if entry["model_info"].get("catalog_id") == catalog_id]


class OverrideTests(unittest.TestCase):
    def test_variable_name_is_the_upper_cased_catalog_id(self):
        self.assertEqual(catalog.override_variable("claude-sonnet"), "GATEWAY_MODEL_CLAUDE_SONNET")
        self.assertEqual(catalog.override_variable("nova-micro"), "GATEWAY_MODEL_NOVA_MICRO")

    def test_no_override_leaves_the_catalog_unchanged(self):
        doc = document()
        self.assertEqual(catalog.apply_overrides(doc, {}), {})
        self.assertEqual(catalog.apply_overrides(doc, {"GATEWAY_MODEL_CLAUDE_SONNET": "  ", "PATH": "/bin"}), {})
        self.assertEqual(doc, document())

    def test_an_override_reaches_every_deployment_of_the_entry_and_no_other(self):
        doc = document()
        applied = catalog.apply_overrides(doc, {"GATEWAY_MODEL_CLAUDE_SONNET": " eu.anthropic.claude-sonnet-5 "})
        self.assertEqual(applied, {"claude-sonnet": "eu.anthropic.claude-sonnet-5"})
        changed = deployments(doc, "claude-sonnet")
        self.assertEqual(sorted(entry["model_name"] for entry in changed), ["claude-sonnet", "complex", "switchyard"])
        for entry in changed:
            self.assertEqual(entry["litellm_params"]["model"], "bedrock/converse/eu.anthropic.claude-sonnet-5")
        untouched = [entry for entry in doc["model_list"] if entry not in changed]
        self.assertEqual(untouched, [entry for entry in document()["model_list"]
                                     if entry["model_info"]["catalog_id"] != "claude-sonnet"])
        self.assertEqual(catalog.validate(doc), [])

    def test_several_overrides_apply_together(self):
        doc = document()
        applied = catalog.apply_overrides(doc, {"GATEWAY_MODEL_NOVA_LITE": "eu.amazon.nova-2-lite-v1:0",
                                                "GATEWAY_MODEL_CLAUDE_HAIKU": "eu.anthropic.claude-haiku-6"})
        self.assertEqual(applied, {"nova-lite": "eu.amazon.nova-2-lite-v1:0",
                                   "claude-haiku": "eu.anthropic.claude-haiku-6"})
        self.assertEqual(len(deployments(doc, "claude-haiku")), 3)
        self.assertEqual({entry["litellm_params"]["model"] for entry in deployments(doc, "claude-haiku")},
                         {"bedrock/converse/eu.anthropic.claude-haiku-6"})
        self.assertEqual(catalog.validate(doc), [])

    def test_an_override_is_validated_like_any_other_model(self):
        for value, expected in [
            ("us.anthropic.claude-sonnet-5", CLAUDE_RULE),
            ("anthropic.claude-sonnet-5", CLAUDE_RULE),
            ("eu.amazon.nova-pro-v1:0", CLAUDE_RULE),
            ("global.openai.gpt-5.4", CLAUDE_RULE),
            ("bedrock/converse/eu.anthropic.claude-sonnet-5", "model must be bedrock/converse/<inference profile ID>"),
            ("eu.anthropic.claude sonnet", "model must be bedrock/converse/<inference profile ID>"),
        ]:
            doc = document()
            catalog.apply_overrides(doc, {"GATEWAY_MODEL_CLAUDE_SONNET": value})
            problems = catalog.validate(doc)
            self.assertTrue(any(expected in problem for problem in problems), (value, problems))

    def test_entries_without_a_catalog_id_are_skipped(self):
        doc = document()
        doc["model_list"][0]["model_info"] = {}
        doc["model_list"].append("not a mapping")
        self.assertEqual(catalog.apply_overrides(doc, {"GATEWAY_MODEL_NOVA_MICRO": "eu.amazon.nova-micro-v2:0"}),
                         {"nova-micro": "eu.amazon.nova-micro-v2:0"})


class ValidationTests(unittest.TestCase):
    def problems(self, change):
        doc = document()
        change(doc)
        return catalog.validate(doc)

    def assert_problem(self, change, expected):
        problems = self.problems(change)
        self.assertTrue(any(expected in problem for problem in problems), problems)
        return problems

    def test_the_reference_catalog_is_valid(self):
        self.assertEqual(catalog.validate(document()), [])

    def test_an_empty_catalog_is_one_problem(self):
        self.assertEqual(catalog.validate({}), ["model_list is empty"])
        self.assertEqual(catalog.validate({"model_list": []}), ["model_list is empty"])
        self.assertEqual(catalog.validate({"model_list": "simple"}), ["model_list is empty"])

    def test_only_eu_inference_profiles_on_the_converse_api_pass(self):
        for model in ["bedrock/converse/us.anthropic.claude-sonnet-5-5",
                      "bedrock/converse/globalx.anthropic.claude-sonnet-5-5",
                      "bedrock/converse/global.amazon.nova-premier-v1:0",
                      "bedrock/converse/anthropic.claude-sonnet-5-5",
                      "bedrock/converse/eu.cohere.embed-v4:0",
                      "bedrock/converse/apac.anthropic.claude-sonnet-5-5"]:
            def change(doc, model=model):
                for entry in deployments(doc, "claude-sonnet"):
                    entry["litellm_params"]["model"] = model
            self.assert_problem(change, CLAUDE_RULE)
        for model in ["bedrock/eu.anthropic.claude-sonnet-5-5", "bedrock/invoke/eu.anthropic.claude-sonnet-5-5",
                      "eu.anthropic.claude-sonnet-5-5", "openai/gpt-4o", "", "bedrock/converse/"]:
            def change(doc, model=model):
                for entry in deployments(doc, "claude-sonnet"):
                    entry["litellm_params"]["model"] = model
            self.assert_problem(change, "model must be bedrock/converse/<inference profile ID>")

    def test_region_policy_a_global_profile_is_the_fallback_for_a_model_with_no_eu_profile(self):
        for catalog_id, bedrock_id in (("claude-sonnet", "global.anthropic.claude-sonnet-5-5"),
                                       ("nova-lite", "global.amazon.nova-2-lite-v1:0")):
            doc = document()
            for entry in deployments(doc, catalog_id):
                entry["litellm_params"]["model"] = "bedrock/converse/" + bedrock_id
            self.assertEqual(catalog.validate(doc), [])
            self.assertEqual(catalog.summary(doc, {})["catalog"][catalog_id]["region"], "global")
        # The same through the override variable.
        doc = document()
        catalog.apply_overrides(doc, {"GATEWAY_MODEL_CLAUDE_HAIKU": "global.anthropic.claude-haiku-5-5"})
        self.assertEqual(catalog.validate(doc), [])

    def test_region_policy_a_global_profile_is_refused_while_the_catalog_holds_the_eu_profile(self):
        refused = ("global.anthropic.claude-sonnet-5-5: the catalog also holds eu.anthropic.claude-sonnet-5-5; "
                   "use the EU profile and remove the global one")
        # As a second entry beside the EU one, priced or open.
        doc = document()
        doc["model_list"].append(open_entry("global.anthropic.claude-sonnet-5-5", "claude"))
        self.assertEqual(catalog.validate(doc), [refused])
        # Through the override variable, while a bedrock/<ID> group names the EU profile.
        doc = document()
        doc["model_list"].append(open_entry("eu.anthropic.claude-sonnet-5-5", "claude"))
        self.assertEqual(catalog.validate(doc), [])
        catalog.apply_overrides(doc, {"GATEWAY_MODEL_CLAUDE_SONNET": "global.anthropic.claude-sonnet-5-5"})
        self.assertEqual(catalog.validate(doc), [refused])
        # A global-only model beside other EU profiles is fine.
        doc = document()
        doc["model_list"].append(open_entry("global.anthropic.claude-fable-5-2", "claude"))
        self.assertEqual(catalog.validate(doc), [])

    def test_a_priced_entry_may_be_an_in_region_model_of_an_allowed_vendor(self):
        doc = document()
        for entry in deployments(doc, "nova-micro"):
            entry["litellm_params"]["model"] = "bedrock/converse/qwen.qwen3-32b-v1:0"
            entry["model_info"]["catalog_family"] = "qwen"
        self.assertEqual(catalog.validate(doc), [])
        self.assertEqual(catalog.summary(doc, {})["catalog"]["nova-micro"]["region"], "eu")

    def test_region_of_reads_eu_or_global(self):
        for value, expected in (("eu.anthropic.claude-sonnet-5-5", "eu"), ("global.anthropic.claude-sonnet-5-5", "global"),
                                ("global", "global"), ("europe-west4", "eu"), ("eu", "eu"), ("gemini-*", "eu"),
                                ("openai.gpt-oss-120b-1:0", "eu"), ("global.openai.gpt-5.4", "global")):
            self.assertEqual(catalog.region_of(value), expected, value)
        summary = catalog.summary(document(), {})
        self.assertEqual({row["region"] for row in summary["catalog"].values()}, {"eu"})

    def test_the_family_must_be_known_and_match_the_model(self):
        def unknown(doc):
            for entry in deployments(doc, "nova-pro"):
                entry["model_info"]["catalog_family"] = "titan"
        self.assert_problem(unknown, FAMILY_RULE)

        def missing(doc):
            for entry in deployments(doc, "nova-pro"):
                del entry["model_info"]["catalog_family"]
        self.assert_problem(missing, FAMILY_RULE)

        def mismatched(doc):
            for entry in deployments(doc, "nova-pro"):
                entry["model_info"]["catalog_family"] = "claude"
        self.assert_problem(mismatched, CLAUDE_RULE)

        def other_vendor(doc):
            for entry in deployments(doc, "nova-pro"):
                entry["litellm_params"]["model"] = "bedrock/converse/eu.meta.llama-4"
        self.assert_problem(other_vendor, NOVA_RULE)

    def test_the_tier_must_be_known_and_match_the_tier_group(self):
        def unknown(doc):
            for entry in deployments(doc, "nova-pro"):
                entry["model_info"]["catalog_tier"] = "premium"
        self.assert_problem(unknown, "model_info.catalog_tier must be one of simple, standard, complex")

        def moved(doc):
            for entry in deployments(doc, "nova-pro"):
                entry["model_info"]["catalog_tier"] = "complex"
        self.assert_problem(moved, "Group standard holds nova-pro, which is not a standard-tier model")

        def wrong_group(doc):
            doc["model_list"].append(deployment("simple", "claude-sonnet"))
        self.assert_problem(wrong_group, "Group simple holds claude-sonnet, which is not a simple-tier model")

    def test_prices_must_be_positive_numbers(self):
        for name in catalog.PRICES:
            for value in [None, 0, -0.000001, "0.000001", True]:
                def change(doc, name=name, value=value):
                    for entry in deployments(doc, "nova-lite"):
                        if value is None:
                            del entry["litellm_params"][name]
                        else:
                            entry["litellm_params"][name] = value
                self.assert_problem(change, f"litellm_params.{name} must be a positive USD price per token")

    def test_one_catalog_entry_carries_one_model_and_one_price(self):
        def price(doc):
            deployments(doc, "claude-haiku")[-1]["litellm_params"]["input_cost_per_token"] = 0.0000002
        self.assert_problem(price, "catalog entry claude-haiku differs from its other deployments")

        def model(doc):
            deployments(doc, "claude-haiku")[0]["litellm_params"]["model"] = "bedrock/converse/eu.anthropic.claude-haiku-6"
        self.assert_problem(model, "catalog entry claude-haiku differs from its other deployments")

    def test_the_catalog_id_and_region_reference_are_required(self):
        def bad_id(doc):
            doc["model_list"][0]["model_info"]["catalog_id"] = "Nova Lite"
        self.assert_problem(bad_id, "model_info.catalog_id must be a lowercase name")

        def region(doc):
            doc["model_list"][0]["litellm_params"]["aws_region_name"] = "eu-west-1"
        self.assert_problem(region, "aws_region_name must be os.environ/AWS_REGION")

        def unnamed(doc):
            del doc["model_list"][0]["model_name"]
        self.assert_problem(unnamed, "model_name is required")

    def test_tier_groups_and_the_routed_group_are_required(self):
        for group in ("simple", "standard", "complex", "switchyard"):
            def change(doc, group=group):
                doc["model_list"] = [entry for entry in doc["model_list"] if entry["model_name"] != group]
            self.assert_problem(change, f'There is no "{group}" model group')

    def test_every_catalog_entry_needs_its_own_pinned_group(self):
        def missing(doc):
            doc["model_list"] = [entry for entry in doc["model_list"] if entry["model_name"] != "nova-pro"]
        self.assert_problem(missing, "Catalog entry nova-pro needs a group named nova-pro with that one model")

        def other_model(doc):
            for index, entry in enumerate(doc["model_list"]):
                if entry["model_name"] == "nova-pro":
                    doc["model_list"][index] = deployment("nova-pro", "nova-lite")
        self.assert_problem(other_model, "Catalog entry nova-pro needs a group named nova-pro with that one model")

        def two_models(doc):
            doc["model_list"].append(deployment("nova-pro", "nova-lite"))
        self.assert_problem(two_models, "Catalog entry nova-pro needs a group named nova-pro with that one model")

    def test_a_group_cannot_list_one_entry_twice(self):
        def twice(doc):
            doc["model_list"].append(deployment("standard", "nova-pro"))
        self.assert_problem(twice, "Group standard lists the same catalog entry twice")

    def test_fallbacks_must_be_listed_for_the_tier_and_routed_groups(self):
        def none(doc):
            del doc["router_settings"]["fallbacks"]
        self.assertEqual(self.problems(none), ["router_settings.fallbacks must list a fallback for each tier group"])

        def no_settings(doc):
            del doc["router_settings"]
        self.assertEqual(self.problems(no_settings),
                         ["router_settings.fallbacks must list a fallback for each tier group"])

        for group in ("simple", "standard", "complex", "switchyard"):
            def change(doc, group=group):
                doc["router_settings"]["fallbacks"] = [item for item in FALLBACKS if group not in item]
            self.assertEqual(self.problems(change), [f"Group {group} has no fallback in router_settings.fallbacks"])

    def test_fallbacks_must_name_groups_that_exist_and_differ_from_the_source(self):
        def target(doc):
            doc["router_settings"]["fallbacks"][0] = {"simple": ["premium"]}
        self.assertEqual(self.problems(target), ["Fallback target premium (for simple) is not a model group"])

        def source(doc):
            doc["router_settings"]["fallbacks"].append({"premium": ["standard"]})
        self.assertEqual(self.problems(source), ["Fallback source premium is not a model group"])

        def itself(doc):
            doc["router_settings"]["fallbacks"][1] = {"standard": ["standard"]}
        self.assertEqual(self.problems(itself), ["Group standard cannot fall back to itself"])

        def empty(doc):
            doc["router_settings"]["fallbacks"][2] = {"complex": []}
        self.assertEqual(self.problems(empty), ["Fallback for complex must list at least one group"])

        def shape(doc):
            doc["router_settings"]["fallbacks"].append({"simple": ["standard"], "standard": ["complex"]})
            doc["router_settings"]["fallbacks"].append("simple")
        self.assertEqual(self.problems(shape),
                         ["Each router_settings.fallbacks entry must be one `group: [groups]` mapping"] * 2)

    def test_a_fallback_name_that_is_not_text_is_a_problem_and_not_a_crash(self):
        def change(doc):
            doc["router_settings"]["fallbacks"][0] = {"simple": [["standard"], {"group": "complex"}, 7]}
        self.assertEqual(self.problems(change), [
            "Fallback target ['standard'] (for simple) is not a model group",
            "Fallback target {'group': 'complex'} (for simple) is not a model group",
            "Fallback target 7 (for simple) is not a model group"])

    def test_no_deployment_may_take_credentials_from_the_request_body(self):
        # lib/routing-config.ts refuses the same key on every kind of entry.
        self.assertIn("'configurable_clientside_auth_params'", (ROOT / "lib" / "routing-config.ts").read_text())
        for value in (["api_base"], ["api_key", "api_base"], [], {"api_base": "https://example.com"}, True, False, ""):
            def change(doc, value=value):
                doc["model_list"][4]["litellm_params"]["configurable_clientside_auth_params"] = value
            self.assertEqual(self.problems(change), [
                "Model bedrock/converse/eu.anthropic.claude-sonnet-5-5 must not set "
                "litellm_params.configurable_clientside_auth_params; it lets a request body override credentials"])

        def absent(doc):
            doc["model_list"][4]["litellm_params"]["configurable_clientside_auth_params"] = None
        self.assertEqual(self.problems(absent), [])

    def test_a_priced_entry_holds_no_credential_and_no_endpoint(self):
        # The catalog text lands in the CloudFormation template, and the task role is the only credential.
        self.assertIn("const CREDENTIAL_PARAMS = ['api_key', 'api_base', 'aws_access_key_id', 'aws_secret_access_key']",
                      (ROOT / "lib" / "routing-config.ts").read_text())
        self.assertEqual(catalog.CREDENTIAL_PARAMS, ("api_key", "api_base", "aws_access_key_id", "aws_secret_access_key"))
        for name in catalog.CREDENTIAL_PARAMS:
            def change(doc, name=name):
                doc["model_list"][4]["litellm_params"][name] = "value"
            self.assertEqual(self.problems(change), [
                f"complex: bedrock/converse/eu.anthropic.claude-sonnet-5-5: litellm_params.{name} must not be set"])

    def test_the_wildcard_gemini_and_ocr_entries_may_not_take_them_either(self):
        for entry in (wildcard_entry(CLAUDE_ANY), wildcard_entry(NOVA_ANY), gemini_entry(), ocr_entry()):
            doc = document()
            doc["model_list"].append(entry)
            self.assertEqual(catalog.validate(doc), [], entry["model_name"])
            entry["litellm_params"]["configurable_clientside_auth_params"] = ["api_base"]
            self.assertEqual(catalog.validate(doc), [
                f"Model {entry['litellm_params']['model']} must not set "
                "litellm_params.configurable_clientside_auth_params; it lets a request body override credentials"])

    def test_every_model_list_entry_is_a_mapping(self):
        for extra in ("claude-sonnet", ["simple"], None, 3):
            def change(doc, extra=extra):
                doc["model_list"].append(extra)
            self.assertEqual(self.problems(change),
                             ["Each model_list entry must be a mapping with model_name and litellm_params"])

    def test_prices_must_be_finite(self):
        for name in catalog.PRICES:
            for value in (float("inf"), float("nan")):
                def change(doc, name=name, value=value):
                    for entry in deployments(doc, "nova-lite"):
                        entry["litellm_params"][name] = value
                self.assert_problem(change, f"litellm_params.{name} must be a positive USD price per token")

    def test_pinned_groups_need_no_fallback(self):
        doc = document()
        self.assertFalse(any(set(item) & set(ENTRIES) for item in doc["router_settings"]["fallbacks"]))
        self.assertEqual(catalog.validate(doc), [])

    def test_every_problem_is_reported_at_once(self):
        def change(doc):
            doc["model_list"][0]["litellm_params"]["model"] = "bedrock/converse/us.amazon.nova-lite-v1:0"
            doc["model_list"][2]["litellm_params"]["output_cost_per_token"] = 0
            doc["router_settings"]["fallbacks"][0] = {"simple": ["premium"]}
        self.assertGreaterEqual(len(self.problems(change)), 4)


class SummaryTests(unittest.TestCase):
    def test_summary_names_groups_catalog_and_overrides_and_no_prices(self):
        doc = document()
        applied = catalog.apply_overrides(doc, {"GATEWAY_MODEL_NOVA_PRO": "eu.amazon.nova-pro-v2:0"})
        summary = catalog.summary(doc, applied)
        self.assertEqual(summary["event"], "catalog_validated")
        self.assertEqual(summary["groups"], sorted({group for group, _ in GROUPS}))
        self.assertEqual(sorted(summary["catalog"]), sorted(ENTRIES))
        self.assertEqual(summary["catalog"]["nova-pro"],
                         {"model": "bedrock/converse/eu.amazon.nova-pro-v2:0", "family": "nova", "tier": "standard",
                          "region": "eu"})
        self.assertEqual(summary["overrides"], {"nova-pro": "eu.amazon.nova-pro-v2:0"})
        json.dumps(summary)  # start.sh prints it as one JSON line


@unittest.skipIf(yaml is None, "PyYAML is not installed on the host; docker/gateway/tests covers the shipped catalog")
class ShippedCatalogTests(unittest.TestCase):
    def test_the_shipped_catalog_validates_and_matches_the_reference(self):
        doc = yaml.safe_load(SHIPPED.read_text())
        self.assertEqual(catalog.validate(doc), [])
        self.assertEqual(doc["router_settings"]["fallbacks"], FALLBACKS)
        shipped = [(entry["model_name"], entry["model_info"]["catalog_id"]) for entry in doc["model_list"]]
        embedding = [(entry["model_name"], entry["model_info"]["catalog_id"]) for entry in doc["model_list"]
                     if entry["model_info"]["catalog_family"] == catalog.EMBEDDING_FAMILY]
        opened = [pair for pair in shipped if pair[0].startswith("bedrock/") and pair not in embedding]
        self.assertEqual([group for group, _ in embedding], [f"bedrock/{i}" for i in catalog.EMBEDDING_MODELS])
        self.assertEqual(shipped, [*GROUPS, *opened, *embedding, (catalog.GEMINI_GROUP, "gemini"),
                                   (catalog.GEMINI_BARE_GROUP, "gemini"), (catalog.OCR_GROUP, "afxm-ocr")])
        # 59 listed models, then one wildcard per allowed prefix, in the order of BEDROCK_WILDCARDS.
        self.assertEqual([group for group, _ in opened if "*" in group], list(catalog.BEDROCK_WILDCARDS))
        self.assertEqual(len([group for group, _ in opened if "*" not in group]), 59)
        self.assertEqual(len({catalog_id for _, catalog_id in opened}), len(opened))
        for entry in doc["model_list"]:
            if entry["model_name"].startswith("bedrock/") and entry["model_info"]["catalog_family"] != "embedding":
                bedrock_id = entry["model_name"].removeprefix("bedrock/")
                family = (catalog.BEDROCK_WILDCARDS[entry["model_name"]][1] if "*" in bedrock_id
                          else catalog.BEDROCK_PREFIXES[catalog.bedrock_prefix(bedrock_id)])
                self.assertEqual(entry, open_entry(bedrock_id, family, entry["model_info"]["catalog_id"]))
        self.assertIn(wildcard_entry(CLAUDE_ANY), doc["model_list"])
        self.assertIn(wildcard_entry(NOVA_ANY), doc["model_list"])
        self.assertEqual(doc["model_list"][-3:], [gemini_entry(), gemini_entry(group="gemini-*"), ocr_entry()])
        for group, catalog_id in GROUPS:
            expected = deployment(group, catalog_id)
            actual = next(entry for entry in doc["model_list"]
                          if (entry["model_name"], entry["model_info"]["catalog_id"]) == (group, catalog_id))
            self.assertEqual(actual, expected)

    def run_main(self, environ, text=None):
        with tempfile.TemporaryDirectory() as directory:
            source, target = Path(directory) / "litellm.yaml", Path(directory) / "resolved.yaml"
            source.write_text(SHIPPED.read_text() if text is None else text)
            output = io.StringIO()
            with mock.patch.dict(os.environ, environ, clear=True), contextlib.redirect_stdout(output):
                code = catalog.main(["catalog.py", str(source), str(target)])
            return code, json.loads(output.getvalue()), target.read_text() if target.exists() else None

    def test_main_writes_a_resolved_file_without_aliases(self):
        code, line, resolved = self.run_main({"AWS_REGION": "eu-west-1",
                                              "GATEWAY_MODEL_CLAUDE_SONNET": "eu.anthropic.claude-sonnet-5"})
        self.assertEqual((code, line["event"]), (0, "catalog_validated"))
        self.assertEqual(line["overrides"], {"claude-sonnet": "eu.anthropic.claude-sonnet-5"})
        self.assertNotIn("&", resolved)
        # No YAML alias is left: the only `*` are the two family wildcard groups.
        self.assertEqual(sorted(line for line in resolved.splitlines() if "*" in line), sorted([
            "- model_name: bedrock/eu.anthropic.claude-*", "    model: bedrock/converse/eu.anthropic.claude-*",
            "- model_name: bedrock/eu.amazon.nova-*", "    model: bedrock/converse/eu.amazon.nova-*"]))
        self.assertEqual(line["catalog"]["claude-any"], {"model": "bedrock/converse/eu.anthropic.claude-*",
                                                         "family": "claude", "tier": None, "region": "eu"})
        self.assertEqual(line["catalog"]["nova-any"], {"model": "bedrock/converse/eu.amazon.nova-*",
                                                       "family": "nova", "tier": None, "region": "eu"})
        self.assertLessEqual({CLAUDE_ANY, NOVA_ANY}, set(line["groups"]))
        # On by default, and not served without a Google key.
        self.assertEqual(line["ocr"], {"enabled": False, "reason": "GOOGLE_CREDENTIALS_JSON is empty",
                                       "max_file_mb": 15, "max_pages": 100})
        self.assertNotIn("ocr", resolved)
        self.assertEqual(resolved.count("bedrock/converse/eu.anthropic.claude-sonnet-5\n"), 3)
        # No GOOGLE_CREDENTIALS_JSON: the Gemini group is not served.
        self.assertEqual(line["gemini"], {"enabled": False, "reason": "GOOGLE_CREDENTIALS_JSON is empty"})
        self.assertNotIn("gemini", resolved)
        self.assertNotIn("gemini", line["catalog"])

    def test_main_serves_gemini_with_a_key_and_keeps_the_key_out_of_the_file_and_the_log(self):
        with tempfile.TemporaryDirectory() as directory:
            source, target = Path(directory) / "litellm.yaml", Path(directory) / "resolved.yaml"
            source.write_text(SHIPPED.read_text())
            output = io.StringIO()
            environ = {"AWS_REGION": "eu-west-1", "GOOGLE_CREDENTIALS_JSON": json.dumps(FAKE_KEY),
                       "VERTEXAI_LOCATION": "europe-west4"}
            with mock.patch.dict(os.environ, environ, clear=True), contextlib.redirect_stdout(output):
                code = catalog.main(["catalog.py", str(source), str(target)])
            resolved = target.read_text()
        self.assertEqual(code, 0, output.getvalue())
        line = json.loads(output.getvalue())
        self.assertEqual(line["gemini"], {"enabled": True, "project": FAKE_KEY["project_id"], "location": "europe-west4",
                                          "region": "eu"})
        served = {entry["model_name"]: entry for entry in yaml.safe_load(resolved)["model_list"]}
        entry = served["gemini/gemini-*"]
        # OCR is on by default, so the same key serves it, in its own location.
        self.assertEqual(line["ocr"], {"enabled": True, "model": "vertex_ai/mistral-ocr-2505",
                                       "project": FAKE_KEY["project_id"], "location": "europe-west4", "region": "eu",
                                       "max_file_mb": 15, "max_pages": 100})
        self.assertEqual(served["afxm-ocr"]["litellm_params"]["vertex_project"], FAKE_KEY["project_id"])
        self.assertEqual(entry["litellm_params"], {
            "model": "vertex_ai/gemini-*", "vertex_credentials": "os.environ/GOOGLE_CREDENTIALS_JSON",
            "vertex_project": FAKE_KEY["project_id"], "vertex_location": "europe-west4"})
        for text in (resolved, output.getvalue()):
            self.assertNotIn(FAKE_KEY["private_key"], text)
            self.assertNotIn(FAKE_KEY["client_email"], text)

    def test_main_refuses_a_partial_key_and_a_location_outside_the_eu(self):
        partial = json.dumps({"project_id": "fake-project"})
        code, line, resolved = self.run_main({"AWS_REGION": "eu-west-1", "GOOGLE_CREDENTIALS_JSON": partial})
        self.assertEqual((code, line["event"], resolved), (1, "catalog_invalid", None))
        self.assertEqual(line["problems"], [
            "GOOGLE_CREDENTIALS_JSON is missing client_email, private_key; paste the whole service-account key"])
        code, line, resolved = self.run_main({"AWS_REGION": "eu-west-1", "GOOGLE_CREDENTIALS_JSON": json.dumps(FAKE_KEY),
                                              "VERTEXAI_LOCATION": "us-central1"})
        self.assertEqual((code, line["event"], resolved), (1, "catalog_invalid", None))
        self.assertEqual(line["problems"], [
            "VERTEXAI_LOCATION must be an EU Vertex AI location such as europe-west1, or global, got 'us-central1'"])
        self.assertNotIn(FAKE_KEY["private_key"], json.dumps(line))

    def test_main_refuses_a_region_outside_the_eu_and_an_invalid_catalog(self):
        code, line, resolved = self.run_main({"AWS_REGION": "us-east-1"})
        self.assertEqual((code, line["event"], resolved), (1, "catalog_invalid", None))
        self.assertIn("AWS_REGION must be an EU Region", line["problems"][0])
        code, line, resolved = self.run_main({"AWS_REGION": "eu-west-1"}, text="model_list: []\n")
        self.assertEqual((code, line["problems"][0], resolved), (1, "model_list is empty", None))
        # The gateway settings of the file are checked in the same run.
        self.assertIn("general_settings.master_key must be os.environ/LITELLM_MASTER_KEY", line["problems"])

    def test_main_refuses_settings_that_log_prompts_or_accept_caller_credentials(self):
        shipped = SHIPPED.read_text()
        for old, new, expected in (
                ("turn_off_message_logging: true", "turn_off_message_logging: false",
                 "litellm_settings.turn_off_message_logging must be true"),
                ("store_prompts_in_spend_logs: false", "store_prompts_in_spend_logs: true",
                 "general_settings.store_prompts_in_spend_logs must not be true"),
                ("store_model_in_db: false", "store_model_in_db: false\n  allow_client_side_credentials: true",
                 "general_settings.allow_client_side_credentials must be absent or false"),
                ("      timeout: 120", "      timeout: 120\n      configurable_clientside_auth_params: [api_base]",
                 "must not set litellm_params.configurable_clientside_auth_params")):
            self.assertIn(old, shipped)
            code, line, resolved = self.run_main({"AWS_REGION": "eu-west-1"}, text=shipped.replace(old, new))
            self.assertEqual((code, line["event"], resolved), (1, "catalog_invalid", None), expected)
            self.assertEqual(len(line["problems"]), 1, line["problems"])
            self.assertIn(expected, line["problems"][0])


# An obviously fake service-account key: nothing parses or signs with it offline.
FAKE_KEY = {"type": "service_account", "project_id": "fake-project-for-tests",
            "client_email": "fake-robot@fake-project-for-tests.iam.gserviceaccount.com",
            "private_key": "NOT-A-REAL-PRIVATE-KEY-for-tests-only"}
GEMINI_WHERE = "gemini/gemini-*: vertex_ai/gemini-*"


class WildcardTests(unittest.TestCase):
    """The Bedrock family wildcard groups; lib/routing-config.ts applies the same rules at synth."""

    def test_the_constants_match_the_synth_side(self):
        """One table of allowed ID prefixes in both validators: read the TypeScript one and compare."""
        source = (ROOT / "lib" / "routing-config.ts").read_text()
        table = re.search(r"export const BEDROCK_PREFIXES[^=]*= \{(.*?)\n\};", source, re.DOTALL).group(1)
        rows = re.findall(r"'([^']+)': '([^']+)'", table)
        self.assertEqual(rows, list(catalog.BEDROCK_PREFIXES.items()))
        self.assertEqual(len(rows), 21)
        self.assertEqual(catalog.BEDROCK_FAMILIES, ("claude", "nova", "ergo", "openai", "meta", "mistral", "xai", "zai",
                                                    "moonshot", "qwen", "nvidia", "minimax", "gemma"))
        self.assertEqual((catalog.OPEN_PREFIX, catalog.CONVERSE_PREFIX), ("bedrock/", "bedrock/converse/"))
        self.assertIn("export const OPEN_PREFIX = 'bedrock/';", source)
        # One wildcard per row, except a global row whose family has an EU row.
        without = ("global.anthropic.claude-", "global.amazon.nova-")
        self.assertEqual(catalog.BEDROCK_WILDCARDS, {
            f"bedrock/{prefix}*": (f"bedrock/converse/{prefix}*", family)
            for prefix, family in catalog.BEDROCK_PREFIXES.items() if prefix not in without})
        self.assertEqual(len(catalog.BEDROCK_WILDCARDS), 19)
        for group, (model, _, family) in WILDCARDS.items():
            self.assertEqual(catalog.BEDROCK_WILDCARDS[group], (model, family))
        for prefix in catalog.BEDROCK_PREFIXES:
            self.assertNotRegex(prefix, r"^(us|apac|jp|au)\.|embed|cohere|twelvelabs|titan")
            self.assertFalse(prefix.endswith("."), prefix)
        for bedrock_id in ("us.amazon.ergo-1.0", "eu.cohere.embed-v4:0", "amazon.titan-embed-text-v2:0",
                           "anthropic.claude-sonnet-5-5", "amazon.nova-pro-v1:0", "mistral.voxtral-mini-3b-2507",
                           "openai.gpt-5.4", "eu.twelvelabs.pegasus-1-2-v1:0"):
            self.assertIsNone(catalog.bedrock_prefix(bedrock_id), bedrock_id)

    def test_the_shipped_pair_is_valid_and_optional(self):
        self.assertEqual(catalog.validate(document_with_wildcards()), [])
        self.assertEqual(catalog.validate(document()), [])
        for group in WILDCARDS:
            doc = document()
            doc["model_list"].append(wildcard_entry(group))
            self.assertEqual(catalog.validate(doc), [])

    def change(self, group, **changes):
        doc = document_with_wildcards()
        entry = next(entry for entry in doc["model_list"] if entry["model_name"] == group)
        for key, value in changes.items():
            holder, _, name = key.partition("__")
            if name:
                entry[holder][name] = value
            else:
                entry[key] = value
        return doc, f"{entry['model_name']}: {entry['litellm_params']['model']}"

    def test_the_group_names_the_model_it_calls(self):
        for group, changes in [
            (CLAUDE_ANY, {"litellm_params__model": "bedrock/converse/global.anthropic.claude-*"}),
            (CLAUDE_ANY, {"litellm_params__model": "bedrock/converse/us.anthropic.claude-*"}),
            (CLAUDE_ANY, {"litellm_params__model": "bedrock/converse/eu.anthropic.*"}),
            (CLAUDE_ANY, {"litellm_params__model": "bedrock/converse/*"}),
            (CLAUDE_ANY, {"litellm_params__model": "bedrock/*"}),
            (CLAUDE_ANY, {"litellm_params__model": "bedrock/eu.anthropic.claude-*"}),
            (CLAUDE_ANY, {"litellm_params__model": "bedrock/invoke/eu.anthropic.claude-*"}),
            (CLAUDE_ANY, {"litellm_params__model": "bedrock/converse/eu.amazon.nova-*"}),
            (CLAUDE_ANY, {"litellm_params__model": "bedrock/converse/eu.anthropic.claude-sonnet-5-5"}),
            (NOVA_ANY, {"litellm_params__model": "bedrock/converse/eu.meta.llama-*"}),
            (CLAUDE_ANY, {"model_name": "bedrock/*"}),
            (CLAUDE_ANY, {"model_name": "bedrock/global.anthropic.claude-*"}),
            (CLAUDE_ANY, {"model_name": "claude-any"}),
        ]:
            doc, where = self.change(group, **changes)
            self.assertIn(f"{where}: {OPEN_RULE}", catalog.validate(doc), changes)

    def test_only_the_listed_wildcards_are_allowed(self):
        for bedrock_id, family in [
            ("*", "claude"), ("global.*", "claude"), ("eu.*", "claude"), ("eu.anthropic.*", "claude"),
            ("us.anthropic.claude-*", "claude"), ("us.amazon.ergo-*", "ergo"),
            # The family has EU profiles, so a global model needs its own entry.
            ("global.anthropic.claude-*", "claude"), ("global.amazon.nova-*", "nova"),
            ("eu.cohere.embed-*", "cohere"), ("amazon.titan-embed-*", "nova"), ("mistral.*", "mistral"),
            ("openai.*", "openai"),
            # The right pattern under the wrong family, or none.
            ("eu.anthropic.claude-*", "nova"), ("global.openai.gpt-*", "claude"), ("global.openai.gpt-*", None),
        ]:
            doc = document()
            doc["model_list"].append(open_entry(bedrock_id, family))
            self.assertEqual(catalog.validate(doc),
                             [f"bedrock/{bedrock_id}: bedrock/converse/{bedrock_id}: {WILDCARD_RULE}"], bedrock_id)
        for group, (_, family) in catalog.BEDROCK_WILDCARDS.items():
            doc = document()
            doc["model_list"].append(open_entry(group.removeprefix("bedrock/"), family))
            self.assertEqual(catalog.validate(doc), [], group)

    def test_a_pinned_or_tier_entry_never_points_at_a_wildcard(self):
        for model in ("bedrock/converse/eu.anthropic.claude-*", "bedrock/converse/*"):
            doc = document_with_wildcards()
            for entry in deployments(doc, "claude-sonnet"):
                entry["litellm_params"]["model"] = model
            problems = catalog.validate(doc)
            for group in ("complex", "switchyard", "claude-sonnet"):
                self.assertIn(f"{group}: {model}: {OPEN_RULE}", problems)
                self.assertIn(f"{group}: {model}: a bedrock/* entry has no catalog_tier and joins no tier group", problems)

    def test_an_override_never_makes_or_changes_a_wildcard(self):
        # GATEWAY_MODEL_CLAUDE_ANY and GATEWAY_MODEL_NOVA_ANY are ignored, as at synth.
        doc = document_with_wildcards()
        self.assertEqual(catalog.apply_overrides(doc, {"GATEWAY_MODEL_CLAUDE_ANY": "global.anthropic.claude-opus-5-5",
                                                       "GATEWAY_MODEL_NOVA_ANY": "eu.amazon.nova-pro-v1:0"}), {})
        self.assertEqual(doc, document_with_wildcards())
        # A pinned entry overridden to a pattern is applied, then refused by validate.
        for value in ("eu.anthropic.claude-*", "*"):
            doc = document_with_wildcards()
            self.assertEqual(catalog.apply_overrides(doc, {"GATEWAY_MODEL_CLAUDE_SONNET": value}),
                             {"claude-sonnet": value})
            problems = catalog.validate(doc)
            self.assertEqual(len([p for p in problems if p.endswith(OPEN_RULE)]), 3, problems)

    def test_a_wildcard_has_no_tier_no_price_and_no_credentials(self):
        where = f"{CLAUDE_ANY}: bedrock/converse/eu.anthropic.claude-*"
        doc, _ = self.change(CLAUDE_ANY, model_info__catalog_tier="complex")
        self.assertEqual(catalog.validate(doc),
                         [f"{where}: a bedrock/* entry has no catalog_tier and joins no tier group"])
        for name, value in [("input_cost_per_token", 0.000003), ("output_cost_per_token", 0.000015),
                            ("api_key", "sk-anything"), ("api_base", "https://example.com"),
                            ("aws_access_key_id", "AKIAEXAMPLE"), ("aws_secret_access_key", "example")]:
            doc, _ = self.change(CLAUDE_ANY, **{f"litellm_params__{name}": value})
            self.assertEqual(catalog.validate(doc),
                             [f"{where}: litellm_params.{name} must not be set on a bedrock/* entry"])

    def test_a_wildcard_calls_from_the_gateway_region_and_needs_a_catalog_id(self):
        where = f"{NOVA_ANY}: bedrock/converse/eu.amazon.nova-*"
        for region in ("eu-west-1", "us-east-1", "os.environ/AWS_DEFAULT_REGION", None):
            doc, _ = self.change(NOVA_ANY, litellm_params__aws_region_name=region)
            self.assertEqual(catalog.validate(doc), [f"{where}: aws_region_name must be os.environ/AWS_REGION"])
        for catalog_id in (None, "Nova-Any", "nova any", 7):
            doc, _ = self.change(NOVA_ANY, model_info__catalog_id=catalog_id)
            self.assertIn(f"{where}: model_info.catalog_id must be a lowercase name such as claude-any",
                          catalog.validate(doc))

    def test_a_wildcard_never_takes_part_in_a_fallback(self):
        for group in WILDCARDS:
            refused = (f"Group {group} must not take part in a fallback: it never answers for, "
                       "or hands over to, another group")
            for fallback in ({group: ["complex"]}, {"claude-sonnet": [group]}):
                doc = document_with_wildcards()
                doc["router_settings"]["fallbacks"].append(fallback)
                self.assertIn(refused, catalog.validate(doc), fallback)
        self.assertNotIn("*", json.dumps(FALLBACKS))

    def test_the_summary_lists_the_wildcards_without_a_tier(self):
        summary = catalog.summary(document_with_wildcards(), {})
        self.assertEqual(summary["groups"], sorted({*(group for group, _ in GROUPS), *WILDCARDS}))
        self.assertEqual(summary["catalog"]["claude-any"], {"model": "bedrock/converse/eu.anthropic.claude-*",
                                                            "family": "claude", "tier": None, "region": "eu"})
        self.assertEqual(summary["catalog"]["nova-any"], {"model": "bedrock/converse/eu.amazon.nova-*",
                                                          "family": "nova", "tier": None, "region": "eu"})


class OpenEntryTests(unittest.TestCase):
    """The bedrock/<ID> groups: one listed model each; lib/routing-config.ts applies the same rules at synth."""

    GPT = "global.openai.gpt-5.4"
    WHERE = "bedrock/global.openai.gpt-5.4: bedrock/converse/global.openai.gpt-5.4"

    def doc(self, *entries):
        doc = document_with_wildcards()
        doc["model_list"].extend(entries)
        return doc

    def test_a_listed_model_of_every_family_is_valid(self):
        for bedrock_id, family in [
            ("eu.anthropic.claude-opus-5-5", "claude"), ("eu.amazon.nova-2-lite-v1:0", "nova"),
            ("global.amazon.ergo-1.0", "ergo"), (self.GPT, "openai"), ("openai.gpt-oss-120b-1:0", "openai"),
            ("eu.meta.llama3-2-1b-instruct-v1:0", "meta"), ("eu.mistral.pixtral-large-2502-v1:0", "mistral"),
            ("mistral.devstral-2-123b", "mistral"), ("mistral.magistral-small-2509", "mistral"),
            ("mistral.ministral-3-8b-instruct", "mistral"), ("mistral.mistral-large-2402-v1:0", "mistral"),
            ("global.xai.grok-4.7", "xai"), ("global.zai.glm-5.4", "zai"), ("zai.glm-4.7-flash", "zai"),
            ("global.moonshotai.kimi-k3.1", "moonshot"), ("qwen.qwen3-32b-v1:0", "qwen"),
            ("nvidia.nemotron-super-3-120b", "nvidia"), ("minimax.minimax-m2.5", "minimax"),
            ("google.gemma-3-27b-it", "gemma"), ("global.anthropic.claude-fable-5-2", "claude"),
        ]:
            self.assertEqual(catalog.validate(self.doc(open_entry(bedrock_id, family))), [], bedrock_id)
            self.assertEqual(catalog.BEDROCK_PREFIXES[catalog.bedrock_prefix(bedrock_id)], family)

    def test_us_profiles_other_vendors_and_embedding_models_are_refused(self):
        allowed = ", ".join(catalog.BEDROCK_PREFIXES)
        for bedrock_id, family in [
            ("us.amazon.ergo-1.0", "ergo"), ("us.anthropic.claude-opus-5-5", "claude"),
            ("apac.anthropic.claude-opus-5-5", "claude"), ("eu.cohere.embed-v4:0", "cohere"),
            ("global.cohere.embed-v4:0", "cohere"), ("amazon.titan-embed-text-v2:0", "nova"),
            ("eu.twelvelabs.pegasus-1-2-v1:0", "twelvelabs"), ("mistral.voxtral-mini-3b-2507", "mistral"),
            ("anthropic.claude-opus-5-5", "claude"), ("amazon.nova-pro-v1:0", "nova"), ("eu.openai.gpt-7", "openai"),
            ("ai21.jamba-1-5-large-v1:0", "ai21"), ("Global.OpenAI.GPT-5.4", "openai"),
        ]:
            self.assertEqual(catalog.validate(self.doc(open_entry(bedrock_id, family))), [
                f"bedrock/{bedrock_id}: bedrock/converse/{bedrock_id}: {bedrock_id} is not a Bedrock model the gateway "
                f"may call; the allowed ID prefixes are {allowed}"], bedrock_id)

    def test_the_family_is_the_one_of_the_id_prefix(self):
        for family in ("claude", None, "gpt"):
            self.assertEqual(catalog.validate(self.doc(open_entry(self.GPT, family))),
                             [f"{self.WHERE}: model_info.catalog_family must be openai"])

    def test_the_group_name_is_the_model_it_calls(self):
        for model in ("bedrock/converse/global.openai.gpt-5.5", "bedrock/global.openai.gpt-5.4",
                      "bedrock/invoke/global.openai.gpt-5.4", "openai/gpt-5.4", "bedrock/converse/us.openai.gpt-5.4"):
            entry = open_entry(self.GPT, "openai")
            entry["litellm_params"]["model"] = model
            self.assertEqual(catalog.validate(self.doc(entry)), [f"bedrock/{self.GPT}: {model}: {OPEN_RULE}"])

    def test_it_carries_no_tier_price_credential_or_endpoint(self):
        entry = open_entry(self.GPT, "openai")
        entry["model_info"]["catalog_tier"] = "complex"
        self.assertEqual(catalog.validate(self.doc(entry)),
                         [f"{self.WHERE}: a bedrock/* entry has no catalog_tier and joins no tier group"])
        for name, value in [("input_cost_per_token", 0.000001), ("output_cost_per_token", 0.000004),
                            ("api_key", "sk-anything"), ("api_base", "https://example.com"),
                            ("aws_access_key_id", "AKIAEXAMPLE"), ("aws_secret_access_key", "example")]:
            self.assertEqual(catalog.validate(self.doc(open_entry(self.GPT, "openai", **{name: value}))),
                             [f"{self.WHERE}: litellm_params.{name} must not be set on a bedrock/* entry"])
        self.assertEqual(catalog.validate(self.doc(open_entry(self.GPT, "openai", aws_region_name="us-east-1"))),
                         [f"{self.WHERE}: aws_region_name must be os.environ/AWS_REGION"])
        self.assertEqual(
            catalog.validate(self.doc(open_entry(self.GPT, "openai", configurable_clientside_auth_params=["api_base"]))),
            ["Model bedrock/converse/global.openai.gpt-5.4 must not set litellm_params.configurable_clientside_auth_params; "
             "it lets a request body override credentials"])

    def test_outside_a_bedrock_group_an_entry_is_a_priced_one(self):
        for group in ("complex", "switchyard", "claude-sonnet"):
            entry = open_entry(self.GPT, "openai")
            entry["model_name"] = group
            problems = catalog.validate(self.doc(entry))
            where = f"{group}: bedrock/converse/{self.GPT}"
            self.assertIn(f"{where}: model_info.catalog_tier must be one of simple, standard, complex", problems)
            self.assertIn(f"{where}: litellm_params.input_cost_per_token must be a positive USD price per token", problems)

    def test_it_has_its_own_catalog_id(self):
        doc = self.doc(open_entry(self.GPT, "openai", "shared"), open_entry("qwen.qwen3-32b-v1:0", "qwen", "shared"))
        self.assertEqual(catalog.validate(doc), [
            "bedrock/qwen.qwen3-32b-v1:0: bedrock/converse/qwen.qwen3-32b-v1:0: catalog_id shared already names "
            "bedrock/converse/global.openai.gpt-5.4"])
        self.assertEqual(catalog.validate(self.doc(open_entry(self.GPT, "openai", "claude-sonnet"))), [
            "catalog_id claude-sonnet names both a priced entry and a bedrock/* entry; give the bedrock/* entry its own"])
        for catalog_id in (None, "GPT", "gpt 5", 7):
            self.assertEqual(catalog.validate(self.doc(open_entry(self.GPT, "openai", catalog_id))),
                             [f"{self.WHERE}: model_info.catalog_id must be a lowercase name such as claude-any"])

    def test_it_is_never_overridden_and_never_in_a_fallback(self):
        doc = self.doc(open_entry(self.GPT, "openai", "gpt"))
        self.assertEqual(catalog.apply_overrides(doc, {"GATEWAY_MODEL_GPT": "global.openai.gpt-5.5"}), {})
        self.assertEqual(doc, self.doc(open_entry(self.GPT, "openai", "gpt")))
        for fallback in ({"bedrock/" + self.GPT: ["complex"]}, {"claude-sonnet": ["bedrock/" + self.GPT]}):
            doc = self.doc(open_entry(self.GPT, "openai"))
            doc["router_settings"]["fallbacks"].append(fallback)
            self.assertIn(f"Group bedrock/{self.GPT} must not take part in a fallback: it never answers for, "
                          "or hands over to, another group", catalog.validate(doc))

    def test_the_summary_reports_where_each_runs(self):
        doc = self.doc(open_entry(self.GPT, "openai", "gpt"), open_entry("qwen.qwen3-32b-v1:0", "qwen", "qwen"),
                       open_entry("eu.meta.llama3-2-1b-instruct-v1:0", "meta", "llama"))
        rows = catalog.summary(doc, {})["catalog"]
        self.assertEqual(rows["gpt"], {"model": "bedrock/converse/global.openai.gpt-5.4", "family": "openai",
                                       "tier": None, "region": "global"})
        self.assertEqual((rows["qwen"]["region"], rows["llama"]["region"]), ("eu", "eu"))


def gemini_entry(group="gemini/gemini-*", **params):
    """A Gemini entry as profiles/litellm.yaml writes it, with extra litellm_params."""
    return {"model_name": group,
            "litellm_params": {"model": "vertex_ai/gemini-*",
                               "vertex_credentials": "os.environ/GOOGLE_CREDENTIALS_JSON", **params},
            "model_info": {"catalog_id": "gemini", "catalog_family": "gemini"}}


def document_with_gemini(**params):
    doc = document()
    doc["model_list"].append(gemini_entry(**params))
    return doc


class GeminiValidationTests(unittest.TestCase):
    def test_the_constants_match_the_synth_side(self):
        self.assertEqual((catalog.GEMINI_FAMILY, catalog.GEMINI_GROUP, catalog.GEMINI_MODEL),
                         ("gemini", "gemini/gemini-*", "vertex_ai/gemini-*"))
        self.assertEqual(catalog.GEMINI_CREDENTIALS_REFERENCE, "os.environ/GOOGLE_CREDENTIALS_JSON")
        self.assertEqual((catalog.GEMINI_LOCATION, catalog.DEFAULT_GEMINI_LOCATION),
                         ("VERTEXAI_LOCATION", "europe-west1"))
        self.assertNotIn("gemini", catalog.BEDROCK_FAMILIES)
        self.assertEqual((catalog.GEMINI_BARE_GROUP, catalog.GEMINI_GROUPS), ("gemini-*", ("gemini/gemini-*", "gemini-*")))
        source = (ROOT / "lib" / "routing-config.ts").read_text()
        self.assertIn("export const GEMINI_BARE_GROUP = 'gemini-*';", source)

    def test_the_bare_group_is_a_second_name_for_the_same_model(self):
        """LiteLLM lists the models of gemini/gemini-* as gemini-<model>; the second group answers those."""
        doc = document_with_gemini()
        doc["model_list"].append(gemini_entry(group="gemini-*"))
        self.assertEqual(catalog.validate(doc), [])
        # Either alone is valid, and the second is held to the same rules.
        doc = document()
        doc["model_list"].append(gemini_entry(group="gemini-*"))
        self.assertEqual(catalog.validate(doc), [])
        doc["model_list"][-1]["litellm_params"]["api_key"] = "x"
        self.assertEqual(catalog.validate(doc), [
            "gemini-*: vertex_ai/gemini-*: litellm_params.api_key must not be set; the container fills in the project"])
        doc = document_with_gemini()
        doc["model_list"].append(gemini_entry(group="gemini-*"))
        doc["router_settings"]["fallbacks"].append({"claude-sonnet": ["gemini-*"]})
        self.assertEqual(catalog.validate(doc), [
            "Group gemini-* must not take part in a fallback: it never answers for, or hands over to, another group"])

    def test_both_groups_get_the_project_and_location_and_both_are_dropped_without_a_key(self):
        doc = document_with_gemini()
        doc["model_list"].append(gemini_entry(group="gemini-*"))
        result, problems = catalog.apply_gemini(doc, {"GOOGLE_CREDENTIALS_JSON": json.dumps(FAKE_KEY)})
        self.assertEqual((problems, result["enabled"]), ([], True))
        for entry in doc["model_list"][-2:]:
            self.assertEqual(entry["litellm_params"]["vertex_project"], FAKE_KEY["project_id"])
            self.assertEqual(entry["litellm_params"]["vertex_location"], "europe-west1")
        doc = document_with_gemini()
        doc["model_list"].append(gemini_entry(group="gemini-*"))
        result, problems = catalog.apply_gemini(doc, {"GOOGLE_CREDENTIALS_JSON": "{}"})
        self.assertEqual((problems, result["enabled"]), ([], False))
        self.assertEqual(doc, document())

    def test_the_entry_as_shipped_is_valid_and_optional(self):
        self.assertEqual(catalog.validate(document_with_gemini()), [])
        self.assertEqual(catalog.validate(document()), [])

    def test_it_must_be_the_wildcard_group_on_the_wildcard_model(self):
        problem = ("a Gemini entry must be group gemini/gemini-* or gemini-* on model vert"
                   "ex_ai/gemini-*, or group gemini-<model> or gemini/gemini-<model> on model vertex_ai/gemini-<model>")
        for group, model in (("gemini", "vertex_ai/gemini-*"), ("gemini/*", "vertex_ai/gemini-*"),
                             ("gemini/gemini-*", "gemini/gemini-*"), ("gemini/gemini-*", "vertex_ai/*")):
            doc = document_with_gemini()
            doc["model_list"][-1]["model_name"] = group
            doc["model_list"][-1]["litellm_params"]["model"] = model
            self.assertEqual(catalog.validate(doc), [f"{group}: {model}: {problem}"])

    def test_a_pinned_model_has_both_names_and_may_name_its_location(self):
        def pinned(name="gemini-3.6-flash", location="global", groups=None):
            doc = document_with_gemini()
            for group in groups if groups is not None else (name, f"gemini/{name}"):
                entry = gemini_entry(group=group)
                entry["litellm_params"]["model"] = f"vertex_ai/{name}"
                if location is not None:
                    entry["litellm_params"]["vertex_location"] = location
                doc["model_list"].append(entry)
            return doc

        for location in (None, "eu", "europe-west1", "europe-west4", "global"):
            self.assertEqual(catalog.validate(pinned(location=location)), [], location)
        where = "gemini-3.6-flash: vertex_ai/gemini-3.6-flash"
        for location in ("us-central1", "us", "asia-southeast1", "europe", "", 7):
            self.assertEqual(catalog.validate(pinned(location=location)), [
                f"{prefix}{where}: litellm_params.vertex_location must be an EU Vertex AI location (eu, europe-west1, ...) or global"
                for prefix in ("", "gemini/")], location)
        # Both names, and one location for both.
        self.assertEqual(catalog.validate(pinned(groups=("gemini-3.6-flash",))), [
            "Gemini model gemini-3.6-flash must have exactly two entries, groups gemini-3.6-flash and "
            "gemini/gemini-3.6-flash; found gemini-3.6-flash"])
        doc = pinned()
        doc["model_list"][-1]["litellm_params"]["vertex_location"] = "eu"
        self.assertEqual(catalog.validate(doc), ["Gemini model gemini-3.6-flash must run in one location under both of its names"])
        # A pinned group never takes part in a fallback.
        doc = pinned()
        doc["router_settings"]["fallbacks"].append({"claude-sonnet": ["gemini/gemini-3.6-flash"]})
        self.assertEqual(catalog.validate(doc), [
            "Group gemini/gemini-3.6-flash must not take part in a fallback: it never answers for, or hands over to, another group"])

    def test_a_pinned_model_keeps_its_location_and_the_others_get_the_default(self):
        doc = document_with_gemini()
        for group in ("gemini-3.6-flash", "gemini/gemini-3.6-flash"):
            entry = gemini_entry(group=group, vertex_location="global")
            entry["litellm_params"]["model"] = "vertex_ai/gemini-3.6-flash"
            doc["model_list"].append(entry)
        result, problems = catalog.apply_gemini(doc, {"GOOGLE_CREDENTIALS_JSON": json.dumps(FAKE_KEY)})
        self.assertEqual(problems, [])
        self.assertEqual((result["location"], result["region"], result["locations"]), ("europe-west1", "eu", ["europe-west1", "global"]))
        self.assertEqual([entry["litellm_params"]["vertex_location"] for entry in doc["model_list"][-3:]],
                         ["europe-west1", "global", "global"])
        for entry in doc["model_list"][-3:]:
            self.assertEqual(entry["litellm_params"]["vertex_project"], FAKE_KEY["project_id"])

    def test_the_shipped_catalog_pins_each_gemini_model_where_it_was_verified(self):
        if yaml is None:
            self.skipTest("PyYAML is not installed on this host")
        entries = yaml.safe_load((ROOT / "profiles" / "litellm.yaml").read_text())["model_list"]
        pinned = {e["model_name"]: e["litellm_params"].get("vertex_location") for e in entries
                  if e.get("model_info", {}).get("catalog_family") == "gemini" and "*" not in e["model_name"]}
        expected = {"gemini-2.5-flash": None, "gemini-2.5-flash-lite": None, "gemini-2.5-pro": None,
                    "gemini-3.1-flash-lite": "eu", "gemini-3.5-flash": "eu", "gemini-3.5-flash-lite": "eu",
                    "gemini-3.7-flash": "eu", "gemini-3.8-flash": "eu", "gemini-3-flash-preview": "global",
                    "gemini-3.1-pro-preview": "global", "gemini-3.6-flash": "global"}
        self.assertEqual(pinned, {**expected, **{f"gemini/{name}": location for name, location in expected.items()}})

    def test_credentials_come_from_the_environment_reference_only(self):
        problem = [f"{GEMINI_WHERE}: vertex_credentials must be os.environ/GOOGLE_CREDENTIALS_JSON"]
        for value in ("os.environ/OTHER", "/app/key.json", json.dumps(FAKE_KEY), dict(FAKE_KEY), None):
            self.assertEqual(catalog.validate(document_with_gemini(vertex_credentials=value)), problem, value)
        doc = document_with_gemini()
        del doc["model_list"][-1]["litellm_params"]["vertex_credentials"]
        self.assertEqual(catalog.validate(doc), problem)

    def test_key_endpoint_project_and_location_must_not_be_written(self):
        for name in ("api_key", "api_base", "vertex_project"):
            self.assertEqual(catalog.validate(document_with_gemini(**{name: "x"})), [
                f"{GEMINI_WHERE}: litellm_params.{name} must not be set; the container fills in the project"])
        self.assertEqual(catalog.validate(document_with_gemini(vertex_location="europe-west1")), [
            f"{GEMINI_WHERE}: litellm_params.vertex_location must not be set on a wildcard group; it runs in VERTEXAI_LOCATION"])

    def test_the_catalog_id_must_be_gemini(self):
        for catalog_id in ("gemini-flash", "claude-sonnet", None):
            doc = document_with_gemini()
            doc["model_list"][-1]["model_info"]["catalog_id"] = catalog_id
            self.assertEqual(catalog.validate(doc), [f"{GEMINI_WHERE}: model_info.catalog_id must be gemini"])

    def test_every_problem_of_the_entry_is_reported(self):
        doc = document_with_gemini(api_key="x")
        entry = doc["model_list"][-1]
        entry["litellm_params"].update(model="gemini/gemini-2.5-pro", vertex_credentials="inline")
        entry["model_info"]["catalog_id"] = "gemini-pro"
        where = "gemini/gemini-*: gemini/gemini-2.5-pro"
        self.assertEqual(catalog.validate(doc), [
            f"{where}: a Gemini entry must be group gemini/gemini-* or gemini-* on model vertex_ai/gemini-*, "
            "or group gemini-<model> or gemini/gemini-<model> on model vertex_ai/gemini-<model>",
            f"{where}: vertex_credentials must be os.environ/GOOGLE_CREDENTIALS_JSON",
            f"{where}: litellm_params.api_key must not be set; the container fills in the project",
            f"{where}: model_info.catalog_id must be gemini"])

    def test_it_needs_no_region_tier_price_pinned_group_or_fallback(self):
        entry = gemini_entry()
        self.assertEqual(sorted(entry["litellm_params"]), ["model", "vertex_credentials"])
        self.assertEqual(sorted(entry["model_info"]), ["catalog_family", "catalog_id"])
        self.assertEqual(catalog.validate(document_with_gemini()), [])

    def test_the_bedrock_rules_still_hold_for_every_other_entry(self):
        # A Vertex AI model outside the Gemini family is refused.
        doc = document_with_gemini()
        for entry in deployments(doc, "claude-sonnet"):
            entry["litellm_params"]["model"] = "vertex_ai/claude-sonnet-4-5"
        self.assertIn("complex: vertex_ai/claude-sonnet-4-5: model must be bedrock/converse/<inference profile ID>",
                      catalog.validate(doc))
        # Naming a Bedrock entry "gemini" exempts it from nothing: it fails the Gemini rules.
        doc = document_with_gemini()
        for entry in deployments(doc, "nova-pro"):
            entry["model_info"]["catalog_family"] = "gemini"
        problems = catalog.validate(doc)
        self.assertTrue(any(problem.startswith("nova-pro: bedrock/converse/eu.amazon.nova-pro-v1:0: a Gemini entry must be group "
                                               "gemini/gemini-* or gemini-* on model vertex_ai/gemini-*") for problem in problems))
        # The Gemini model under a Bedrock family is held to the Bedrock rules.
        doc = document_with_gemini()
        doc["model_list"][-1]["model_info"]["catalog_family"] = "claude"
        problems = catalog.validate(doc)
        self.assertIn(f"{GEMINI_WHERE}: {OPEN_RULE}", problems)
        self.assertIn(f"{GEMINI_WHERE}: aws_region_name must be os.environ/AWS_REGION", problems)

    def test_gateway_model_gemini_is_ignored(self):
        # The override is a Bedrock ID. lib/routing-config.ts ignores it for Gemini at synth, too.
        doc = document_with_gemini()
        environ = {"GATEWAY_MODEL_GEMINI": "eu.anthropic.claude-sonnet-5", "GATEWAY_MODEL_NOVA_PRO": "eu.amazon.nova-pro-v2:0"}
        self.assertEqual(catalog.apply_overrides(doc, environ), {"nova-pro": "eu.amazon.nova-pro-v2:0"})
        self.assertEqual(doc["model_list"][-1], gemini_entry())
        self.assertEqual(catalog.validate(doc), [])


class GeminiCredentialsTests(unittest.TestCase):
    def test_empty_unset_and_the_default_object_mean_off(self):
        for environ in ({}, {"GOOGLE_CREDENTIALS_JSON": ""}, {"GOOGLE_CREDENTIALS_JSON": "   "},
                        {"GOOGLE_CREDENTIALS_JSON": "unset"}, {"GOOGLE_CREDENTIALS_JSON": "{}"},
                        {"GOOGLE_CREDENTIALS_JSON": " { } \n"}):
            self.assertEqual(catalog.gemini_credentials(environ), (None, []), environ)

    def test_text_that_is_not_json_is_a_problem(self):
        for text in ("not json", "{", "{'project_id': 'x'}", "/app/key.json"):
            self.assertEqual(catalog.gemini_credentials({"GOOGLE_CREDENTIALS_JSON": text}),
                             (None, ["GOOGLE_CREDENTIALS_JSON is not valid JSON"]), text)

    def test_json_that_is_not_an_object_is_a_problem(self):
        for text in ("[]", '"key"', "1", "null", "true"):
            self.assertEqual(catalog.gemini_credentials({"GOOGLE_CREDENTIALS_JSON": text}),
                             (None, ["GOOGLE_CREDENTIALS_JSON must be a service-account key (a JSON object)"]), text)

    def test_a_partial_key_is_a_problem_that_names_what_is_missing_and_never_a_silent_off(self):
        cases = {
            ("project_id",): "client_email, private_key",
            ("project_id", "client_email"): "private_key",
            ("client_email", "private_key"): "project_id",
            ("type",): "project_id, client_email, private_key",
        }
        for present, missing in cases.items():
            key = {name: FAKE_KEY.get(name, "service_account") for name in present}
            found, problems = catalog.gemini_credentials({"GOOGLE_CREDENTIALS_JSON": json.dumps(key)})
            self.assertIsNone(found)
            self.assertEqual(problems, [
                f"GOOGLE_CREDENTIALS_JSON is missing {missing}; paste the whole service-account key"])
        for bad in ("", None, 7, ["x"]):
            found, problems = catalog.gemini_credentials(
                {"GOOGLE_CREDENTIALS_JSON": json.dumps({**FAKE_KEY, "private_key": bad})})
            self.assertEqual((found, problems), (None, [
                "GOOGLE_CREDENTIALS_JSON is missing private_key; paste the whole service-account key"]), bad)

    def test_a_complete_key_is_returned_and_no_problem_text_holds_key_material(self):
        self.assertEqual(catalog.gemini_credentials({"GOOGLE_CREDENTIALS_JSON": json.dumps(FAKE_KEY)}), (FAKE_KEY, []))
        padded = "\n " + json.dumps(FAKE_KEY, indent=2) + "\n"
        self.assertEqual(catalog.gemini_credentials({"GOOGLE_CREDENTIALS_JSON": padded}), (FAKE_KEY, []))
        _, problems = catalog.gemini_credentials(
            {"GOOGLE_CREDENTIALS_JSON": json.dumps({"private_key": FAKE_KEY["private_key"]})})
        self.assertNotIn(FAKE_KEY["private_key"], " ".join(problems))


class ApplyGeminiTests(unittest.TestCase):
    KEY = {"GOOGLE_CREDENTIALS_JSON": json.dumps(FAKE_KEY)}

    def test_a_catalog_without_the_entry_is_left_alone(self):
        doc = document()
        self.assertEqual(catalog.apply_gemini(doc, self.KEY), ({"enabled": False, "reason": "not in the catalog"}, []))
        self.assertEqual(doc, document())

    def test_without_a_key_the_entry_is_dropped_and_the_bedrock_entries_stay(self):
        for environ in ({}, {"GOOGLE_CREDENTIALS_JSON": ""}, {"GOOGLE_CREDENTIALS_JSON": "unset"},
                        {"GOOGLE_CREDENTIALS_JSON": "{}"}):
            doc = document_with_gemini()
            model_list = doc["model_list"]
            self.assertEqual(catalog.apply_gemini(doc, environ),
                             ({"enabled": False, "reason": "GOOGLE_CREDENTIALS_JSON is empty"}, []))
            self.assertEqual(doc, document())
            # Edited in place: the same list the caller holds.
            self.assertIs(doc["model_list"], model_list)
            self.assertEqual(catalog.validate(doc), [])
            self.assertNotIn("gemini", json.dumps(doc))

    def test_with_a_key_the_project_and_location_are_filled_in(self):
        doc = document_with_gemini()
        result = catalog.apply_gemini(doc, {**self.KEY, "VERTEXAI_LOCATION": " europe-west4 "})
        self.assertEqual(result, ({"enabled": True, "project": "fake-project-for-tests", "location": "europe-west4",
                                   "region": "eu", "locations": ["europe-west4"]}, []))
        self.assertEqual(doc["model_list"][-1], gemini_entry(vertex_project="fake-project-for-tests",
                                                             vertex_location="europe-west4"))
        # Every Bedrock entry is as it was.
        self.assertEqual(doc["model_list"][:-1], document()["model_list"])
        self.assertEqual(doc["router_settings"], document()["router_settings"])

    def test_the_location_defaults_to_europe_west1(self):
        for environ in ({}, {"VERTEXAI_LOCATION": ""}, {"VERTEXAI_LOCATION": "  "}):
            doc = document_with_gemini()
            result, problems = catalog.apply_gemini(doc, {**self.KEY, **environ})
            self.assertEqual((result["location"], problems), ("europe-west1", []))
            self.assertEqual(doc["model_list"][-1]["litellm_params"]["vertex_location"], "europe-west1")

    def test_eu_locations_are_accepted(self):
        for location in ("europe-west1", "europe-north1", "europe-southwest1", "europe-west12", "eu"):
            doc = document_with_gemini()
            result, problems = catalog.apply_gemini(doc, {**self.KEY, "VERTEXAI_LOCATION": location})
            self.assertEqual((result, problems),
                             ({"enabled": True, "project": "fake-project-for-tests", "location": location,
                               "region": "eu", "locations": [location]}, []))

    def test_region_policy_global_is_the_fallback_location(self):
        doc = document_with_gemini()
        result, problems = catalog.apply_gemini(doc, {**self.KEY, "VERTEXAI_LOCATION": "global"})
        self.assertEqual((result, problems),
                         ({"enabled": True, "project": "fake-project-for-tests", "location": "global",
                           "region": "global", "locations": ["global"]}, []))
        self.assertEqual(doc["model_list"][-1]["litellm_params"]["vertex_location"], "global")
        self.assertEqual(catalog.summary(doc, {})["catalog"]["gemini"]["region"], "global")

    def test_a_location_outside_the_eu_is_a_problem_and_nothing_is_filled_in(self):
        for location in ("us-central1", "us", "Global", "global-1", "asia-northeast1", "me-west1", "eu-west-1", "europe",
                         "europe-west", "Europe-West1", "us-europe-west1", "europe-west1,us-central1", "unset"):
            doc = document_with_gemini()
            result, problems = catalog.apply_gemini(doc, {**self.KEY, "VERTEXAI_LOCATION": location})
            self.assertEqual(result, {"enabled": False, "reason": "invalid location"})
            self.assertEqual(problems, [
                f"VERTEXAI_LOCATION must be an EU Vertex AI location such as europe-west1, or global, got {location!r}"])
            self.assertEqual(doc, document_with_gemini())

    def test_invalid_credentials_are_a_problem_and_the_entry_is_not_silently_dropped(self):
        for text, problem in (("not json", "GOOGLE_CREDENTIALS_JSON is not valid JSON"),
                              (json.dumps({"project_id": "p"}),
                               "GOOGLE_CREDENTIALS_JSON is missing client_email, private_key; "
                               "paste the whole service-account key")):
            doc = document_with_gemini()
            result = catalog.apply_gemini(doc, {"GOOGLE_CREDENTIALS_JSON": text})
            self.assertEqual(result, ({"enabled": False, "reason": "invalid credentials"}, [problem]))
            self.assertEqual(doc, document_with_gemini())

    def test_the_key_is_never_written_into_the_document_or_the_result(self):
        doc = document_with_gemini()
        result, _ = catalog.apply_gemini(doc, self.KEY)
        for text in (json.dumps(doc), json.dumps(result), json.dumps(catalog.summary(doc, {}))):
            self.assertNotIn(FAKE_KEY["private_key"], text)
            self.assertNotIn(FAKE_KEY["client_email"], text)
            self.assertNotIn("private_key", text)
        # The reference stays; LiteLLM reads the key from the environment at call time.
        self.assertEqual(doc["model_list"][-1]["litellm_params"]["vertex_credentials"],
                         "os.environ/GOOGLE_CREDENTIALS_JSON")

    def test_the_summary_lists_the_group_only_when_it_is_served(self):
        doc = document_with_gemini()
        catalog.apply_gemini(doc, self.KEY)
        summary = catalog.summary(doc, {})
        self.assertIn("gemini/gemini-*", summary["groups"])
        self.assertEqual(summary["catalog"]["gemini"], {"model": "vertex_ai/gemini-*", "family": "gemini", "tier": None,
                                                        "region": "eu"})
        doc = document_with_gemini()
        catalog.apply_gemini(doc, {})
        self.assertNotIn("gemini/gemini-*", catalog.summary(doc, {})["groups"])


OCR_WHERE = "afxm-ocr: vertex_ai/mistral-ocr-2505"


def ocr_entry(**params):
    """The OCR entry as profiles/litellm.yaml writes it, with extra litellm_params."""
    return {"model_name": "afxm-ocr",
            "litellm_params": {"model": "vertex_ai/mistral-ocr-2505",
                               "vertex_credentials": "os.environ/GOOGLE_CREDENTIALS_JSON",
                               "timeout": 120, "ocr_cost_per_page": 0.0005, **params},
            "model_info": {"catalog_id": "afxm-ocr", "catalog_family": "ocr", "mode": "ocr",
                           "ocr_cost_per_page": 0.0005}}


def document_with_ocr(**params):
    doc = document()
    doc["model_list"].append(ocr_entry(**params))
    return doc


class OcrValidationTests(unittest.TestCase):
    def test_the_constants_match_the_synth_side_and_the_guard(self):
        self.assertEqual((catalog.OCR_FAMILY, catalog.OCR_GROUP, catalog.OCR_MODELS),
                         ("ocr", "afxm-ocr", ("vertex_ai/mistral-ocr-2505",)))
        self.assertEqual((catalog.OCR_ENABLED, catalog.OCR_LOCATION, catalog.DEFAULT_OCR_LOCATION),
                         ("OCR_ENABLED", "OCR_VERTEX_LOCATION", "europe-west4"))
        source = (ROOT / "lib" / "routing-config.ts").read_text()
        for text in ("export const OCR_FAMILY = 'ocr';", "export const OCR_GROUP = 'afxm-ocr';",
                     "['vertex_ai/mistral-ocr-2505']"):
            self.assertIn(text, source)
        guard = (ROOT / "docker" / "gateway" / "switchyard_gateway" / "ocr_guard.py").read_text()
        self.assertIn('OCR_GROUP = "afxm-ocr"', guard)
        self.assertIn('ENABLED = "OCR_ENABLED"', guard)

    def test_the_entry_as_shipped_is_valid(self):
        self.assertEqual(catalog.validate(document_with_ocr()), [])

    def test_provider_allowlist_only_the_vertex_ai_ocr_model_is_accepted(self):
        for model in ("mistral/mistral-ocr-latest", "azure_ai/mistral-document-ai-2505", "cohere/parse-v5.0",
                      "reducto/parse-v3", "vertex_ai/deepseek-ai/deepseek-ocr-maas", "vertex_ai/mistral-ocr-latest",
                      "bedrock/converse/eu.mistral.pixtral-large-2502-v1:0", None):
            self.assertEqual(catalog.validate(document_with_ocr(model=model)), [
                f"afxm-ocr: {model}: the OCR model must be one of vertex_ai/mistral-ocr-2505 (Vertex AI only)"])

    def test_no_other_provider_passes_as_a_bedrock_entry_either(self):
        for model in ("mistral/mistral-ocr-latest", "azure_ai/mistral-ocr-4-0", "cohere/parse-v5.0", "openai/gpt-4o"):
            doc = document()
            for entry in deployments(doc, "claude-sonnet"):
                entry["litellm_params"]["model"] = model
            self.assertTrue(any("model must be bedrock/converse/<inference profile ID>" in problem
                                for problem in catalog.validate(doc)))

    def test_the_group_and_catalog_id_are_fixed(self):
        problem = "the OCR entry must be group afxm-ocr with model_info.catalog_id afxm-ocr"
        doc = document_with_ocr()
        doc["model_list"][-1]["model_name"] = "ocr"
        self.assertEqual(catalog.validate(doc), [f"ocr: vertex_ai/mistral-ocr-2505: {problem}"])
        doc = document_with_ocr()
        doc["model_list"][-1]["model_info"]["catalog_id"] = "ocr"
        self.assertEqual(catalog.validate(doc), [f"{OCR_WHERE}: {problem}"])

    def test_credentials_come_only_from_the_environment_reference(self):
        for value in (None, "os.environ/OTHER", json.dumps(FAKE_KEY)):
            self.assertEqual(catalog.validate(document_with_ocr(vertex_credentials=value)),
                             [f"{OCR_WHERE}: vertex_credentials must be os.environ/GOOGLE_CREDENTIALS_JSON"])

    def test_key_endpoint_project_and_location_must_not_be_written(self):
        for name in ("api_key", "api_base", "vertex_project", "vertex_location"):
            self.assertEqual(catalog.validate(document_with_ocr(**{name: "x"})), [
                f"{OCR_WHERE}: litellm_params.{name} must not be set; the container fills in project and location"])

    def test_mode_price_and_timeout(self):
        doc = document_with_ocr()
        doc["model_list"][-1]["model_info"]["mode"] = "chat"
        self.assertEqual(catalog.validate(doc), [f"{OCR_WHERE}: model_info.mode must be ocr"])
        for price in (None, 0, -0.1, "0.0005", True):
            problems = catalog.validate(document_with_ocr(ocr_cost_per_page=price))
            self.assertIn(f"{OCR_WHERE}: litellm_params.ocr_cost_per_page must be a positive USD price per page", problems)
        doc = document_with_ocr()
        doc["model_list"][-1]["model_info"]["ocr_cost_per_page"] = 0.001
        self.assertEqual(catalog.validate(doc), [
            f"{OCR_WHERE}: ocr_cost_per_page must be the same in litellm_params and model_info"])
        for timeout in (None, 0, 601, "120", True):
            self.assertEqual(catalog.validate(document_with_ocr(timeout=timeout)),
                             [f"{OCR_WHERE}: litellm_params.timeout must be between 1 and 600 seconds"])

    def test_the_override_variable_does_not_touch_the_entry(self):
        doc = document_with_ocr()
        self.assertEqual(catalog.apply_overrides(doc, {"GATEWAY_MODEL_AFXM_OCR": "eu.anthropic.claude-sonnet-5"}), {})
        self.assertEqual(doc, document_with_ocr())

    def test_ocr_and_gemini_never_take_part_in_a_fallback(self):
        def never(group):
            return (f"Group {group} must not take part in a fallback: it never answers for, or hands over to, "
                    "another group")
        doc = document_with_ocr()
        doc["router_settings"]["fallbacks"].append({"afxm-ocr": ["complex"]})
        self.assertEqual(catalog.validate(doc), [never("afxm-ocr")])
        doc = document_with_ocr()
        doc["router_settings"]["fallbacks"][0] = {"simple": ["standard", "afxm-ocr"]}
        self.assertEqual(catalog.validate(doc), [never("afxm-ocr")])
        doc = document_with_gemini()
        doc["router_settings"]["fallbacks"].append({"gemini/gemini-*": ["complex"]})
        self.assertEqual(catalog.validate(doc), [never("gemini/gemini-*")])

    def test_a_catch_all_fallback_is_refused(self):
        doc = document_with_ocr()
        doc["router_settings"]["default_fallbacks"] = ["complex"]
        self.assertEqual(catalog.validate(doc), [
            "router_settings.default_fallbacks must not be set: it would send OCR and Gemini requests to other groups"])
        doc["router_settings"]["default_fallbacks"] = []
        self.assertEqual(catalog.validate(doc), [])

    def test_the_context_window_and_content_policy_lists_follow_the_rules_of_fallbacks(self):
        self.assertEqual(catalog.OPTIONAL_FALLBACK_LISTS, ("context_window_fallbacks", "content_policy_fallbacks"))
        for name in catalog.OPTIONAL_FALLBACK_LISTS:
            def problems(value):
                doc = document_with_ocr()
                doc["router_settings"][name] = value
                return catalog.validate(doc)

            # Optional, and it does not have to cover the tier groups.
            self.assertEqual(problems([]), [])
            self.assertEqual(problems([{"simple": ["standard", "complex"]}]), [])
            self.assertEqual(problems(["complex"]),
                             [f"Each router_settings.{name} entry must be one `group: [groups]` mapping"])
            self.assertEqual(problems("complex"),
                             [f"router_settings.{name} must be a list of `group: [groups]` mappings"])
            self.assertEqual(problems([{"simple": ["premium"]}]),
                             ["Fallback target premium (for simple) is not a model group"])
            self.assertEqual(problems([{"premium": ["complex"]}]), ["Fallback source premium is not a model group"])
            self.assertEqual(problems([{"simple": ["simple"]}]), ["Group simple cannot fall back to itself"])
            self.assertEqual(problems([{"simple": []}]), ["Fallback for simple must list at least one group"])
            self.assertEqual(problems([{"simple": ["standard"]}, {"simple": ["complex"]}]),
                             [f"router_settings.{name} lists simple twice"])
            self.assertIn(
                "Group afxm-ocr must not take part in a fallback: it never answers for, or hands over to, another group",
                problems([{"simple": ["afxm-ocr"]}]))


class ApplyOcrTests(unittest.TestCase):
    ON = {"OCR_ENABLED": "true", "GOOGLE_CREDENTIALS_JSON": json.dumps(FAKE_KEY)}

    def test_a_catalog_without_the_entry_is_left_alone(self):
        doc = document()
        self.assertEqual(catalog.apply_ocr(doc, self.ON), ({"enabled": False, "reason": "not in the catalog"}, []))
        self.assertEqual(doc, document())

    def test_ocr_is_on_by_default_once_a_key_is_set(self):
        for flag in ({}, {"OCR_ENABLED": ""}, {"OCR_ENABLED": "  "}):
            doc = document_with_ocr()
            state, problems = catalog.apply_ocr(doc, {"GOOGLE_CREDENTIALS_JSON": json.dumps(FAKE_KEY), **flag})
            self.assertEqual(problems, [])
            self.assertEqual(state, {"enabled": True, "model": "vertex_ai/mistral-ocr-2505",
                                     "project": FAKE_KEY["project_id"], "location": "europe-west4", "region": "eu"})
            self.assertEqual(doc["model_list"][-1]["litellm_params"]["vertex_location"], "europe-west4")
        # Default on, and still not served without a key.
        doc = document_with_ocr()
        self.assertEqual(catalog.apply_ocr(doc, {}),
                         ({"enabled": False, "reason": "GOOGLE_CREDENTIALS_JSON is empty"}, []))
        self.assertEqual(doc, document())

    def test_flag_off_the_entry_is_dropped_even_with_a_key(self):
        for flag in ({"OCR_ENABLED": "false"}, {"OCR_ENABLED": " False "}):
            doc = document_with_ocr()
            environ = {"GOOGLE_CREDENTIALS_JSON": json.dumps(FAKE_KEY), **flag}
            self.assertEqual(catalog.apply_ocr(doc, environ), ({"enabled": False, "reason": "OCR_ENABLED is false"}, []))
            self.assertEqual(doc, document())
            self.assertNotIn("ocr", json.dumps(doc))

    def test_flag_on_without_a_key_the_entry_is_dropped(self):
        for key in ({}, {"GOOGLE_CREDENTIALS_JSON": ""}, {"GOOGLE_CREDENTIALS_JSON": "{}"},
                    {"GOOGLE_CREDENTIALS_JSON": "unset"}):
            doc = document_with_ocr()
            self.assertEqual(catalog.apply_ocr(doc, {"OCR_ENABLED": "true", **key}),
                             ({"enabled": False, "reason": "GOOGLE_CREDENTIALS_JSON is empty"}, []))
            self.assertEqual(doc, document())

    def test_a_bad_flag_is_a_problem(self):
        for flag in ("yes", "1", "on"):
            doc = document_with_ocr()
            self.assertEqual(catalog.apply_ocr(doc, {**self.ON, "OCR_ENABLED": flag}),
                             ({"enabled": False, "reason": "invalid flag"},
                              [f"OCR_ENABLED must be true or false, got {flag!r}"]))
            self.assertEqual(doc, document_with_ocr())

    def test_enabled_the_project_and_the_eu_location_are_filled_in(self):
        doc = document_with_ocr()
        self.assertEqual(catalog.apply_ocr(doc, self.ON), ({
            "enabled": True, "model": "vertex_ai/mistral-ocr-2505", "project": "fake-project-for-tests",
            "location": "europe-west4", "region": "eu"}, []))
        self.assertEqual(doc["model_list"][-1], ocr_entry(vertex_project="fake-project-for-tests",
                                                          vertex_location="europe-west4"))
        self.assertEqual(doc["model_list"][:-1], document()["model_list"])
        self.assertEqual(catalog.summary(doc, {})["catalog"]["afxm-ocr"]["region"], "eu")

    def test_region_policy_the_location_is_per_model_and_global_is_the_fallback(self):
        doc = document_with_ocr()
        doc["model_list"].append(gemini_entry())
        environ = {**self.ON, "OCR_VERTEX_LOCATION": "global", "VERTEXAI_LOCATION": "europe-west1"}
        result, problems = catalog.apply_ocr(doc, environ)
        self.assertEqual((result["location"], result["region"], problems), ("global", "global", []))
        catalog.apply_gemini(doc, environ)
        locations = {entry["model_name"]: entry["litellm_params"].get("vertex_location") for entry in doc["model_list"]}
        # Each model has its own location; one variable does not move the other.
        self.assertEqual((locations["afxm-ocr"], locations["gemini/gemini-*"]), ("global", "europe-west1"))
        self.assertEqual(catalog.summary(doc, {})["catalog"]["afxm-ocr"]["region"], "global")

    def test_a_location_outside_the_eu_and_global_is_a_problem(self):
        for location in ("us-central1", "us", "asia-northeast1", "eu-west-1", "Global", "europe"):
            doc = document_with_ocr()
            self.assertEqual(catalog.apply_ocr(doc, {**self.ON, "OCR_VERTEX_LOCATION": location}), (
                {"enabled": False, "reason": "invalid location"},
                [f"OCR_VERTEX_LOCATION must be an EU Vertex AI location such as europe-west4, or global, got {location!r}"]))
            self.assertEqual(doc, document_with_ocr())

    def test_invalid_credentials_are_a_problem(self):
        doc = document_with_ocr()
        self.assertEqual(catalog.apply_ocr(doc, {"OCR_ENABLED": "true", "GOOGLE_CREDENTIALS_JSON": "not json"}),
                         ({"enabled": False, "reason": "invalid credentials"},
                          ["GOOGLE_CREDENTIALS_JSON is not valid JSON"]))
        self.assertEqual(doc, document_with_ocr())

    def test_the_key_is_never_written_into_the_document_or_the_result(self):
        doc = document_with_ocr()
        result, _ = catalog.apply_ocr(doc, self.ON)
        for text in (json.dumps(doc), json.dumps(result), json.dumps(catalog.summary(doc, {}))):
            self.assertNotIn(FAKE_KEY["private_key"], text)
            self.assertNotIn(FAKE_KEY["client_email"], text)


TITAN = "amazon.titan-embed-text-v2:0"


def embedding_entry(bedrock_id=TITAN, **params):
    """An embedding entry as profiles/litellm.yaml writes it, with extra litellm_params."""
    return {"model_name": f"bedrock/{bedrock_id}",
            "litellm_params": {"model": f"bedrock/{bedrock_id}", "aws_region_name": "os.environ/AWS_REGION", **params},
            "model_info": {"catalog_id": "titan-embed-text-v2", "catalog_family": "embedding", "mode": "embedding"}}


def document_with_embedding(entry=None):
    doc = document()
    doc["model_list"].append(entry or embedding_entry())
    return doc


class EmbeddingValidationTests(unittest.TestCase):
    WHERE = f"bedrock/{TITAN}: bedrock/{TITAN}"
    RULE = ("an embedding entry must be group bedrock/<ID> on model bedrock/<the same ID>, for one of "
            "amazon.titan-embed-text-v2:0, cohere.embed-multilingual-v3, eu.cohere.embed-v4:0")

    def test_the_constants_match_the_synth_side(self):
        self.assertEqual((catalog.EMBEDDING_FAMILY, catalog.EMBEDDING_MODE), ("embedding", "embedding"))
        source = (ROOT / "lib" / "routing-config.ts").read_text()
        block = re.search(r"export const EMBEDDING_MODELS[^=]*= \[(.*?)\];", source, re.DOTALL)
        self.assertIsNotNone(block, "EMBEDDING_MODELS not found in lib/routing-config.ts")
        self.assertEqual(tuple(re.findall(r"'([^']+)'", block.group(1))), tuple(catalog.EMBEDDING_MODELS))
        for text in ("export const EMBEDDING_FAMILY = 'embedding';", "export const EMBEDDING_MODE = 'embedding';"):
            self.assertIn(text, source)

    def test_the_entry_as_shipped_is_valid(self):
        self.assertEqual(catalog.validate(document_with_embedding()), [])

    @unittest.skipIf(yaml is None, "PyYAML is not installed on the host; docker/gateway/tests covers the shipped catalog")
    def test_the_shipped_catalog_lists_every_embedding_model(self):
        shipped = [entry["model_name"] for entry in yaml.safe_load(SHIPPED.read_text())["model_list"]
                   if entry["model_info"].get("catalog_family") == "embedding"]
        self.assertEqual(shipped, [f"bedrock/{bedrock_id}" for bedrock_id in catalog.EMBEDDING_MODELS])

    def test_only_a_listed_model_called_by_its_own_id_is_accepted(self):
        for bedrock_id in ("cohere.embed-english-v3", "us.cohere.embed-v4:0", "global.cohere.embed-v4:0",
                           "amazon.titan-embed-image-v1"):
            model = f"bedrock/{bedrock_id}"
            self.assertEqual(catalog.validate(document_with_embedding(embedding_entry(bedrock_id))),
                             [f"{model}: {model}: {self.RULE}"])
        for model in (f"bedrock/converse/{TITAN}", "openai/text-embedding-3-small"):
            self.assertEqual(catalog.validate(document_with_embedding(embedding_entry(model=model))),
                             [f"bedrock/{TITAN}: {model}: {self.RULE}"])

    def test_a_wrong_mode_region_tier_price_or_credential_is_rejected(self):
        def problems(change):
            entry = embedding_entry()
            change(entry)
            return catalog.validate(document_with_embedding(entry))

        self.assertEqual(problems(lambda e: e["model_info"].update(mode="chat")),
                         [f"{self.WHERE}: model_info.mode must be embedding"])
        self.assertEqual(problems(lambda e: e["litellm_params"].update(aws_region_name="us-east-1")),
                         [f"{self.WHERE}: aws_region_name must be os.environ/AWS_REGION"])
        self.assertEqual(problems(lambda e: e["model_info"].update(catalog_tier="simple")),
                         [f"{self.WHERE}: an embedding entry has no catalog_tier and joins no tier group"])
        self.assertEqual(problems(lambda e: e["litellm_params"].update(input_cost_per_token=2e-8)),
                         [f"{self.WHERE}: an embedding entry must not set prices"])
        self.assertEqual(problems(lambda e: e["model_info"].pop("catalog_id")),
                         [f"{self.WHERE}: model_info.catalog_id must be a lowercase name such as titan-embed"])
        self.assertEqual(problems(lambda e: e["litellm_params"].update(aws_access_key_id="x")),
                         [f"{self.WHERE}: litellm_params.aws_access_key_id must not be set"])

    def test_an_override_never_moves_an_embedding_entry(self):
        doc = document_with_embedding()
        catalog.apply_overrides(doc, {"GATEWAY_MODEL_TITAN_EMBED_TEXT_V2": "eu.amazon.nova-micro-v1:0"})
        self.assertEqual(doc["model_list"][-1]["litellm_params"]["model"], f"bedrock/{TITAN}")


def settings():
    """The gateway settings as profiles/litellm.yaml writes them."""
    return {
        "router_settings": {"plugins": ["switchyard_gateway.configured.ROUTING_PLUGIN"],
                            "fallbacks": copy.deepcopy(FALLBACKS)},
        "litellm_settings": {"callbacks": ["switchyard_gateway.configured.ROUTING_PLUGIN",
                                           "switchyard_gateway.metrics.METRICS"],
                             "drop_params": True, "request_timeout": 600, "json_logs": True,
                             "turn_off_message_logging": True,
                             "default_key_generate_params": {"max_budget": 25, "budget_duration": "30d", "rpm_limit": 60,
                                                             "tpm_limit": 200000, "max_parallel_requests": 10},
                             "upperbound_key_generate_params": {"max_budget": 500, "budget_duration": "30d",
                                                                "rpm_limit": 600, "tpm_limit": 2000000,
                                                                "max_parallel_requests": 50}},
        "general_settings": {"master_key": "os.environ/LITELLM_MASTER_KEY", "global_max_parallel_requests": 200,
                             "store_model_in_db": False,
                             "store_prompts_in_spend_logs": False, "disable_env_credential_login": True},
    }


class SettingsTests(unittest.TestCase):
    """catalog.settings_problems; validateSettings in lib/routing-config.ts applies the same rules at synth."""

    UPSTREAM = "switchyard_litellm.configuration.configured_plugin.ROUTING_PLUGIN"

    def problems(self, section, name, value):
        doc = settings()
        if value is ABSENT:
            doc[section].pop(name, None)
        else:
            doc[section][name] = value
        return catalog.settings_problems(doc)

    def assert_refused(self, section, name, values, expected):
        for value in values:
            self.assertEqual(self.problems(section, name, value), [expected], (name, value))

    def test_the_shipped_settings_pass(self):
        self.assertEqual(catalog.settings_problems(settings()), [])
        if yaml is not None:
            shipped = yaml.safe_load(SHIPPED.read_text())
            self.assertEqual(catalog.settings_problems(shipped), [])
            self.assertEqual({name: shipped[name] for name in ("litellm_settings", "general_settings")},
                             {name: settings()[name] for name in ("litellm_settings", "general_settings")})
            self.assertEqual(shipped["router_settings"]["plugins"], settings()["router_settings"]["plugins"])

    def test_the_constants_and_messages_match_the_synth_side(self):
        source = (ROOT / "lib" / "routing-config.ts").read_text()
        for value in (catalog.PLUGIN, catalog.METRICS_CALLBACK, catalog.UPSTREAM_PLUGIN, catalog.MASTER_KEY_REFERENCE,
                      catalog.CLIENT_SIDE_CREDENTIALS, catalog.CLIENT_SIDE_AUTH_PARAMS):
            self.assertIn(f"'{value}'", source)
        self.assertIn(f"MAX_REQUEST_TIMEOUT_SECONDS = {catalog.MAX_REQUEST_TIMEOUT_SECONDS};", source)
        self.assertEqual(catalog.UPSTREAM_PLUGIN, self.UPSTREAM)
        for message in ("drop_params must be true", "litellm_settings.json_logs must be true",
                        "general_settings.store_prompts_in_spend_logs must not be true",
                        "general_settings.master_key must be os.environ/LITELLM_MASTER_KEY"):
            self.assertIn(message, source)

    def test_a_file_without_settings_reports_every_required_one(self):
        self.assertEqual(catalog.settings_problems({"model_list": []}), [
            "general_settings.master_key must be os.environ/LITELLM_MASTER_KEY",
            "drop_params must be true",
            "router_settings.plugins must be exactly [switchyard_gateway.configured.ROUTING_PLUGIN]",
            "litellm_settings.callbacks must register switchyard_gateway.configured.ROUTING_PLUGIN",
            "litellm_settings.callbacks must register switchyard_gateway.metrics.METRICS",
            "litellm_settings.json_logs must be true",
            "litellm_settings.turn_off_message_logging must be true; prompts and responses stay out of logs",
            "general_settings.disable_env_credential_login must be true; admins sign in through SSO "
            "(the container turns it off when no SSO client is configured)",
            "litellm_settings.default_key_generate_params must set max_budget, rpm_limit, tpm_limit, max_parallel_requests, and budget_duration",
            "litellm_settings.upperbound_key_generate_params must set max_budget, rpm_limit, tpm_limit, max_parallel_requests, and budget_duration",
            "general_settings.global_max_parallel_requests must be a whole number above 0",
            "litellm_settings.request_timeout must be between 1 and 600 seconds"])
        for sections in ({"litellm_settings": None, "general_settings": "text", "router_settings": []},):
            self.assertEqual(len(catalog.settings_problems(sections)), 12)

    def test_no_new_key_is_unlimited(self):
        for name in ("default_key_generate_params", "upperbound_key_generate_params"):
            self.assert_refused("litellm_settings", name, (ABSENT, None, [], "25"),
                                f"litellm_settings.{name} must set {', '.join(catalog.KEY_LIMITS)}, and budget_duration")
            for key in catalog.KEY_LIMITS:
                for value in (ABSENT, None, 0, -1, True, "60", float("inf")):
                    doc = settings()
                    if value is ABSENT:
                        del doc["litellm_settings"][name][key]
                    else:
                        doc["litellm_settings"][name][key] = value
                    self.assertEqual(catalog.settings_problems(doc),
                                     [f"litellm_settings.{name}.{key} must be a number above 0"], (name, key, value))
            for value in (None, 30, "", "30", "30 days", "0d", "1w"):
                doc = settings()
                doc["litellm_settings"][name]["budget_duration"] = value
                self.assertEqual(catalog.settings_problems(doc),
                                 [f"litellm_settings.{name}.budget_duration must be a duration such as 30d"], value)
        for key in catalog.KEY_LIMITS:
            doc = settings()
            doc["litellm_settings"]["default_key_generate_params"][key] = \
                doc["litellm_settings"]["upperbound_key_generate_params"][key] + 1
            self.assertEqual(catalog.settings_problems(doc), [
                f"litellm_settings.default_key_generate_params.{key} must not be above the upper bound"])
            doc["litellm_settings"]["default_key_generate_params"][key] -= 1
            self.assertEqual(catalog.settings_problems(doc), [])
        self.assert_refused("general_settings", "global_max_parallel_requests", (ABSENT, None, 0, -5, 1.5, True, "200"),
                            "general_settings.global_max_parallel_requests must be a whole number above 0")

    def test_the_key_limit_rules_match_the_synth_side(self):
        source = (ROOT / "lib" / "routing-config.ts").read_text()
        declared = re.search(r"KEY_LIMITS = \[([^\]]*)\]", source)
        self.assertEqual(tuple(re.findall(r"'([a-z_]+)'", declared.group(1))), catalog.KEY_LIMITS)
        self.assertIn(r"/^[1-9]\d*(s|m|h|d|mo)$/", source)
        self.assertEqual(catalog.DURATION.pattern, r"[1-9]\d*(s|m|h|d|mo)")
        for message in ("must not be above the upper bound", "must be a whole number above 0", "must be a number above 0",
                        "must be a duration such as 30d"):
            self.assertIn(message, source)

    def test_the_master_key_comes_from_the_environment_only(self):
        self.assert_refused("general_settings", "master_key", (ABSENT, None, "sk-placeholder", "os.environ/OTHER_KEY"),
                            "general_settings.master_key must be os.environ/LITELLM_MASTER_KEY")

    def test_client_side_credentials_stay_off_in_both_sections(self):
        for section in ("general_settings", "litellm_settings"):
            self.assert_refused(section, "allow_client_side_credentials", (True, "true", 1, None),
                                f"{section}.allow_client_side_credentials must be absent or false; "
                                "it turns off LiteLLM's request-body guard")
            self.assertEqual(self.problems(section, "allow_client_side_credentials", False), [])

    def test_prompts_and_responses_stay_out_of_logs_and_the_database(self):
        self.assert_refused("litellm_settings", "turn_off_message_logging", (ABSENT, False, "true", None),
                            "litellm_settings.turn_off_message_logging must be true; "
                            "prompts and responses stay out of logs")
        self.assert_refused("litellm_settings", "json_logs", (ABSENT, False), "litellm_settings.json_logs must be true")
        self.assert_refused("general_settings", "store_prompts_in_spend_logs", (True,),
                            "general_settings.store_prompts_in_spend_logs must not be true")
        self.assert_refused("general_settings", "store_model_in_db", (True,),
                            "general_settings.store_model_in_db must not be true; models come from the catalog only")
        for name in ("store_prompts_in_spend_logs", "store_model_in_db"):
            self.assertEqual(self.problems("general_settings", name, ABSENT), [])

    def test_the_request_timeout_is_bounded(self):
        self.assert_refused("litellm_settings", "request_timeout", (ABSENT, None, 0, -1, 601, "600", True, float("nan")),
                            "litellm_settings.request_timeout must be between 1 and 600 seconds")
        for value in (1, 0.5, 120, 600):
            self.assertEqual(self.problems("litellm_settings", "request_timeout", value), [])

    def test_drop_params_and_sso_only_login_are_required(self):
        self.assert_refused("litellm_settings", "drop_params", (ABSENT, False), "drop_params must be true")
        self.assert_refused("general_settings", "disable_env_credential_login", (ABSENT, False),
                            "general_settings.disable_env_credential_login must be true; admins sign in through SSO "
                            "(the container turns it off when no SSO client is configured)")

    def test_the_wrapper_is_the_only_routing_plugin_and_the_metrics_callback_is_registered(self):
        plugin, metrics = catalog.PLUGIN, catalog.METRICS_CALLBACK
        self.assert_refused("router_settings", "plugins", (ABSENT, [], [plugin, plugin], [self.UPSTREAM], plugin),
                            f"router_settings.plugins must be exactly [{plugin}]")
        self.assertEqual(self.problems("litellm_settings", "callbacks", [metrics]),
                         [f"litellm_settings.callbacks must register {plugin}"])
        self.assertEqual(self.problems("litellm_settings", "callbacks", [plugin]),
                         [f"litellm_settings.callbacks must register {metrics}"])
        self.assertEqual(self.problems("litellm_settings", "callbacks", [plugin, metrics, self.UPSTREAM]),
                         [f"litellm_settings.callbacks must not register {self.UPSTREAM}; the gateway wrapper replaces it"])
        self.assertEqual(len(self.problems("litellm_settings", "callbacks", ABSENT)), 2)


class TrustedProxyTests(unittest.TestCase):
    def test_the_listed_networks_turn_forwarded_for_on(self):
        doc = {"general_settings": {}}
        result = catalog.apply_trusted_proxies(doc, {"TRUSTED_PROXY_CIDRS": " 10.20.0.0/16 , 10.0.0.0/24 "})
        self.assertEqual(result, (["10.20.0.0/16", "10.0.0.0/24"], []))
        self.assertEqual(doc["general_settings"],
                         {"use_x_forwarded_for": True, "mcp_trusted_proxy_ranges": ["10.20.0.0/16", "10.0.0.0/24"],
                          "trusted_proxy_ranges": ["10.20.0.0/16", "10.0.0.0/24"]})

    def test_unset_changes_nothing(self):
        for environ in ({}, {"TRUSTED_PROXY_CIDRS": ""}, {"TRUSTED_PROXY_CIDRS": " , "}):
            doc = {"general_settings": {}}
            self.assertEqual(catalog.apply_trusted_proxies(doc, environ), ([], []))
            self.assertEqual(doc, {"general_settings": {}})

    def test_a_bad_or_world_wide_network_is_a_problem_and_changes_nothing(self):
        for value in ("10.20.0.1/16", "not-a-network", "0.0.0.0/0", "::/0", "10.0.0.0/8,nope"):
            doc = {"general_settings": {}}
            trusted, problems = catalog.apply_trusted_proxies(doc, {"TRUSTED_PROXY_CIDRS": value})
            self.assertEqual(trusted, [])
            self.assertEqual(len(problems), 1, value)
            self.assertIn("TRUSTED_PROXY_CIDRS", problems[0])
            self.assertEqual(doc, {"general_settings": {}})


class LoginPolicyTests(unittest.TestCase):
    SSO = {"GENERIC_CLIENT_ID": "client", "GENERIC_CLIENT_SECRET": "secret"}

    def test_env_login_stays_off_when_an_sso_client_is_configured(self):
        doc = {"general_settings": {"disable_env_credential_login": True}}
        self.assertTrue(catalog.apply_login_policy(doc, self.SSO))
        self.assertIs(doc["general_settings"]["disable_env_credential_login"], True)

    def test_env_login_is_restored_without_an_sso_client(self):
        for environ in ({}, {"GENERIC_CLIENT_ID": "client"}, {"GENERIC_CLIENT_ID": " ", "GENERIC_CLIENT_SECRET": "s"}):
            doc = {"general_settings": {"disable_env_credential_login": True}}
            self.assertFalse(catalog.apply_login_policy(doc, environ))
            self.assertIs(doc["general_settings"]["disable_env_credential_login"], False)

    def test_sso_does_not_switch_the_setting_on_by_itself(self):
        doc = {"general_settings": {}}
        self.assertFalse(catalog.apply_login_policy(doc, self.SSO))
        self.assertNotIn("disable_env_credential_login", doc["general_settings"])


class ValidatorParityTests(unittest.TestCase):
    """The synth-time validator (TypeScript) and this one share one prefix table."""

    def test_the_prefix_table_is_the_same_in_both_validators(self):
        source = (ROOT / "lib" / "routing-config.ts").read_text()
        block = re.search(r"export const BEDROCK_PREFIXES[^=]*= \{(.*?)\n\};", source, re.DOTALL)
        self.assertIsNotNone(block, "BEDROCK_PREFIXES not found in lib/routing-config.ts")
        rows = re.findall(r"^\s*'([^']+)': '([^']+)',$", block.group(1), re.MULTILINE)
        self.assertEqual(len(rows), block.group(1).count(":"), "a row of the TypeScript table was not parsed")
        # Same rows, same order: the first matching prefix decides the family.
        self.assertEqual(rows, list(catalog.BEDROCK_PREFIXES.items()))


if __name__ == "__main__":
    unittest.main()

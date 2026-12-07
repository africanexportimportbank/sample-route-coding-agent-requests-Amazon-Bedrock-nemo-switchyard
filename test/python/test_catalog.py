"""switchyard_gateway.catalog: overrides and validation, without LiteLLM or PyYAML."""
import contextlib
import copy
import importlib.util
import io
import json
import os
from pathlib import Path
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
            ("us.anthropic.claude-sonnet-5", "must be an EU inference profile"),
            ("anthropic.claude-sonnet-5", "must be an EU inference profile"),
            ("eu.amazon.nova-pro-v1:0", "a claude model must be an EU inference profile"),
            ("bedrock/converse/eu.anthropic.claude-sonnet-5", "model must be bedrock/converse/<EU inference profile ID>"),
            ("eu.anthropic.claude sonnet", "model must be bedrock/converse/<EU inference profile ID>"),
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
                      "bedrock/converse/global.anthropic.claude-sonnet-5-5",
                      "bedrock/converse/anthropic.claude-sonnet-5-5",
                      "bedrock/converse/apac.anthropic.claude-sonnet-5-5"]:
            def change(doc, model=model):
                for entry in deployments(doc, "claude-sonnet"):
                    entry["litellm_params"]["model"] = model
            self.assert_problem(change, "a claude model must be an EU inference profile (eu.anthropic.claude-*)")
        for model in ["bedrock/eu.anthropic.claude-sonnet-5-5", "bedrock/invoke/eu.anthropic.claude-sonnet-5-5",
                      "eu.anthropic.claude-sonnet-5-5", "openai/gpt-4o", "", "bedrock/converse/"]:
            def change(doc, model=model):
                for entry in deployments(doc, "claude-sonnet"):
                    entry["litellm_params"]["model"] = model
            self.assert_problem(change, "model must be bedrock/converse/<EU inference profile ID>")

    def test_the_family_must_be_known_and_match_the_model(self):
        def unknown(doc):
            for entry in deployments(doc, "nova-pro"):
                entry["model_info"]["catalog_family"] = "titan"
        self.assert_problem(unknown, "model_info.catalog_family must be one of claude, nova")

        def missing(doc):
            for entry in deployments(doc, "nova-pro"):
                del entry["model_info"]["catalog_family"]
        self.assert_problem(missing, "model_info.catalog_family must be one of claude, nova")

        def mismatched(doc):
            for entry in deployments(doc, "nova-pro"):
                entry["model_info"]["catalog_family"] = "claude"
        self.assert_problem(mismatched, "a claude model must be an EU inference profile (eu.anthropic.claude-*)")

        def other_vendor(doc):
            for entry in deployments(doc, "nova-pro"):
                entry["litellm_params"]["model"] = "bedrock/converse/eu.meta.llama-4"
        self.assert_problem(other_vendor, "a nova model must be an EU inference profile (eu.amazon.nova-*)")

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
                         {"model": "bedrock/converse/eu.amazon.nova-pro-v2:0", "family": "nova", "tier": "standard"})
        self.assertEqual(summary["overrides"], {"nova-pro": "eu.amazon.nova-pro-v2:0"})
        json.dumps(summary)  # start.sh prints it as one JSON line


@unittest.skipIf(yaml is None, "PyYAML is not installed on the host; docker/gateway/tests covers the shipped catalog")
class ShippedCatalogTests(unittest.TestCase):
    def test_the_shipped_catalog_validates_and_matches_the_reference(self):
        doc = yaml.safe_load(SHIPPED.read_text())
        self.assertEqual(catalog.validate(doc), [])
        self.assertEqual(doc["router_settings"]["fallbacks"], FALLBACKS)
        shipped = [(entry["model_name"], entry["model_info"]["catalog_id"]) for entry in doc["model_list"]]
        self.assertEqual(shipped, GROUPS)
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
        self.assertNotIn("*", resolved)
        self.assertEqual(resolved.count("bedrock/converse/eu.anthropic.claude-sonnet-5\n"), 3)

    def test_main_refuses_a_region_outside_the_eu_and_an_invalid_catalog(self):
        code, line, resolved = self.run_main({"AWS_REGION": "us-east-1"})
        self.assertEqual((code, line["event"], resolved), (1, "catalog_invalid", None))
        self.assertIn("AWS_REGION must be an EU Region", line["problems"][0])
        code, line, resolved = self.run_main({"AWS_REGION": "eu-west-1"}, text="model_list: []\n")
        self.assertEqual((code, line["problems"], resolved), (1, [
            "model_list is empty"], None))


if __name__ == "__main__":
    unittest.main()

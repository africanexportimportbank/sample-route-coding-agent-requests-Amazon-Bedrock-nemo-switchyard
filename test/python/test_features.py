"""switchyard_gateway.features: the optional LiteLLM features the environment switches on, without LiteLLM."""
import copy
import importlib.util
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location(
    "features", ROOT / "docker" / "gateway" / "switchyard_gateway" / "features.py")
features = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(features)

VALKEY = {"REDIS_HOST": "cache.internal", "REDIS_PORT": "6379", "REDIS_PASSWORD": "token-placeholder", "REDIS_SSL": "true"}


def document():
    def entry(group, catalog_id, tier=None):
        info = {"catalog_id": catalog_id, "catalog_family": "nova"}
        if tier:
            info["catalog_tier"] = tier
        return {"model_name": group, "litellm_params": {"model": "bedrock/converse/eu." + catalog_id}, "model_info": info}

    return {
        "model_list": [entry("simple", "nova-micro", "simple"), entry("nova-micro", "nova-micro", "simple"),
                       entry("claude-haiku", "claude-haiku", "standard"), entry("switchyard", "claude-haiku", "standard"),
                       entry("bedrock/eu.x", "eu-x"), entry("gemini-*", "gemini"), entry("afxm-ocr", "afxm-ocr")],
        "litellm_settings": {"callbacks": ["a.PLUGIN", "a.METRICS"], "turn_off_message_logging": True},
        "general_settings": {"master_key": "os.environ/LITELLM_MASTER_KEY"},
    }


class OffByDefaultTests(unittest.TestCase):
    def test_nothing_changes_when_no_variable_is_set(self):
        for environ in ({}, VALKEY, {name: "unset" for name in (
                features.RESPONSE_CACHE_TTL, features.GUARDRAIL_ID, features.GUARDRAIL_VERSION,
                features.HEALTH_CHECK_INTERVAL, features.REQUEST_LOG_BUCKET)},
                {features.RESPONSE_CACHE_TTL: "0", features.HEALTH_CHECK_INTERVAL: " 0 ", features.GUARDRAIL_ID: ""}):
            doc = document()
            summary, problems = features.apply(doc, environ)
            self.assertEqual(problems, [])
            self.assertEqual(doc, document())
            self.assertEqual(summary, {name: {"enabled": False} for name in (
                "response_cache", "guardrail", "health_checks", "request_log")})


class ResponseCacheTests(unittest.TestCase):
    def test_the_cache_is_valkey_with_a_time_to_live_and_chat_calls_only(self):
        doc = document()
        summary, problems = features.apply_response_cache(doc, {**VALKEY, features.RESPONSE_CACHE_TTL: "120"})
        self.assertEqual((summary, problems), ({"enabled": True, "ttl_seconds": 120}, []))
        self.assertIs(doc["litellm_settings"]["cache"], True)
        self.assertEqual(doc["litellm_settings"]["cache_params"], {
            "type": "redis", "host": "os.environ/REDIS_HOST", "port": "os.environ/REDIS_PORT", "ttl": 120,
            "namespace": "afxm.response", "supported_call_types": ["acompletion", "completion"],
            "password": "os.environ/REDIS_PASSWORD", "ssl": True})
        # The password is a reference, never the value; OCR and embeddings are not cached call types.
        self.assertNotIn("token-placeholder", repr(doc))
        self.assertNotIn("aocr", doc["litellm_settings"]["cache_params"]["supported_call_types"])

    def test_a_local_valkey_without_a_password_or_tls(self):
        doc = document()
        features.apply_response_cache(doc, {"REDIS_HOST": "valkey", "REDIS_PORT": "6379", features.RESPONSE_CACHE_TTL: "60"})
        self.assertNotIn("password", doc["litellm_settings"]["cache_params"])
        self.assertNotIn("ssl", doc["litellm_settings"]["cache_params"])

    def test_a_bad_time_to_live_or_a_missing_cache_stops_the_start(self):
        for value in ("-1", "1.5", "ten", "3601", "１２"):
            doc = document()
            summary, problems = features.apply_response_cache(doc, {**VALKEY, features.RESPONSE_CACHE_TTL: value})
            self.assertEqual(summary, {"enabled": False})
            self.assertEqual(len(problems), 1, value)
            self.assertIn("RESPONSE_CACHE_TTL_SECONDS must be a whole number of seconds between 1 and 3600", problems[0])
            self.assertEqual(doc, document())
        self.assertEqual(features.apply_response_cache(document(), {features.RESPONSE_CACHE_TTL: "60"}),
                         ({"enabled": False}, ["RESPONSE_CACHE_TTL_SECONDS needs the Valkey cache (REDIS_HOST is not set)"]))


class GuardrailTests(unittest.TestCase):
    ON = {features.GUARDRAIL_ID: "ab12cd34ef56", features.GUARDRAIL_VERSION: "3"}

    def test_one_guardrail_checks_every_prompt_and_every_answer(self):
        doc = document()
        summary, problems = features.apply_guardrail(doc, self.ON)
        self.assertEqual((summary, problems), ({"enabled": True, "id": "ab12cd34ef56", "version": "3"}, []))
        pre, post = doc["guardrails"]
        self.assertEqual(pre, {"guardrail_name": "afxm-bedrock-pre-call", "litellm_params": {
            "guardrail": "bedrock", "mode": "pre_call", "guardrailIdentifier": "ab12cd34ef56", "guardrailVersion": "3",
            "aws_region_name": "os.environ/AWS_REGION", "default_on": True, "mask_request_content": True}})
        self.assertEqual((post["guardrail_name"], post["litellm_params"]["mode"]), ("afxm-bedrock-post-call", "post_call"))
        self.assertIs(post["litellm_params"]["mask_response_content"], True)
        for entry in (pre, post):
            self.assertIs(entry["litellm_params"]["default_on"], True)

    def test_half_a_setting_a_bad_value_or_a_catalog_guardrail_stops_the_start(self):
        for environ, count in (({features.GUARDRAIL_ID: "ab12cd34ef56"}, 1), ({features.GUARDRAIL_VERSION: "3"}, 1),
                               ({features.GUARDRAIL_ID: "arn:aws:bedrock:eu-west-1:1:guardrail/x",
                                 features.GUARDRAIL_VERSION: "latest"}, 2),
                               ({features.GUARDRAIL_ID: "AB12", features.GUARDRAIL_VERSION: "0"}, 2)):
            doc = document()
            summary, problems = features.apply_guardrail(doc, environ)
            self.assertEqual((summary, len(problems)), ({"enabled": False}, count), environ)
            self.assertNotIn("guardrails", doc)
        doc = {**document(), "guardrails": [{"guardrail_name": "other"}]}
        self.assertEqual(features.apply_guardrail(doc, self.ON)[1],
                         ["The catalog must not define guardrails when GUARDRAIL_ID is set"])
        self.assertEqual(features.apply_guardrail(document(), {**self.ON, features.GUARDRAIL_VERSION: "DRAFT"})[1], [])


class HealthCheckTests(unittest.TestCase):
    def test_only_the_pinned_groups_of_the_priced_models_are_probed(self):
        doc = document()
        self.assertEqual(features.probe_groups(doc), ["nova-micro", "claude-haiku"])
        summary, problems = features.apply_health_checks(doc, {features.HEALTH_CHECK_INTERVAL: "3600"})
        self.assertEqual(problems, [])
        self.assertEqual(summary, {"enabled": True, "interval_seconds": 3600, "groups": ["nova-micro", "claude-haiku"]})
        self.assertEqual(doc["general_settings"], {
            "master_key": "os.environ/LITELLM_MASTER_KEY", "background_health_checks": True, "health_check_interval": 3600,
            "background_health_check_model_groups": ["nova-micro", "claude-haiku"]})

    def test_the_interval_has_a_floor_because_every_probe_is_billed(self):
        for value in ("60", "299", "86401", "hourly"):
            doc = document()
            summary, problems = features.apply_health_checks(doc, {features.HEALTH_CHECK_INTERVAL: value})
            self.assertEqual(summary, {"enabled": False})
            self.assertIn("between 300 and 86400", problems[0])
            self.assertEqual(doc, document())

    def test_the_shipped_catalog_probes_its_five_priced_models(self):
        try:
            import yaml
        except ImportError:
            self.skipTest("PyYAML is not installed")
        doc = yaml.safe_load((ROOT / "profiles" / "litellm.yaml").read_text())
        self.assertEqual(sorted(features.probe_groups(doc)),
                         ["claude-haiku", "claude-sonnet", "nova-lite", "nova-micro", "nova-pro"])


class RequestLogTests(unittest.TestCase):
    def test_the_s3_callback_is_added_once_beside_the_gateway_callbacks(self):
        doc = document()
        environ = {features.REQUEST_LOG_BUCKET: "afxm-llm-gateway-poc-request-log"}
        summary, problems = features.apply_request_log(doc, environ)
        self.assertEqual(problems, [])
        self.assertEqual(summary, {"enabled": True, "bucket": "afxm-llm-gateway-poc-request-log", "prefix": "requests"})
        self.assertEqual(doc["litellm_settings"]["callbacks"], ["a.PLUGIN", "a.METRICS", "s3_v2"])
        self.assertEqual(doc["litellm_settings"]["s3_callback_params"], {
            "s3_bucket_name": "afxm-llm-gateway-poc-request-log", "s3_region_name": "os.environ/AWS_REGION",
            "s3_path": "requests"})
        features.apply_request_log(doc, environ)
        self.assertEqual(doc["litellm_settings"]["callbacks"].count("s3_v2"), 1)

    def test_a_bad_bucket_name_or_message_logging_stops_the_start(self):
        for bucket in ("Bucket", "s3://bucket", "a", "bucket/prefix"):
            doc = document()
            summary, problems = features.apply_request_log(doc, {features.REQUEST_LOG_BUCKET: bucket})
            self.assertEqual((summary, len(problems)), ({"enabled": False}, 1), bucket)
            self.assertEqual(doc, document())
        doc = document()
        doc["litellm_settings"]["turn_off_message_logging"] = False
        expected = copy.deepcopy(doc)
        self.assertEqual(features.apply_request_log(doc, {features.REQUEST_LOG_BUCKET: "a-bucket"})[1],
                         ["REQUEST_LOG_BUCKET needs litellm_settings.turn_off_message_logging: true"])
        self.assertEqual(doc, expected)


class WiringTests(unittest.TestCase):
    def test_the_container_start_applies_the_features_and_drops_empty_variables(self):
        catalog = (ROOT / "docker" / "gateway" / "switchyard_gateway" / "catalog.py").read_text()
        self.assertIn('_sibling("features").apply(doc, os.environ)', catalog)
        start = (ROOT / "docker" / "gateway" / "start.sh").read_text()
        for name in (features.RESPONSE_CACHE_TTL, features.GUARDRAIL_ID, features.GUARDRAIL_VERSION,
                     features.HEALTH_CHECK_INTERVAL, features.REQUEST_LOG_BUCKET, "REDIS_HOST"):
            self.assertIn(name, start)


if __name__ == "__main__":
    unittest.main()

"""switchyard_gateway.metrics: the embedded-metric-format log lines, without LiteLLM."""
import asyncio
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
# record and fallback_record have no third-party imports, so the module loads on the host.
_spec = importlib.util.spec_from_file_location(
    "metrics", ROOT / "docker" / "gateway" / "switchyard_gateway" / "metrics.py")
metrics = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(metrics)

NOW = 1_800_000_000_000
PROMPT = "PROMPT-TEXT-MUST-NOT-BE-LOGGED"
REPLY = "RESPONSE-TEXT-MUST-NOT-BE-LOGGED"
SONNET = "bedrock/converse/eu.anthropic.claude-sonnet-5-5"
NOVA_LITE = "bedrock/converse/eu.amazon.nova-lite-v1:0"


def payload(**overrides):
    """LiteLLM's standard logging payload for one successful call, prompt and response included."""
    base = {
        "id": "chatcmpl-123", "litellm_call_id": "call-123", "trace_id": "trace-123",
        "call_type": "acompletion", "stream": False, "status": "success",
        "model": "eu.anthropic.claude-sonnet-5-5", "model_group": "complex",
        "hidden_params": {"litellm_model_name": SONNET},
        "metadata": {"user_api_key_team_alias": "treasury", "user_api_key_team_id": "team-1",
                     "user_api_key_alias": "treasury-ci", "user_api_key_hash": "hash-must-not-matter"},
        "response_time": 1.2345, "prompt_tokens": 120, "completion_tokens": 30, "total_tokens": 150,
        "response_cost": 0.000594,
        "messages": [{"role": "user", "content": PROMPT}],
        "response": {"choices": [{"message": {"role": "assistant", "content": REPLY}}]},
        "error_str": None, "error_information": None,
    }
    base.update(overrides)
    return base


def failure(code, error_class, error_str, **overrides):
    return payload(status="failure", prompt_tokens=0, completion_tokens=0, response_cost=0,
                   error_str=error_str,
                   error_information={"error_code": code, "error_class": error_class, "error_message": error_str},
                   **overrides)


class RecordTests(unittest.TestCase):
    def test_success_line_carries_ids_dimensions_and_measurements(self):
        line = metrics.record(payload(), now_ms=NOW)
        self.assertEqual(line["event"], "llm_request")
        self.assertEqual(line["request_id"], "call-123")
        self.assertEqual(line["trace_id"], "trace-123")
        self.assertEqual(line["status"], "success")
        self.assertEqual((line["ModelGroup"], line["Model"], line["Family"]),
                         ("complex", "eu.anthropic.claude-sonnet-5-5", "claude"))
        self.assertEqual((line["Requests"], line["Errors"], line["Throttles"]), (1, 0, 0))
        self.assertEqual(line["LatencyMs"], 1234.5)
        self.assertEqual((line["InputTokens"], line["OutputTokens"]), (120, 30))
        self.assertAlmostEqual(line["CostUSD"], 0.000594)
        self.assertIs(line["stream"], False)
        self.assertNotIn("error_code", line)
        self.assertNotIn("error_class", line)

    def test_request_id_falls_back_to_the_response_id_then_unknown(self):
        self.assertEqual(metrics.record(payload(litellm_call_id=None))["request_id"], "chatcmpl-123")
        self.assertEqual(metrics.record(payload(litellm_call_id="", id=None))["request_id"], "unknown")

    def test_failure_counts_an_error_and_names_it(self):
        line = metrics.record(failure("500", "InternalServerError", "upstream failed"), now_ms=NOW)
        self.assertEqual(line["status"], "failure")
        self.assertEqual((line["Requests"], line["Errors"], line["Throttles"]), (1, 1, 0))
        self.assertEqual((line["error_code"], line["error_class"]), ("500", "InternalServerError"))
        self.assertEqual((line["InputTokens"], line["OutputTokens"], line["CostUSD"]), (0, 0, 0.0))

    def test_anything_but_success_is_a_failure(self):
        for status in ("failure", None, "pending"):
            self.assertEqual(metrics.record(payload(status=status))["Errors"], 1, status)

    def test_throttles_are_counted_by_code_class_or_message(self):
        for case in [
            failure("429", "RateLimitError", "Too many requests"),
            failure(429, "SomeError", "slow down"),
            failure("400", "ThrottlingException", "provider said no"),
            failure("", "BedrockError", "ThrottlingException: Too many tokens, please wait"),
            failure("", "RateLimitError", ""),
            failure("503", "ServiceUnavailableError", "litellm.rate_limit_error: quota"),
            failure("", "", "TooManyRequestsException"),
        ]:
            line = metrics.record(case, now_ms=NOW)
            self.assertEqual((line["Errors"], line["Throttles"]), (1, 1), case["error_information"])

    def test_other_failures_and_successes_are_not_throttles(self):
        for case in [failure("500", "InternalServerError", "boom"), failure("408", "Timeout", "timed out"),
                     failure("400", "BadRequestError", "bad input"), failure("", "", "")]:
            self.assertEqual(metrics.record(case)["Throttles"], 0, case["error_information"])
        # A successful call is never a throttle, whatever text it carries.
        success = payload(error_str="ThrottlingException", error_information={"error_code": "429"})
        self.assertEqual((metrics.record(success)["Errors"], metrics.record(success)["Throttles"]), (0, 0))

    def test_family_is_detected_for_nova_and_claude(self):
        cases = {
            SONNET: "claude",
            "bedrock/converse/eu.anthropic.claude-haiku-5-5": "claude",
            "eu.anthropic.claude-haiku-5-5": "claude",
            NOVA_LITE: "nova",
            "bedrock/converse/eu.amazon.nova-micro-v1:0": "nova",
            "eu.amazon.nova-pro-v1:0": "nova",
            "bedrock/converse/eu.meta.llama-4": "other",
            "openai/efficient": "other",
            "": "other",
        }
        for model, expected in cases.items():
            self.assertEqual(metrics.family(model), expected, model)
            line = metrics.record(payload(model=model, hidden_params={"litellm_model_name": model}))
            self.assertEqual(line["Family"], expected, model)

    def test_model_is_the_bedrock_id_of_the_deployment_that_answered(self):
        line = metrics.record(payload(model_group="simple", hidden_params={"litellm_model_name": NOVA_LITE}))
        self.assertEqual((line["ModelGroup"], line["Model"], line["Family"]),
                         ("simple", "eu.amazon.nova-lite-v1:0", "nova"))
        # Without the hidden parameter, the payload's own model is used.
        line = metrics.record(payload(hidden_params={}, model="eu.amazon.nova-pro-v1:0"))
        self.assertEqual((line["Model"], line["Family"]), ("eu.amazon.nova-pro-v1:0", "nova"))
        line = metrics.record(payload(hidden_params=None, model=None, model_group=None))
        self.assertEqual((line["ModelGroup"], line["Model"], line["Family"]), ("unknown", "unknown", "other"))

    def test_a_request_refused_before_routing_never_puts_caller_text_in_a_dimension(self):
        # No key, an unknown model name, or the request guard: LiteLLM reports the
        # caller's `model` string and no model group.
        for name in ("zzz-anything", "switchyard", "eu.amazon.nova-lite-v1:0", "x" * 500):
            line = metrics.record(failure("401", "ProxyException", "No api key passed in.",
                                          model=name, model_group=None, hidden_params={}), now_ms=NOW)
            self.assertEqual((line["ModelGroup"], line["Model"], line["Family"]), ("unknown", "unknown", "other"))
            self.assertNotIn(name, json.dumps(line))

    def test_team_and_key_dimensions(self):
        line = metrics.record(payload())
        self.assertEqual((line["Team"], line["KeyAlias"]), ("treasury", "treasury-ci"))
        line = metrics.record(payload(metadata={"user_api_key_team_id": "team-1", "user_api_key_alias": None}))
        self.assertEqual((line["Team"], line["KeyAlias"]), ("team-1", "none"))
        for metadata in ({}, None, "not a mapping"):
            line = metrics.record(payload(metadata=metadata))
            self.assertEqual((line["Team"], line["KeyAlias"]), ("none", "none"), metadata)

    def test_missing_or_malformed_numbers_become_zero(self):
        line = metrics.record(payload(response_time=None, prompt_tokens="120", completion_tokens=None,
                                      response_cost=True))
        self.assertEqual((line["LatencyMs"], line["InputTokens"], line["OutputTokens"], line["CostUSD"]),
                         (0.0, 0, 0, 0.0))

    def test_stream_flag_is_recorded(self):
        self.assertIs(metrics.record(payload(stream=True))["stream"], True)
        self.assertIs(metrics.record(payload(stream=None))["stream"], False)


class EmfStructureTests(unittest.TestCase):
    def assert_emf(self, line, dimension_sets, metric_names):
        """The `_aws` block CloudWatch Logs reads: every dimension and metric it names is a key of the line."""
        block = line["_aws"]
        self.assertEqual(block["Timestamp"], NOW)
        self.assertEqual(len(block["CloudWatchMetrics"]), 1)
        directive = block["CloudWatchMetrics"][0]
        self.assertEqual(directive["Namespace"], "AfxmLlmGateway")
        self.assertEqual(directive["Dimensions"], dimension_sets)
        self.assertEqual([metric["Name"] for metric in directive["Metrics"]], metric_names)
        for metric in directive["Metrics"]:
            self.assertIn(metric["Unit"], {"Count", "Milliseconds", "None"})
            self.assertIsInstance(line[metric["Name"]], (int, float))
            self.assertNotIsInstance(line[metric["Name"]], bool)
        for dimension_set in dimension_sets:
            self.assertLessEqual(len(dimension_set), 30)
            for dimension in dimension_set:
                self.assertIsInstance(line[dimension], str)
                self.assertTrue(line[dimension])

    def test_request_line_is_valid_emf(self):
        line = metrics.record(payload(), now_ms=NOW)
        self.assert_emf(line, [["ModelGroup", "Model"], ["Family"], ["Team"], ["KeyAlias"], []],
                        ["Requests", "Errors", "Throttles", "LatencyMs", "InputTokens", "OutputTokens", "CostUSD"])
        units = {metric["Name"]: metric["Unit"] for metric in line["_aws"]["CloudWatchMetrics"][0]["Metrics"]}
        self.assertEqual(units["LatencyMs"], "Milliseconds")
        self.assertEqual(units["CostUSD"], "None")

    def test_failure_line_is_valid_emf_with_empty_dimensions_filled(self):
        line = metrics.record(failure("429", "RateLimitError", "x", metadata=None, model_group=None,
                                      hidden_params=None, model=None), now_ms=NOW)
        self.assert_emf(line, metrics.DIMENSION_SETS, [name for name, _ in metrics.METRIC_DEFINITIONS])

    def test_fallback_line_is_valid_emf(self):
        line = metrics.fallback_record("simple", "call-123", succeeded=True, now_ms=NOW)
        self.assert_emf(line, [["ModelGroup"], []], ["Fallbacks", "FallbackFailures"])

    def test_timestamp_defaults_to_now_in_milliseconds(self):
        before = metrics.time.time() * 1000
        stamp = metrics.record(payload())["_aws"]["Timestamp"]
        self.assertIsInstance(stamp, int)
        self.assertTrue(before - 1 <= stamp <= metrics.time.time() * 1000 + 1)


class FallbackRecordTests(unittest.TestCase):
    def test_a_fallback_that_answered(self):
        line = metrics.fallback_record("switchyard", "call-9", succeeded=True, now_ms=NOW)
        self.assertEqual({key: value for key, value in line.items() if key != "_aws"},
                         {"event": "llm_fallback", "request_id": "call-9", "ModelGroup": "switchyard",
                          "Fallbacks": 1, "FallbackFailures": 0})

    def test_a_fallback_that_failed_too(self):
        line = metrics.fallback_record("simple", "call-9", succeeded=False, now_ms=NOW)
        self.assertEqual((line["Fallbacks"], line["FallbackFailures"]), (1, 1))

    def test_missing_group_and_request_id_are_unknown(self):
        line = metrics.fallback_record("", "", succeeded=True)
        self.assertEqual((line["ModelGroup"], line["request_id"]), ("unknown", "unknown"))


class NoContentTests(unittest.TestCase):
    """A line never carries the prompt, the response, or the provider's error text."""

    def emitted(self, line):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            metrics.emit(line)
        return output.getvalue()

    def test_success_and_failure_lines_hold_no_prompt_or_response_text(self):
        echoed = f"provider echoed the input: {PROMPT}"
        for case in (payload(), failure("400", "BadRequestError", echoed)):
            line = metrics.record(case, now_ms=NOW)
            text = self.emitted(line)
            self.assertNotIn(PROMPT, text)
            self.assertNotIn(REPLY, text)
            for key in ("messages", "response", "error_str", "error_message", "user_api_key_hash"):
                self.assertNotIn(key, line)
            self.assertNotIn("hash-must-not-matter", text)

    def test_the_line_has_a_fixed_set_of_keys(self):
        expected = {"_aws", "event", "request_id", "trace_id", "status", "call_type", "stream", "ModelGroup",
                    "Model", "Family", "Team", "KeyAlias", "Requests", "Errors", "Throttles", "LatencyMs",
                    "InputTokens", "OutputTokens", "CostUSD"}
        self.assertEqual(set(metrics.record(payload())), expected)
        self.assertEqual(set(metrics.record(failure("500", "E", "x"))), expected | {"error_code", "error_class"})

    def test_emit_writes_one_compact_json_line(self):
        text = self.emitted(metrics.record(payload(), now_ms=NOW))
        self.assertTrue(text.endswith("\n"))
        self.assertEqual(text.count("\n"), 1)
        self.assertEqual(json.loads(text)["request_id"], "call-123")
        self.assertNotIn(": ", text)


class CallbackTests(unittest.TestCase):
    """GatewayMetrics as LiteLLM calls it; on the host its base class is `object`."""

    def lines(self, coroutine):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            asyncio.run(coroutine)
        return [json.loads(line) for line in output.getvalue().splitlines()]

    def test_success_and_failure_events_emit_one_request_line_each(self):
        logger = metrics.GatewayMetrics()
        kwargs = {"standard_logging_object": payload(), "messages": [{"role": "user", "content": PROMPT}]}
        (line,) = self.lines(logger.async_log_success_event(kwargs, None, None, None))
        self.assertEqual((line["event"], line["status"], line["request_id"]), ("llm_request", "success", "call-123"))
        kwargs = {"standard_logging_object": failure("429", "RateLimitError", "throttled")}
        (line,) = self.lines(logger.async_log_failure_event(kwargs, None, None, None))
        self.assertEqual((line["status"], line["Throttles"]), ("failure", 1))

    def test_an_event_without_a_payload_emits_nothing(self):
        logger = metrics.GatewayMetrics()
        self.assertEqual(self.lines(logger.async_log_success_event({}, None, None, None)), [])
        self.assertEqual(self.lines(logger.async_log_failure_event(
            {"standard_logging_object": "text"}, None, None, None)), [])

    def test_fallback_events_emit_fallback_lines_with_the_request_id(self):
        logger = metrics.GatewayMetrics()
        kwargs = {"litellm_call_id": "call-7", "messages": [{"role": "user", "content": PROMPT}]}
        (line,) = self.lines(logger.log_success_fallback_event("simple", kwargs, RuntimeError(PROMPT)))
        self.assertEqual((line["event"], line["ModelGroup"], line["request_id"], line["FallbackFailures"]),
                         ("llm_fallback", "simple", "call-7", 0))
        self.assertNotIn(PROMPT, json.dumps(line))
        (line,) = self.lines(logger.log_failure_fallback_event("simple", {}, RuntimeError("x")))
        self.assertEqual((line["request_id"], line["FallbackFailures"]), ("unknown", 1))

    def test_the_registered_object_is_a_gateway_metrics_logger(self):
        self.assertIsInstance(metrics.METRICS, metrics.GatewayMetrics)


if __name__ == "__main__":
    unittest.main()

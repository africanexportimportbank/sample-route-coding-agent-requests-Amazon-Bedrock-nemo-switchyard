"""Live checks against a running gateway. Opt-in: every request is real, billable Bedrock inference.

Skipped unless RUN_LIVE_TESTS=1. Four small requests: Nova Lite and Claude
Haiku, each once with streaming and once with a tool call.

  RUN_LIVE_TESTS=1 GATEWAY_URL=http://localhost:4000 LITELLM_MASTER_KEY=sk-... \
    python3 -m unittest discover -s test/live -v

GATEWAY_URL defaults to http://localhost:4000 (the Compose gateway). The key is
read from LITELLM_MASTER_KEY only; any virtual key allowed to call the two
pinned groups works. Uses the Python standard library.
"""
import json
import os
import unittest
import urllib.error
import urllib.parse
import urllib.request

ENABLED = os.environ.get("RUN_LIVE_TESTS") == "1"
GATEWAY_URL = (os.environ.get("GATEWAY_URL") or "http://localhost:4000").rstrip("/")
TIMEOUT = 120
STREAM_MAX_TOKENS = 16
# Room for one small tool call; the arguments are a single short string.
TOOL_MAX_TOKENS = 96
# Pinned group -> the EU inference profile family its x-litellm-model-name must name.
MODELS = {"nova-lite": "eu.amazon.nova-lite", "claude-haiku": "eu.anthropic.claude-haiku"}
WEATHER_TOOL = {"type": "function", "function": {
    "name": "get_weather", "description": "Get the current weather for a city.",
    "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}}}


def bedrock_id(header):
    """`bedrock/converse/eu.amazon.nova-lite-v1:0` -> `eu.amazon.nova-lite-v1:0`."""
    return (header or "").rsplit("/", 1)[-1]


def sse_events(lines):
    """The `data:` payloads of a server-sent event stream, without the final [DONE]; and whether it came."""
    events, done = [], False
    for raw in lines:
        line = raw.decode("utf-8", errors="replace").strip() if isinstance(raw, bytes) else raw.strip()
        if not line.startswith("data:"):
            continue
        data = line[len("data:"):].strip()
        if data == "[DONE]":
            done = True
        elif data:
            events.append(json.loads(data))
    return events, done


@unittest.skipUnless(ENABLED, "live Bedrock inference is billable: set RUN_LIVE_TESTS=1 to run")
class LiveBedrockTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.key = os.environ.get("LITELLM_MASTER_KEY")
        if not cls.key:
            raise RuntimeError("RUN_LIVE_TESTS=1 needs LITELLM_MASTER_KEY in the environment")
        if urllib.parse.urlsplit(GATEWAY_URL).scheme not in ("http", "https"):
            raise RuntimeError(f"GATEWAY_URL={GATEWAY_URL!r} must be an http or https URL")

    def open(self, body):
        request = urllib.request.Request(
            GATEWAY_URL + "/v1/chat/completions", data=json.dumps(body).encode(),
            headers={"Content-Type": "application/json", "Authorization": "Bearer " + self.key})
        try:
            # The scheme is checked in setUpClass, so this is an http(s) request to the gateway.
            return urllib.request.urlopen(request, timeout=TIMEOUT)  # nosec B310
        except urllib.error.HTTPError as error:
            detail = error.read(2000).decode(errors="replace")
            self.fail(f"{body['model']}: HTTP {error.code} from {GATEWAY_URL}: {detail}")
        except OSError as error:
            self.fail(f"{body['model']}: gateway unreachable at {GATEWAY_URL}: {error}")

    def assert_eu_model(self, response, group):
        header = response.headers.get("x-litellm-model-name")
        self.assertTrue(header, f"{group}: no x-litellm-model-name header")
        model = bedrock_id(header)
        self.assertTrue(model.startswith("eu."), f"{group}: {header} is not an EU inference profile")
        self.assertTrue(model.startswith(MODELS[group]), f"{group}: answered by {header}, expected {MODELS[group]}*")

    def check_streaming(self, group):
        body = {"model": group, "stream": True, "max_tokens": STREAM_MAX_TOKENS,
                "messages": [{"role": "user", "content": "Reply with the single word pong."}]}
        with self.open(body) as response:
            self.assertEqual(response.status, 200)
            self.assertIn("text/event-stream", response.headers.get("Content-Type", ""))
            self.assert_eu_model(response, group)
            events, done = sse_events(response)
        self.assertTrue(done, f"{group}: the stream did not end with [DONE]")
        self.assertTrue(events, f"{group}: the stream had no chunk")
        text = "".join((choice.get("delta") or {}).get("content") or ""
                       for event in events for choice in event.get("choices") or [])
        self.assertTrue(text.strip(), f"{group}: the stream carried no text")
        finishes = [choice.get("finish_reason") for event in events for choice in event.get("choices") or []
                    if choice.get("finish_reason")]
        self.assertTrue(finishes, f"{group}: no chunk carried a finish_reason")

    def check_tool_call(self, group):
        body = {"model": group, "max_tokens": TOOL_MAX_TOKENS, "tools": [WEATHER_TOOL], "tool_choice": "required",
                "messages": [{"role": "user", "content": "What is the weather in Cairo? Use the tool."}]}
        with self.open(body) as response:
            self.assertEqual(response.status, 200)
            self.assert_eu_model(response, group)
            payload = json.load(response)
        choice = payload["choices"][0]
        calls = choice["message"].get("tool_calls") or []
        self.assertTrue(calls, f"{group}: no tool call in {json.dumps(choice)[:500]}")
        self.assertEqual(calls[0]["function"]["name"], "get_weather")
        arguments = json.loads(calls[0]["function"]["arguments"])
        self.assertIsInstance(arguments.get("city"), str, arguments)
        self.assertEqual(choice["finish_reason"], "tool_calls")
        usage = payload.get("usage") or {}
        self.assertGreater(usage.get("prompt_tokens", 0), 0)
        self.assertLessEqual(usage.get("completion_tokens", 0), TOOL_MAX_TOKENS)

    def test_nova_lite_streams(self):
        self.check_streaming("nova-lite")

    def test_nova_lite_calls_a_tool(self):
        self.check_tool_call("nova-lite")

    def test_claude_haiku_streams(self):
        self.check_streaming("claude-haiku")

    def test_claude_haiku_calls_a_tool(self):
        self.check_tool_call("claude-haiku")


class LiveHelperTests(unittest.TestCase):
    """The parsing helpers, checked offline so a live failure is about the gateway."""

    def test_bedrock_id_strips_the_litellm_route(self):
        self.assertEqual(bedrock_id("bedrock/converse/eu.amazon.nova-lite-v1:0"), "eu.amazon.nova-lite-v1:0")
        self.assertEqual(bedrock_id("eu.anthropic.claude-haiku-5-5"), "eu.anthropic.claude-haiku-5-5")
        self.assertEqual(bedrock_id(None), "")

    def test_sse_events_reads_chunks_and_the_done_marker(self):
        lines = [b'data: {"choices":[{"delta":{"content":"po"}}]}\n', b"\n", b": comment\n",
                 b'data: {"choices":[{"delta":{"content":"ng"},"finish_reason":"stop"}]}\n', b"data: [DONE]\n"]
        events, done = sse_events(lines)
        self.assertTrue(done)
        self.assertEqual([event["choices"][0]["delta"]["content"] for event in events], ["po", "ng"])
        self.assertEqual(sse_events([b'data: {"choices":[]}\n']), ([{"choices": []}], False))

    def test_the_pinned_groups_expect_eu_profiles(self):
        self.assertEqual(sorted(MODELS), ["claude-haiku", "nova-lite"])
        self.assertTrue(all(prefix.startswith("eu.") for prefix in MODELS.values()))


if __name__ == "__main__":
    unittest.main()

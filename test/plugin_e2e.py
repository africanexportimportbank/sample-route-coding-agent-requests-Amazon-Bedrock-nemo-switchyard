#!/usr/bin/env python3
"""Offline proxy tests against a local mock provider. No AWS credentials/calls.

The image starts with a mock catalog (GATEWAY_SKIP_CATALOG_CHECK=1, because the
models are not Bedrock models) that has the shape of profiles/litellm.yaml: the
routed group, tier groups with fallbacks, pinned one-model groups, the OCR
group, the wrapper plugin, and the metrics callback. Selection settings come
from profiles/<algorithm>/switchyard.toml.
"""
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "bench"))
import run as demo

PLUGIN = "switchyard_gateway.configured.ROUTING_PLUGIN"
METRICS = "switchyard_gateway.metrics.METRICS"
ROUTED = ["openai/capable", "openai/efficient"]
# One-model pinned groups, one per mock model like the catalog's one per catalog entry.
BASELINES = {"capable": "openai/capable", "efficient": "openai/efficient"}
# Tier groups. The mock provider throttles (HTTP 429) openai/throttled and fails
# (HTTP 500) openai/broken, so `simple` and `unavailable` answer through a fallback.
TIERS = {"simple": "openai/throttled", "standard": "openai/efficient", "complex": "openai/capable",
         "unavailable": "openai/broken"}
# A routed two-candidate group whose candidates both fail: Switchyard narrows it
# to one model, and that choice must not filter the single-model fallback group.
DEGRADED = [("degraded", "openai/throttled"), ("degraded", "openai/broken")]
FALLBACKS = {"simple": ["standard"], "standard": ["complex"], "complex": ["standard"],
             "switchyard": ["complex", "standard"], "unavailable": ["complex"], "degraded": ["complex"]}
# Some of the Bedrock ID prefixes profiles/litellm.yaml serves through one wildcard group each.
WILDCARD_FAMILIES = ("eu.anthropic.claude-", "eu.amazon.nova-", "global.openai.gpt-", "qwen.qwen3-")
# Some of the models it also names in a group of their own, which is what GET /v1/models lists.
LISTED_MODELS = ("eu.anthropic.claude-opus-5-5", "eu.amazon.nova-2-lite-v1:0", "global.openai.gpt-5.4",
                 "qwen.qwen3-32b-v1:0")
# The two Gemini groups: the prefixed name, and the bare name the model list shows.
GEMINI_GROUPS = ("gemini/gemini-*", "gemini-*")
# The OCR group as profiles/litellm.yaml names it. LiteLLM sends it to the mock at
# the Vertex AI path .../publishers/mistralai/models/mistral-ocr-2505:rawPredict.
OCR_GROUP = "afxm-ocr"
OCR_MODEL = "vertex_ai/mistral-ocr-2505"
OCR_PRICE = 0.0005
OCR_LOCATION = "europe-west4"
OCR_FIXTURES = ROOT / "test" / "fixtures" / "ocr"
PROVIDER_FAILURES = {"throttled": (429, "rate_limit_error", "Too many requests"),
                     "broken": (500, "server_error", "The mock provider failed")}
# The proxy container reads its config from a bind mount. Colima and Docker Desktop
# share only parts of the host filesystem (not /tmp or /var/folders), so the default
# is a gitignored directory inside the repository. E2E_TMPDIR overrides it.
TEMP_ROOT = Path(os.environ.get("E2E_TMPDIR") or ROOT / ".e2e-tmp")


LOOPBACK = "127.0.0.1"
HOST_HINT = "Set E2E_PROVIDER_HOST to a host address the proxy container can reach."


def choose_provider_host(system, override, docker_info, bridge_networks):
    """Address for the mock provider that the proxy container can reach.

    Docker Desktop and Colima/Lima forward host.docker.internal to the host's
    loopback, so the mock binds 127.0.0.1. Docker Engine on Linux maps
    host-gateway to the default bridge gateway, which a loopback socket does not
    answer, so the mock binds that bridge address. It is not reachable through
    normal routing from other machines; CI runners are ephemeral. Rootless Docker
    has no address that works everywhere (rootlesskit defaults to
    --disable-host-loopback), so it requires E2E_PROVIDER_HOST.

    docker_info is `docker info` as JSON; bridge_networks is
    `docker network inspect bridge` output. Both are unused when not needed.
    """
    if override:
        try:
            return str(ipaddress.ip_address(override))
        except ValueError:
            raise RuntimeError(f"E2E_PROVIDER_HOST={override!r} is not an IP address. "
                               + HOST_HINT) from None
    if system == "Darwin" or forwards_to_host_loopback(docker_info):
        return LOOPBACK
    if is_rootless(docker_info):
        raise RuntimeError("Rootless Docker does not forward host.docker.internal to the "
                           "host's loopback by default. " + HOST_HINT)
    for network in bridge_networks or []:
        for config in (network.get("IPAM") or {}).get("Config") or []:
            try:
                return str(ipaddress.IPv4Address(config.get("Gateway", "")))
            except ValueError:
                continue
    raise RuntimeError("The Docker bridge network has no IPv4 gateway. " + HOST_HINT)


def forwards_to_host_loopback(docker_info):
    info = docker_info or {}
    name = str(info.get("Name", "")).lower()
    return ("Docker Desktop" in str(info.get("OperatingSystem", ""))
            or name == "colima" or name.startswith(("colima-", "lima-")))


def is_rootless(docker_info):
    options = (docker_info or {}).get("SecurityOptions") or []
    return any("rootless" in str(option) for option in options)


DEFAULT_READY_TIMEOUT = 180.0


def ready_timeout(environ):
    """Seconds to wait for the proxy to report healthy (E2E_READY_TIMEOUT).

    LiteLLM can take more than a minute to start on a loaded host.
    """
    raw = environ.get("E2E_READY_TIMEOUT") or ""
    if not raw:
        return DEFAULT_READY_TIMEOUT
    try:
        value = float(raw)
    except ValueError:
        value = float("nan")
    if not (0 < value < float("inf")):
        raise RuntimeError(f"E2E_READY_TIMEOUT={raw!r} must be a positive number of seconds.")
    return value


DEFAULT_IMAGE = "afxm-llm-gateway:local"
# [registry[:port]/]name[:tag][@sha256:digest]. It starts with a letter or digit
# and has no whitespace or shell characters, so it stays one image argument.
IMAGE_REFERENCE = re.compile(
    r"(?:[A-Za-z0-9][A-Za-z0-9.-]*(?::[0-9]+)?/)?"
    r"[a-z0-9]+(?:[._-]+[a-z0-9]+)*(?:/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)*"
    r"(?::\w[\w.-]{0,127})?(?:@sha256:[0-9a-f]{64})?", re.ASCII)


def gateway_image(environ):
    """GATEWAY_IMAGE (default afxm-llm-gateway:local), checked to be a Docker image reference."""
    image = environ.get("GATEWAY_IMAGE", DEFAULT_IMAGE)
    if not IMAGE_REFERENCE.fullmatch(image):
        raise RuntimeError(f"GATEWAY_IMAGE={image!r} is not a Docker image reference "
                           f"such as {DEFAULT_IMAGE}.")
    return image


CONTAINER_CLIS = ("docker", "podman")


def container_cli(environ, which=shutil.which):
    """The container CLI to run: E2E_CONTAINER_CLI, else docker, else podman when only it is on PATH.

    A shell alias such as `alias docker=podman` is not visible to a subprocess.
    """
    chosen = environ.get("E2E_CONTAINER_CLI")
    if chosen:
        if chosen not in CONTAINER_CLIS:
            raise RuntimeError(f"E2E_CONTAINER_CLI={chosen!r} must be one of: {', '.join(CONTAINER_CLIS)}.")
        return chosen
    return next((name for name in CONTAINER_CLIS if which(name)), CONTAINER_CLIS[0])


CLI = container_cli(os.environ)


def docker_json(*arguments):
    try:
        # The container CLI from PATH with a fixed subcommand list and no shell.
        result = subprocess.run([CLI, *arguments], check=True, capture_output=True, text=True)  # nosec B603, B607
        return json.loads(result.stdout)
    except (OSError, subprocess.CalledProcessError, json.JSONDecodeError) as error:
        detail = getattr(error, "stderr", "") or error
        raise RuntimeError(f"`{CLI} {' '.join(arguments)}` failed: {detail}. " + HOST_HINT) from error


def provider_bind_address():
    override = os.environ.get("E2E_PROVIDER_HOST")
    system = platform.system()
    if override or system == "Darwin":
        return choose_provider_host(system, override, None, None)
    info = docker_json("info", "--format", "{{json .}}")
    needs_bridge = not (forwards_to_host_loopback(info) or is_rootless(info))
    bridge = docker_json("network", "inspect", "bridge") if needs_bridge else None
    return choose_provider_host(system, None, info, bridge)


def proxy_run_command(name, config_directory, image, provider_host, system, cli="docker", environment=None):
    """`docker run` argv for the proxy, publishing its port on the host's loopback only.

    The proxy reaches the mock provider at host.docker.internal. On macOS the
    engine resolves that name to the host's loopback. Elsewhere a loopback mock
    needs host-gateway, and any other address (the Linux bridge gateway or
    E2E_PROVIDER_HOST) is mapped explicitly so the name points where the mock listens.
    """
    command = [cli, "run", "-d", "--rm", "--name", name,
               "-p", "127.0.0.1::4000", "-v", f"{config_directory}:/config:ro",
               "-e", "LITELLM_MASTER_KEY=sk-offline-test-key",
               "-e", "LITELLM_CONFIG=/config/litellm.yaml",
               "-e", "SWITCHYARD_LITELLM_CONFIG=/config/switchyard.toml",
               # The mock catalog has no Bedrock model, so start.sh must not validate it as one.
               "-e", "GATEWAY_SKIP_CATALOG_CHECK=1",
               "-e", "AWS_REGION=eu-west-1",
               "-e", "LITELLM_LOCAL_MODEL_COST_MAP=True"]
    for variable, value in (environment or {}).items():
        command += ["-e", f"{variable}={value}"]
    if provider_host != LOOPBACK:
        command += ["--add-host", f"host.docker.internal:{provider_host}"]
    elif system != "Darwin":
        command += ["--add-host", "host.docker.internal:host-gateway"]
    return [*command, image]


OCR_TEXT = "EXTRACTED-TEXT-MUST-NOT-BE-LOGGED"

SLUG = """import re

def slugify(text):
    text = re.sub(r"[^a-z0-9\\s-]", "", text.lower())
    return "-".join(text.split())
"""


class Provider(BaseHTTPRequestHandler):
    # What the OCR route received: (path, body), newest last.
    ocr_requests = []
    # The model of every chat request received, newest last.
    chat_models = []

    def log_message(self, *args):
        pass

    def answer(self, status, payload):
        raw = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def ocr(self, request):
        """A Mistral OCR answer: one page of markdown per page asked for, two for a whole document."""
        Provider.ocr_requests.append((self.path, request))
        indexes = request.get("pages") or [0, 1]
        self.answer(200, {
            "pages": [{"index": index, "markdown": f"# Page {index}\n\n{OCR_TEXT}", "images": [],
                       "dimensions": {"dpi": 200, "height": 2200, "width": 1700}} for index in indexes],
            "model": "mistral-ocr-2505",
            "usage_info": {"pages_processed": len(indexes), "doc_size_bytes": 1024}})

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path.endswith(":rawPredict"):
            return self.ocr(request)
        messages = request["messages"]
        model = request["model"]
        Provider.chat_models.append(model)
        if model in PROVIDER_FAILURES:
            status, kind, text = PROVIDER_FAILURES[model]
            raw = json.dumps({"error": {"message": text, "type": kind, "code": kind}}).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
            return None
        message = {"role": "assistant", "content": "pong"}
        if request.get("tools") and any("slug.py" in str(item.get("content", "")) for item in messages):
            tools = [item.get("name") for item in messages if item["role"] == "tool"]
            # Track tool names through the preceding assistant calls.
            tools = [call["function"]["name"] for item in messages
                     for call in item.get("tool_calls", [])]
            if "run_tests" in tools:
                message["content"] = "Fixed slug.py."
            else:
                if "write_file" in tools:
                    name, arguments = "run_tests", {}
                elif "read_file" in tools:
                    name, arguments = "write_file", {"path": "slug.py", "content": SLUG}
                else:
                    name, arguments = "read_file", {"path": "slug.py"}
                message = {"role": "assistant", "content": None, "tool_calls": [{
                    "id": "call_" + uuid.uuid4().hex[:8], "type": "function",
                    "function": {"name": name, "arguments": json.dumps(arguments)}}]}
        payload = {"id": "chatcmpl-offline", "object": "chat.completion", "created": int(time.time()),
                   "model": model, "choices": [{"index": 0, "message": message,
                     "finish_reason": "tool_calls" if message.get("tool_calls") else "stop"}],
                   "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}}
        raw = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)
        return None


def chat(url, key="sk-offline-test-key", body=None):
    payload = body or {"model": "switchyard", "max_tokens": 64,
                      "messages": [{"role": "user", "content": "Reply pong."}]}
    headers = {"Content-Type": "application/json"}
    if key:
        headers["Authorization"] = "Bearer " + key
    request = urllib.request.Request(url + "/v1/chat/completions", json.dumps(payload).encode(), headers=headers)
    return demo.open_url(request, timeout=30)


class ProxyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        host = provider_bind_address()
        try:
            cls.provider = ThreadingHTTPServer((host, 0), Provider)
        except OSError as error:
            raise RuntimeError(f"Could not bind the mock provider to {host}: {error}. "
                               + HOST_HINT) from error
        cls.thread = threading.Thread(target=cls.provider.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.provider.shutdown()
        cls.provider.server_close()

    def start_proxy(self, algorithm, wildcards=False, ocr=True, **environment):
        TEMP_ROOT.mkdir(parents=True, exist_ok=True)
        temporary = tempfile.TemporaryDirectory(prefix="afxm-llm-gateway-proxy-test-", dir=TEMP_ROOT)
        self.addCleanup(temporary.cleanup)
        directory = Path(temporary.name)
        directory.chmod(0o755)
        endpoint = f"http://host.docker.internal:{self.provider.server_port}/v1"
        groups = ([("switchyard", model) for model in ROUTED] + list(TIERS.items()) + DEGRADED
                  + list(BASELINES.items()))
        yaml = "model_list:\n"
        for group, model in groups:
            yaml += f"""  - model_name: {group}
    litellm_params:
      model: {model}
      api_base: {endpoint}
      api_key: offline-provider-key
"""
        # The OCR entry as the container resolves it, with the mock in place of Vertex AI. An
        # api_key makes LiteLLM skip the Google token exchange. `ocr=False` leaves it out, as
        # the container does while no Google service-account key is stored.
        if ocr:
            yaml += f"""  - model_name: {OCR_GROUP}
    litellm_params:
      model: {OCR_MODEL}
      api_base: http://host.docker.internal:{self.provider.server_port}
      api_key: offline-provider-key
      vertex_project: offline-project
      vertex_location: {OCR_LOCATION}
      timeout: 120
      ocr_cost_per_page: {OCR_PRICE}
    model_info: {{catalog_id: {OCR_GROUP}, catalog_family: ocr, mode: ocr, ocr_cost_per_page: {OCR_PRICE}}}
"""
        if wildcards:
            # The bedrock/<ID> groups, the wildcard groups, and the two Gemini groups of
            # profiles/litellm.yaml, with the mock in place of Bedrock and Vertex AI.
            names = ([(f"bedrock/{model}", model) for model in LISTED_MODELS]
                     + [(f"bedrock/{family}*", family + "*") for family in WILDCARD_FAMILIES]
                     + [(group, "gemini-*") for group in GEMINI_GROUPS])
            for group, model in names:
                yaml += f"""  - model_name: {group}
    litellm_params:
      model: openai/{model}
      api_base: {endpoint}
      api_key: offline-provider-key
"""
        # The settings of profiles/litellm.yaml, with one quick retry so a failing group falls back fast.
        yaml += f"""router_settings:
  plugins:
    - {PLUGIN}
  fallbacks: {json.dumps([{group: targets} for group, targets in FALLBACKS.items()])}
  num_retries: 1
  retry_after: 0
  allowed_fails: 3
  cooldown_time: 30
litellm_settings:
  callbacks:
    - {PLUGIN}
    - {METRICS}
  drop_params: true
  request_timeout: 600
  json_logs: true
  turn_off_message_logging: true
general_settings:
  master_key: os.environ/LITELLM_MASTER_KEY
  store_model_in_db: false
  store_prompts_in_spend_logs: false
"""
        (directory / "litellm.yaml").write_text(yaml)
        (directory / "switchyard.toml").write_text((ROOT / "profiles" / algorithm / "switchyard.toml").read_text())
        name = "afxm-llm-gateway-offline-" + uuid.uuid4().hex[:8]
        command = proxy_run_command(name, directory, gateway_image(os.environ),
                                    self.provider.server_address[0], platform.system(), CLI,
                                    {"OCR_ENABLED": "true", **environment})
        self.container = name
        # Docker CLI argv lists with no shell: the image is validated and the name is generated above.
        subprocess.run(command, check=True, capture_output=True, text=True)  # nosec B603  # nosemgrep: python.lang.security.audit.dangerous-subprocess-use-audit, python.lang.security.audit.dangerous-subprocess-use-tainted-env-args
        self.addCleanup(lambda: subprocess.run([CLI, "rm", "-f", name], capture_output=True))  # nosec B603, B607
        inspected = json.loads(subprocess.check_output([CLI, "inspect", name]))[0]  # nosec B603, B607
        port = inspected["NetworkSettings"]["Ports"]["4000/tcp"][0]["HostPort"]
        url = "http://127.0.0.1:" + port
        timeout = ready_timeout(os.environ)
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                with demo.open_url(url + "/health/liveliness", timeout=1) as response:
                    if response.status == 200:
                        return url
            except (OSError, urllib.error.URLError):
                time.sleep(0.5)
        # Docker CLI argv list with no shell, for the container this test started.
        logs = subprocess.check_output([CLI, "logs", name], stderr=subprocess.STDOUT, text=True)  # nosec B603, B607
        self.fail(f"Proxy did not become healthy within {timeout:g} s "
                  "(set E2E_READY_TIMEOUT to wait longer):\n" + logs[-5000:])
        return None

    def test_stage_auth_selection_escalation_and_coding_artifacts(self):
        url = self.start_proxy("stage")
        with self.assertRaises(urllib.error.HTTPError) as rejected:
            chat(url, key=None)
        self.assertEqual(rejected.exception.code, 401)
        rejected.exception.close()
        # The Anthropic-format route is open on the load balancer too, and needs a key as well.
        anthropic = urllib.request.Request(url + "/v1/messages", json.dumps({
            "model": "switchyard", "max_tokens": 64, "messages": [{"role": "user", "content": "Reply pong."}]}).encode(),
            headers={"Content-Type": "application/json"})
        with self.assertRaises(urllib.error.HTTPError) as rejected:
            demo.open_url(anthropic, timeout=30)
        self.assertEqual(rejected.exception.code, 401)
        rejected.exception.close()
        # The gateway refuses a caller credential in the body; LiteLLM would keep a body api_key.
        with self.assertRaises(urllib.error.HTTPError) as rejected:
            chat(url, body={"model": "switchyard", "max_tokens": 64, "api_key": "caller-key-placeholder",
                            "messages": [{"role": "user", "content": "Reply pong."}]})
        self.assertEqual(rejected.exception.code, 400)
        self.assertIn("Rejected Request: api_key", rejected.exception.read().decode())
        rejected.exception.close()
        # A body `headers` entry would replace the task role's Authorization header on the call.
        with self.assertRaises(urllib.error.HTTPError) as rejected:
            chat(url, body={"model": "switchyard", "max_tokens": 64,
                            "headers": {"Authorization": "Bearer caller-key-placeholder"},
                            "messages": [{"role": "user", "content": "Reply pong."}]})
        self.assertEqual(rejected.exception.code, 400)
        self.assertIn("Rejected Request: headers.Authorization", rejected.exception.read().decode())
        rejected.exception.close()
        # The router would merge a per-request fallback dict target, api_key included, into the call.
        with self.assertRaises(urllib.error.HTTPError) as rejected:
            chat(url, body={"model": "switchyard", "max_tokens": 64,
                            "fallbacks": [{"switchyard": [{"model": "switchyard", "api_key": "caller-key-placeholder"}]}],
                            "messages": [{"role": "user", "content": "Reply pong."}]})
        self.assertEqual(rejected.exception.code, 400)
        self.assertIn("Rejected Request: fallbacks[0].switchyard[0].api_key", rejected.exception.read().decode())
        rejected.exception.close()
        with chat(url) as response:
            self.assertEqual(response.headers["x-litellm-model-name"], "openai/efficient")
            self.assertEqual(json.load(response)["model"], "switchyard")
        fixture = json.loads((ROOT / "scripts/fixtures/stage-escalation.json").read_text())
        with chat(url, body=fixture) as response:
            self.assertEqual(response.headers["x-litellm-model-name"], "openai/capable")
        with tempfile.TemporaryDirectory() as directory:
            result = demo.solve(demo.Gateway(url, "sk-offline-test-key"), "switchyard",
                                "slugify", Path(directory), max_turns=5)
            self.assertTrue(result["passed"], result)
            self.assertEqual(result["turns"], 3, "Stop model calls after the supplied tests pass")
            artifact = Path(result["artifacts"])
            self.assertIn("slug.py", (artifact / "changes.patch").read_text())
            self.assertTrue((artifact / "transcript.jsonl").is_file())
            self.assertTrue((artifact / "workspace/slug.py").is_file())
            self.assertIsNone(result["estimated_cost"])

    def assert_baselines_answer_with_their_model(self, url):
        for group, model in BASELINES.items():
            body = {"model": group, "max_tokens": 64,
                    "messages": [{"role": "user", "content": "Reply pong."}]}
            for _ in range(3):
                with chat(url, body=body) as response:
                    self.assertEqual(response.headers["x-litellm-model-name"], model, group)
                    self.assertEqual(json.load(response)["model"], group)
        # The fixture would escalate on the routed group; a baseline ignores it.
        fixture = json.loads((ROOT / "scripts/fixtures/stage-escalation.json").read_text())
        with chat(url, body={**fixture, "model": "efficient"}) as response:
            self.assertEqual(response.headers["x-litellm-model-name"], "openai/efficient")

    def test_stage_baseline_groups_pass_through(self):
        self.assert_baselines_answer_with_their_model(self.start_proxy("stage"))

    def test_random_stays_inside_candidate_pool(self):
        url = self.start_proxy("random")
        for _ in range(6):
            with chat(url) as response:
                self.assertIn(response.headers["x-litellm-model-name"], ROUTED)
        self.assert_baselines_answer_with_their_model(url)

    def metric_lines(self, wanted, timeout=20.0):
        """EMF lines from the container log once `wanted(lines)` holds; LiteLLM logs after it answers."""
        deadline = time.monotonic() + timeout
        while True:
            # Container CLI argv list with no shell, for the container this test started.
            logs = subprocess.check_output([CLI, "logs", self.container], stderr=subprocess.STDOUT, text=True)  # nosec B603, B607
            lines = []
            for line in logs.splitlines():
                if line.startswith('{"_aws"'):
                    lines.append(json.loads(line))
            if wanted(lines) or time.monotonic() > deadline:
                return lines, logs
            time.sleep(0.5)

    def test_failing_groups_fall_back_and_metrics_are_logged_without_content(self):
        url = self.start_proxy("stage")
        marker = "PROMPT-MARKER-" + uuid.uuid4().hex
        for group, answered in (("simple", "openai/efficient"), ("unavailable", "openai/capable"),
                                ("degraded", "openai/capable")):
            body = {"model": group, "max_tokens": 64, "messages": [{"role": "user", "content": marker}]}
            with chat(url, body=body) as response:
                self.assertEqual(response.headers["x-litellm-model-name"], answered, group)
                self.assertEqual(json.load(response)["choices"][0]["message"]["content"], "pong")
        with chat(url, body={"model": "efficient", "max_tokens": 64,
                             "messages": [{"role": "user", "content": marker}]}) as response:
            call_id = response.headers["x-litellm-call-id"]

        def complete(lines):
            fallbacks = {line["ModelGroup"] for line in lines if line["event"] == "llm_fallback"}
            answered = [line for line in lines if line["event"] == "llm_request" and line["status"] == "success"]
            return fallbacks >= {"simple", "unavailable", "degraded"} and len(answered) >= 4

        lines, logs = self.metric_lines(complete)
        self.assertTrue(complete(lines), logs[-5000:])
        for line in lines:
            directive = line["_aws"]["CloudWatchMetrics"][0]
            self.assertEqual(directive["Namespace"], "AfxmLlmGateway")
            for metric in directive["Metrics"]:
                self.assertIn(metric["Name"], line)
            self.assertTrue(line["request_id"] and line["request_id"] != "unknown", line)
        fallbacks = [line for line in lines if line["event"] == "llm_fallback"]
        self.assertEqual({(line["ModelGroup"], line["FallbackFailures"]) for line in fallbacks},
                         {("simple", 0), ("unavailable", 0), ("degraded", 0)})
        requests = [line for line in lines if line["event"] == "llm_request"]
        throttled = [line for line in requests if line["Model"] == "throttled"]
        self.assertTrue(throttled and all(line["Throttles"] == 1 and line["Errors"] == 1 for line in throttled), throttled)
        broken = [line for line in requests if line["Model"] == "broken"]
        self.assertTrue(broken and all(line["Throttles"] == 0 and line["Errors"] == 1 for line in broken), broken)
        pinned = [line for line in requests if line["request_id"] == call_id]
        self.assertEqual([(line["ModelGroup"], line["Model"], line["status"], line["InputTokens"], line["OutputTokens"])
                          for line in pinned], [("efficient", "efficient", "success", 10, 5)])
        # Neither the metrics lines nor any other log line holds the prompt.
        self.assertNotIn(marker, logs)

    def test_a_request_without_a_key_is_measured_without_the_caller_text(self):
        url = self.start_proxy("stage")
        marker = "caller-model-" + uuid.uuid4().hex
        with self.assertRaises(urllib.error.HTTPError) as rejected:
            chat(url, key=None, body={"model": marker, "max_tokens": 64,
                                      "messages": [{"role": "user", "content": "Reply pong."}]})
        self.assertEqual(rejected.exception.code, 401)
        rejected.exception.close()
        lines, logs = self.metric_lines(lambda lines: len(lines) >= 1)
        self.assertEqual([(line["status"], line["ModelGroup"], line["Model"], line["Family"]) for line in lines],
                         [("failure", "unknown", "unknown", "other")], logs[-3000:])
        # The caller's text never becomes a CloudWatch dimension value.
        self.assertNotIn(marker, json.dumps(lines))

    def test_models_lists_routed_and_baseline_groups(self):
        url = self.start_proxy("stage")
        request = urllib.request.Request(
            url + "/v1/models", headers={"Authorization": "Bearer sk-offline-test-key"})
        with demo.open_url(request, timeout=30) as response:
            ids = sorted(entry["id"] for entry in json.load(response)["data"])
        self.assertEqual(ids, sorted(["switchyard", "degraded", *TIERS, *BASELINES, OCR_GROUP]))

    def test_listed_models_wildcards_and_both_gemini_names_serve_the_requested_model(self):
        url = self.start_proxy("stage", wildcards=True)
        Provider.chat_models.clear()

        def ask(model):
            return chat(url, body={"model": model, "max_tokens": 64,
                                   "messages": [{"role": "user", "content": "Reply pong."}]})

        # The list names each bedrock/<ID> group once and no wildcard group: every name in it answers.
        request = urllib.request.Request(
            url + "/v1/models", headers={"Authorization": "Bearer sk-offline-test-key"})
        with demo.open_url(request, timeout=30) as response:
            ids = [entry["id"] for entry in json.load(response)["data"]]
        self.assertEqual(len(ids), len(set(ids)), ids)
        self.assertEqual(sorted(name for name in ids if name.startswith("bedrock/")),
                         sorted("bedrock/" + model for model in LISTED_MODELS))
        self.assertFalse([name for name in ids if "*" in name], ids)
        for requested in ("bedrock/" + model for model in LISTED_MODELS):
            with ask(requested) as response:
                self.assertEqual(response.headers["x-litellm-model-name"], requested.replace("bedrock/", "openai/", 1))
        self.assertEqual(Provider.chat_models, list(LISTED_MODELS))
        Provider.chat_models.clear()
        # A model with no group of its own: the wildcard of its prefix calls the model after the provider prefix.
        unlisted = ("eu.anthropic.claude-opus-6", "eu.amazon.nova-3-lite-v1:0", "global.openai.gpt-7", "qwen.qwen3-next")
        for requested in ("bedrock/" + model for model in unlisted):
            with ask(requested) as response:
                self.assertEqual(response.headers["x-litellm-model-name"], requested.replace("bedrock/", "openai/", 1))
                self.assertEqual(json.load(response)["choices"][0]["message"]["content"], "pong")
        self.assertEqual(Provider.chat_models, list(unlisted))
        Provider.chat_models.clear()
        # Gemini: the bare name the list shows and the prefixed name reach the same model.
        for requested in ("gemini-2.5-flash", "gemini/gemini-2.5-flash", "gemini-3.8-flash", "gemini/gemini-3.8-flash"):
            with ask(requested) as response:
                self.assertEqual(response.headers["x-litellm-model-name"], "openai/" + requested.removeprefix("gemini/"))
        self.assertEqual(Provider.chat_models, ["gemini-2.5-flash"] * 2 + ["gemini-3.8-flash"] * 2)
        # A pinned group and a tier group are answered by their own deployments, as without the wildcards.
        with ask("efficient") as response:
            self.assertEqual(response.headers["x-litellm-model-name"], "openai/efficient")
        with ask("complex") as response:
            self.assertEqual(response.headers["x-litellm-model-name"], TIERS["complex"])
        # A name outside the served prefixes matches nothing and reaches no provider.
        received = len(Provider.chat_models)
        marker = "caller-model-" + uuid.uuid4().hex
        for model in (marker, "bedrock/global.anthropic.claude-opus-5-5", "bedrock/us.anthropic.claude-opus-5-5",
                      "bedrock/eu.meta.llama-x", "bedrock/anthropic.claude-opus-5-5"):
            with self.assertRaises(urllib.error.HTTPError) as rejected:
                ask(model)
            answer = rejected.exception.read().decode()
            rejected.exception.close()
            self.assertEqual(rejected.exception.code, 400, answer)
            self.assertIn("no healthy deployments", answer)
        self.assertEqual(len(Provider.chat_models), received)

        def complete(lines):
            return len([line for line in lines if line["event"] == "llm_request"]) >= 19

        lines, logs = self.metric_lines(complete)
        self.assertTrue(complete(lines), logs[-5000:])
        served = {(line["ModelGroup"], line["Model"], line["Family"], line["Region"])
                  for line in lines if line["status"] == "success"}
        self.assertEqual(served, {
            ("bedrock/eu.anthropic.claude-opus-5-5", "eu.anthropic.claude-opus-5-5", "claude", "eu"),
            ("bedrock/eu.amazon.nova-2-lite-v1:0", "eu.amazon.nova-2-lite-v1:0", "nova", "eu"),
            ("bedrock/global.openai.gpt-5.4", "global.openai.gpt-5.4", "openai", "global"),
            ("bedrock/qwen.qwen3-32b-v1:0", "qwen.qwen3-32b-v1:0", "qwen", "eu"),
            ("bedrock/eu.anthropic.claude-opus-6", "eu.anthropic.claude-opus-6", "claude", "eu"),
            ("bedrock/eu.amazon.nova-3-lite-v1:0", "eu.amazon.nova-3-lite-v1:0", "nova", "eu"),
            ("bedrock/global.openai.gpt-7", "global.openai.gpt-7", "openai", "global"),
            ("bedrock/qwen.qwen3-next", "qwen.qwen3-next", "qwen", "eu"),
            ("gemini-2.5-flash", "gemini-2.5-flash", "gemini", "eu"),
            ("gemini/gemini-2.5-flash", "gemini-2.5-flash", "gemini", "eu"),
            ("gemini-3.8-flash", "gemini-3.8-flash", "gemini", "eu"),
            ("gemini/gemini-3.8-flash", "gemini-3.8-flash", "gemini", "eu"),
            ("efficient", "efficient", "other", "eu"),
            ("complex", TIERS["complex"].removeprefix("openai/"), "other", "eu")})
        # A name that matched no deployment is the caller's text: it never becomes a dimension value.
        refused = [(line["ModelGroup"], line["Model"]) for line in lines if line["status"] == "failure"]
        self.assertEqual(refused, [("unknown", "unknown")] * 5, logs[-3000:])
        self.assertNotIn(marker, json.dumps(lines))

    def ocr(self, url, body=None, key="sk-offline-test-key", multipart=None):
        """POST /v1/ocr as JSON, or as multipart/form-data when `multipart` is (fields, name, bytes, type)."""
        headers = {"Authorization": "Bearer " + key} if key else {}
        if multipart is None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        else:
            fields, filename, content, content_type = multipart
            boundary = "----gateway-e2e-" + uuid.uuid4().hex
            parts = [f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode()
                     for name, value in fields.items()]
            parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{filename}"\r\n'
                         f"Content-Type: {content_type}\r\n\r\n".encode() + content + b"\r\n")
            data = b"".join(parts) + f"--{boundary}--\r\n".encode()
            headers["Content-Type"] = "multipart/form-data; boundary=" + boundary
        return demo.open_url(urllib.request.Request(url + "/v1/ocr", data, headers=headers), timeout=60)

    def ocr_refused(self, url, status, text, **arguments):
        with self.assertRaises(urllib.error.HTTPError) as rejected:
            self.ocr(url, **arguments)
        answer = rejected.exception.read().decode()
        rejected.exception.close()
        self.assertEqual(rejected.exception.code, status, answer)
        self.assertIn(text, answer)

    def test_ocr_json_and_multipart_through_gateway_auth_with_cost_limits_and_metrics(self):
        url = self.start_proxy("stage", OCR_MAX_PAGES="5")
        pdf, png = (OCR_FIXTURES / "sample.pdf").read_bytes(), (OCR_FIXTURES / "sample.png").read_bytes()
        encoded = base64.b64encode(pdf).decode()
        document = {"type": "document_url", "document_url": "data:application/pdf;base64," + encoded}
        Provider.ocr_requests.clear()

        # Gateway authentication comes first, for JSON and for an upload.
        self.ocr_refused(url, 401, "No api key passed in", body={"model": OCR_GROUP, "document": document}, key=None)
        self.ocr_refused(url, 401, "No api key passed in", key=None,
                         multipart=({"model": OCR_GROUP}, "sample.pdf", pdf, "application/pdf"))
        self.assertEqual(Provider.ocr_requests, [])

        # 1. JSON with a base64 document and every documented parameter.
        body = {"model": OCR_GROUP, "document": document, "pages": [0, 1, 2], "include_image_base64": False,
                "image_limit": 4, "image_min_size": 32}
        with self.ocr(url, body) as response:
            headers, answer = response.headers, json.load(response)
        self.assertEqual([page["index"] for page in answer["pages"]], [0, 1, 2])
        for page in answer["pages"]:
            self.assertIsInstance(page["markdown"], str)
            self.assertIn("# Page", page["markdown"])
        self.assertEqual(answer["usage_info"]["pages_processed"], 3)
        self.assertEqual(answer["model"], OCR_GROUP)
        self.assertEqual(headers["x-litellm-model-name"], OCR_MODEL)
        self.assertEqual(headers["x-litellm-model-group"], OCR_GROUP)
        # Cost is pages times the per-page price, and no fallback took part.
        self.assertAlmostEqual(float(headers["x-litellm-response-cost"]), 3 * OCR_PRICE, places=9)
        self.assertEqual(headers["x-litellm-attempted-fallbacks"], "0")
        json_call = headers["x-litellm-call-id"]
        path, sent = Provider.ocr_requests[-1]
        # The Vertex AI route of the entry's own location, and the documented parameters only.
        self.assertEqual(path, f"/v1/projects/offline-project/locations/{OCR_LOCATION}/publishers/mistralai/models/"
                               "mistral-ocr-2505:rawPredict")
        self.assertEqual(sent, {"model": "mistral-ocr-2505", "document": document, "pages": [0, 1, 2],
                                "include_image_base64": False, "image_limit": 4, "image_min_size": 32})

        # 2. Multipart upload of the same file, with a form field for pages.
        with self.ocr(url, multipart=({"model": OCR_GROUP, "pages": "[0]"}, "sample.pdf", pdf, "application/pdf")) as response:
            headers, answer = response.headers, json.load(response)
        self.assertEqual([page["index"] for page in answer["pages"]], [0])
        self.assertIsInstance(answer["pages"][0]["markdown"], str)
        self.assertAlmostEqual(float(headers["x-litellm-response-cost"]), OCR_PRICE, places=9)
        upload_call = headers["x-litellm-call-id"]
        self.assertEqual(Provider.ocr_requests[-1][1]["document"], document)

        # 3. An image, with no pages list: the mock bills two pages.
        image = {"type": "image_url", "image_url": "data:image/png;base64," + base64.b64encode(png).decode()}
        with self.ocr(url, {"model": OCR_GROUP, "document": image}) as response:
            self.assertAlmostEqual(float(response.headers["x-litellm-response-cost"]), 2 * OCR_PRICE, places=9)
            self.assertEqual(len(json.load(response)["pages"]), 2)
        self.assertEqual(Provider.ocr_requests[-1][1]["document"], image)
        with self.ocr(url, multipart=({"model": OCR_GROUP}, "sample.png", png, "image/png")) as response:
            self.assertEqual(response.status, 200)
        answered = len(Provider.ocr_requests)
        self.assertEqual(answered, 4)

        # Refusals never reach the provider.
        self.ocr_refused(url, 400, "Unknown OCR parameter: req_format.",
                         body={"model": OCR_GROUP, "document": document, "req_format": "native"})
        self.ocr_refused(url, 400, "Unknown OCR parameter: bbox_annotation_format.",
                         body={"model": OCR_GROUP, "document": document, "bbox_annotation_format": {"type": "text"}})
        self.ocr_refused(url, 400, "Unknown OCR parameter: table_format.",
                         multipart=({"model": OCR_GROUP, "table_format": "html"}, "sample.pdf", pdf, "application/pdf"))
        self.ocr_refused(url, 400, "Rejected Request: api_key",
                         body={"model": OCR_GROUP, "document": document, "api_key": "caller-key-placeholder"})
        self.ocr_refused(url, 400, "The OCR endpoint serves the model afxm-ocr only.",
                         body={"model": "complex", "document": document})
        self.ocr_refused(url, 400, "The document URL must use https",
                         body={"model": OCR_GROUP, "document": {"type": "document_url",
                                                                "document_url": "http://169.254.169.254/latest/meta-data/"}})
        self.ocr_refused(url, 400, "The document URL host is not allowed.",
                         body={"model": OCR_GROUP, "document": {"type": "document_url",
                                                                "document_url": "https://169.254.169.254/latest/meta-data/"}})
        self.ocr_refused(url, 400, "The document URL host is not allowed.",
                         body={"model": OCR_GROUP, "document": {"type": "document_url",
                                                                "document_url": "https://host.docker.internal/a.pdf"}})
        self.ocr_refused(url, 415, "must be a PDF, PNG, JPEG, TIFF or WebP file",
                         multipart=({"model": OCR_GROUP}, "notes.pdf", b"plain text, not a pdf", "application/pdf"))
        self.ocr_refused(url, 415, "The document is image/png, not the application/pdf the request states.",
                         multipart=({"model": OCR_GROUP}, "sample.pdf", png, "application/pdf"))
        self.ocr_refused(url, 413, "pages lists more than 5 pages.",
                         body={"model": OCR_GROUP, "document": document, "pages": [0, 1, 2, 3, 4, 5]})
        # The OCR group is not a chat model, and a chat group is not an OCR model.
        with self.assertRaises(urllib.error.HTTPError) as rejected:
            chat(url, body={"model": OCR_GROUP, "max_tokens": 8, "messages": [{"role": "user", "content": "hi"}]})
        self.assertEqual(rejected.exception.code, 400)
        self.assertIn("The model afxm-ocr answers on /v1/ocr only.", rejected.exception.read().decode())
        rejected.exception.close()
        self.assertEqual(len(Provider.ocr_requests), answered)

        def complete(lines):
            return len([line for line in lines if line["event"] == "ocr_request" and line["status"] == "success"]) >= 4

        lines, logs = self.metric_lines(complete)
        self.assertTrue(complete(lines), logs[-5000:])
        records = {line["request_id"]: line for line in lines if line["event"] == "ocr_request"}
        first = records[json_call]
        self.assertEqual((first["ModelGroup"], first["Model"], first["Region"], first["status"]),
                         (OCR_GROUP, "mistral-ocr-2505", "eu", "success"))
        self.assertEqual((first["OcrRequests"], first["OcrErrors"], first["OcrPages"], first["pages_requested"]),
                         (1, 0, 3, 3))
        self.assertEqual((first["OcrBytes"], first["mime_type"]), (len(pdf), "application/pdf"))
        self.assertAlmostEqual(first["OcrCostUSD"], 3 * OCR_PRICE, places=9)
        self.assertGreater(first["OcrLatencyMs"], 0)
        self.assertEqual((records[upload_call]["OcrPages"], records[upload_call]["OcrBytes"]), (1, len(pdf)))
        directive = first["_aws"]["CloudWatchMetrics"][0]
        self.assertEqual(directive["Namespace"], "AfxmLlmGateway")
        self.assertEqual(directive["Dimensions"], [["Region"], ["Team"], ["KeyAlias"], []])
        # Every OCR call also has the ordinary request line, with the same ID.
        self.assertIn(json_call, {line["request_id"] for line in lines if line["event"] == "llm_request"})
        # Refused OCR requests are counted as errors, with no pages.
        refused = [line for line in records.values() if line["status"] == "failure"]
        self.assertTrue(refused and all(line["OcrErrors"] == 1 and line["OcrPages"] == 0 for line in refused), refused)
        # No log line holds the document, in base64 or as text, or the extracted text.
        self.assertNotIn(encoded[:60], logs)
        self.assertNotIn(encoded[-60:], logs)
        self.assertNotIn(base64.b64encode(png).decode()[:60], logs)
        self.assertNotIn("Afreximbank LLM gateway OCR sample", logs)
        self.assertNotIn(OCR_TEXT, logs)
        self.assertNotIn("data:application/pdf;base64", logs)

    def test_ocr_disabled_answers_404_for_json_and_multipart(self):
        url = self.start_proxy("stage", OCR_ENABLED="false")
        pdf = (OCR_FIXTURES / "sample.pdf").read_bytes()
        document = {"type": "document_url", "document_url": "data:application/pdf;base64," + base64.b64encode(pdf).decode()}
        Provider.ocr_requests.clear()
        disabled = "OCR is disabled on this gateway (OCR_ENABLED=false)."
        self.ocr_refused(url, 404, disabled, body={"model": OCR_GROUP, "document": document})
        self.ocr_refused(url, 404, disabled, multipart=({"model": OCR_GROUP}, "sample.pdf", pdf, "application/pdf"))
        # Still behind gateway authentication.
        self.ocr_refused(url, 401, "No api key passed in", body={"model": OCR_GROUP, "document": document}, key=None)
        self.assertEqual(Provider.ocr_requests, [])
        # Chat is unaffected by the flag.
        with chat(url) as response:
            self.assertEqual(response.headers["x-litellm-model-name"], "openai/efficient")

    def test_ocr_without_a_deployment_answers_503_not_configured(self):
        # OCR_ENABLED is true, but the router has no afxm-ocr deployment: what the container
        # serves while GOOGLE_CREDENTIALS_JSON holds no service-account key.
        url = self.start_proxy("stage", ocr=False)
        pdf = (OCR_FIXTURES / "sample.pdf").read_bytes()
        document = {"type": "document_url", "document_url": "data:application/pdf;base64," + base64.b64encode(pdf).decode()}
        Provider.ocr_requests.clear()
        missing = "OCR is not configured on this gateway: no Google service-account key is stored."
        self.ocr_refused(url, 503, missing, body={"model": OCR_GROUP, "document": document})
        self.ocr_refused(url, 503, missing, multipart=({"model": OCR_GROUP}, "sample.pdf", pdf, "application/pdf"))
        # Still behind gateway authentication.
        self.ocr_refused(url, 401, "No api key passed in", body={"model": OCR_GROUP, "document": document}, key=None)
        self.assertEqual(Provider.ocr_requests, [])
        with chat(url) as response:
            self.assertEqual(response.headers["x-litellm-model-name"], "openai/efficient")

    def test_missing_usage_is_unpriced(self):
        self.assertIsNone(demo.usage_cost("eu.anthropic.claude-haiku-5-5", {}))
        self.assertIsNone(demo.usage_cost("unknown/model", {"prompt_tokens": 10, "completion_tokens": 5}))
        self.assertIsNone(demo.usage_cost("eu.anthropic.claude-sonnet-5-5", {
            "prompt_tokens": 10, "completion_tokens": 5, "prompt_tokens_details": {"cached_tokens": 5}}))


if __name__ == "__main__":
    unittest.main()

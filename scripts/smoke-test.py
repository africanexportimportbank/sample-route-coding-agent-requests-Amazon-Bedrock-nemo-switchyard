#!/usr/bin/env python3
"""Check authentication, the model groups of the catalog, and plugin selection.

Makes provider calls: one small request per model group, and for Stage one more
with the escalation fixture. Reads the URL and key from the stack outputs
(STACK_NAME, default AfxmLlmGateway-<ENV_NAME>, ENV_NAME default poc) unless
GATEWAY_URL is set. SMOKE_ADMIN_PATHS=closed|open states whether this machine
is expected to be outside or inside the stack's adminCidr; unset accepts either.
"""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "bench"))
from run import canonical_model, open_url  # noqa: E402

# Values from the environment and the stack outputs become single arguments to
# the AWS CLI and node (never a shell), and must also match their own format.
FORMATS = {
    "AWS Region": (re.compile(r"[a-z]{2}(-[a-z]+)+-\d+", re.ASCII), "eu-west-1"),
    "STACK_NAME": (re.compile(r"[A-Za-z][A-Za-z0-9-]{0,127}", re.ASCII), "AfxmLlmGateway-poc"),
    "ENV_NAME": (re.compile(r"[a-z0-9][a-z0-9-]{1,19}", re.ASCII), "poc"),
    "SMOKE_ADMIN_PATHS": (re.compile(r"closed|open", re.ASCII), "closed"),
    "ROUTING_PROFILE": (re.compile(r"[a-z][a-z0-9-]*", re.ASCII), "stage"),
    "MasterKeySecretArn": (
        re.compile(r"arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:\d{12}:secret:[A-Za-z0-9/_+=.@-]+", re.ASCII),
        "arn:aws:secretsmanager:eu-west-1:123456789012:secret:name"),
}


def validated(setting, value):
    """value, when all of it matches the format FORMATS gives for setting; ValueError otherwise."""
    pattern, example = FORMATS[setting]
    if not pattern.fullmatch(value):
        raise ValueError(f"{setting} {value!r} is not valid; expected a value like {example}")
    return value


def executable(name):
    """Absolute path of a command on PATH, so no subprocess starts from a partial path."""
    path = shutil.which(name)
    if not path:
        raise RuntimeError(f"{name} is not on PATH")
    return path


def aws(*arguments):
    region = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION")
    command = [executable("aws"), *arguments, "--output", "json"]
    if region:
        command += ["--region", validated("AWS Region", region)]
    # argv list with no shell; the callers validate the stack name and secret ARN.
    return json.loads(subprocess.check_output(command, text=True))  # nosec B603  # nosemgrep: python.lang.security.audit.dangerous-subprocess-use-audit, python.lang.security.audit.dangerous-subprocess-use-tainted-env-args


# Paths the load balancer forwards for every allowed client (API_PATHS in
# lib/gateway-service.ts). Every other path is forwarded only for adminCidr and
# answered by the load balancer with a fixed 404 for everyone else.
API_PATHS = ["/v1/chat/completions", "/v1/messages", "/v1/messages/count_tokens", "/v1/models",
             "/health/liveliness"]
# LiteLLM routes outside API_PATHS: admin UI, API docs, key management, and the
# health routes (/health calls every model when given a key, so none is sent).
ADMIN_PATHS = ["/ui", "/redoc", "/openapi.json", "/key/list", "/sso/key/generate",
               "/health", "/health/readiness"]
# Of those, the ones LiteLLM itself must refuse without a key when they are reachable.
KEY_PROTECTED_ADMIN_PATHS = ["/key/list", "/health"]
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1", "host.docker.internal"}
LOAD_BALANCER_NOT_FOUND = "Not found"


def is_local_gateway(url):
    return (urllib.parse.urlsplit(url).hostname or "").lower() in LOCAL_HOSTS


def fetch_status(url, path):
    """Status and body text without a key, so a misrouted /health never calls models."""
    try:
        with open_url(url.rstrip("/") + path, timeout=30) as response:
            return response.status, response.read(4096).decode(errors="replace")
    except urllib.error.HTTPError as error:
        return error.code, error.read(4096).decode(errors="replace")
    except OSError as error:  # URLError, timeouts, and connection resets
        reason = getattr(error, "reason", error)
        raise AssertionError(f"{path}: gateway unreachable ({reason})") from error


def check_admin_paths(url, fetch=fetch_status, expect=None):
    """Check the paths outside API_PATHS; return "closed", "open", or None for a local gateway.

    "closed": the load balancer answers every one with its fixed 404, which is
    what a client outside adminCidr must see. "open": it forwards every one, so
    this machine is inside adminCidr; then LiteLLM must still refuse the
    key-protected ones without a key. A mix of the two is a failure, and so is a
    result that differs from `expect` ("closed" or "open") when it is given.
    """
    if is_local_gateway(url):
        print("Admin paths: skipped for a local gateway (no load balancer)")
        return None
    answers = {path: fetch(url, path) for path in ADMIN_PATHS}
    closed = [path for path, (status, text) in answers.items()
              if status == 404 and text.strip() == LOAD_BALANCER_NOT_FOUND]
    forwarded = [path for path in ADMIN_PATHS if path not in closed]
    assert not (closed and forwarded), (
        f"The load balancer answers {', '.join(closed)} itself but forwards {', '.join(forwarded)}; "
        "every path outside the API paths must be treated the same way")
    state = "open" if forwarded else "closed"
    if expect:
        hint = ("this machine is inside adminCidr" if state == "open"
                else "the load balancer answered them with its fixed 404")
        assert state == expect, f"Admin paths are {state} ({hint}), expected {expect}"
    if state == "open":
        for path in KEY_PROTECTED_ADMIN_PATHS:
            status = answers[path][0]
            assert status in (401, 403), f"{path}: expected LiteLLM to refuse a request without a key, got HTTP {status}"
        print("Admin paths: forwarded to LiteLLM (this machine is inside adminCidr);",
              ", ".join(KEY_PROTECTED_ADMIN_PATHS), "refuse a request without a key")
    else:
        print("Admin paths: closed by the load balancer:", ", ".join(ADMIN_PATHS))
    return state


def other_groups(manifest):
    """Every model group but the routed one, with its models: tier groups, then pinned groups."""
    return {group: models for group, models in manifest["groups"].items()
            if group != manifest["modelGroup"]}


def check_groups(manifest, select):
    """Send one request to each tier and pinned group; a model of that group must answer."""
    for group, models in other_groups(manifest).items():
        allowed = [canonical_model(model) for model in models]
        answered = canonical_model(select(group))
        assert answered in allowed, f"Group {group}: expected {' or '.join(allowed)}, got {answered}"


def default_stack_name(environ):
    """STACK_NAME, or the name bin/app.ts gives the stack of ENV_NAME (default poc)."""
    return environ.get("STACK_NAME") or "AfxmLlmGateway-" + validated("ENV_NAME", environ.get("ENV_NAME") or "poc")


def resolve_gateway(environ, from_stack):
    """URL, key, and a description of where they came from.

    An exported key is trusted only together with GATEWAY_URL, so a key left in
    the shell from a local run is never sent to the stack's gateway.
    """
    url, key = environ.get("GATEWAY_URL"), environ.get("LITELLM_MASTER_KEY")
    if url and key:
        return url, key, "GATEWAY_URL and LITELLM_MASTER_KEY from the environment"
    stack_name = default_stack_name(environ)
    stack_url, stack_key = from_stack(stack_name)
    if url:
        return url, stack_key, f"GATEWAY_URL from the environment, key from stack {stack_name}"
    source = f"URL and key from stack {stack_name}"
    if key:
        source += " (exported LITELLM_MASTER_KEY ignored because GATEWAY_URL is unset)"
    return stack_url, stack_key, source


def request(url, path, key=None, body=None):
    headers = {"Content-Type": "application/json"}
    if key:
        headers["Authorization"] = "Bearer " + key
    req = urllib.request.Request(url.rstrip("/") + path,
        data=json.dumps(body).encode() if body is not None else None, headers=headers)
    try:
        with open_url(req, timeout=180) as response:
            return response.status, response.headers, json.load(response)
    except urllib.error.HTTPError as error:
        return error.code, error.headers, {}


def main():
    profile = validated("ROUTING_PROFILE", os.environ.get("ROUTING_PROFILE", "stage"))
    # argv list with no shell; the profile name is validated above.
    manifest = json.loads(subprocess.check_output([  # nosec B603  # nosemgrep: python.lang.security.audit.dangerous-subprocess-use-audit, python.lang.security.audit.dangerous-subprocess-use-tainted-env-args
        executable("node"), "--import", "tsx",
        str(ROOT / "scripts" / "validate-profile.ts"), profile], text=True, cwd=ROOT))

    def from_stack(stack_name):
        stack = aws("cloudformation", "describe-stacks",
                    "--stack-name", validated("STACK_NAME", stack_name))["Stacks"][0]
        outputs = {entry["OutputKey"]: entry["OutputValue"] for entry in stack["Outputs"]}
        deployed = outputs.get("RoutingProfile")
        if deployed and deployed != profile:
            raise RuntimeError(f"Stack uses {deployed}; set ROUTING_PROFILE={deployed}")
        return outputs["GatewayUrl"], "sk-" + aws(
            "secretsmanager", "get-secret-value",
            "--secret-id", validated("MasterKeySecretArn", outputs["MasterKeySecretArn"]))["SecretString"]

    url, key, source = resolve_gateway(os.environ, from_stack)
    print(f"Gateway: {url}\nSource: {source}\nProfile: {profile}\n"
          f"Model group: {manifest['modelGroup']}\n"
          f"Other groups: {', '.join(other_groups(manifest))}")
    status, _, _ = request(url, "/health/liveliness")
    assert status == 200, f"Health: HTTP {status}"
    expect = os.environ.get("SMOKE_ADMIN_PATHS")
    check_admin_paths(url, expect=validated("SMOKE_ADMIN_PATHS", expect) if expect else None)
    body = {"model": manifest["modelGroup"], "max_tokens": 64,
            "messages": [{"role": "user", "content": "Reply with the single word pong."}]}
    # Both inference routes must reach LiteLLM and be refused there without a key.
    for path in ("/v1/chat/completions", "/v1/messages"):
        status, _, _ = request(url, path, body=body)
        assert status == 401, f"{path}: expected missing-key rejection, got HTTP {status}"
    status, _, listing = request(url, "/v1/models", key)
    listed = {entry["id"] for entry in listing.get("data", [])}
    assert status == 200, f"Model list: HTTP {status}"
    for group in manifest["groups"]:
        assert group in listed, f"Model group {group} missing from /v1/models"

    def selected(payload):
        status, headers, _ = request(url, "/v1/chat/completions", key, payload)
        assert status == 200, f"Inference: HTTP {status}"
        model = headers.get("x-litellm-model-name")
        assert model, "Missing x-litellm-model-name"
        print(f"{payload['model']}: {model}")
        return canonical_model(model)

    candidates = [canonical_model(model) for model in manifest["models"]]
    if manifest["algorithm"] == "stage":
        assert selected(body) == candidates[1], "Expected the efficient candidate"
        fixture = json.loads((ROOT / "scripts" / "fixtures" / "stage-escalation.json").read_text())
        fixture["model"] = manifest["modelGroup"]
        assert selected(fixture) == candidates[0], "Expected escalation to the capable candidate"
    else:
        for _ in range(4):
            assert selected(body) in candidates, "Random selected outside the configured pool"
    check_groups(manifest, lambda group: selected({**body, "model": group, "max_tokens": 16}))
    print("All checks passed.")


def arguments(argv):
    """The script takes its settings from the environment: --help prints them, anything else is refused."""
    if argv in (["-h"], ["--help"]):
        print((__doc__ or "").strip())
        print("\nOther settings: ENV_NAME, ROUTING_PROFILE, AWS_REGION and AWS_PROFILE (stack outputs),\n"
              "LITELLM_MASTER_KEY (only together with GATEWAY_URL).")
        return 0
    if argv:
        print(f"Unknown argument: {argv[0]} (the settings come from the environment; try --help)", file=sys.stderr)
        return 2
    return None


if __name__ == "__main__":
    status = arguments(sys.argv[1:])
    if status is not None:
        sys.exit(status)
    try:
        main()
    except (AssertionError, RuntimeError, ValueError, OSError, subprocess.CalledProcessError) as error:
        print("FAIL:", error, file=sys.stderr)
        sys.exit(1)

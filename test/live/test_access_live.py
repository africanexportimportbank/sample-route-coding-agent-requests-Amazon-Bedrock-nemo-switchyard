"""Live access-control checks against a running gateway. Opt-in: four real Nova Micro requests.

Skipped unless RUN_LIVE_TESTS=1. LiteLLM enforces keys, teams, limits, and
budgets; this repository only configures them, so nothing offline can prove
they hold. The tests create two virtual keys, one team with a key, and one
viewer user with a key, check what each may and may not do, and delete them.

  RUN_LIVE_TESTS=1 GATEWAY_URL=http://localhost:4000 LITELLM_MASTER_KEY=sk-... \
    python3 -m unittest discover -s test/live -p test_access_live.py -v

LITELLM_MASTER_KEY must be the master key (or a proxy_admin key): the tests
call the management API. GATEWAY_URL defaults to http://localhost:4000 (the
Compose gateway); against a deployment it must be the name the admin network
may reach. The gateway needs its database. Uses the Python standard library.
"""
import json
import os
import time
import unittest
import urllib.error
import urllib.request
import uuid

ENABLED = os.environ.get("RUN_LIVE_TESTS") == "1"
GATEWAY_URL = (os.environ.get("GATEWAY_URL") or "http://localhost:4000").rstrip("/")
TIMEOUT = 120
CHAT = "/v1/chat/completions"
# The cheapest catalog model, and one the restricted keys do not list.
ALLOWED, OTHER = "nova-micro", "claude-haiku"
# Below the price of any request, so the first answer exhausts it.
TINY_BUDGET = 0.0000001
# The spend of a request is written after the response; wait this long for it.
BUDGET_WAIT_SECONDS = 60


def call(method, path, body=None, key=None):
    """(status, headers, parsed JSON or text) of one request; an HTTP error is a result, not an exception."""
    headers = {"Content-Type": "application/json"}
    if key:
        headers["Authorization"] = "Bearer " + key
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(GATEWAY_URL + path, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
            status, response_headers, text = response.status, response.headers, response.read().decode()
    except urllib.error.HTTPError as error:
        status, response_headers, text = error.code, error.headers, error.read().decode()
    try:
        return status, response_headers, json.loads(text)
    except ValueError:
        return status, response_headers, text


def chat(model):
    return {"model": model, "max_tokens": 8, "messages": [{"role": "user", "content": "Say ok"}]}


def error_type(body):
    return (body.get("error") or {}).get("type") if isinstance(body, dict) else None


@unittest.skipUnless(ENABLED, "set RUN_LIVE_TESTS=1 to run the live access tests")
class AccessTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.master = os.environ.get("LITELLM_MASTER_KEY") or ""
        if not cls.master:
            raise unittest.SkipTest("LITELLM_MASTER_KEY is not set")
        cls.suffix = uuid.uuid4().hex[:8]
        cls.keys, cls.teams, cls.users = [], [], []

    @classmethod
    def tearDownClass(cls):
        if cls.keys:
            call("POST", "/key/delete", {"keys": cls.keys}, cls.master)
        if cls.teams:
            call("POST", "/team/delete", {"team_ids": cls.teams}, cls.master)
        if cls.users:
            call("POST", "/user/delete", {"user_ids": cls.users}, cls.master)

    def new_key(self, alias, **settings):
        status, _, body = call("POST", "/key/generate", {"key_alias": f"live-{alias}-{self.suffix}", **settings},
                               self.master)
        self.assertEqual(status, 200, body)
        self.keys.append(body["key"])
        return body["key"]

    def test_no_key_and_an_unknown_key_are_refused(self):
        for key in (None, "sk-not-a-real-key-000000"):
            for method, path, body in (("GET", "/v1/models", None), ("POST", CHAT, chat(ALLOWED))):
                status, _, answer = call(method, path, body, key)
                self.assertEqual(status, 401, (method, path, answer))

    def test_a_key_calls_only_the_models_it_lists_and_is_rate_limited(self):
        key = self.new_key("models", models=[ALLOWED], rpm_limit=1)
        status, _, body = call("POST", CHAT, chat(OTHER), key)
        self.assertEqual((status, error_type(body)), (403, "key_model_access_denied"), body)
        status, headers, body = call("POST", CHAT, chat(ALLOWED), key)
        self.assertEqual(status, 200, body)
        self.assertIn("eu.amazon.nova-micro", headers.get("x-litellm-model-name") or "")
        # The second request of the same minute is over rpm_limit=1.
        status, _, body = call("POST", CHAT, chat(ALLOWED), key)
        self.assertEqual(status, 429, body)
        # A model key is not an admin key.
        self.assertIn(call("POST", "/key/generate", {"models": [OTHER]}, key)[0], (401, 403))
        self.assertIn(call("GET", "/key/list", None, key)[0], (401, 403))

    def test_a_key_over_its_budget_is_refused(self):
        key = self.new_key("budget", models=[ALLOWED], max_budget=TINY_BUDGET)
        status, _, body = call("POST", CHAT, chat(ALLOWED), key)
        self.assertEqual(status, 200, body)
        deadline = time.monotonic() + BUDGET_WAIT_SECONDS
        while True:
            time.sleep(4)
            status, _, body = call("POST", CHAT, chat(ALLOWED), key)
            if status != 200 or time.monotonic() > deadline:
                break
        self.assertEqual(error_type(body), "budget_exceeded", (status, body))
        # 400 on LiteLLM 1.102, 422 on 1.113.
        self.assertIn(status, (400, 422, 429))

    def test_a_team_key_calls_only_the_models_of_its_team(self):
        status, _, body = call("POST", "/team/new",
                               {"team_alias": f"live-team-{self.suffix}", "models": [ALLOWED]}, self.master)
        self.assertEqual(status, 200, body)
        self.teams.append(body["team_id"])
        key = self.new_key("team", team_id=body["team_id"])
        status, _, body = call("POST", CHAT, chat(OTHER), key)
        self.assertEqual((status, error_type(body)), (403, "team_model_access_denied"), body)
        status, _, body = call("POST", CHAT, chat(ALLOWED), key)
        self.assertEqual(status, 200, body)

    def test_a_viewer_cannot_use_the_management_api(self):
        user = f"live-viewer-{self.suffix}"
        status, _, body = call("POST", "/user/new",
                               {"user_id": user, "user_role": "internal_user_viewer", "auto_create_key": False},
                               self.master)
        self.assertEqual(status, 200, body)
        self.users.append(user)
        key = self.new_key("viewer", user_id=user)
        for method, path, body in (
            ("POST", "/key/generate", {"models": [OTHER]}),
            ("POST", "/team/new", {"team_alias": f"live-denied-{self.suffix}"}),
            ("POST", "/user/new", {"user_id": f"live-denied-{self.suffix}"}),
            ("POST", "/model/new", {"model_name": "x", "litellm_params": {"model": "openai/x"}}),
            ("POST", "/key/delete", {"keys": ["sk-not-a-real-key-000000"]}),
        ):
            status, _, answer = call(method, path, body, key)
            self.assertIn(status, (401, 403), (method, path, answer))


if __name__ == "__main__":
    unittest.main()

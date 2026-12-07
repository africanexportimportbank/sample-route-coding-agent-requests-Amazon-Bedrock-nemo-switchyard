# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

AWS sample: an OpenAI-compatible LiteLLM gateway on ECS Fargate (AWS CDK, TypeScript) whose embedded NVIDIA Switchyard plugin (Python, in the container image) picks which Amazon Bedrock model answers each request. Clients always send `"model": "switchyard"`; the `x-litellm-model-name` response header names the model that was selected.

## Commands

Run from the repository root. None of these need AWS credentials or make model calls.

```bash
yarn install --immutable           # Yarn 4, pinned by .yarnrc.yml (yarnPath) and packageManager
yarn lint                          # eslint + prettier --check (yarn format to fix)
yarn build                         # tsc --noEmit (type-check only)
yarn test                          # Jest: unit tests + CDK stack synthesis + cdk-nag
yarn test:python                   # unittest over test/python
yarn validate:profile stage        # also: random, or any profiles/<name>
```

Single tests:

```bash
yarn jest test/unit/routing-config.test.ts -t "test name"
python3 -m unittest discover -s test/python -p test_request_guard.py -v
```

Image-dependent checks (slow first build: compiles Switchyard's Rust bindings):

```bash
docker build -t switchyard-litellm:local docker/gateway
docker run --rm --network none --entrypoint python \
  -e REPO_ROOT=/repo -e AWS_REGION=eu-west-1 -e PYTHONDONTWRITEBYTECODE=1 \
  -v "$PWD:/repo:ro" switchyard-litellm:local \
  -m unittest discover -s /repo/docker/gateway/tests -v   # in-image routing tests
yarn test:proxy    # test/plugin_e2e.py: image against a local mock provider
```

`test:proxy` reads `GATEWAY_IMAGE`, `E2E_READY_TIMEOUT`, `E2E_PROVIDER_HOST`, `E2E_TMPDIR` (see CONTRIBUTING.md) — on Colima/Docker Desktop, `E2E_TMPDIR` must be a path shared with the Docker VM.

Offline synth (what CI does) needs a listener choice and an allowlist, or it fails by design:

```bash
CDK_DEFAULT_ACCOUNT=123456789012 CDK_DEFAULT_REGION=eu-west-1 \
  yarn cdk synth --quiet -c allowedCidr=203.0.113.0/24 -c allowPlainHttp=true -c routingProfile=stage
```

CI also runs `shellcheck scripts/*.sh docker/gateway/start.sh`, `py_compile` over `bench scripts test`, `yarn npm audit --all --recursive --severity high`, and gitleaks.

Billable / AWS-touching (don't run unprompted): `scripts/preflight.sh` (read-only AWS calls), `scripts/smoke-test.sh` and `bench/run.py` / `bench/multiturn.py` (real Bedrock inference), `docker compose up` (local gateway that still calls Bedrock), `cdk deploy`.

## Architecture

### Profiles are the single source of truth

`profiles/<name>/` pairs `litellm.yaml` (model inventory + gateway settings) with `switchyard.toml` (selection policy: `algorithm = "stage"` or `"random"`). Everything else derives from the selected profile (`-c routingProfile=<name>`, default `stage`):

- `lib/routing-config.ts` loads and cross-validates both files. `GatewayStack` calls it at synth, so an inconsistent profile fails `cdk synth`, `yarn test`, and `yarn validate:profile` the same way.
- `lib/bedrock-policy.ts` turns the model strings into the task role's Bedrock invoke resources — IAM follows the profile automatically.
- `lib/gateway-service.ts` puts the raw text of both files into task-definition environment variables (`LITELLM_CONFIG_TEXT`, `SWITCHYARD_CONFIG_TEXT`); `docker/gateway/start.sh` writes them to `/tmp` and execs LiteLLM. Config-only changes roll out as a new task definition without an image rebuild. Because the YAML lands in the CloudFormation template in plain text, profiles must never hold credentials.
- `compose.yaml` bind-mounts the same profile directory instead, using the same image.

Validation rules that are easy to trip over when editing a profile:

- The routed group must be named `switchyard`; it is the only group allowed more than one deployment.
- Every routed model needs a one-deployment **baseline group** (e.g. `claude-opus-5-5`) with the identical model string.
- Every model must be `bedrock/converse/<id>` with `aws_region_name: os.environ/AWS_REGION`.
- Stage needs exactly two unique candidates, **capable first, efficient second** (role is by declaration order). Random needs ≥2, and `weights` must match the candidate count.
- `router_settings.plugins` must be exactly `[switchyard_gateway.configured.ROUTING_PLUGIN]`, also registered in `litellm_settings.callbacks`; the upstream `switchyard_litellm...ROUTING_PLUGIN` must not be registered alongside it.
- `drop_params: true`, `master_key: os.environ/LITELLM_MASTER_KEY`, and no `allow_client_side_credentials` / `configurable_clientside_auth_params`.
- Unknown keys in `switchyard.toml` are rejected (allowlists live in `validateRoutingConfig`).

When changing gateway settings, update **both** shipped profiles (`stage` and `random`). When swapping a model, also add a `PRICES` entry in `bench/run.py`, and note the Stage smoke test (`scripts/smoke-test.py`, `scripts/fixtures/stage-escalation.json`) assumes the shipped routing settings.

### Gateway wrapper (`docker/gateway/switchyard_gateway/`)

Code this sample owns on top of the experimental upstream plugin:

- `configured.py` — the `ROUTING_PLUGIN` object LiteLLM imports by dotted path; loads the TOML named by `SWITCHYARD_LITELLM_CONFIG` at proxy start.
- `plugin.py` — `MultiCandidateRouting` hands groups with ≥2 unique candidates to Switchyard and passes single-model baseline groups through (upstream Stage rejects them). Its `async_pre_call_hook` must be defined on this class itself, not a base class, or the proxy won't call it.
- `request_guard.py` — walks the whole request body and rejects caller-supplied credentials (`api_key`, AWS keys, `Authorization` in header containers) with HTTP 400. It deliberately has no third-party imports so `test/python/test_request_guard.py` can load it on the host. `docs/TROUBLESHOOTING.md` quotes its `REJECTION` message.

The wrapper depends on `litellm` and `switchyard_litellm`, which exist only inside the image — hence the in-image tests in `docker/gateway/tests/` versus host-side tests in `test/python/`.

### CDK stack (`bin/app.ts` → `lib/`)

One stack, `SwitchyardGateway`. `lib/config.ts` reads CDK context and **fails closed** before any template is produced: `allowedCidr` is required and never world-open; a listener must be chosen — `domainName` + `hostedZone`, `domainName` + `certificateArn`, or `allowPlainHttp=true` (mutually exclusive with HTTPS settings; never set it in `cdk.json`). Other context keys: `desiredCount`, `cpuArchitecture` (`arm64` default), `retainLegacyLogs` (migration only).

`GatewayStack` composes `GatewayNetwork` (VPC, NAT, Bedrock Runtime interface endpoint), the task role, `GatewayService` (ALB + Fargate + Secrets Manager master-key suffix; `start.sh` prepends `sk-`), and `GatewayWaf`. The ALB forwards only `ALLOWED_PATHS` in `lib/gateway-service.ts` (`/v1/chat/completions`, `/v1/models`, `/health/liveliness`) and 404s everything else; adding a path means changing that list and the smoke test's closed-path checks. cdk-nag runs in tests; accepted findings are acknowledged with reasons in `lib/nag-suppressions.ts`.

### Pinned image

`docker/gateway/Dockerfile` pins everything by digest/hash: LiteLLM `v1.102.4` base (with a build-time version assert), Switchyard source commit `5386e20` (v0.4.0), Rust crates, and hash-locked `requirements-*.txt` compiled from `.in` files with `uv pip compile` (commands in README "Bumping pinned images and packages"). LiteLLM upgrades are manual and must move the digest, the assert, and the CVE patch list together — a stale `--no-deps` patch entry downgrades a newer package. The wrapper must be revisited whenever the Switchyard pin moves.

### Bench and tests

- `bench/run.py` and `bench/multiturn.py` drive coding tasks/chats through a running gateway and price turns from the response header. `bench/tasks/*` are fixtures that **fail on purpose** until a model fixes them — never point test discovery at `bench/`; use `test/python`.
- `test/unit` (pure validators), `test/stack` (synthesized template + cdk-nag assertions, with bad-profile fixtures), `test/python` (host-side tests of bench, smoke script, and request guard), `test/plugin_e2e.py` (image + mock provider).

## Docs worth reading before non-trivial changes

`docs/DECISIONS.md` (why each constraint above exists), `docs/TROUBLESHOOTING.md`, `docs/VALIDATION.md` (what has actually been exercised), `SECURITY.md` (known limitations). Keep README/docs in sync when behavior they describe changes.

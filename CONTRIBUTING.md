# Contributing

This repository is Afreximbank's LLM gateway. It started as a fork of the AWS sample `sample-route-coding-agent-requests-Amazon-Bedrock-nemo-switchyard`. Read this document before you open a pull request.

Nobody deploys from a development branch. The deploy and operations commands are in the [README](README.md#deploy) and the [runbook](RUNBOOK.md), for the repository owner to run.

## Development checks

The gateway is one LiteLLM container with the Switchyard routing plugin, built from `docker/gateway/`. Models, tiers, prices, fallbacks, and gateway settings live in one catalog, `profiles/litellm.yaml`. Each routing profile adds only a selection policy, `profiles/<name>/switchyard.toml`. A catalog change applies to every profile (`stage`, `random`, and the example `capable-first`), so validate each.

Run these from the repository root:

```bash
yarn install --immutable
yarn lint
yarn build
yarn test
yarn test:python
yarn validate:profile stage
yarn validate:profile random
yarn validate:profile capable-first
docker build --build-context brand=assets/brand -t afxm-llm-gateway:local docker/gateway
docker run --rm --network none --entrypoint python \
  -e REPO_ROOT=/repo -e AWS_REGION=eu-west-1 -e PYTHONDONTWRITEBYTECODE=1 \
  -v "$PWD:/repo:ro" afxm-llm-gateway:local \
  -m unittest discover -s /repo/docker/gateway/tests -v
yarn test:proxy
GATEWAY_IMAGE=afxm-llm-gateway:local python3 test/load_local.py
```

None of these need AWS credentials or make model calls. `make help` lists short names for them (`make check`, `make test`, `make image`).

| Command                 | What it runs                                                                                                                                                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `yarn lint`             | ESLint and `prettier --check`. `yarn format` fixes formatting.                                                                                                                                                            |
| `yarn build`            | `tsc --noEmit`, a type-check only.                                                                                                                                                                                        |
| `yarn test`             | Jest over `test/unit` (configuration, catalog, and IAM validators) and `test/stack` (the synthesized template, cdk-nag, and the bad-catalog fixtures in `test/stack/fixtures`).                                           |
| `yarn test:python`      | `unittest` over `test/python`: the bench runners, the smoke and preflight scripts, the request guard, the catalog check, and the metrics callback, all on the host.                                                       |
| `yarn validate:profile` | The checks `cdk synth` runs on the catalog and one routing profile. Prints the validated manifest as JSON.                                                                                                                |
| `docker run ...`        | `docker/gateway/tests`: the routing tests inside the image, with networking off.                                                                                                                                          |
| `yarn test:proxy`       | `test/plugin_e2e.py`: the image against a local mock provider. It checks authentication, selection, pinned groups, fallbacks, the metric log lines, `/v1/models`, and a coding-task run.                                  |
| `test/load_local.py`    | A short load test of the image against the same mock provider: rounds of concurrent chat and OCR requests (`--chat`, `--ocr`, `--rounds`). Prints p50 and p95 latency and the container's memory as JSON. Not part of CI. |

The first image build compiles Switchyard's Rust bindings and takes several minutes. Run unit tests from `test/python`, not over `bench/tasks`; the task fixtures fail on purpose until a model fixes them.

The proxy test and the load test read these optional variables:

| Variable            | Default                  | Use                                                                                                                                                         |
| ------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GATEWAY_IMAGE`     | `afxm-llm-gateway:local` | Image to test.                                                                                                                                              |
| `E2E_READY_TIMEOUT` | `180`                    | Seconds to wait for LiteLLM to report healthy. A loaded host can take more than a minute.                                                                   |
| `E2E_PROVIDER_HOST` | detected                 | Host IP address the container can reach for the mock provider. Required for rootless Docker, which doesn't forward `host.docker.internal` to host loopback. |
| `E2E_TMPDIR`        | `.e2e-tmp/`              | Directory for the bind-mounted test config. It must be shared with the Docker VM; Colima and Docker Desktop share only parts of the host filesystem.        |
| `E2E_CONTAINER_CLI` | `docker`, else `podman`  | Container CLI to run.                                                                                                                                       |

The mock provider binds 127.0.0.1 on macOS, Docker Desktop, and Colima, or the Docker bridge gateway on Linux Docker Engine. The proxy container publishes on 127.0.0.1 only. The test starts the image with `GATEWAY_SKIP_CATALOG_CHECK=1`, because its mock models are not Bedrock models. The stack never sets that variable.

### Offline synth

Synth needs no AWS credentials when you pass a placeholder account, `allowedCidr`, and a listener choice. The Region comes from the configuration (`eu-west-1`), and the stack names its Availability Zones.

```bash
CDK_DEFAULT_ACCOUNT=123456789012 yarn cdk synth --quiet \
  -c allowedCidr=203.0.113.0/24 -c allowPlainHttp=true
CDK_DEFAULT_ACCOUNT=123456789012 yarn cdk synth --quiet \
  -c allowedCidr=203.0.113.0/24 -c adminCidr=203.0.113.16/28 -c domainName=llm-gateway.example.com \
  -c certificateArn=arn:aws:acm:eu-west-1:123456789012:certificate/11111111-2222-3333-4444-555555555555
```

The first form uses the password sign-in for the Admin UI; the second uses Auth0. `-c hostedZone=...` looks the zone up in Route 53 and needs credentials.

### One command for all of it

`scripts/sanity-check.sh` runs every check CI runs (gitleaks only when it is installed) and ends with a `pass`, `skip`, `FAIL` summary. `--quick` leaves out the image; `--no-build` tests and scans the image that is already built. It makes no AWS call and no model call. Beside the commands above it runs ruff (`ruff.toml`) and pyright (`pyrightconfig.json`) over the Python code, at the versions CI installs. With podman, it picks podman by itself; `CONTAINER_CLI` forces a choice. Helper tools and the image archive go to `SANITY_CACHE` (default `~/.cache/afxm-llm-gateway`).

### What CI runs

`.github/workflows/ci.yml` has six jobs, none with AWS credentials:

- **Lint, type-check, test, synth:** `yarn lint`, `yarn build`, `yarn test:coverage`, synth of every profile (`stage`, `random`, `capable-first`) in the plain-HTTP and HTTPS forms and of the private shape (an existing VPC, an internal load balancer, the image from ECR), of Lens, and of a VPC of its own behind a transit gateway with the database from a snapshot, cfn-lint on the templates, and `yarn npm audit --all --recursive --severity high`.
- **Shell, Python, and repository scan:** `shellcheck scripts/*.sh envs/*.sh docker/gateway/start.sh`, the `test/python` tests, `py_compile` over `bench`, `scripts`, `test`, and `docker/gateway`, ruff, pyright (paths and settings in `pyrightconfig.json`; LiteLLM and Switchyard exist only in the image, so their imports are not resolved), and a Trivy scan of the working tree.
- **Image:** the image build, a Trivy scan that fails on a High or Critical vulnerability with a fix, pip-audit over the image's Python packages, validation of the three profiles, the in-image tests, and `yarn test:proxy`.
- **Secret scan:** gitleaks over the history.
- **Markdown lint and link check:** markdownlint (rules in `.markdownlint-cli2.jsonc`) and lychee in offline mode, so every relative link and anchor must resolve.
- **Workflow lint:** actionlint.

`.github/workflows/codeql.yml` runs CodeQL. `.github/workflows/deploy.yml` is manual only (`workflow_dispatch`): a person starts it, and its default action is `cdk diff`.

### Checks that call AWS or cost money

These are separate, and none runs in CI:

- `scripts/preflight.sh` makes read-only AWS calls and no inference requests. `CONTAINER_CLI=podman` makes it check podman instead of docker.
- `scripts/smoke-test.sh` sends billable Bedrock requests through a local or deployed gateway.
- `RUN_LIVE_TESTS=1 python3 -m unittest discover -s test/live -v` runs the live integration tests against a running gateway (`GATEWAY_URL`, default `http://localhost:4000`, and `LITELLM_MASTER_KEY`): real Nova and Claude calls, two real OCR requests, which need the Google key on the gateway, and keys, a team, and a user created and deleted through the management API. Without the variable the tests are skipped.
- `docker compose --env-file .env.local up --build --wait` starts the local gateway with PostgreSQL. It calls Amazon Bedrock with your credentials. See [Run it locally](README.md#run-it-locally).
- `bench/run.py` and `bench/multiturn.py` run coding tasks through a gateway. See [Coding tasks](docs/CODING-TASKS.md).

The [validation record](AUDIT.md#validation-record) says what has been exercised and what has not.

## Changing the model catalog

Follow [Model catalog](docs/MODELS.md). In short: confirm the EU inference profile ID in the account (a `global.*` profile only when the model has no EU one), add the deployment to its tier group with a pinned group of its own, keep the YAML anchors so every copy of an entry is identical, then run `yarn validate:profile` for each profile and `yarn test`. The same rules run at synth (`lib/routing-config.ts`) and at container start (`docker/gateway/switchyard_gateway/catalog.py`). Change both when you change a rule.

The catalog text goes into the task definition and the CloudFormation template in plain text. Never put a credential in it.

## Bumping pinned images and packages

The gateway image changes only when a pin in `docker/gateway/` changes:

| Input                                      | Pin                                                                                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Dockerfile frontend                        | `docker/dockerfile:1` by digest, from Docker Hub                                                                                           |
| Builder stage                              | `rust:1.100.1-slim-bookworm` by digest, from the Docker Official Image mirror on Amazon ECR Public                                         |
| Runtime base                               | `ghcr.io/berriai/litellm:v1.113.1` by digest. LiteLLM publishes its image only on `ghcr.io`.                                               |
| Switchyard source                          | Commit `5386e20` (v0.4.0), checked by sha256                                                                                               |
| Fixed Rust crates for the Switchyard build | `cargo update --precise` lines in the builder stage                                                                                        |
| uv, used only while the image builds       | `requirements-uv.txt`, from PyPI with hashes                                                                                               |
| Fixed Python packages for the base image   | `requirements-cve-patches.txt`, from PyPI with hashes                                                                                      |
| Fixed Wolfi packages for the base image    | None at present: Trivy finds no fixed High or Critical package in the 1.113.1 base. Add an `apk add --upgrade` line when a scan finds one. |
| Local PostgreSQL (`compose.yaml`)          | `postgres:17-alpine` by digest, same major version as the RDS instance                                                                     |
| LiteLLM Lens (`docker/lens/Dockerfile`)    | `ghcr.io/berriai/lens:0.15.0` by digest. Bumped by hand: check the LiteLLM version it needs                                                |
| ClickHouse (`docker/lens/clickhouse/`)     | `clickhouse/clickhouse-server:26.9.6.6` by digest: the version of the Lens release's own Compose file. Bumped by hand, together with Lens  |

The build removes the Datadog tracer (`ddtrace`) and fails when `uv pip check` reports a new dependency conflict. The image runs as the base image's non-root user (uid 65532) and creates no user of its own. Node.js and the `openssl` command stay in the image: LiteLLM's Prisma CLI needs both to migrate and reach the database. [Design decisions](docs/DECISIONS.md#the-image-patches-the-litellm-base-image-in-place) explains why.

Dependabot doesn't propose LiteLLM upgrades. The Switchyard plugin declares `litellm==1.102.0` and is installed with `--no-deps`, so the tests are what show that a release works. To move to another release:

1. Read the new tag's index digest from the `Digest:` line of `docker buildx imagetools inspect ghcr.io/berriai/litellm:v1.113.N`. Read the release notes of every version in between.
2. In `docker/gateway/Dockerfile`, update the `FROM` line, the `version('litellm') == '1.113.N'` assert, and the version in the comments.
3. In `docker/gateway/requirements-cve-patches.in`, delete each package that the new base already ships at the pinned version or later, and compile the `.txt` file again. The patch install uses `--no-deps` and exact pins, so a stale entry would downgrade a newer package.
4. Build the image. If `uv pip check` reports a new conflict, find its cause before changing the exception in the Dockerfile.
5. Run the in-image tests and `yarn test:proxy`. They fail when LiteLLM changed something the wrapper depends on. Check these by hand as well, because each replaces or reads a LiteLLM internal: `model_listing.py` (the wildcard expansion of `GET /v1/models`), `token_counting.py` (the Bedrock token counter), `PROXY_FIELDS` and the upload form in `ocr.py` and `ocr_guard.py`, `ui_settings.py` (the Admin UI settings cache), and the settings `features.py` writes (`cache_params`, `guardrails`, `background_health_check_model_groups`, `s3_callback_params`).
6. For a minor version, test the database migration: start the old image on a local PostgreSQL, create a key, a team, a user, and some spend, then start the new image on the same volume and check that the rows and the key still work. Keep a dump of the old database.
7. Run `scripts/sanity-check.sh` (Trivy must report no High or Critical finding with a fix), then the opt-in live tests if you may call Bedrock.
8. Update the version in `UNUSED_FEATURES.md`, `CLAUDE.md`, and this file, and add a changelog entry.

To change the Python patches or uv, edit the `.in` file, and compile it with [uv](https://docs.astral.sh/uv/) from `docker/gateway/`. Python 3.13 matches the base image's environment, and Python 3.11 matches the Debian builder:

```bash
uv pip compile requirements-cve-patches.in --no-deps --generate-hashes --universal \
  --python-version 3.13 -o requirements-cve-patches.txt
uv pip compile requirements-uv.in --no-deps --generate-hashes --universal \
  --python-version 3.11 -o requirements-uv.txt
```

Dependabot proposes updates to both requirements files every week. If the image build fails at the `uv pip check` step on one of those pull requests, the new version needs a newer dependency than the base image has, as aiohttp 3.14.5 needs yarl 1.25.1. Add that package to `requirements-cve-patches.in` at the minimum version the check names, and compile again.

For rust or the Dockerfile frontend, read the digest with `docker buildx imagetools inspect public.ecr.aws/docker/library/rust:<tag>` or `docker buildx imagetools inspect docker/dockerfile:1`, and update the `@sha256:` value. A new rust image invalidates the cached builder layers, so the next build compiles Switchyard again. For Wolfi packages, drop a minimum from the `apk add` line once the base image ships that version. Don't replace the line with `apk upgrade`, which replaces the rest of the base image as well. When you move the Switchyard commit, delete each `cargo update` line whose crate the new `Cargo.lock` already has at that version or later, because `--precise` would otherwise downgrade it. Revisit `docker/gateway/switchyard_gateway/` too: it sits on an experimental upstream API.

`scripts/bump-deps.sh` does the mechanical part of the above and then runs `scripts/sanity-check.sh`: npm packages (the packages in the `reject` list of `.ncurc.yml`, the same four Dependabot holds, stay on their major version; a plain `ncu` skips them too), the Yarn release, the Python pins and their hashed `.txt` files, the tags and digests of the rust, Trivy, PostgreSQL, and Dockerfile-frontend images, the GitHub Actions commits, and gitleaks. `--check` reports without changing anything. The script reads GitHub with `GH_TOKEN` or `GITHUB_TOKEN` when one is set. The LiteLLM base image moves only with `--litellm <tag>`, and the Switchyard commit, the `cargo update` lines, and the `apk add` floors never move on their own: each needs the review described above.

After any bump, run the [development checks](#development-checks), including the in-image tests and `yarn test:proxy`, and scan the image as shown in [Design decisions](docs/DECISIONS.md#litellm-upgrades-are-manual). CI fails on a High or Critical vulnerability that has a fix.

## Limits that only a deployment checks

`cdk synth`, cfn-lint, and cdk-nag accept some values that the service refuses when the stack is
deployed. The first deployment of Lens failed on one and rolled back. Keep a new value inside
these limits, and add a test of the synthesized template for it (`test/stack/lens.test.ts`, "the
container health checks stay inside the limits of Amazon ECS", is the example):

| Setting                                | Limit                          |
| -------------------------------------- | ------------------------------ |
| Container health check, `retries`      | 1 to 10                        |
| Container health check, `interval`     | 5 to 300 seconds               |
| Container health check, `timeout`      | 2 to 60 seconds                |
| Container health check, `startPeriod`  | 0 to 300 seconds               |
| Listener rule                          | At most five condition values  |
| `desiredCount`, `maxCount`, stack name | Checked by AWS, not by `synth` |

A stack update that rolls back leaves the resources with the removal policy "retain" behind (log
groups, for example). The next deployment fails on "already exists" until they are removed or
imported.

`scripts/build-push.sh` keeps the image archive it scans in `SANITY_CACHE`, one file for each
run, so the three images can be pushed side by side:

```bash
for image in gateway lens clickhouse; do scripts/build-push.sh --image "$image" & done; wait
```

## Reporting bugs and requesting features

Use this repository's issue tracker. Check the open and recently closed issues first. Include:

- A reproducible test case or series of steps
- The commit you are on
- The routing profile and the deployment settings, without keys or account IDs
- Anything unusual about your environment or deployment

Do not open an issue for a security problem. See [SECURITY.md](SECURITY.md).

## Pull requests

1. Branch from the latest `main`.
2. Keep the change focused. Do not reformat code you are not changing.
3. Make sure the [development checks](#development-checks) pass.
4. Update the documentation the change affects, and add a line to [CHANGELOG.md](CHANGELOG.md) under Unreleased.
5. Use clear commit messages, open the pull request, and fill in its checklist.
6. Follow up on CI failures and review comments.

Never commit a key, a client secret, an account ID, or `.env.local`.

## Code of conduct

See [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Security issue notifications

Do **not** create a public issue for a potential security problem. Follow [SECURITY.md](SECURITY.md).

## Licensing

See the [LICENSE](LICENSE) file (MIT-0, as the upstream sample) and [THIRD-PARTY-LICENSES](THIRD-PARTY-LICENSES).

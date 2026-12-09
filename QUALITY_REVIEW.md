# Code-quality review (December 9, 2026)

A review of the whole repository: the CDK code in `lib/` and `bin/`, the gateway wrapper in
`docker/gateway/`, the scripts, the workflows, and the Markdown files. It ran on the branch
`chore/code-quality`, on top of the LiteLLM 1.113.0 work. The review itself made no AWS, Google
Cloud, or Auth0 change, and the bugs it found were fixed in a commit of their own, each with a
test.

## Baseline and result

Both columns are `scripts/sanity-check.sh` in full on this machine (macOS, ARM64, Podman), before
the first change of the review and after the last one.

| Check                                    | Before                                    | After                                     |
| ---------------------------------------- | ----------------------------------------- | ----------------------------------------- |
| `scripts/sanity-check.sh`                | 21 of 21 steps passed                     | 23 of 23 steps passed (ruff, pyright new) |
| eslint and prettier                      | clean                                     | clean                                     |
| Type-check (`tsc --noEmit`)              | clean                                     | clean, with `noImplicitOverride` added    |
| Jest                                     | 1,034 tests passed                        | 1,040 tests passed                        |
| Coverage: statements, branches, lines    | 97.5 %, 97.04 %, 98.25 %; functions 100 % | 98.4 %, 97.04 %, 98.34 %; functions 100 % |
| Host Python tests                        | 395 passed, 8 skipped                     | 408 passed, 8 skipped                     |
| In-image tests                           | 131 passed                                | 132 passed                                |
| Proxy test with the mock provider        | 11 passed                                 | 11 passed                                 |
| ruff (rule set of `ruff.toml`)           | not run; 50 findings when first run       | 0 findings, in CI                         |
| pyright (`pyrightconfig.json`)           | not run; 22 findings in the code we own   | 0 findings, in CI                         |
| markdownlint                             | 0 issues in 26 files                      | 0 issues in 24 files                      |
| Offline link check                       | clean                                     | clean                                     |
| actionlint                               | clean                                     | clean                                     |
| shellcheck                               | clean (image tag `stable`)                | clean (v0.11.0, pinned by digest)         |
| Offline synth and cfn-lint               | two profiles and the private shape        | three profiles and the private shape      |
| Trivy, image (High, Critical with a fix) | none                                      | none                                      |
| pip-audit, image                         | clean                                     | clean                                     |
| `yarn npm audit` (High)                  | clean                                     | clean                                     |

pyright first reported 86 findings. 22 of them were unresolved imports of LiteLLM and Switchyard,
which exist only in the image, and 42 were in `bench/tasks/`, the fixtures that fail on purpose.
The 22 left are the ones in the code this repository owns.

## Load test

`test/load_local.py` starts the gateway image against the mock provider of `test/plugin_e2e.py`
and sends rounds of 50 chat requests and 5 OCR requests at once: one warm-up round, then four
measured rounds (200 chat and 20 OCR requests). The mock answers at once, so the numbers are the
gateway's own work: authentication, the request guard, Switchyard routing, the OCR checks, and the
metric line. Two runs each, on the image before the review and on the image after it.

| Image             | Run | Chat p50 | Chat p95 | OCR p50 | OCR p95 | Requests per second | Memory idle | Memory after |
| ----------------- | --- | -------- | -------- | ------- | ------- | ------------------- | ----------- | ------------ |
| Before the review | 1   | 354 ms   | 508 ms   | 272 ms  | 477 ms  | 111                 | 1,113 MiB   | 1,144 MiB    |
| Before the review | 2   | 347 ms   | 477 ms   | 206 ms  | 415 ms  | 114                 | 987 MiB     | 1,002 MiB    |
| After the review  | 1   | 338 ms   | 487 ms   | 286 ms  | 432 ms  | 112                 | 986 MiB     | 1,002 MiB    |
| After the review  | 2   | 388 ms   | 579 ms   | 290 ms  | 515 ms  | 102                 | 987 MiB     | 1,002 MiB    |

The review changed nothing on the request path that this test could show, and the two images are
the same within the spread between two runs of one image. The latency is the time of a request
that waits behind 54 others, not the time of a single request. The test runs one container on a
laptop; it says nothing about the deployed service behind the load balancer.

Two suspected costs were measured and left alone:

- The OCR checks run on the event loop. For a 14 MB PDF they take about 17 ms in total (base64
  decoding 7 ms, page count 4 ms, building the data URI 6 ms).
- The request guard walks the request body. It skips the message content, and took less than
  0.01 ms for a body of 400 messages and 40 tools.

## Findings and fixes

### Bugs, each fixed in its own commit with a test

| Where                                             | Finding                                                                                                                                                           | Fix                                                                                               |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `docker/gateway/switchyard_gateway/ocr_guard.py`  | `_document`: a JSON list or object as `document.type` reached a dictionary lookup, raised `TypeError`, and the caller got HTTP 500                                | The type is checked first; the answer is 400 (`8f078ef`)                                          |
| `docker/gateway/switchyard_gateway/ocr.py`        | `fetch`: the 20-second timeout applied to each read, so a server that sends a little data now and then kept the request open without end. `SECURITY.md` said 20 s | One deadline for the whole download; the unused `limits` parameter is gone (`bf4ccbc`)            |
| `lib/config.ts`                                   | `taskMemoryMiB=1536` was accepted with `taskCpu=256`. Fargate has 512, 1024, and 2048 MiB for 0.25 vCPU, so the deploy would have failed                          | `TASK_MEMORY_SIZES` lists the sizes per CPU value (`41a5baa`)                                     |
| `lib/routing-config.ts`, `catalog.py`             | A priced entry (Claude, Nova) could set `api_key`, `api_base`, or AWS keys; only the other entry kinds were checked. The catalog text is in the template          | Both validators refuse them on every Bedrock entry, from one `CREDENTIAL_PARAMS` list (`92eff7f`) |
| `bench/run.py`                                    | `is_chat_group` excluded `gemini/` and not `gemini-`, the form `GET /v1/models` lists. A bench run with no `--routes` sent every task to every Gemini model       | `gemini-` is excluded too (`748b76a`)                                                             |
| `bench/multiturn.py`                              | The temporary copy of a coding task stayed behind when a turn raised                                                                                              | `try`/`finally` around the conversation (`950d8f3`)                                               |
| `scripts/bump_pins.py`                            | A PyPI error or a pre-release pin (`1.2.0rc1`) stopped the run with a traceback; the tag list of an image was read twice; a response was never closed             | Reported like a failed registry lookup; cached; closed. First tests of the script (`8be1fdf`)     |
| `scripts/smoke-test.py`                           | The script ignored its arguments: `--help` read the stack outputs and went on to send requests                                                                    | `--help` prints the settings; any other argument is refused (`8441389`)                           |
| `scripts/bump-deps.sh` (found before this review) | The "By hand" report stopped the script when the Dockerfile had no `apk add --upgrade` line                                                                       | Fixed with a test in `20a24e3`                                                                    |

### Python (`docker/gateway/`, `bench/`, `scripts/`, `test/`)

- **Linting.** No linter ran on the Python code. `ruff.toml` selects the rule families by name
  (errors, imports, bugbear, pyupgrade, blind excepts, simplifications, and others), ruff 0.15.0
  runs in CI and in the sanity check, and its 50 findings are fixed: 34 by ruff, 16 by hand
  (`subprocess.run` without `check`, `zip` without `strict`, a blind `except` without a reason,
  three scripts without the executable bit, and others).
- **Types.** pyright 1.1.414 runs in CI and in the sanity check. Its 22 findings were values that
  may be `None` and were used without a check (`bench/multiturn.py` `turn_record`,
  `scripts/bump_pins.py`, `catalog.py` `_key_limit_problems`). One was more: `ocr_guard.py` built
  `bytes` from whatever an uploaded file object returned; it now refuses anything but bytes with
  a 400.
- **Silent skips.** `catalog.py` `_litellm_problems` returned no problem when LiteLLM's
  `ModelInfo` could not be imported, so a LiteLLM upgrade that moved the type would have dropped
  the check without a word. It is now a start-up problem inside the image, and still skipped on
  the host, where LiteLLM is not installed. `ui_settings.py` imported LiteLLM modules inside a
  background task, where an `ImportError` is lost; it is now logged as `ui_settings_failed`.
- **Duplicates.** `_positive` and `_is_price` in `catalog.py` were the same function. The list
  of credential parameters was written out twice in each validator.
- **Magic numbers.** `MAX_PAGE_NUMBER`, `MAX_IMAGE_MIN_SIZE` (`ocr_guard.py`), `ATTEMPTS`,
  `DELAY_SECONDS` (`ui_settings.py`); the OCR entry's timeout uses
  `MAX_REQUEST_TIMEOUT_SECONDS`.
- **Comments.** One comment about OCR sat above the embedding constants in `catalog.py`; the
  docstring of `is_chat_group` described a model list from before `model_listing.py`.
- **Constants shared with TypeScript** (`BEDROCK_PREFIXES`, `EMBEDDING_MODELS`, the feature
  limits, the metric names) were compared value by value and are the same on both sides.

### TypeScript (`lib/`, `bin/`)

- **Unused code.** knip found no unused file and no unused dependency. Thirteen constants were
  exported and imported nowhere (`CACHE_PORT`, `CACHE_ENGINE`, `CACHE_ENGINE_VERSION`,
  `MAX_ADMIN_CIDRS`, `MAX_ALLOWED_CIDRS`, `PROJECT`, `FILTER_STRENGTH`, `BLOCKED_MESSAGE`,
  `DB_INSTANCE_SIZES`, `LOG_RETENTION_DAYS`, `TASK_CPU_VALUES`, `LITELLM_PORT`, `IDLE_TIMEOUT`);
  they are no longer exported. `LOG_RETENTION` in `lib/gateway-stack.ts` was read by one test
  only and is gone.
- **Strictness.** `tsconfig.json` already had `strict`. `noImplicitOverride` is on, and
  `strictPropertyInitialization: false` and `experimentalDecorators` are removed; the code
  compiled without a change.
- **Magic numbers.** The 9,000-character limit on the Bedrock grant is
  `MAX_BEDROCK_GRANT_CHARACTERS`.
- **Comments.** The JSDoc of `useCache` had drifted above `addEnvironment`
  (`lib/gateway-service.ts`); the class comment said "at least two tasks" although one is
  allowed; a comment about the Bedrock grant sat above the key alias (`lib/gateway-stack.ts`).

### Scripts

- Every script has `set -euo pipefail` except `scripts/preflight.sh`, which leaves `errexit` off
  on purpose (it runs every check and counts the failures); a comment now says so.
- `--help` was missing in `preflight.sh`, `render-brand.sh`, and `smoke-test.sh`; all seven shell
  scripts answer it now and refuse an unknown option.
- `scripts/auth0-setup.sh`: `--dry-run` prints the application settings and what would be
  written, and makes no Auth0 or AWS call. An option given without its value is an error instead
  of an unbound variable. The client secret was fetched inside a `printf`, where a failed call
  would have written `GENERIC_CLIENT_SECRET=null` to the env file; it is read and checked first.
  Any failure of `describe-secret` (an expired session, a denied call) led to `create-secret`;
  now only "not found" does. The tenant and the secret name are validated.
- `scripts/build-push.sh` checked `REGISTRY` after the build, which takes minutes; it checks
  before.
- `scripts/preflight.sh` honors `CONTAINER_CLI`.
- shellcheck ran from the image tag `stable`, and `render-brand.sh` from `python:3.13-slim`
  without a digest. Both are pinned by digest, and `bump_pins.py` moves them.
- `package.json` had `synth`, `deploy`, and `destroy` scripts that nothing used; `yarn deploy`
  could not have worked, because the app has two stacks. They are removed. The Makefile targets
  and the remaining `yarn` scripts were compared and match.
- `make release` depends on `push`, `deploy`, and `health` in that order; `.NOTPARALLEL` keeps
  the order under `make -j`.
- No script is obsolete, and none echoes a secret.

### Workflows

- `ci.yml` cancelled a run on `main` when the next commit arrived, so a commit could go
  unchecked. Only pull-request runs are cancelled now.
- `ci.yml` installed shellcheck with `apt-get`, at whatever version the runner has; it uses the
  pinned image.
- CI and the sanity check synthesized and validated `stage` and `random` only; `capable-first`
  is included.
- `deploy.yml` took the Region of the credentials from `vars.AWS_REGION` and did not pass it to
  the stack, so the two could differ; it now passes `-c region`. It also knows the context keys
  of the optional features. It still has one trigger, `workflow_dispatch`, and was not run.

### Exception handling

Every `except` in the Python code was read. Broad ones remain where the caller must get one
answer for every cause (the OCR download, the router lookup, LiteLLM's own schema check), and
each carries its reason in a `noqa` comment. The changes are listed above: the deadline of the
download, the skipped schema check, the lost import error, the temporary directory, the PyPI
lookups, and the secret lookups of `auth0-setup.sh`.

### Markdown

- **Merged.** `DEPLOY_PLAN.md` into `DEPLOY.md` ("Decisions and cost"): the decisions with their
  reasons and the cost table. The step list, the discovery details, and the resource table from
  before the cache were dropped, and where the plan and the record differed, the record was kept.
  `FEATURE_MATRIX.md` and `docs/VALIDATION.md` into `AUDIT.md` ("Feature verification" and
  "Validation record"), with every "not verified" item kept. The validation record of the
  upstream sample's design was deleted; it is in git history (`git show ec203b0:docs/VALIDATION.md`).
- **The set now.** `README.md`, `DEPLOY.md`, `RUNBOOK.md`, `SECURITY.md`, `CONTRIBUTING.md`,
  `CHANGELOG.md`, `AUDIT.md`, `GAP_ANALYSIS.md`, `UNUSED_FEATURES.md`, this file, `CLAUDE.md`,
  `CODE_OF_CONDUCT.md`, and under `docs/`: `MODELS.md`, `DECISIONS.md`, `TROUBLESHOOTING.md`,
  `CODING-TASKS.md`. The four under `docs/` were kept apart from the README, which is 700 lines
  without them.
- **Statements the code contradicted.**
  - `DEPLOY.md`: the default of `dbMultiAz` is `true`, not `false`; the default of `maxCount` is
    6, not 4.
  - `docs/TROUBLESHOOTING.md`: `desiredCount` must be at least 1, not 2; the family list is the
    one of `BEDROCK_PREFIXES`, not Claude and Nova.
  - `SECURITY.md` and `RUNBOOK.md`: the task role covers the 19 prefix patterns (EU and
    `global.` profiles, in-Region models) and three embedding models, not "every EU profile of
    Claude and Nova"; some shipped entries are `global.` profiles.
  - `SECURITY.md`, `docs/DECISIONS.md`, `docs/MODELS.md`: "nothing has been deployed" was
    written before the POC of December 7, 2026. They now say what `DEPLOY.md` records as
    checked, and no more.
  - `README.md`: the stack outputs lacked `UiUrl` and the two of the registry stack.
  - `AUDIT.md`: the CI description, finding O5 (the two fallback lists are required now, not
    refused), the wildcard count, the logo file name.
  - `CHANGELOG.md` and `GAP_ANALYSIS.md`: the forwarded paths, the task count, the apk version
    floors, and the context-window fallback, which is present.
- **Duplicates replaced by a link.** The request errors (kept in `docs/TROUBLESHOOTING.md`), the
  development commands and the CI list (`CONTRIBUTING.md`), the rollback steps and the alarm
  list (`RUNBOOK.md`).

## Not changed, and why

| Item                                                                                           | Why                                                                                                                                                        |
| ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `request_timeout` accepts a value between 0 and 1, and the message says "between 1 and 600"    | A test asserts that 0.5 is accepted. Tightening it changes behaviour; open decision 46 in `AUDIT.md`                                                       |
| The OCR download has no byte limit while it runs; the size is checked after it                 | A limit needs a streamed download, which LiteLLM's SSRF-safe fetch does not offer. The 20-second deadline bounds it. Decision 47                           |
| `auth0-setup.sh` reads the first 100 applications only, and leaves the Auth0 CLI on the tenant | Cannot be tested without calls to the tenant. Decision 48                                                                                                  |
| `deploy.yml` runs from any branch                                                              | A branch rule belongs to the GitHub environment, which the owner sets up. Decision 49                                                                      |
| Dependabot has no cooldown (`.ncurc.yml` has one day)                                          | Not confirmed for every ecosystem the file lists; a wrong key stops Dependabot without an error in CI. Decision 50                                         |
| `noUncheckedIndexedAccess`                                                                     | 135 errors, 20 of them in `lib/` and `bin/`, each needing a check that cannot fail. `exactOptionalPropertyTypes` conflicts with the types of `aws-cdk-lib` |
| `bump_pins.py` replaces the LiteLLM version string everywhere in the Dockerfile                | It is how the version assert moves with the tag. The Dockerfile has no other use of that string                                                            |
| Long functions (`validateCatalog`, `loadGatewayConfig`, `catalog.validate`, `GatewayService`)  | Each is one list of independent rules read top to bottom. Splitting them moves the rules without making one of them simpler                                |
| Type hints in `scripts/smoke-test.py` and `test/plugin_e2e.py`                                 | pyright passes on the scripts in standard mode; the tests are not type-checked                                                                             |
| CIDR parsing in three places in `lib/config.ts`                                                | The three differ in what they accept (a VPC CIDR, a client CIDR, a subnet inside the VPC)                                                                  |
| No upper bound on `desiredCount` and `maxCount`; `STACK_NAME` is not validated                 | CloudFormation and the service quota refuse a wrong value at deploy. Decision 51                                                                           |

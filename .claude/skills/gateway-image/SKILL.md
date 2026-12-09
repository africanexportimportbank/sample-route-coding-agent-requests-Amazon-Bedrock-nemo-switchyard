---
name: gateway-image
description: Build the pinned afxm-llm-gateway container image and run its in-image tests, the proxy end-to-end test against a mock provider, and the Trivy and pip-audit scans. Use after any change under docker/gateway/ (Dockerfile, start.sh, switchyard_gateway/, requirements).
---

# Gateway image

```bash
podman build --build-context brand=assets/brand -t afxm-llm-gateway:local docker/gateway
podman run --rm --network none --entrypoint python \
  -e REPO_ROOT=/repo -e AWS_REGION=eu-west-1 -e PYTHONDONTWRITEBYTECODE=1 \
  -v "$PWD:/repo:ro" afxm-llm-gateway:local \
  -m unittest discover -s /repo/docker/gateway/tests -v
E2E_CONTAINER_CLI=podman yarn test:proxy
scripts/sanity-check.sh --no-build        # adds Trivy and pip-audit on the built image
```

- The first build compiles Switchyard's Rust bindings and is slow. A new rust image digest invalidates that cache.
- The in-image tests import `switchyard_gateway` from the image, not from the mounted repository: **rebuild after every change to that package**, or the tests run the old code.
- `test:proxy` starts the image with `GATEWAY_SKIP_CATALOG_CHECK=1` because its mock models are not Bedrock models. The stack never sets that variable.
- On podman or Colima, `E2E_TMPDIR` must be a path shared with the VM (the default `.e2e-tmp` in the repository is).

## The wrapper

| File                                                                          | Role                                                         | Host-testable                                 |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------ | --------------------------------------------- |
| `catalog.py`                                                                  | overrides, catalog rules, Gemini and OCR resolution at start | pure functions, `test/python/test_catalog.py` |
| `request_guard.py`                                                            | rejects caller-supplied credentials                          | yes                                           |
| `ocr_guard.py`                                                                | OCR rules: parameters, type, size, pages, URL, access        | yes                                           |
| `metrics.py`                                                                  | `llm_request`, `ocr_request`, `llm_fallback` log lines       | pure functions                                |
| `features.py`                                                                 | optional features from the environment, applied at start     | yes, `test/python/test_features.py`           |
| `model_listing.py`                                                            | what `GET /v1/models` lists for a wildcard group             | the rule is pure; `install` needs LiteLLM     |
| `plugin.py`, `ocr.py`, `configured.py`, `ui_settings.py`, `token_counting.py` | need LiteLLM and Switchyard                                  | in-image tests only                           |

Keep the host-testable modules free of third-party imports. `async_pre_call_hook` must stay defined on `MultiCandidateRouting` itself, or the proxy does not call it. Metric and dimension names must match `lib/observability.ts`. No log line may carry a prompt, a response, a document, or extracted text.

## Pins

Everything in the Dockerfile is pinned by digest or hash. Use the `bump-deps` skill to move pins; a LiteLLM upgrade moves the digest, the version assert, and the CVE patch list together. Trivy fails on a High or Critical finding that has a fix.

## Hard rule

Never run `cdk deploy`, `cdk destroy`, `cdk bootstrap`, or any AWS or Google Cloud create, update, or delete call (Secrets Manager and SSM writes included). Never read `.env.local` or `.env.example`. Deploy and setup commands go in the docs for the owner to run.

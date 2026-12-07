---
name: sanity-check
description: Run every check CI runs for afxm-llm-gateway on this machine (lint, types, Jest, Python tests, offline synth, cfn-lint, image build, in-image tests, proxy test, Trivy, pip-audit, shellcheck). Use before a commit, after a dependency bump, or when asked whether the tree is green.
---

# Sanity check

```bash
scripts/sanity-check.sh              # everything, including the image (slow first build)
scripts/sanity-check.sh --quick      # no container work
scripts/sanity-check.sh --no-build   # test and scan the image that is already built
```

The script keeps going after a failure and ends with one summary: `pass`, `skip`, `FAIL` per check, exit code 1 when any failed.

- On this machine `docker` is a shell alias for podman, which scripts do not see. The script picks podman by itself; set `CONTAINER_CLI` to force one.
- Helper tools (cfn-lint, pip-audit) install once into `~/.cache/afxm-llm-gateway` (`SANITY_CACHE`). On macOS that directory must stay under the home directory so the container VM can read the image archive.
- Nothing in it calls AWS or a model: synth runs against the placeholder account `123456789012`, and the proxy test uses a local mock provider.
- gitleaks runs only when installed; CI always runs it.

## Reporting

Quote the summary block. For a failure, show the failing check's own output, fix the cause, and run the script again. Do not report a check as passed when it was skipped.

When a single check fails, run it alone while fixing it:

| Check                | Command                                                             |
| -------------------- | ------------------------------------------------------------------- |
| One Jest test        | `yarn jest test/unit/routing-config.test.ts -t "name"`              |
| One Python test file | `python3 -m unittest discover -s test/python -p test_catalog.py -v` |
| In-image tests       | see the `gateway-image` skill                                       |
| Synth and cfn-lint   | see the `synth-check` skill                                         |

Never point test discovery at `bench/`: its fixtures fail on purpose.

## Hard rule

Never run `cdk deploy`, `cdk destroy`, `cdk bootstrap`, or any AWS or Google Cloud create, update, or delete call (Secrets Manager and SSM writes included). Never read `.env.local` or `.env.example`. Deploy and setup commands go in the docs for the owner to run.

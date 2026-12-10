---
name: bump-deps
description: Bump every dependency and pinned image of afxm-llm-gateway (npm packages, Yarn, Python pins with hashes, image tags and digests, GitHub Actions, gitleaks) and run the full sanity check. Use when asked to upgrade, bump, or refresh dependencies, images, or pins.
---

# Bump dependencies and images

```bash
scripts/bump-deps.sh --check            # report what would move; changes nothing
scripts/bump-deps.sh                    # bump everything, then scripts/sanity-check.sh
scripts/bump-deps.sh --quick            # same, sanity check without the image
scripts/bump-deps.sh --skip-sanity      # bump only
scripts/bump-deps.sh --litellm v1.113.N # also move the LiteLLM base image
```

Start with `--check` and tell the user what will move before running the real bump.

## What moves

| Area         | Files                                                                                              | How                                                                                                                                     |
| ------------ | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| npm packages | `package.json`, `yarn.lock`                                                                        | `ncu`; `typescript`, `eslint`, `@eslint/js`, `@types/node` stay on their major version (same rule as `.github/dependabot.yml`)          |
| Yarn         | `.yarn/releases`, `.yarnrc.yml`, `packageManager`                                                  | `yarn set version`                                                                                                                      |
| Python pins  | `docker/gateway/requirements-*.in` and `.txt`, maturin in the Dockerfile                           | `scripts/bump_pins.py python`, then `uv pip compile` with hashes                                                                        |
| Images       | `docker/gateway/Dockerfile`, `compose.yaml`, `.github/workflows/ci.yml`, `scripts/sanity-check.sh` | `scripts/bump_pins.py images`: `X.Y.Z` tags move to the newest release with the same suffix, other tags keep their name, digests follow |
| CI           | `.github/workflows/*.yml`                                                                          | `scripts/bump_pins.py ci`: action commits and the gitleaks version with its checksum                                                    |

## What does not move on its own

These need a review, described in CONTRIBUTING.md under "Bumping pinned images and packages". The script lists them under "By hand".

- **LiteLLM base image.** Only with `--litellm <tag>`. Afterwards delete every entry of `requirements-cve-patches.in` that the new base already ships (a stale `--no-deps` pin downgrades a package), and read the wrapper in `docker/gateway/switchyard_gateway/` against the new release: `plugin.py`, `model_listing.py`, `token_counting.py`, `ocr.py`, `ui_settings.py`, `metrics.py`, and the settings `features.py` writes use LiteLLM internals. For a minor version, test the database migration on a copy of old data (CONTRIBUTING.md).
- **Switchyard commit**, with its tarball checksum and the `cargo update --precise` lines.
- **`apk add` version floors.** None at present. If a scan adds one, drop it once the base image ships that version.
- **PostgreSQL major version.** `compose.yaml` follows the RDS engine version in `lib/database.ts`.

## After the bump

1. Read `git diff`. A major npm bump or a new rust image deserves a line in the report.
2. The sanity check must pass in full, image included. A failure at `uv pip check` during the image build means a bumped package needs a newer dependency: add that package to `requirements-cve-patches.in` at the version the check names, and run the bump again.
3. If Trivy or pip-audit reports a new finding, fix it with a pin or a floor; do not add an ignore without the owner's decision in AUDIT.md.
4. Add a CHANGELOG.md line. Commit only when asked.

## Hard rule

Never run `cdk deploy`, `cdk destroy`, `cdk bootstrap`, or any AWS or Google Cloud create, update, or delete call (Secrets Manager and SSM writes included). Never read `.env.local` or `.env.example`. Deploy and setup commands go in the docs for the owner to run.

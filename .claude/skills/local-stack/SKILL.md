---
name: local-stack
description: Run and check the afxm-llm-gateway locally with compose (LiteLLM, Switchyard plugin, PostgreSQL), and inspect its start-up log, Admin UI settings, and OCR endpoint. Use when asked to run, restart, or verify the gateway locally. It calls Amazon Bedrock with the user's credentials, so start it only when asked.
---

# Local stack

The local gateway makes real Bedrock calls and reads `.env.local`. Start it only when the user asks. Never read or print `.env.local`, the master key, or the Auth0 client secret.

```bash
eval "$(aws configure export-credentials --format env)"   # the user's shell credentials
podman compose --env-file .env.local down
podman compose --env-file .env.local up --build --wait
```

- `docker` is an alias for podman here. Use `down` then `up`; `--force-recreate` does not behave the same.
- Bind mounts must sit under the home directory, not `/tmp`.

## What to check

```bash
podman logs afxm-llm-gateway-litellm-1 2>&1 | grep -E 'catalog_(validated|invalid)|ui_settings_applied'
curl -s localhost:4000/health/liveliness
```

The `catalog_validated` line lists the groups, each model with its region (`eu` or `global`), `env_credential_login`, and whether `gemini` and `ocr` are enabled and why not. `catalog_invalid` lists every problem and the container stops.

Authenticated requests: run them inside the container, where the key is already in the environment, so it never reaches the transcript:

```bash
podman exec afxm-llm-gateway-litellm-1 sh -c \
  'python -c "import os,urllib.request as u; r=u.Request(\"http://127.0.0.1:4000/v1/models\", headers={\"Authorization\": \"Bearer \"+os.environ[\"LITELLM_MASTER_KEY\"]}); print(u.urlopen(r).read().decode()[:400])"'
```

`podman exec` with a heredoc needs `-i`. The image's `grep` is BusyBox: no `--include`.

## Features that depend on settings

| Feature                                | Needs                                                                                                                                  |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Admin UI sign-in through Auth0         | the Auth0 client in `.env.local` (`scripts/auth0-setup.sh`, which changes the Auth0 tenant: owner runs it)                             |
| Password sign-in                       | off whenever the Auth0 client is set                                                                                                   |
| Chat page                              | `GATEWAY_UI_SETTINGS` (on by default)                                                                                                  |
| Gemini                                 | a service-account key in `GOOGLE_CREDENTIALS_JSON`                                                                                     |
| OCR (`POST /v1/ocr`, model `afxm-ocr`) | the same key (`OCR_ENABLED` is true by default; `503` without the key, `404` with the flag false); a key or team that lists `afxm-ocr` |

Say plainly what was not exercised: an interactive Auth0 login, Gemini, and OCR cannot be verified without the owner's browser or Google key.

## Hard rule

Never run `cdk deploy`, `cdk destroy`, `cdk bootstrap`, or any AWS or Google Cloud create, update, or delete call (Secrets Manager and SSM writes included). Never read `.env.local` or `.env.example`. Deploy and setup commands go in the docs for the owner to run.

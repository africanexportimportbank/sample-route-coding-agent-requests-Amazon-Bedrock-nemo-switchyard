#!/bin/sh
set -eu
umask 077

# ECS injects the generated suffix. Compose supplies a complete local key.
if [ -n "${LITELLM_MASTER_KEY_SUFFIX:-}" ]; then
  export LITELLM_MASTER_KEY="sk-$LITELLM_MASTER_KEY_SUFFIX"
  unset LITELLM_MASTER_KEY_SUFFIX
fi
: "${LITELLM_MASTER_KEY:?A LiteLLM master key is required}"

# ECS injects the database secret's fields one by one, so the template never
# holds the connection string. The generated password has no characters that
# need URL escaping. Compose supplies DATABASE_URL directly.
if [ -z "${DATABASE_URL:-}" ] && [ -n "${DB_HOST:-}" ]; then
  : "${DB_USERNAME:?DB_USERNAME is required with DB_HOST}"
  : "${DB_PASSWORD:?DB_PASSWORD is required with DB_HOST}"
  export DATABASE_URL="postgresql://${DB_USERNAME}:${DB_PASSWORD}@${DB_HOST}:${DB_PORT:-5432}/${DB_NAME:-litellm}?sslmode=${DB_SSLMODE:-require}"
fi
unset DB_PASSWORD

# An empty optional setting must be absent, not empty: LiteLLM treats an empty
# GENERIC_CLIENT_ID as "SSO is configured", and an empty UI_USERNAME as a login.
for name in GENERIC_CLIENT_ID GENERIC_CLIENT_SECRET GENERIC_AUTHORIZATION_ENDPOINT \
  GENERIC_TOKEN_ENDPOINT GENERIC_USERINFO_ENDPOINT GENERIC_SCOPE GENERIC_USER_ID_ATTRIBUTE \
  GENERIC_ROLE_MAPPINGS_GROUP_CLAIM GENERIC_ROLE_MAPPINGS_ROLES \
  GENERIC_ROLE_MAPPINGS_DEFAULT_ROLE PROXY_LOGOUT_URL PROXY_ADMIN_ID ALLOWED_EMAIL_DOMAINS \
  UI_USERNAME UI_PASSWORD UI_LOGO_PATH UI_LOGO_PATH_DARK LITELLM_FAVICON_URL \
  LITELLM_CORS_ORIGINS LITELLM_LICENSE GOOGLE_CREDENTIALS_JSON VERTEXAI_LOCATION \
  GATEWAY_UI_SETTINGS REDIS_HOST REDIS_PORT REDIS_PASSWORD REDIS_SSL \
  RESPONSE_CACHE_TTL_SECONDS GUARDRAIL_ID GUARDRAIL_VERSION HEALTH_CHECK_INTERVAL_SECONDS \
  REQUEST_LOG_BUCKET LITELLM_LENS_URL LITELLM_LENS_PUBLIC_URL LITELLM_LENS_SERVICE_TOKEN \
  LENS_GATEWAY_SECRET LENS_STORE_CONTENT; do
  eval "value=\${$name:-}"
  if [ -z "$value" ] || [ "$value" = "unset" ]; then unset "$name"; fi
done
unset value

# The deployed logout URL is stored without the Auth0 client ID, which lives in
# Secrets Manager; fill it in here.
case "${PROXY_LOGOUT_URL:-}" in
  *__CLIENT_ID__*)
    export PROXY_LOGOUT_URL="${PROXY_LOGOUT_URL%%__CLIENT_ID__*}${GENERIC_CLIENT_ID:-}${PROXY_LOGOUT_URL#*__CLIENT_ID__}"
    ;;
esac

if [ -n "${LITELLM_CONFIG_TEXT:-}" ]; then
  printf '%s' "$LITELLM_CONFIG_TEXT" > /tmp/litellm.yaml
  export LITELLM_CONFIG=/tmp/litellm.yaml
fi
if [ -n "${SWITCHYARD_CONFIG_TEXT:-}" ]; then
  printf '%s' "$SWITCHYARD_CONFIG_TEXT" > /tmp/switchyard.toml
  export SWITCHYARD_LITELLM_CONFIG=/tmp/switchyard.toml
fi
: "${LITELLM_CONFIG:?Set LITELLM_CONFIG or LITELLM_CONFIG_TEXT to the LiteLLM YAML}"
: "${SWITCHYARD_LITELLM_CONFIG:?Set SWITCHYARD_LITELLM_CONFIG or SWITCHYARD_CONFIG_TEXT to the Switchyard TOML}"
if [ ! -r "$LITELLM_CONFIG" ]; then
  echo "LiteLLM config $LITELLM_CONFIG is missing or not readable by uid $(id -u)" >&2
  exit 1
fi
if [ ! -r "$SWITCHYARD_LITELLM_CONFIG" ]; then
  echo "Switchyard config $SWITCHYARD_LITELLM_CONFIG is missing or not readable by uid $(id -u)" >&2
  exit 1
fi

# Apply GATEWAY_MODEL_<CATALOG_ID> overrides and validate the catalog. A
# catalog that fails a check stops the container here, before LiteLLM starts.
python /app/switchyard-gateway/switchyard_gateway/catalog.py "$LITELLM_CONFIG" /tmp/litellm.resolved.yaml
export LITELLM_CONFIG=/tmp/litellm.resolved.yaml

# The image exposes this port; the ECS target group and Compose map to it.
# Binding all interfaces inside the container is what lets them reach it;
# Compose publishes it on 127.0.0.1 only.
port=4000
exec litellm --config "$LITELLM_CONFIG" --host 0.0.0.0 --port "$port" "$@"

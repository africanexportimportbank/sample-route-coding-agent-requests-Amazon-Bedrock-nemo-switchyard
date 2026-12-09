#!/usr/bin/env bash
# Create or update the Auth0 application that signs admins in to the LiteLLM
# Admin UI, and write its settings to a gitignored env file.
#
#   scripts/auth0-setup.sh --base-url http://localhost:4000 \
#     --base-url https://llm-gateway.poc.afreximbank.net
#
# Idempotent: it looks the application and the role up by name and updates them
# in place. It touches only the application "afxm-llm-gateway-admin" and the
# role named by --admin-role. It never changes another application, a
# connection, an Action, or a tenant setting (branding included).
#
# The client secret goes to the env file (mode 600) and nowhere else: it is not
# printed. With --secret-name the script also stores the client ID and secret
# in AWS Secrets Manager for a deployment; without it, it makes no AWS call.
set -euo pipefail

APP_NAME="afxm-llm-gateway-admin"
TENANT="${AUTH0_TENANT:-portal-uat.eu.auth0.com}"
ENV_FILE=".env.local"
ADMIN_ROLE="LLM_GATEWAY_ADMIN"
DEFAULT_ROLE="internal_user_viewer"
BASE_URLS=()
SECRET_NAME=""

usage() {
  sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'
  cat <<'EOF'

Options:
  --base-url URL     Public base URL of the proxy (PROXY_BASE_URL). Repeat for
                     each environment that signs in through this application.
                     The first one is written to the env file.
  --tenant DOMAIN    Auth0 tenant domain (default portal-uat.eu.auth0.com).
  --env-file PATH    Env file to update (default .env.local; must be gitignored).
  --admin-role NAME  Auth0 role mapped to LiteLLM proxy_admin
                     (default LLM_GATEWAY_ADMIN).
  --secret-name NAME Also store the client ID and secret in AWS Secrets Manager
                     under NAME (for example afxm-llm-gateway/poc/auth0), in
                     AWS_REGION (default eu-west-1) with the credentials of
                     AWS_PROFILE. Creates the secret, or adds a new version.
                     Without this option the script makes no AWS call.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --base-url) BASE_URLS+=("${2%/}"); shift 2 ;;
    --tenant) TENANT="$2"; shift 2 ;;
    --env-file) ENV_FILE="$2"; shift 2 ;;
    --admin-role) ADMIN_ROLE="$2"; shift 2 ;;
    --secret-name) SECRET_NAME="$2"; shift 2 ;;
    -h | --help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done
[ ${#BASE_URLS[@]} -gt 0 ] || BASE_URLS=("${PROXY_BASE_URL:-http://localhost:4000}")

for tool in auth0 jq git; do
  command -v "$tool" >/dev/null || { echo "$tool is required" >&2; exit 1; }
done
for url in "${BASE_URLS[@]}"; do
  [[ "$url" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ || "$url" =~ ^http://(localhost|127\.0\.0\.1)(:[0-9]+)?$ ]] ||
    { echo "--base-url $url must be https://host, or http://localhost for local use" >&2; exit 2; }
done
[[ "$ADMIN_ROLE" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "--admin-role must be letters, digits, _ or -" >&2; exit 2; }
# The secret must never land in a tracked file.
git check-ignore -q "$ENV_FILE" || { echo "$ENV_FILE is not gitignored; refusing to write a secret to it" >&2; exit 1; }

auth0 tenants use "$TENANT" >/dev/null
echo "Tenant: $TENANT"

# Tokens carry the issuer of the tenant's primary custom domain when it has one.
ISSUER_HOST="$(auth0 api get custom-domains 2>/dev/null |
  jq -r '[.[]? | select(.status == "ready")] | (map(select(.primary == true)) + .)[0].domain // empty' || true)"
ISSUER="https://${ISSUER_HOST:-$TENANT}"

callbacks="$(printf '%s\n' "${BASE_URLS[@]}" | jq -R '. + "/sso/callback"' | jq -sc .)"
logout_urls="$(printf '%s\n' "${BASE_URLS[@]}" | jq -R '. + "/ui/"' | jq -sc .)"
origins="$(printf '%s\n' "${BASE_URLS[@]}" | jq -R . | jq -sc .)"
settings="$(jq -nc --arg name "$APP_NAME" --argjson callbacks "$callbacks" \
  --argjson logout "$logout_urls" --argjson origins "$origins" '{
    name: $name,
    description: "Admin UI sign-in for the Afreximbank LLM gateway (LiteLLM generic OIDC SSO)",
    app_type: "regular_web",
    is_first_party: true,
    oidc_conformant: true,
    callbacks: $callbacks,
    allowed_logout_urls: $logout,
    web_origins: $origins,
    grant_types: ["authorization_code", "refresh_token"],
    token_endpoint_auth_method: "client_secret_post",
    jwt_configuration: { alg: "RS256" }
  }')"

client_id="$(auth0 api get clients -q "fields=client_id,name" -q "include_fields=true" -q "per_page=100" |
  jq -r --arg name "$APP_NAME" '[.[] | select(.name == $name)] | if length > 1 then error("more than one application is named " + $name) else (.[0].client_id // empty) end')"
if [ -z "$client_id" ]; then
  client_id="$(auth0 api post clients --data "$settings" | jq -r .client_id)"
  echo "Created application $APP_NAME ($client_id)"
else
  auth0 api patch "clients/$client_id" --data "$settings" >/dev/null
  echo "Updated application $APP_NAME ($client_id)"
fi

role_id="$(auth0 api get roles -q "name_filter=$ADMIN_ROLE" |
  jq -r --arg name "$ADMIN_ROLE" '[.[] | select(.name == $name)][0].id // empty')"
if [ -z "$role_id" ]; then
  role_id="$(auth0 api post roles --data "$(jq -nc --arg name "$ADMIN_ROLE" \
    '{name: $name, description: "Administrators of the Afreximbank LLM gateway (LiteLLM proxy_admin)"}')" | jq -r .id)"
  echo "Created role $ADMIN_ROLE ($role_id)"
else
  echo "Role $ADMIN_ROLE exists ($role_id)"
fi

# Replace the managed lines in the env file; keep everything else as it is.
escaped_issuer="${ISSUER//./\\.}"
tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT
umask 077
managed='^(PROXY_BASE_URL|LITELLM_CORS_ORIGINS|GENERIC_CLIENT_ID|GENERIC_CLIENT_SECRET|GENERIC_AUTHORIZATION_ENDPOINT|GENERIC_TOKEN_ENDPOINT|GENERIC_USERINFO_ENDPOINT|GENERIC_SCOPE|GENERIC_USER_ID_ATTRIBUTE|GENERIC_ROLE_MAPPINGS_GROUP_CLAIM|GENERIC_ROLE_MAPPINGS_ROLES|GENERIC_ROLE_MAPPINGS_DEFAULT_ROLE|PROXY_LOGOUT_URL)='
if [ -f "$ENV_FILE" ]; then grep -Ev "$managed" "$ENV_FILE" >"$tmp" || true; fi
return_to="$(jq -rn --arg url "${BASE_URLS[0]}/ui/" '$url | @uri')"
{
  echo "PROXY_BASE_URL=${BASE_URLS[0]}"
  echo "LITELLM_CORS_ORIGINS=${BASE_URLS[0]}"
  echo "GENERIC_CLIENT_ID=$client_id"
  # Read the secret straight into the file; it is never echoed or logged.
  printf 'GENERIC_CLIENT_SECRET=%s\n' "$(auth0 api get "clients/$client_id" -q "fields=client_secret" -q "include_fields=true" --reveal-secrets | jq -r .client_secret)"
  # The tenant's default audience is another team's API, which this client is
  # (rightly) not granted. Ask for the userinfo audience instead: it needs no
  # grant and yields the token the userinfo endpoint accepts. The audience is
  # always the tenant's canonical domain, not the custom domain.
  echo "GENERIC_AUTHORIZATION_ENDPOINT=$ISSUER/authorize?audience=$(jq -rn --arg a "https://$TENANT/userinfo" '$a | @uri')"
  echo "GENERIC_TOKEN_ENDPOINT=$ISSUER/oauth/token"
  echo "GENERIC_USERINFO_ENDPOINT=$ISSUER/userinfo"
  echo "GENERIC_SCOPE=openid email profile"
  # Auth0 identifies a user by sub; LiteLLM defaults to preferred_username.
  echo "GENERIC_USER_ID_ATTRIBUTE=sub"
  # The tenant's post-login Action puts the user's roles in <issuer>/roles.
  # LiteLLM reads a dotted name as a path, so the dots are escaped.
  echo "GENERIC_ROLE_MAPPINGS_GROUP_CLAIM=$escaped_issuer/roles"
  echo "GENERIC_ROLE_MAPPINGS_ROLES={\"proxy_admin\": [\"$ADMIN_ROLE\"]}"
  echo "GENERIC_ROLE_MAPPINGS_DEFAULT_ROLE=$DEFAULT_ROLE"
  echo "PROXY_LOGOUT_URL=$ISSUER/v2/logout?client_id=$client_id&returnTo=$return_to"
} >>"$tmp"
mv "$tmp" "$ENV_FILE"
chmod 600 "$ENV_FILE"
trap - EXIT
echo "Wrote the Auth0 settings to $ENV_FILE (client secret included; the file is gitignored)."

# The secret value goes from Auth0 to a 0600 file to the AWS CLI (file://), so
# it is in no command line, no log, and no output of this script.
if [ -n "$SECRET_NAME" ]; then
  command -v aws >/dev/null || { echo "aws CLI not found" >&2; exit 1; }
  region="${AWS_REGION:-${AWS_DEFAULT_REGION:-eu-west-1}}"
  payload="$(mktemp)"
  trap 'rm -f "$payload"' EXIT
  auth0 api get "clients/$client_id" -q "fields=client_id,client_secret" -q "include_fields=true" --reveal-secrets |
    jq -c '{client_id, client_secret}' >"$payload"
  if aws secretsmanager describe-secret --region "$region" --secret-id "$SECRET_NAME" >/dev/null 2>&1; then
    aws secretsmanager put-secret-value --region "$region" --secret-id "$SECRET_NAME" \
      --secret-string "file://$payload" >/dev/null
    echo "Added a new version to the secret $SECRET_NAME in $region."
  else
    aws secretsmanager create-secret --region "$region" --name "$SECRET_NAME" \
      --description "Auth0 application $APP_NAME: client ID and secret for the LLM gateway Admin UI" \
      --tags Key=Project,Value=afxm-llm-gateway "Key=Env,Value=${ENV_NAME:-poc}" \
      "Key=Environment,Value=${ENV_NAME:-poc}" \
      --secret-string "file://$payload" >/dev/null
    echo "Created the secret $SECRET_NAME in $region."
  fi
  rm -f "$payload"
  trap - EXIT
fi

enabled="$(auth0 api get "clients/$client_id/connections" 2>/dev/null |
  jq -r '(.connections? // .) | map(.name) | join(", ")' || true)"
cat <<EOF

Callback URLs:   $(jq -r 'join(", ")' <<<"$callbacks")
Logout URLs:     $(jq -r 'join(", ")' <<<"$logout_urls")
Issuer:          $ISSUER
Connections enabled for this application: ${enabled:-none}
Admins:          users with the Auth0 role $ADMIN_ROLE become LiteLLM proxy_admin;
                 everyone else signs in as $DEFAULT_ROLE.

Not done here, on purpose:
  - No connection was enabled or changed. Auth0 enables every connection for a
    new application, customer databases included. Under Applications >
    $APP_NAME > Connections, switch off all but the staff identity provider,
    and set ALLOWED_EMAIL_DOMAINS in $ENV_FILE to the staff e-mail domain.
  - No user was given the role. Assign it with:
      auth0 users roles assign <user-id> --roles $role_id
  - Universal Login branding is tenant-wide and was not changed.

To store the client for a deployment, run this script with --secret-name, or:
  aws secretsmanager create-secret --region eu-west-1 \\
    --name afxm-llm-gateway/<env>/auth0 \\
    --secret-string "\$(jq -nc --arg id "\$(grep '^GENERIC_CLIENT_ID=' $ENV_FILE | cut -d= -f2-)" \\
      --arg secret "\$(grep '^GENERIC_CLIENT_SECRET=' $ENV_FILE | cut -d= -f2-)" \\
      '{client_id: \$id, client_secret: \$secret}')"
  (use put-secret-value --secret-id afxm-llm-gateway/<env>/auth0 if the secret exists)
EOF

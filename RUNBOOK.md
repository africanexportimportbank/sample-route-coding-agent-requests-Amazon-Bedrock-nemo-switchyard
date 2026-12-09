# Runbook

Operations for a deployed gateway. Commands use the `poc` environment in `eu-west-1`; replace the
names for another one. Every command here is for you to run: nothing in this repository runs a
deployment or changes AWS on its own.

```bash
export AWS_REGION=eu-west-1 ENV=poc STACK=AfxmLlmGateway-poc
out() { aws cloudformation describe-stacks --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
CLUSTER=$(out ClusterName) SERVICE=$(out ServiceName)
```

## Where to look first

Resources are named `afxm-llm-gateway-<envName>` (cluster, service, load balancer, database, cache,
dashboard), with a role suffix for security groups, roles, and alarms; secrets and log groups are
under `afxm-llm-gateway/<envName>/`. For the private POC, [DEPLOY.md](DEPLOY.md) lists the outputs,
the update commands (`scripts/build-push.sh`, then `cdk deploy AfxmLlmGateway-poc` with
`-c imageTag=`), and the known issues. A model that times out on Vertex AI there is the VPC route
described under "Known issues", not the gateway.

| Question                               | Where                                                                                                                           |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Is it up?                              | `curl -s "$(out GatewayUrl)/health/liveliness"` and the dashboard (`out DashboardUrl`)                                          |
| What failed for one request?           | Log group `/afxm-llm-gateway/<envName>/litellm`; filter on the `x-litellm-call-id` response header: `{ $.request_id = "<id>" }` |
| Which model answered?                  | Response header `x-litellm-model-name`, or `Model` in the `llm_request` log line                                                |
| Why did a task stop?                   | `aws ecs describe-tasks --cluster $CLUSTER --tasks <task-arn> --query 'tasks[0].stoppedReason'`                                 |
| Why did the container refuse to start? | A `catalog_invalid` line in the log group lists every catalog problem                                                           |

Force a new deployment (tasks re-read every secret and SSM parameter; no downtime with two tasks):

```bash
aws ecs update-service --cluster "$CLUSTER" --service "$SERVICE" --force-new-deployment
aws ecs wait services-stable --cluster "$CLUSTER" --services "$SERVICE"
```

## Rollback

**A bad task definition (configuration, catalog, image).** The service has the ECS deployment
circuit breaker with rollback: a deployment whose tasks fail their health checks is rolled back to
the previous task definition automatically, and `cdk deploy` reports the failure. To roll back by
hand:

```bash
aws ecs describe-services --cluster "$CLUSTER" --services "$SERVICE" \
  --query 'services[0].deployments[].[status,taskDefinition,rolloutState]' --output table
aws ecs list-task-definitions --family-prefix "$(aws ecs describe-services --cluster "$CLUSTER" \
  --services "$SERVICE" --query 'services[0].taskDefinition' --output text | sed 's|.*/||; s|:[0-9]*$||')" \
  --sort DESC --max-items 5
aws ecs update-service --cluster "$CLUSTER" --service "$SERVICE" --task-definition <previous-arn>
```

Then make the repository match what runs: `git revert` the change and `cdk deploy` again, otherwise
the next deployment brings the bad revision back.

**A bad stack change.** Check out the last good commit and deploy it with the same `-c` values.
Review first with `yarn cdk diff`. CloudFormation rolls a failed update back by itself.

**A model that misbehaves.** No code change is needed: point the catalog entry at another EU
profile and redeploy, for example `GATEWAY_MODEL_CLAUDE_SONNET=eu.anthropic.claude-sonnet-5 yarn cdk deploy ...`.
Unset the variable and redeploy to return to the catalog.

**The database.** Schema migrations run when a task starts and only move forward. To go back,
restore the instance to a point in time (7 days are kept) as a new instance, then update the
`host` field of the database secret and force a new deployment. Keys and spend recorded after the
restore point are lost. The instance has deletion protection, and `cdk destroy` leaves a final
snapshot.

## Key rotation

**A user or application key.** In the Admin UI (Virtual Keys), delete the key and create a new
one, or from the admin network:

```bash
curl -sS "$(out GatewayUrl)/key/delete" -H "Authorization: Bearer $MASTER_KEY" \
  -H 'Content-Type: application/json' -d '{"keys": ["<key>"]}'
curl -sS "$(out GatewayUrl)/key/generate" -H "Authorization: Bearer $MASTER_KEY" \
  -H 'Content-Type: application/json' -d '{"key_alias": "<alias>", "models": ["switchyard"]}'
```

**The master key.** The secret holds a suffix; the key is `sk-<suffix>`. LiteLLM reads it at
start, and it also encrypts values LiteLLM stores in the database when no `LITELLM_SALT_KEY` is
set. This deployment stores no model credentials in the database (`store_model_in_db: false`), so
rotating the key does not strand any data.

```bash
aws secretsmanager put-secret-value --secret-id "$(out MasterKeySecretArn)" \
  --secret-string "$(aws secretsmanager get-random-password --exclude-punctuation \
    --password-length 48 --query RandomPassword --output text)"
aws ecs update-service --cluster "$CLUSTER" --service "$SERVICE" --force-new-deployment
```

Until the new tasks replace the old ones, each task accepts the key it started with. Keys issued to
users keep working; they are stored hashed and do not depend on the master key.

**The Auth0 client secret.** Rotate it in Auth0 (Applications > `afxm-llm-gateway-admin` >
Credentials > Rotate), then:

```bash
scripts/auth0-setup.sh --base-url "$(out GatewayUrl)"     # refreshes .env.local, prints the command
aws secretsmanager put-secret-value --secret-id "afxm-llm-gateway/$ENV/auth0" --secret-string '<json from the printed command>'
aws ecs update-service --cluster "$CLUSTER" --service "$SERVICE" --force-new-deployment
```

**The database password.** Change it on the instance and in the secret together, then force a new
deployment:

```bash
TASKDEF=$(aws ecs describe-services --cluster "$CLUSTER" --services "$SERVICE" \
  --query 'services[0].taskDefinition' --output text)
SECRET=$(aws ecs describe-task-definition --task-definition "$TASKDEF" --output text \
  --query "taskDefinition.containerDefinitions[0].secrets[?name=='DB_PASSWORD'].valueFrom" | sed 's/:password::$//')
NEW=$(aws secretsmanager get-random-password --exclude-punctuation --password-length 40 \
  --query RandomPassword --output text)
aws rds modify-db-instance --db-instance-identifier "afxm-llm-gateway-$ENV" \
  --master-user-password "$NEW" --apply-immediately
aws secretsmanager put-secret-value --secret-id "$SECRET" --secret-string "$(aws secretsmanager \
  get-secret-value --secret-id "$SECRET" --query SecretString --output text | jq -c --arg p "$NEW" '.password = $p')"
aws ecs update-service --cluster "$CLUSTER" --service "$SERVICE" --force-new-deployment
```

Running tasks keep their open connections; new connections fail until the instance and the secret
agree, so run the steps together. Keep the password free of punctuation: the start script places
it in a connection URL as it is.

**The Google service-account key (Gemini and OCR).** Create a new key for the service account in Google
Cloud, store it, restart the tasks, then delete the old key in Google Cloud:

```bash
aws secretsmanager put-secret-value --secret-id "$(out GoogleCredentialsSecretArn)" \
  --secret-string file://service-account.json
aws ecs update-service --cluster "$CLUSTER" --service "$SERVICE" --force-new-deployment
```

A value of `{}` turns Gemini and OCR off. A partial or malformed key stops the new tasks at start with a
`catalog_invalid` line, and the deployment rolls back.

**The KMS key** rotates its key material every year without any action.

## Auth0 sign-in problems

| Symptom                                                       | Cause                                                                            | Fix                                                                                                                                                                                                                          |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Callback URL mismatch` on the Auth0 page                     | `PROXY_BASE_URL` is not among the application's callback URLs                    | Run `scripts/auth0-setup.sh --base-url <gateway URL>` (it adds `<url>/sso/callback`); repeat every `--base-url` already in use, because the script sets the whole list                                                       |
| `Client is not authorized to access resource server ...`      | The authorization request used the tenant's default audience, another team's API | `GENERIC_AUTHORIZATION_ENDPOINT` must end with `?audience=https%3A%2F%2F<tenant domain>%2Fuserinfo`; check the SSM parameter and `auth0TenantDomain`                                                                         |
| Signed in, but as a viewer                                    | The user lacks the Auth0 role, or the claim name differs                         | Assign `LLM_GATEWAY_ADMIN`; the claim must be `<issuer>/roles` (`GENERIC_ROLE_MAPPINGS_GROUP_CLAIM`, dots escaped as `\.`). Sign out and in again                                                                            |
| Auth0 accepts the user, the gateway then refuses the sign-in  | `ALLOWED_EMAIL_DOMAINS` excludes the address                                     | Fix the SSM parameter, force a new deployment                                                                                                                                                                                |
| Sign-in page offers customer logins                           | Every connection is enabled for a new Auth0 application                          | Applications > `afxm-llm-gateway-admin` > Connections: keep only the staff identity provider                                                                                                                                 |
| A sixth user cannot sign in                                   | LiteLLM's free SSO limit is five users                                           | Deploy with `-c litellmLicenseSecretName=<secret>`, remove unused users in the UI, or deploy with `-c uiAuth=password`                                                                                                       |
| Error after the Auth0 page, tasks log a timeout to the issuer | The tasks reach Auth0 through the NAT gateway                                    | Check the NAT gateway and the private route tables                                                                                                                                                                           |
| `invalid_client` in the task log                              | The secret `afxm-llm-gateway/<env>/auth0` is stale or malformed                  | It must be `{"client_id": "...", "client_secret": "..."}`; update it, force a new deployment                                                                                                                                 |
| The `/ui/` page returns `404`                                 | Your address is outside `adminCidr`                                              | Connect from the admin network, or redeploy with the right `-c adminCidr`                                                                                                                                                    |
| Nobody can sign in and you need access now                    | Password and master-key sign-in to the UI are off while SSO is configured        | Administer over the API with the master key from `adminCidr` (`/key/generate`, `/user/update`, ...). To get the UI back without Auth0, redeploy with `-c uiAuth=password`: the container then accepts the generated UI login |

To see what Auth0 did for a sign-in, read the tenant log with `auth0 logs list`.

## AccessDenied and other model errors

The task role may call `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on the
catalog's inference profiles and on every EU inference profile of Claude and Nova (the wildcard
groups), and on their foundation models only through those profiles.

| Error in the response or the log                                                                                    | Cause                                                                                                                                           | Fix                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AccessDeniedException ... is not authorized to perform: bedrock:InvokeModel on resource ... inference-profile/...` | The model is not in the catalog the stack was deployed with (for example a `GATEWAY_MODEL_*` value set in the container but not at deploy time) | Set the override in the shell that runs `cdk deploy`; the IAM policy is derived from it                                                                   |
| `AccessDeniedException ... foundation-model/...` in a Region you did not expect                                     | The profile routed to a Region or model the policy does not list                                                                                | Compare with `aws bedrock get-inference-profile --inference-profile-identifier <id>`; the policy allows `eu-*` for the listed model IDs                   |
| `AccessDeniedException: You don't have access to the model with the specified model ID`                             | Model access is not enabled for the account, or the Anthropic use-case form is missing                                                          | Bedrock console > Model access, in `eu-west-1`; run `scripts/preflight.sh`                                                                                |
| `AccessDeniedException` with an explicit deny                                                                       | An organization SCP blocks Bedrock or one of the EU Regions the profile routes to                                                               | The SCP must allow every destination Region of the profile, not only `eu-west-1`                                                                          |
| `ValidationException: Invocation of model ID ... with on-demand throughput isn't supported`                         | A bare model ID was used instead of an inference profile                                                                                        | Catalog models are `eu.` profiles (`global.` only without an EU profile)                                                                                  |
| `ThrottlingException`, the `Throttles` alarm                                                                        | Quota for the profile is exhausted                                                                                                              | The request retries and falls back; ask for a quota increase (Service Quotas > Amazon Bedrock, cross-Region requests and tokens per minute for the model) |
| `400 ... no healthy deployments` for `gemini/<model>`                                                               | Gemini is off: the secret holds `{}`                                                                                                            | Set the service-account key (see "Key rotation")                                                                                                          |
| `403` or `404` from Vertex AI for a Gemini model                                                                    | The service account lacks "Vertex AI User", the API is not enabled, or the model is not offered in `vertexLocation`                             | Fix it in Google Cloud, or pick another model or EU location                                                                                              |
| `404` with `OCR is disabled on this gateway (OCR_ENABLED=false).`                                                   | The stack was deployed with `-c ocrEnabled=false`                                                                                               | Deploy again without it (the default is `true`); OCR also needs the Google key (README, "OCR")                                                            |
| `403` with `This key may not use OCR.`                                                                              | The key and its team do not list `afxm-ocr` by name                                                                                             | Add `afxm-ocr` to the key's or the team's models in the Admin UI                                                                                          |
| `503` with `OCR is not configured on this gateway: no Google service-account key is stored.`                        | The Google secret holds `{}`, so the container removed the entry                                                                                | Store the key and force a new deployment; the start log line `catalog_validated` shows `ocr.enabled` and the reason                                       |
| `400`, `413`, or `415` on `/v1/ocr`                                                                                 | The request broke an OCR rule: unknown parameter, file too large, too many pages, wrong file type, or a document URL that is not public `https` | The message names the rule; limits are `ocrMaxFileMb` and `ocrMaxPages`                                                                                   |
| `401` from the gateway                                                                                              | Missing, wrong, blocked, or over-budget key                                                                                                     | Check the key in the Admin UI                                                                                                                             |
| `400` with `Rejected Request: <field> is not accepted; the gateway signs every call with its task role`             | The request body carries credentials (`api_key`, AWS keys, an `Authorization` header entry)                                                     | Remove them from the request; the gateway never accepts caller credentials                                                                                |
| `404 Not found` (plain text)                                                                                        | The path is not forwarded for your network                                                                                                      | API paths are open to `allowedCidr`; everything else needs `adminCidr`                                                                                    |
| `413`                                                                                                               | The request body is 20 MB or larger                                                                                                             | Send less context                                                                                                                                         |
| `403` from AWS WAF                                                                                                  | Rate limit (2,000 requests per 5 minutes per source address) or a managed rule                                                                  | Check the WAF metrics; many users behind one NAT address share the limit                                                                                  |

## Alarms

| Alarm                            | First steps                                                                                                                                                                                                                             |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Http5xx`                        | Dashboard "Errors by model"; log filter `{ $.status = "failure" }`. Bedrock errors appear with `error_class`, and a failed wildcard call with `ModelGroup` `wildcard`; a spike with unhealthy tasks points at the tasks or the database |
| `Latency`                        | Compare "Latency p95 by model": a slow model, or long agent turns. Raise `latencyAlarmSeconds` if it is the normal workload                                                                                                             |
| `Throttles`                      | See the throttling row above                                                                                                                                                                                                            |
| `FallbackFailures`               | Both the group and its fallbacks failed: usually a regional Bedrock problem or missing model access                                                                                                                                     |
| `DailyCost`                      | Dashboard "Cost by key" and "Cost by team"; set budgets on keys; block a runaway key                                                                                                                                                    |
| `UnhealthyTasks`                 | Stopped-task reason, then the log group. A `catalog_invalid` line means a bad catalog or override                                                                                                                                       |
| `DatabaseCpu`, `DatabaseStorage` | Performance Insights; storage grows with spend logs and autoscales to 100 GiB                                                                                                                                                           |

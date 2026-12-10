# Runbook

Operations for a deployed gateway. Commands use the `poc` environment in `eu-west-1`; replace the
names for another one. Every command here is for you to run: nothing in this repository runs a
deployment or changes AWS on its own.

The names below are those of the current code. The stack `AfxmLlmGateway-poc`, deployed on December
10, 2026 from commit `6fdad28`, has the names of that commit until it is removed: the services
`afxm-llm-gateway-poc` and `afxm-llm-gateway-poc-lens` (one task with both Lens containers), the
containers `litellm`, `lens`, and `clickhouse`, and the log groups `/afxm-llm-gateway/poc/litellm`
and `/afxm-llm-gateway/poc/lens`. The stack outputs (`out ServiceName` below) give the right
service name for either. [DEPLOY_PLAN.md](DEPLOY_PLAN.md) has the move to the environment `poc2`.

```bash
export AWS_REGION=eu-west-1 ENV=poc STACK=AfxmLlmGateway-poc
out() { aws cloudformation describe-stacks --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
CLUSTER=$(out ClusterName) SERVICE=$(out ServiceName)
```

## Where to look first

Resources are named `afxm-llm-gateway-<envName>` (cluster, load balancer, database, cache,
dashboard), with a role suffix for security groups, roles, and alarms; secrets and log groups are
under `afxm-llm-gateway/<envName>/`. The three ECS services are named `llm-gateway`, `llm-lens`,
and `llm-clickhouse`, with no prefix; each has a container of the same name, the task family
`<service>-<envName>`, and the log group `/afxm-llm-gateway/<envName>/<service>`
(`lib/naming.ts`). For the private POC, [DEPLOY.md](DEPLOY.md) lists the outputs,
the update commands (`scripts/build-push.sh`, then `cdk deploy AfxmLlmGateway-poc` with
`-c imageTag=`), and the known issues. A model that times out on Vertex AI there is the VPC route
described under "Known issues", not the gateway. An environment file can set `ENV_FROZEN` (the
`make` targets that write to AWS then refuse it; `envs/poc.sh` does) and `ENV_SHARED_REGISTRY`
(the image repositories are another environment's, so `make deploy` and `make diff` leave the
registry stack out; `envs/poc2.sh` does).

| Question                               | Where                                                                                                                               |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Is it up?                              | `curl -s "$(out GatewayUrl)/health/liveliness"` and the dashboard (`out DashboardUrl`)                                              |
| What failed for one request?           | Log group `/afxm-llm-gateway/<envName>/llm-gateway`; filter on the `x-litellm-call-id` response header: `{ $.request_id = "<id>" }` |
| Which model answered?                  | Response header `x-litellm-model-name`, or `Model` in the `llm_request` log line                                                    |
| Why did a task stop?                   | `aws ecs describe-tasks --cluster $CLUSTER --tasks <task-arn> --query 'tasks[0].stoppedReason'`                                     |
| Why did the container refuse to start? | A `catalog_invalid` line in the log group lists every catalog problem                                                               |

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
Review first with `yarn cdk diff`. CloudFormation rolls a failed update back by itself. Where the
image comes from the ECR repository (`imageTag`, as in the POC), pass that commit's tag: image tags
are immutable, and the repository keeps the last 10 images.

```bash
git checkout <previous commit>
source envs/poc.sh
yarn cdk deploy AfxmLlmGateway-poc "${CDK_CONTEXT[@]}" -c imageTag="$(git rev-parse --short HEAD)"
```

**Auth0 application URLs.** Run `scripts/auth0-setup.sh` again with the previous `--base-url`
values; the script sets the whole list.

**A stack with `dbSnapshotId`.** Keep the value in the environment file for the life of the
database. Without it the template describes an empty database in place of the restored one;
CloudFormation would have to replace the instance, and the fixed identifier makes that update fail
instead. The restored database keeps the KMS key of its snapshot, so that key must outlive it.

**Removing a deployment** is a decision for the owner and is not scripted here. The database has
deletion protection and leaves a final snapshot; the KMS keys, the ECR repository, and the
access-log bucket are retained.

**A model that misbehaves.** No code change is needed: point the catalog entry at another EU
profile and redeploy, for example `GATEWAY_MODEL_CLAUDE_SONNET=eu.anthropic.claude-sonnet-5 yarn cdk deploy ...`.
Unset the variable and redeploy to return to the catalog.

**The database.** Schema migrations run when a task starts and only move forward. To go back,
restore the instance to a point in time (7 days are kept) as a new instance, then update the
`host` field of the database secret and force a new deployment. Keys and spend recorded after the
restore point are lost. The instance has deletion protection, and `cdk destroy` leaves a final
snapshot.

## Replacing an ECS service

The three services have fixed names (`llm-gateway`, `llm-lens`, `llm-clickhouse`). CloudFormation
replaces a resource by creating the new one before it deletes the old one, and two services of one
name cannot exist in a cluster. So a change to a property that needs a replacement fails with
`... already exists`, and the update rolls back. Nothing is interrupted by the failed attempt.

The properties of `AWS::ECS::Service` that need a replacement include: the load-balancer wiring
(`LoadBalancers`: target group, container name, container port; an in-place change is possible only
under conditions CloudFormation documents), `ServiceRegistries` (the Cloud Map registration of
`llm-clickhouse`), `LaunchType`, `SchedulingStrategy`, `Cluster`, and `ServiceName` itself. A new
image, task size, environment, desired count, or task definition revision does not.
`yarn cdk diff` marks such a change with `replace` or `may be replaced`: read the diff first.

To replace a service on purpose, give it a temporary name for one deployment:

1. In `lib/naming.ts`, change the service's entry in `SERVICE_NAMES`, for example
   `gateway: 'llm-gateway-b'`. Make the change that needs the replacement in the same commit.
2. Deploy. CloudFormation creates the service under the temporary name, then deletes the old one.
3. Change the name back, and deploy again: the service is replaced a second time, now under its
   real name.

The task family, the container, and the log group take their name from the same entry, so they
change with it and come back with it; the log group of the temporary name is created and removed.
**The log group of the real name is deleted in step 2, with the service's logs**, and created
empty in step 3: export what must be kept first (CloudWatch Logs, "Export data to Amazon S3").
The snapshot tests (`test/stack/__snapshots__/`) and the naming tests fail for the temporary name;
that is expected for the commit of step 1, which is not merged.

What each replacement interrupts:

- `llm-gateway`: the new service starts its tasks and registers them with the same target group
  before the old service is deleted, so both serve for a short time. Each needs its tasks to fit
  under `global_max_parallel_requests` and the database connections; with one or two tasks they
  do. Not tried on a deployed stack.
- `llm-clickhouse` and `llm-lens`: they run on one instance, and ClickHouse owns the data volume.
  Two ClickHouse tasks cannot run on the instance (its network interfaces are all in use, and the
  data directory has one owner), so the new service cannot start while the old one runs. Set the
  old service's desired count to 0 before the deployment, and expect Lens to be down for the two
  deployments. The gateway keeps serving; spend records that could not be exported in that time
  are not in Lens. Take a cold backup first ("LiteLLM Lens", "Backup").

## The transit gateway attachment

With `transitGatewayId`, the stack attaches its VPC to a transit gateway. The routes to the
networks behind it (`transitGatewayCidrs`) are a second step, because a route to an attachment
that is not `available` cannot be created:

1. Deploy with `transitGatewayRoutes=false` (the default). Synth warns that there is no route yet.
2. For a transit gateway shared from another account without automatic acceptance, its owner
   accepts the attachment (`pendingAcceptance`, then `available`), and makes sure the transit
   gateway's route table has a route to the VPC's CIDR, as do the networks behind it (the VPN).
3. Deploy with `transitGatewayRoutes=true`. Never set it back to false on a serving stack: that
   removes the routes, and the load balancer's answers no longer reach the clients.

```bash
aws ec2 describe-transit-gateway-vpc-attachments \
  --filters Name=tag:Project,Values=afxm-llm-gateway --query 'TransitGatewayVpcAttachments[].[TransitGatewayAttachmentId,State]' --output text
```

Only private ranges (RFC 1918) are accepted in `transitGatewayCidrs`, and none that overlaps the
VPC: a public range routed to the transit gateway is what broke Vertex AI and Auth0 in the shared
VPC (`docs/status.md`).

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

The task role may call `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on what
the catalog names, by ID prefix (the 19 wildcard groups): the EU and `global.` inference profiles
of those prefixes, their foundation models only through those profiles, the in-Region models of
those prefixes in the stack's Region, and the three embedding models by exact ID.
[docs/MODELS.md](docs/MODELS.md#iam-for-these-models) has the statements. The role has no AWS
Marketplace permission. Gemini and OCR run on Vertex AI with the Google key, not under the role.

| Error in the response or the log                                                                                    | Cause                                                                                                                                           | Fix                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AccessDeniedException ... is not authorized to perform: bedrock:InvokeModel on resource ... inference-profile/...` | The model is not in the catalog the stack was deployed with (for example a `GATEWAY_MODEL_*` value set in the container but not at deploy time) | Set the override in the shell that runs `cdk deploy`; the IAM policy is derived from it                                                                                      |
| `AccessDeniedException ... foundation-model/...` in a Region you did not expect                                     | The profile routed to a Region or model the policy does not list                                                                                | Compare with `aws bedrock get-inference-profile --inference-profile-identifier <id>`; the policy allows `eu-*` for the listed model IDs                                      |
| `AccessDeniedException: You don't have access to the model with the specified model ID`                             | Model access is not enabled for the account, or the Anthropic use-case form is missing                                                          | Bedrock console > Model access, in `eu-west-1`; run `scripts/preflight.sh`                                                                                                   |
| `AccessDeniedException` with an explicit deny                                                                       | An organization SCP blocks Bedrock or one of the EU Regions the profile routes to                                                               | The SCP must allow every destination Region of the profile, not only `eu-west-1`                                                                                             |
| `ValidationException: Invocation of model ID ... with on-demand throughput isn't supported`                         | A bare model ID was used instead of an inference profile                                                                                        | Use the model's inference profile ID: `eu.`, or `global.` only without an EU profile. Only the in-Region models of the catalog are called by bare ID                         |
| `ThrottlingException`, the `Throttles` alarm                                                                        | Quota for the profile is exhausted                                                                                                              | The request retries and falls back; ask for a quota increase (Service Quotas > Amazon Bedrock, cross-Region requests and tokens per minute for the model)                    |
| `400 ... no healthy deployments` for `gemini/<model>`                                                               | Gemini is off: the secret holds `{}`                                                                                                            | Set the service-account key (see "Key rotation")                                                                                                                             |
| `403` or `404` from Vertex AI for a Gemini model                                                                    | The service account lacks "Vertex AI User", the API is not enabled, or the model is not offered in the location it was called in                | A pinned Gemini model carries its location in the catalog; any other name goes to `vertexLocation`. [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md#requests) has the rows |

Errors the gateway or the load balancer answers itself (`401`, the `400` for caller credentials,
the plain-text `404`, `413`, the AWS WAF `403`, and every `/v1/ocr` error) are in
[docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md#requests).

## LiteLLM Lens

Only with `enableLens=true`. Deployed to the POC on December 10, 2026; the commands below were not run against it.
[docs/lens.md](docs/lens.md) has the design, and `docs/deploy-plan-lens.md` the plan of that deployment.
The names are those of the current code (two services); the old `poc` stack has one service,
`afxm-llm-gateway-poc-lens`, and one log group, `/afxm-llm-gateway/poc/lens`.

| Question                     | Where to look                                                                                                                                                                                   |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Is Lens connected?           | `GET /lens/service` with an administrator key: `connected`, `status.storage_ready`, `status.credentials_ready` are true                                                                         |
| Are the tasks running?       | ECS services `llm-lens` and `llm-clickhouse` in the gateway's cluster; target group `afxm-llm-gateway-<envName>-lens` (health check `/health/ready`)                                            |
| Logs                         | Log groups `/afxm-llm-gateway/<envName>/llm-lens` and `/afxm-llm-gateway/<envName>/llm-clickhouse`                                                                                              |
| Lens cannot reach ClickHouse | Lens uses `llm-clickhouse.<envName>.afxm-llm-gateway.internal:8123` (AWS Cloud Map). Check that `llm-clickhouse` runs one healthy task; the Lens container restarts by itself until it connects |
| A shell on the instance      | Session Manager (`aws ssm start-session --target <instance>`). There is no SSH key and no inbound rule                                                                                          |
| `/v1/traces` answers `403`   | Agent traces are off (`lensStoreContent=false`). That is the default, and an owner decision                                                                                                     |
| Lens page says unavailable   | The task is not healthy, or the gateway cannot resolve or reach `https://<domainName>:4318`                                                                                                     |
| Lens cannot list models      | Lens calls `PROXY_BASE_URL` from inside the VPC. Check that the name resolves there, and the key `lens-models-...` in Virtual Keys                                                              |

**Limits of Lens's own model calls.** The key `lens-models-<12 hex>` gets the default key limits.
Change its budget, rate limits, or models in the Admin UI, Virtual Keys. Deleting the key stops
Lens's model calls; the gateway does not create it again while a deleted key of that name exists.

**Retention.** Lens deletes its data after `lensRetentionDays` (default 14): every table has that
time-to-live. Change the context key and deploy. ClickHouse's own system logs are kept one day.

**Backup.** Amazon Data Lifecycle Manager takes a snapshot of the Lens volumes every day at 01:00
UTC and keeps seven. The snapshots are taken while ClickHouse runs, so they are crash-consistent.
For a clean copy before a risky change, stop both tasks first, Lens before ClickHouse, and start
them in the reverse order:

```bash
aws ecs update-service --cluster afxm-llm-gateway-<envName> --service llm-lens --desired-count 0
aws ecs update-service --cluster afxm-llm-gateway-<envName> --service llm-clickhouse --desired-count 0
aws ecs wait services-stable --cluster afxm-llm-gateway-<envName> --services llm-clickhouse
aws ec2 create-snapshot --volume-id <data volume> --description "lens cold backup"
aws ecs update-service --cluster afxm-llm-gateway-<envName> --service llm-clickhouse --desired-count 1
aws ecs update-service --cluster afxm-llm-gateway-<envName> --service llm-lens --desired-count 1
```

Keep the four secrets under `afxm-llm-gateway/<envName>/lens/` with the snapshot: the ClickHouse
password is set at the first start of an empty volume and must match the restored data.

**Restore, or a new instance.** The data volume is not deleted with the instance. To bring the
data to a new instance, deploy with `-c lensDataSnapshotId=snap-...`: the new volume is created
from that snapshot. A new `lensAmiId` replaces the instance, so take a cold backup first and pass
its snapshot in the same deployment. The instance has termination protection; turn it off before
a deployment that replaces or removes it.

**Rotation of the Lens secrets.** `service-token` and `gateway-secret` are read at start by both
sides: put a new value, then force a new deployment of `llm-gateway` and of `llm-lens`. Do not change `clickhouse-password` in Secrets Manager alone: change the password of the
ClickHouse user `lens` first.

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

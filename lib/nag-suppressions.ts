import * as cdk from 'aws-cdk-lib';
import type { IConstruct } from 'constructs';
import { bedrockInvokeResources } from './bedrock-policy';
import type { GatewayStack } from './gateway-stack';
import { REQUEST_LOG_PREFIX } from './request-log';

/**
 * cdk-nag (AwsSolutions pack) findings this stack accepts, each with the
 * reason. AUDIT.md lists the same items with their severity.
 */
export function acknowledgeKnownFindings(stack: GatewayStack): void {
  const ack = (scope: IConstruct, id: string, reason: string) =>
    cdk.Validations.of(scope).acknowledge({ id, reason });

  if (!stack.network.imported) {
    ack(
      stack.network.vpc,
      'CloudFormation-Validate::W3010',
      'The two Availability Zones are named (<region>a and <region>b) so that synth needs no ' +
        'AWS lookup. Every commercial EU Region has both.',
    );
  }
  for (const subnet of stack.network.ownSubnets) {
    ack(
      subnet,
      'CloudFormation-Validate::W3010',
      'A subnet added to an existing VPC is placed in the zone the operator names ' +
        '(privateSubnetAzs), next to the existing subnet of the load balancer in that zone. ' +
        'Fn::GetAZs could pick another zone, and a lookup would need AWS credentials at synth.',
    );
  }
  for (const endpoint of stack.network.interfaceEndpoints) {
    ack(
      endpoint,
      'AwsSolutions-EC23',
      'The endpoint security group allows 443 from the VPC CIDR only; cdk-nag cannot ' +
        'evaluate the intrinsic Fn::GetAtt reference to that CIDR.',
    );
  }
  const noRotation =
    'LiteLLM reads this secret only at start, so rotation needs a new deployment of the ' +
    'service. RUNBOOK.md describes the manual rotation; no rotation Lambda is deployed.';
  ack(stack.gateway.masterKeySecret, 'AwsSolutions-SMG4', noRotation);
  ack(stack.database, 'AwsSolutions-SMG4', noRotation);
  ack(
    stack.gateway.googleCredentialsSecret,
    'AwsSolutions-SMG4',
    'A Google service-account key is rotated in Google Cloud, then stored here by an operator.',
  );
  if (stack.gateway.uiLoginSecret) {
    ack(stack.gateway.uiLoginSecret, 'AwsSolutions-SMG4', noRotation);
  }
  if (stack.cache) {
    ack(
      stack.cache.authSecret,
      'AwsSolutions-SMG4',
      'The AUTH token is set on the cache by CloudFormation and read by LiteLLM at start, so ' +
        'rotation is a new deployment of both; no rotation Lambda is deployed.',
    );
    ack(
      stack.cache,
      'AwsSolutions-AEC4',
      'The cache holds rate-limit, budget, and spend counters, and with responseCacheTtlSeconds ' +
        'chat answers for at most an hour. LiteLLM falls back to in-memory counters and to ' +
        'the model while the single node is replaced, so a replica is not paid for.',
    );
  }
  ack(
    stack.database.instance,
    'AwsSolutions-RDS11',
    'The instance is not publicly accessible, sits in the database subnets, and accepts ' +
      'connections from the task security group only; a non-default port adds nothing there.',
  );
  if (!stack.config.dbMultiAz) {
    ack(
      stack.database.instance,
      'AwsSolutions-RDS3',
      'dbMultiAz=false was chosen for this environment. Keys, teams, and spend records are ' +
        'unavailable during an Availability Zone outage; model calls with a cached key continue.',
    );
  }
  if (stack.gateway.accessLogBucket) {
    ack(
      stack.gateway.accessLogBucket,
      'AwsSolutions-S1',
      'This bucket is the log destination: it holds the load balancer access logs. ' +
        'Logging its own access would need a second log bucket.',
    );
  }
  if (stack.requestLog) {
    ack(
      stack.requestLog.bucket,
      'AwsSolutions-S1',
      'This bucket is a log destination: it holds one metadata record per gateway request. ' +
        'Logging its own access would need a second log bucket; CloudTrail data events can ' +
        'cover it when an audit needs them.',
    );
    const bucketId = stack.getLogicalId(
      stack.requestLog.bucket.node.defaultChild as cdk.CfnElement,
    );
    ack(
      stack.taskRole,
      `AwsSolutions-IAM5[Resource::<${bucketId}.Arn>/${REQUEST_LOG_PREFIX}/*]`,
      'The task role writes one object per request under the requests/ prefix of the ' +
        'request-log bucket; the object keys are not known in advance. It has s3:PutObject ' +
        'only: it cannot read, list, or delete.',
    );
  }
  if (stack.lens) {
    for (const secret of [
      stack.lens.serviceTokenSecret,
      stack.lens.gatewaySecret,
      stack.lens.adminTokenSecret,
      stack.lens.clickhousePasswordSecret,
    ]) {
      ack(
        secret,
        'AwsSolutions-SMG4',
        'Lens and the gateway read these secrets only at start, and ClickHouse sets its ' +
          'password at first start, so rotation is an operator procedure (RUNBOOK.md); no ' +
          'rotation Lambda is deployed.',
      );
    }
    ack(
      stack.lens.instance,
      'CloudFormation-Validate::W9010',
      'The image of the Lens instance is pinned on purpose (lensAmiId): a new image replaces ' +
        'the instance, so it changes only when the operator changes it.',
    );
    ack(
      stack.lens.instance,
      'CloudFormation-Validate::W3010',
      'The Lens instance is placed in the zone of the first task subnet, which is named in ' +
        'the configuration; its data volume lives in that zone.',
    );
    for (const task of [stack.lens.taskDefinition, stack.lens.clickhouseTaskDefinition]) {
      ack(
        task,
        'AwsSolutions-ECS2',
        'The plain environment of the Lens and ClickHouse tasks carries only non-secret values: ' +
          'the mode, the public address, the ClickHouse host, user, and database names, the ' +
          'retention in days, and the Region. The four credentials come from Secrets Manager ' +
          'through the Secrets field.',
      );
      ack(
        task,
        'AwsSolutions-IAM5[Resource::*]',
        'ecr:GetAuthorizationToken, which the execution role needs to pull its image from ' +
          'Amazon ECR, only supports the * resource.',
      );
    }
    ack(
      stack.lens.instanceRole,
      `AwsSolutions-IAM4[Policy::arn:${cdk.Token.isUnresolved(stack.partition) ? '<AWS::Partition>' : stack.partition}:iam::aws:policy/service-role/AmazonEC2ContainerServiceforEC2Role]`,
      'The policy AWS maintains for an instance that runs the Amazon ECS agent. The agent ' +
        'needs every action in it, and AWS adds the ones a new agent release needs.',
    );
    ack(
      stack.lens.instanceRole,
      `AwsSolutions-IAM4[Policy::arn:${cdk.Token.isUnresolved(stack.partition) ? '<AWS::Partition>' : stack.partition}:iam::aws:policy/AmazonSSMManagedInstanceCore]`,
      'Session Manager is the only way onto the Lens instance (no SSH key, no inbound rule); ' +
        'this is the policy AWS maintains for the Systems Manager agent.',
    );
    ack(
      stack.lens.snapshotRole,
      `AwsSolutions-IAM4[Policy::arn:${cdk.Token.isUnresolved(stack.partition) ? '<AWS::Partition>' : stack.partition}:iam::aws:policy/service-role/AWSDataLifecycleManagerServiceRole]`,
      'The policy AWS maintains for Amazon Data Lifecycle Manager to create, tag, and delete ' +
        'the snapshots of its policies.',
    );
  }
  ack(
    stack.gateway.taskDefinition,
    'AwsSolutions-ECS2',
    'The plain environment carries only non-secret values: LITELLM_CONFIG_TEXT and ' +
      'SWITCHYARD_CONFIG_TEXT (the model catalog and the routing profile), AWS_REGION, ' +
      'LITELLM_LOG, JSON_LOGS, LITELLM_LOCAL_MODEL_COST_MAP, DB_NAME, the guardrail ID and ' +
      'version, the request-log bucket name, and any ' +
      'GATEWAY_MODEL_<CATALOG_ID> override. Keys, passwords, and the Auth0 client come from ' +
      'Secrets Manager, and the per-environment settings from SSM, through the Secrets field.',
  );
  ack(
    stack.gateway.taskDefinition,
    'AwsSolutions-IAM5[Resource::*]',
    'ecr:GetAuthorizationToken, which the execution role needs to pull the gateway image ' +
      'from Amazon ECR, only supports the * resource.',
  );

  // Build each ID from the values cdk-nag sees in the template. With a concrete
  // env, cdk.json's @aws-cdk/core:enablePartitionLiterals renders the partition
  // as a literal (aws); without it the partition stays the AWS::Partition token.
  const region = cdk.Token.isUnresolved(stack.region) ? '<AWS::Region>' : stack.region;
  const account = cdk.Token.isUnresolved(stack.account) ? '<AWS::Account>' : stack.account;
  const partition = cdk.Token.isUnresolved(stack.partition) ? '<AWS::Partition>' : stack.partition;
  const wildcardArns = bedrockInvokeResources(
    stack.litellm.models.map((m) => m.model).filter((model) => model.startsWith('bedrock/')),
    region,
    account,
    partition,
  ).filter((arn) => arn.includes('*'));
  for (const arn of wildcardArns) {
    // `...claude-*`, `...gpt-*`: the wildcard groups of the catalog (BEDROCK_WILDCARDS).
    if (arn.endsWith('*')) {
      ack(
        stack.taskRole,
        `AwsSolutions-IAM5[Resource::${arn}]`,
        'The catalog serves each allowed Bedrock family through one wildcard group per ID ' +
          'prefix (BEDROCK_WILDCARDS in lib/routing-config.ts, for example ' +
          'bedrock/eu.anthropic.claude-*), so the role may invoke every inference profile, or ' +
          'every in-Region model, under those prefixes. A foundation model behind a profile ' +
          'is reachable only through such a profile (bedrock:InferenceProfileArn condition). ' +
          'No other vendor and no us.* profile is granted, and an embedding model only by its ' +
          'exact ID (EMBEDDING_MODELS).',
      );
      continue;
    }
    ack(
      stack.taskRole,
      `AwsSolutions-IAM5[Resource::${arn}]`,
      'A cross-Region inference profile routes to its foundation model in other Regions of ' +
        'its geography, so the Region is a pattern (eu-* for the EU profiles). The model ID ' +
        'is exact, and the statement is conditioned on bedrock:InferenceProfileArn, so the ' +
        'role reaches the model only through a catalog profile.',
    );
  }
}

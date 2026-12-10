import * as cdk from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { bedrockInvokeGrant } from '../../lib/bedrock-policy';
import type { GatewayConfig } from '../../lib/config';
import { POSTGRES_VERSION } from '../../lib/database';
import {
  API_PATHS,
  EXTRA_API_PATHS,
  OCR_PATHS,
  BRAND_ICON_PATH,
  BRAND_LOGO_PATH,
  CLIENT_ID_PLACEHOLDER,
  LITELLM_SURFACE_FLAGS,
  UNSET,
} from '../../lib/gateway-service';
import { GatewayStack, type GatewayStackProps } from '../../lib/gateway-stack';
import { CONTENT_FILTERS, MASKED_ENTITIES } from '../../lib/guardrail';
import { REQUEST_LOG_DAYS, REQUEST_LOG_PREFIX } from '../../lib/request-log';
import { FAMILY_NAMES, METRIC_NAMESPACE, OCR_REGIONS } from '../../lib/observability';
import {
  BEDROCK_WILDCARDS,
  CATALOG_PATH,
  catalogEntries,
  EMBEDDING_MODELS,
  loadLiteLLMConfig,
  OPEN_PREFIX,
} from '../../lib/routing-config';
import { MAX_REQUEST_BYTES, OVERSIZE_CONTENT_LENGTH } from '../../lib/waf';
import {
  ACCOUNT,
  AUTH0,
  CERTIFICATE_ARN,
  certArnConfig,
  HOSTED_ZONE_CONTEXT,
  httpConfig,
  httpsConfig,
  REGION,
} from './helpers';

const STACK_NAME = 'TestStack';
const ALLOWED_CIDR = '203.0.113.0/24';
const ADMIN_CIDR = '203.0.113.16/28';

type Props = Partial<Omit<GatewayStackProps, 'config'>>;

/** The stack, with no GATEWAY_MODEL_* variable read from the developer's shell. */
function synthStack(config: GatewayConfig = httpConfig, props: Props = {}): GatewayStack {
  const app = new cdk.App({ context: HOSTED_ZONE_CONTEXT });
  return new GatewayStack(app, STACK_NAME, {
    config,
    env: { account: ACCOUNT, region: REGION },
    modelOverrideEnv: {},
    ...props,
  });
}

const templates = new Map<string, Template>();
/** Synthesize once per configuration; the templates are read-only. */
function synth(config: GatewayConfig = httpConfig, props: Props = {}): Template {
  const key = JSON.stringify([config, props]);
  let template = templates.get(key);
  if (!template) {
    template = Template.fromStack(synthStack(config, props));
    templates.set(key, template);
  }
  return template;
}

const VARIANTS = [
  ['HTTP', httpConfig, 80],
  ['HTTPS', httpsConfig, 443],
  ['HTTPS with an existing certificate', certArnConfig, 443],
] as const;

/** Render a CloudFormation value to text; references become `${LogicalId}`. */
function render(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(render).join(',');
  if (typeof value === 'object' && value !== null) {
    const node = value as Record<string, unknown>;
    if (typeof node.Ref === 'string') {
      const pseudo: Record<string, string> = {
        'AWS::Partition': 'aws',
        'AWS::Region': REGION,
        'AWS::AccountId': ACCOUNT,
        'AWS::StackName': STACK_NAME,
      };
      return pseudo[node.Ref] ?? `\${${node.Ref}}`;
    }
    if (Array.isArray(node['Fn::Join'])) {
      const [separator, parts] = node['Fn::Join'] as [string, unknown[]];
      return parts.map(render).join(separator);
    }
    if (Array.isArray(node['Fn::GetAtt'])) {
      return `\${${(node['Fn::GetAtt'] as string[]).join('.')}}`;
    }
    // Any other intrinsic (Fn::Select, Fn::Split): an opaque placeholder.
    const [intrinsic] = Object.keys(node);
    if (intrinsic?.startsWith('Fn::')) return `\${${intrinsic}}`;
  }
  return JSON.stringify(value);
}
const renderAll = (value: unknown): string[] => [value].flat().map(render);

interface Resource {
  Type: string;
  Properties: Record<string, unknown>;
  DeletionPolicy?: string;
  UpdateReplacePolicy?: string;
  DependsOn?: string[];
}
function resources(template: Template, type: string): Record<string, Resource> {
  return template.findResources(type) as Record<string, Resource>;
}
function only(template: Template, type: string): [string, Resource] {
  const found = Object.entries(resources(template, type));
  expect(found).toHaveLength(1);
  return found[0];
}

interface PolicyStatement {
  Sid?: string;
  Effect: string;
  Action: string | string[];
  Resource: unknown;
  Condition?: Record<string, Record<string, unknown>>;
  Principal?: unknown;
}
function policyStatements(template: Template, id?: RegExp): PolicyStatement[] {
  return Object.entries(resources(template, 'AWS::IAM::Policy'))
    .filter(([logicalId]) => !id || id.test(logicalId))
    .flatMap(
      ([, policy]) =>
        (policy.Properties.PolicyDocument as { Statement: PolicyStatement[] }).Statement,
    );
}
const isBedrock = (statement: PolicyStatement) =>
  [statement.Action].flat().some((action) => action.startsWith('bedrock:'));

interface ContainerDefinition {
  Name: string;
  Environment?: { Name: string; Value: unknown }[];
  Secrets?: { Name: string; ValueFrom: unknown }[];
  PortMappings?: { ContainerPort: number }[];
  DependsOn?: unknown[];
  HealthCheck?: { Command: string[]; StartPeriod: number };
  Essential?: boolean;
  LogConfiguration?: { LogDriver: string; Options: Record<string, unknown> };
}
function containers(template: Template): Record<string, ContainerDefinition> {
  const [, taskDefinition] = only(template, 'AWS::ECS::TaskDefinition');
  const definitions = taskDefinition.Properties.ContainerDefinitions as ContainerDefinition[];
  return Object.fromEntries(definitions.map((c) => [c.Name, c]));
}
/** Plain environment of the LiteLLM container. */
function environment(template: Template): Record<string, unknown> {
  return Object.fromEntries(
    (containers(template)['llm-gateway'].Environment ?? []).map((e) => [e.Name, e.Value]),
  );
}
/** Secrets of the LiteLLM container: name to rendered source. */
function secrets(template: Template): Record<string, string> {
  return Object.fromEntries(
    (containers(template)['llm-gateway'].Secrets ?? []).map((s) => [s.Name, render(s.ValueFrom)]),
  );
}
/** SSM settings: variable name (last path segment) to value. */
function parameters(template: Template, envName = 'test'): Record<string, string> {
  return Object.fromEntries(
    Object.values(resources(template, 'AWS::SSM::Parameter')).map((p) => {
      const name = p.Properties.Name as string;
      expect(name.startsWith(`/afxm-llm-gateway/${envName}/`)).toBe(true);
      expect(p.Properties.Type).toBe('String');
      return [name.split('/').pop()!, p.Properties.Value as string];
    }),
  );
}
type Outputs = Record<string, { Value: unknown; Description?: string }>;
const outputs = (template: Template) => template.toJSON().Outputs as Outputs;

const SETTINGS = [
  ...Object.keys(LITELLM_SURFACE_FLAGS),
  'PROXY_BASE_URL',
  'LITELLM_CORS_ORIGINS',
  'GATEWAY_UI_SETTINGS',
  'UI_LOGO_PATH',
  'LITELLM_FAVICON_URL',
  'VERTEXAI_LOCATION',
  'OCR_ENABLED',
  'OCR_VERTEX_LOCATION',
  'OCR_MAX_FILE_MB',
  'OCR_MAX_PAGES',
  'RESPONSE_CACHE_TTL_SECONDS',
  'HEALTH_CHECK_INTERVAL_SECONDS',
];
const SSO_SETTINGS = [
  'GENERIC_AUTHORIZATION_ENDPOINT',
  'GENERIC_TOKEN_ENDPOINT',
  'GENERIC_USERINFO_ENDPOINT',
  'GENERIC_SCOPE',
  'AUTO_REDIRECT_UI_LOGIN_TO_SSO',
  'GENERIC_USER_ID_ATTRIBUTE',
  'GENERIC_ROLE_MAPPINGS_GROUP_CLAIM',
  'GENERIC_ROLE_MAPPINGS_ROLES',
  'GENERIC_ROLE_MAPPINGS_DEFAULT_ROLE',
  'ALLOWED_EMAIL_DOMAINS',
  'PROXY_LOGOUT_URL',
];
const STORED_SECRETS = [
  'LITELLM_MASTER_KEY_SUFFIX',
  'DB_HOST',
  'DB_PORT',
  'DB_USERNAME',
  'DB_PASSWORD',
  'GOOGLE_CREDENTIALS_JSON',
];

describe('GatewayStack network', () => {
  const template = synth();

  test('creates a VPC with public, private, and isolated subnets in two named zones', () => {
    template.resourceCountIs('AWS::EC2::VPC', 1);
    template.resourceCountIs('AWS::EC2::NatGateway', 1);
    const subnets = Object.entries(resources(template, 'AWS::EC2::Subnet'));
    expect(subnets).toHaveLength(6);
    for (const tier of ['public', 'private', 'data']) {
      const zones = subnets
        .filter(([id]) => id.includes(`${tier}Subnet`))
        .map(([, subnet]) => subnet.Properties.AvailabilityZone);
      expect(zones).toEqual([`${REGION}a`, `${REGION}b`]);
    }
    for (const [id, subnet] of subnets) {
      // No subnet hands out public addresses: the NAT gateway and the load balancer bring their own.
      expect([id, subnet.Properties.MapPublicIpOnLaunch]).toEqual([id, false]);
    }
    // Isolated: the database subnets have no route out of the VPC.
    const routes = Object.keys(resources(template, 'AWS::EC2::Route'));
    expect(routes.filter((id) => id.includes('dataSubnet'))).toEqual([]);
    expect(routes.filter((id) => id.includes('privateSubnet'))).toHaveLength(2);
  });

  test('needs no Availability Zone lookup, so synth makes no AWS call', () => {
    const stack = synthStack();
    expect(stack.availabilityZones).toEqual(['eu-west-1a', 'eu-west-1b']);
    const assembly = cdk.App.of(stack)!.synth();
    expect(assembly.manifest.missing ?? []).toEqual([]);
  });

  test('keeps AWS traffic on interface endpoints in the private subnets', () => {
    const endpoints = Object.values(resources(template, 'AWS::EC2::VPCEndpoint'));
    const interfaces = endpoints.filter((e) => e.Properties.VpcEndpointType === 'Interface');
    expect(interfaces.map((e) => e.Properties.ServiceName).sort()).toEqual(
      ['bedrock-runtime', 'ecr.api', 'ecr.dkr', 'logs', 'secretsmanager', 'ssm', 'sts'].map(
        (service) => `com.amazonaws.${REGION}.${service}`,
      ),
    );
    for (const endpoint of interfaces) {
      expect(endpoint.Properties.PrivateDnsEnabled).toBe(true);
      const subnetIds = renderAll(endpoint.Properties.SubnetIds);
      expect(subnetIds).toHaveLength(2);
      for (const subnet of subnetIds) expect(subnet).toMatch(/privateSubnet/);
    }
    const gateways = endpoints.filter((e) => e.Properties.VpcEndpointType === 'Gateway');
    expect(gateways.map((e) => render(e.Properties.ServiceName))).toEqual([
      `com.amazonaws.${REGION}.s3`,
    ]);
    expect(endpoints).toHaveLength(8);
  });

  test('endpoint security groups accept HTTPS from the VPC only', () => {
    const groups = Object.entries(resources(template, 'AWS::EC2::SecurityGroup')).filter(([id]) =>
      /^NetworkVpc.+SecurityGroup/.test(id),
    );
    expect(groups).toHaveLength(7);
    for (const [, group] of groups) {
      expect(group.Properties.SecurityGroupIngress).toEqual([
        expect.objectContaining({
          CidrIp: { 'Fn::GetAtt': [expect.stringMatching(/^NetworkVpc/), 'CidrBlock'] },
          FromPort: 443,
          ToPort: 443,
          IpProtocol: 'tcp',
        }),
      ]);
    }
  });

  test('records rejected traffic in an encrypted flow log', () => {
    const [, flowLog] = only(template, 'AWS::EC2::FlowLog');
    expect(flowLog.Properties).toEqual(
      expect.objectContaining({
        ResourceType: 'VPC',
        TrafficType: 'REJECT',
        LogDestinationType: 'cloud-watch-logs',
        LogGroupName: { Ref: expect.stringMatching(/^NetworkFlowLogs/) as string },
      }),
    );
  });
});

describe('GatewayStack encryption and logs', () => {
  const template = synth();
  const [keyId, key] = only(template, 'AWS::KMS::Key');
  const keyArn = { 'Fn::GetAtt': [keyId, 'Arn'] };

  test('creates one customer managed key that rotates and outlives the stack', () => {
    expect(key.Properties.EnableKeyRotation).toBe(true);
    expect(key.DeletionPolicy).toBe('Retain');
    expect(key.UpdateReplacePolicy).toBe('Retain');
  });

  test('lets CloudWatch Logs and CloudWatch alarms use the key, each with a condition', () => {
    const statements = (key.Properties.KeyPolicy as { Statement: PolicyStatement[] }).Statement;
    const logs = statements.find((s) => s.Sid === 'AllowCloudWatchLogsToUseTheKey');
    expect(logs?.Principal).toEqual({ Service: `logs.${REGION}.amazonaws.com` });
    expect(render(logs?.Condition?.ArnLike['kms:EncryptionContext:aws:logs:arn'])).toBe(
      `arn:aws:logs:${REGION}:${ACCOUNT}:log-group:*`,
    );
    const alarms = statements.find((s) => s.Sid === 'AllowCloudWatchAlarmsToUseTheKey');
    expect(alarms?.Principal).toEqual({ Service: 'cloudwatch.amazonaws.com' });
    expect(alarms?.Condition).toEqual({ StringEquals: { 'aws:SourceAccount': ACCOUNT } });
    // No statement opens the key to every principal.
    for (const statement of statements) {
      expect(statement.Principal).not.toBe('*');
      expect(statement.Principal).not.toEqual({ AWS: '*' });
    }
  });

  test('every log group has the three-month retention and the key', () => {
    const groups = Object.entries(resources(template, 'AWS::Logs::LogGroup'));
    expect(groups.map(([id]) => id.replace(/[0-9A-F]{8}$/, '')).sort()).toEqual([
      'DatabaseLogs',
      'GatewayLiteLLMLogs',
      'NetworkFlowLogs',
    ]);
    for (const [, group] of groups) {
      expect(group.Properties.RetentionInDays).toBe(90);
      expect(group.Properties.KmsKeyId).toEqual(keyArn);
    }
    // No log group is left to a service to create with no retention.
    template.resourceCountIs('Custom::LogRetention', 0);
    const [, database] = only(template, 'AWS::RDS::DBInstance');
    expect(database.Properties.EnableCloudwatchLogsExports).toEqual(['postgresql']);
    expect(groups.map(([, group]) => render(group.Properties.LogGroupName ?? '')).sort()).toEqual([
      '/afxm-llm-gateway/test/llm-gateway',
      '/afxm-llm-gateway/test/vpc-flow-logs',
      `/aws/rds/instance/${String(database.Properties.DBInstanceIdentifier)}/postgresql`,
    ]);
  });

  test.each(VARIANTS)('%s: every secret and the alarm topic use the key', (_name, config) => {
    const variant = synth(config);
    const stored = Object.values(resources(variant, 'AWS::SecretsManager::Secret'));
    expect(stored.length).toBeGreaterThanOrEqual(2);
    for (const secret of stored) expect(secret.Properties.KmsKeyId).toEqual(keyArn);
    variant.hasResourceProperties('AWS::SNS::Topic', { KmsMasterKeyId: keyArn });
  });
});

describe('GatewayStack database', () => {
  const template = synth();
  const [instanceId, instance] = only(template, 'AWS::RDS::DBInstance');
  const [keyId] = only(template, 'AWS::KMS::Key');

  test('is PostgreSQL 17, encrypted with the stack key, and protected from deletion', () => {
    expect(instance.Properties).toEqual(
      expect.objectContaining({
        Engine: 'postgres',
        EngineVersion: POSTGRES_VERSION,
        DBName: 'litellm',
        DBInstanceIdentifier: 'afxm-llm-gateway-test',
        StorageEncrypted: true,
        KmsKeyId: { 'Fn::GetAtt': [keyId, 'Arn'] },
        PerformanceInsightsKMSKeyId: { 'Fn::GetAtt': [keyId, 'Arn'] },
        DeletionProtection: true,
        BackupRetentionPeriod: 7,
        CopyTagsToSnapshot: true,
        AutoMinorVersionUpgrade: true,
      }),
    );
    // Deleting the stack leaves a snapshot.
    expect(instance.DeletionPolicy).toBe('Snapshot');
    expect(instance.UpdateReplacePolicy).toBe('Snapshot');
  });

  test('is not public: isolated subnets, reachable from the tasks only', () => {
    expect(instance.Properties.PubliclyAccessible).toBe(false);
    const [, subnetGroup] = only(template, 'AWS::RDS::DBSubnetGroup');
    const subnetIds = renderAll(subnetGroup.Properties.SubnetIds);
    expect(subnetIds).toHaveLength(2);
    for (const subnet of subnetIds) expect(subnet).toMatch(/dataSubnet/);

    const databaseGroups = Object.entries(resources(template, 'AWS::EC2::SecurityGroup')).filter(
      ([id]) => id.startsWith('DatabaseInstanceSecurityGroup'),
    );
    expect(databaseGroups).toHaveLength(1);
    const [groupId, group] = databaseGroups[0];
    expect(group.Properties.SecurityGroupIngress).toBeUndefined();
    const ingress = Object.values(resources(template, 'AWS::EC2::SecurityGroupIngress')).filter(
      (rule) => render(rule.Properties.GroupId) === `\${${groupId}.GroupId}`,
    );
    expect(ingress).toHaveLength(1);
    expect(ingress[0].Properties).toEqual(
      expect.objectContaining({
        IpProtocol: 'tcp',
        FromPort: { 'Fn::GetAtt': [instanceId, 'Endpoint.Port'] },
        SourceSecurityGroupId: {
          'Fn::GetAtt': [expect.stringMatching(/^GatewayServiceSecurityGroup/), 'GroupId'],
        },
      }),
    );
    expect(ingress[0].Properties).not.toHaveProperty('CidrIp');
  });

  test('accepts TLS connections only', () => {
    expect(POSTGRES_VERSION).toMatch(/^17\.\d+$/);
    template.hasResourceProperties('AWS::RDS::DBParameterGroup', {
      Family: 'postgres17',
      Parameters: { 'rds.force_ssl': '1' },
    });
    expect(instance.Properties.DBParameterGroupName).toEqual({
      Ref: expect.stringMatching(/^DatabaseParameters/) as string,
    });
  });

  test('takes its credentials from a generated secret, never from the template', () => {
    template.hasResourceProperties('AWS::SecretsManager::Secret', {
      Description: 'LiteLLM database user',
      GenerateSecretString: {
        GenerateStringKey: 'password',
        // start.sh places the password in a connection URL as is.
        ExcludePunctuation: true,
        PasswordLength: 40,
        SecretStringTemplate: '{"username":"litellm"}',
      },
    });
    expect(render(instance.Properties.MasterUserPassword)).toMatch(
      /^\{\{resolve:secretsmanager:\$\{DatabaseCredentials[0-9A-F]+\}:SecretString:password::\}\}$/,
    );
    template.resourceCountIs('AWS::SecretsManager::SecretTargetAttachment', 1);
  });

  test('has a standby in a second zone unless dbMultiAz is off', () => {
    expect(instance.Properties.MultiAZ).toBe(true);
    synth({ ...httpConfig, dbMultiAz: false }).hasResourceProperties('AWS::RDS::DBInstance', {
      MultiAZ: false,
      DeletionProtection: true,
      StorageEncrypted: true,
    });
  });
});

/** The Bedrock ID patterns of the wildcard groups: inference profiles, and in-Region models. */
const FAMILY_WILDCARDS = Object.values(BEDROCK_WILDCARDS).map((w) =>
  w.model.replace('bedrock/converse/', ''),
);
const PROFILE_WILDCARDS = FAMILY_WILDCARDS.filter((id) => /^(eu|global)\./.test(id)).sort();
const IN_REGION_WILDCARDS = FAMILY_WILDCARDS.filter((id) => !/^(eu|global)\./.test(id)).sort();
/** The embedding models: named exactly in the grant, because no wildcard group covers them. */
const EMBEDDING_PROFILES = EMBEDDING_MODELS.filter((id) => /^(eu|global)\./.test(id));
const EMBEDDING_IN_REGION = EMBEDDING_MODELS.filter((id) => !/^(eu|global)\./.test(id));
const EMBEDDING_RESOURCES = [
  ...EMBEDDING_PROFILES.map((id) => `inference-profile/${id}`),
  ...EMBEDDING_PROFILES.map((id) => `foundation-model/${id.replace(/^(eu|global)\./, '')}`),
  ...EMBEDDING_IN_REGION.map((id) => `foundation-model/${id}`),
];
const BEDROCK_SIDS = [
  'InvokeCatalogInferenceProfiles',
  'InvokeModelsThroughCatalogProfilesOnly',
  'InvokeCatalogModels',
];

describe('GatewayStack task role', () => {
  const template = synth();
  const litellm = loadLiteLLMConfig(CATALOG_PATH, {});
  // Gemini runs on Vertex AI and needs no AWS permission.
  const bedrockModels = litellm.models.map((m) => m.model).filter((m) => m.startsWith('bedrock/'));
  const grant = bedrockInvokeGrant(bedrockModels, REGION, ACCOUNT);
  const statements = policyStatements(template, /^TaskRoleDefaultPolicy/);

  test('is assumable only by ECS tasks', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      Description: Match.stringLikeRegexp('task role'),
      AssumeRolePolicyDocument: {
        Statement: [
          {
            Action: 'sts:AssumeRole',
            Effect: 'Allow',
            Principal: { Service: 'ecs-tasks.amazonaws.com' },
          },
        ],
      },
    });
  });

  test('may invoke the inference profiles of the catalog: one pattern per wildcard group', () => {
    const profiles = statements.find((s) => s.Sid === 'InvokeCatalogInferenceProfiles');
    expect(profiles?.Effect).toBe('Allow');
    expect(profiles?.Action).toEqual([
      'bedrock:InvokeModel',
      'bedrock:InvokeModelWithResponseStream',
    ]);
    expect(profiles?.Condition).toBeUndefined();
    expect(renderAll(profiles?.Resource)).toEqual(grant.profileArns);
    // A pattern covers the priced entries and the bedrock/<ID> models of its family.
    // The embedding profile has no wildcard group and is granted by its exact ID.
    expect(renderAll(profiles?.Resource)).toEqual(
      [...PROFILE_WILDCARDS, ...EMBEDDING_PROFILES]
        .map((id) => `arn:aws:bedrock:${REGION}:${ACCOUNT}:inference-profile/${id}`)
        .sort(),
    );
    expect(renderAll(profiles?.Resource)).toHaveLength(9 + EMBEDDING_PROFILES.length);
    for (const entry of catalogEntries(litellm))
      expect(
        PROFILE_WILDCARDS.some((pattern) => entry.bedrockId.startsWith(pattern.slice(0, -1))),
      ).toBe(true);
  });

  test('may invoke the foundation models only through those profiles', () => {
    const models = statements.find((s) => s.Sid === 'InvokeModelsThroughCatalogProfilesOnly');
    expect(models?.Effect).toBe('Allow');
    expect(models?.Action).toEqual([
      'bedrock:InvokeModel',
      'bedrock:InvokeModelWithResponseStream',
    ]);
    expect(renderAll(models?.Resource)).toEqual(grant.profileModelArns);
    // An EU profile routes within eu-*. A global profile needs the model in the calling
    // Region and the model ARN with no Region, and no other Region is named.
    expect(renderAll(models?.Resource)).toEqual(
      [...PROFILE_WILDCARDS, ...EMBEDDING_PROFILES]
        .flatMap((id) =>
          id.startsWith('eu.')
            ? [`arn:aws:bedrock:eu-*::foundation-model/${id.slice('eu.'.length)}`]
            : [
                `arn:aws:bedrock:::foundation-model/${id.slice('global.'.length)}`,
                `arn:aws:bedrock:${REGION}::foundation-model/${id.slice('global.'.length)}`,
              ],
        )
        .sort(),
    );
    for (const arn of renderAll(models?.Resource).filter((a) => /claude|nova/.test(a)))
      expect(arn).toMatch(/^arn:aws:bedrock:eu-\*::foundation-model\//);
    // Without the condition the role could call a model directly, in any EU Region.
    // StringLike, because the wildcard profiles are patterns.
    expect(Object.keys(models?.Condition ?? {})).toEqual(['ForAnyValue:StringLike']);
    const condition = models?.Condition?.['ForAnyValue:StringLike'] ?? {};
    expect(Object.keys(condition)).toEqual(['bedrock:InferenceProfileArn']);
    expect(renderAll(condition['bedrock:InferenceProfileArn'])).toEqual(grant.profileArns);
  });

  test('may invoke the in-Region models of the catalog directly, in the stack Region only', () => {
    const direct = statements.find((s) => s.Sid === 'InvokeCatalogModels');
    expect(direct?.Effect).toBe('Allow');
    expect(direct?.Action).toEqual([
      'bedrock:InvokeModel',
      'bedrock:InvokeModelWithResponseStream',
    ]);
    expect(direct?.Condition).toBeUndefined();
    expect(renderAll(direct?.Resource)).toEqual(grant.directModelArns);
    expect(renderAll(direct?.Resource)).toEqual(
      [...IN_REGION_WILDCARDS, ...EMBEDDING_IN_REGION]
        .map((id) => `arn:aws:bedrock:${REGION}::foundation-model/${id}`)
        .sort(),
    );
    // No Claude, Nova, or Ergo model is callable without its inference profile.
    expect(JSON.stringify(direct)).not.toMatch(/anthropic|amazon\.(nova|ergo)/);
  });

  test('holds the three Bedrock statements and nothing else, within the inline policy size limit', () => {
    expect(statements.map((s) => s.Sid)).toEqual(BEDROCK_SIDS);
    // No other role in the stack can call Amazon Bedrock.
    expect(policyStatements(template).filter(isBedrock)).toHaveLength(3);
    const managed = Object.values(resources(template, 'AWS::IAM::Role')).flatMap(
      (role) => (role.Properties.ManagedPolicyArns as unknown[] | undefined) ?? [],
    );
    expect(managed.map(render).join(' ')).not.toMatch(/Bedrock|AdministratorAccess|PowerUser/);
    // No AWS Marketplace action: an administrator enables a third-party model once.
    expect(JSON.stringify(policyStatements(template))).not.toMatch(/aws-marketplace/);
    // IAM allows 10,240 characters of inline policy on a role.
    const size = JSON.stringify(
      statements.map((s) => ({
        ...s,
        Resource: renderAll(s.Resource),
        Condition: s.Condition && {
          'ForAnyValue:StringLike': {
            'bedrock:InferenceProfileArn': renderAll(
              s.Condition['ForAnyValue:StringLike']['bedrock:InferenceProfileArn'],
            ),
          },
        },
      })),
    ).length;
    expect(size).toBeLessThan(6000);
  });

  test.each(VARIANTS)(
    '%s: the only wildcards are the allowed model families; no US profile, no Region pattern but eu-*',
    (_name, config) => {
      const variant = synth(config);
      const bedrock = policyStatements(variant).filter(isBedrock);
      expect(bedrock).toHaveLength(3);
      for (const statement of bedrock) {
        for (const action of [statement.Action].flat()) expect(action).not.toContain('*');
        for (const arn of renderAll(statement.Resource)) {
          expect(arn).not.toBe('*');
          expect(arn).toMatch(/^arn:aws:bedrock:(eu-|:)/);
          const resource = arn.split(':').slice(5).join(':');
          // The embedding models are named exactly, with no pattern.
          if (EMBEDDING_RESOURCES.includes(resource)) continue;
          expect(resource).toMatch(
            /^(inference-profile\/(eu|global)\.|foundation-model\/)[a-z0-9]+\.[a-z0-9-]+\*$/,
          );
          expect([
            ...PROFILE_WILDCARDS.map((id) => 'inference-profile/' + id),
            ...PROFILE_WILDCARDS.map(
              (id) => 'foundation-model/' + id.replace(/^(eu|global)\./, ''),
            ),
            ...IN_REGION_WILDCARDS.map((id) => 'foundation-model/' + id),
          ]).toContain(resource);
        }
      }
      const json = JSON.stringify(variant.toJSON());
      expect(json).not.toContain('foundation-model/*');
      expect(json).not.toContain('inference-profile/*');
      expect(json).not.toContain('inference-profile/global.*');
      expect(json).not.toContain('inference-profile/global.anthropic');
      expect(json).not.toContain('inference-profile/global.amazon.nova');
      expect(json).not.toContain('inference-profile/us.');
      expect(json).not.toMatch(/bedrock:(us|ap)-/);
      // An embedding model is granted by its exact ID only: no pattern covers the family.
      expect(json).not.toMatch(/(embed|cohere|twelvelabs)[a-z0-9.:-]*\*/);
      expect(json).not.toContain('twelvelabs');
      expect(json).not.toMatch(/"bedrock:\*"/);
    },
  );
});

describe('GatewayStack model overrides', () => {
  const NEW_SONNET = 'eu.anthropic.claude-sonnet-5';
  const overrides = { GATEWAY_MODEL_CLAUDE_SONNET: NEW_SONNET };
  const template = synth(httpConfig, { modelOverrideEnv: overrides });

  test('an override reaches the IAM policy, in both statements and the condition', () => {
    const statements = policyStatements(template, /^TaskRoleDefaultPolicy/);
    const profile = `arn:aws:bedrock:${REGION}:${ACCOUNT}:inference-profile/`;
    const [profiles, models] = statements;
    // An EU Claude profile falls under the family pattern, like the model it replaced.
    expect(renderAll(profiles.Resource)).toContain(profile + 'eu.anthropic.claude-*');
    expect(renderAll(models.Resource)).toContain(
      'arn:aws:bedrock:eu-*::foundation-model/anthropic.claude-*',
    );
    expect(renderAll(profiles.Resource)).toHaveLength(9 + EMBEDDING_PROFILES.length);
    // A global-only model has no pattern: the override adds its profile and model by exact ID.
    const FABLE = 'global.anthropic.claude-fable-5-2';
    const moved = policyStatements(
      synth(httpConfig, { modelOverrideEnv: { GATEWAY_MODEL_CLAUDE_SONNET: FABLE } }),
      /^TaskRoleDefaultPolicy/,
    );
    expect(renderAll(moved[0].Resource)).toContain(profile + FABLE);
    expect(renderAll(moved[0].Resource)).toHaveLength(10 + EMBEDDING_PROFILES.length);
    expect(renderAll(moved[1].Resource)).toEqual(
      expect.arrayContaining([
        'arn:aws:bedrock:::foundation-model/anthropic.claude-fable-5-2',
        `arn:aws:bedrock:${REGION}::foundation-model/anthropic.claude-fable-5-2`,
      ]),
    );
    expect(
      renderAll(moved[1].Condition?.['ForAnyValue:StringLike']['bedrock:InferenceProfileArn']),
    ).toEqual(renderAll(moved[0].Resource));
  });

  test('an override reaches the container, which applies it to the unchanged catalog', () => {
    const env = environment(template);
    expect(env.GATEWAY_MODEL_CLAUDE_SONNET).toBe(NEW_SONNET);
    expect(env.LITELLM_CONFIG_TEXT).toBe(loadLiteLLMConfig(CATALOG_PATH, {}).text);
    expect(env.LITELLM_CONFIG_TEXT).toEqual(environment(synth()).LITELLM_CONFIG_TEXT);
  });

  test('an override reaches the price table on the dashboard', () => {
    const [, dashboard] = only(template, 'AWS::CloudWatch::Dashboard');
    const body = render(dashboard.Properties.DashboardBody);
    expect(body).toContain(`| claude-sonnet | complex | ${NEW_SONNET} |`);
    expect(body).not.toContain('claude-sonnet-5-5');
  });

  test('without an override the container gets no GATEWAY_MODEL_* variable', () => {
    expect(Object.keys(environment(synth())).filter((n) => n.startsWith('GATEWAY_MODEL_'))).toEqual(
      [],
    );
  });

  test.each([
    ['us.anthropic.claude-sonnet-5', /a claude model must have an ID that starts with eu\./],
    ['eu.amazon.nova-premier-v1:0', /a claude model must have an ID that starts with eu\./],
    // EU first: not the global profile of a model the catalog has in the EU.
    ['global.anthropic.claude-sonnet-5', /the catalog also holds eu\.anthropic\.claude-sonnet-5;/],
    // An override never turns a pinned entry into a wildcard.
    [
      'eu.anthropic.claude-*',
      /claude-sonnet: bedrock\/converse\/eu\.anthropic\.claude-\*: an entry without a tier and prices must be group/,
    ],
    ['*', /claude-sonnet: bedrock\/converse\/\*: an entry without a tier and prices must be group/],
  ])('refuses to synthesize with the override %s', (value, problem) => {
    expect(() =>
      synthStack(httpConfig, { modelOverrideEnv: { GATEWAY_MODEL_CLAUDE_SONNET: value } }),
    ).toThrow(/Routing configuration is inconsistent/);
    expect(() =>
      synthStack(httpConfig, { modelOverrideEnv: { GATEWAY_MODEL_CLAUDE_SONNET: value } }),
    ).toThrow(problem);
  });
});

describe('GatewayStack configuration guard', () => {
  test.each([
    ['litellm-non-eu-model.yaml', /a claude model must have an ID that starts with eu\./],
    [
      'litellm-open-us-profile.yaml',
      /us\.amazon\.ergo-1\.0 is not a Bedrock model the gateway may call/,
    ],
    [
      'litellm-open-embedding-model.yaml',
      /eu\.cohere\.embed-v4:0 is not a Bedrock model the gateway/,
    ],
    ['litellm-open-broad-wildcard.yaml', /bedrock\/global\.\*: .* a wildcard entry must be one of/],
    ['litellm-open-priced.yaml', /a bedrock\/\* entry must not set prices/],
    [
      'litellm-open-global-with-eu-profile.yaml',
      /the catalog also holds eu\.anthropic\.claude-sonnet-5-5/,
    ],
    [
      'litellm-open-in-fallback.yaml',
      /bedrock\/global\.openai\.gpt-5\.4 must not take part in a fallback/,
    ],
    ['litellm-missing-pinned-group.yaml', /Catalog entry nova-pro needs a group named nova-pro/],
    ['litellm-missing-fallback.yaml', /Group complex has no fallback/],
    ['litellm-unknown-fallback-target.yaml', /Fallback target premium \(for switchyard\)/],
    ['litellm-prompt-logging.yaml', /turn_off_message_logging must be true/],
    ['litellm-allow-client-side-credentials.yaml', /allow_client_side_credentials must be absent/],
    ['litellm-clientside-auth-params.yaml', /must not set litellm_params\.configurable_clientside/],
  ])('refuses to synthesize with %s', (fixture, problem) => {
    const build = () =>
      synthStack(httpConfig, { litellmConfigPath: `${__dirname}/fixtures/${fixture}` });
    expect(build).toThrow(/Routing configuration is inconsistent/);
    expect(build).toThrow(problem);
  });

  test('refuses a routing profile that disagrees with the catalog', () => {
    // A TOML file that is not a routing profile: the catalog itself.
    expect(() => synthStack(httpConfig, { switchyardConfigPath: CATALOG_PATH })).toThrow();
    expect(() => synthStack({ ...httpConfig, routingProfile: 'missing' })).toThrow(/ENOENT/);
    expect(() => synthStack({ ...httpConfig, routingProfile: '../stage' })).toThrow(
      /routingProfile must be a profile directory name/,
    );
  });

  test('the random profile shares the catalog and changes only the routing settings', () => {
    const stage = synth();
    const random = synth({ ...httpConfig, routingProfile: 'random' });
    expect(environment(random).SWITCHYARD_CONFIG_TEXT).toContain('algorithm = "random"');
    expect(environment(stage).SWITCHYARD_CONFIG_TEXT).toContain('algorithm = "stage"');
    expect(environment(random).LITELLM_CONFIG_TEXT).toBe(environment(stage).LITELLM_CONFIG_TEXT);
    expect(policyStatements(random, /^TaskRole/)).toEqual(policyStatements(stage, /^TaskRole/));
    expect(outputs(random).RoutingProfile.Value).toBe('random');
    expect(outputs(stage).RoutingProfile.Value).toBe('stage');
    expect(render(outputs(random).SmokeTestCommand.Value)).toContain('ROUTING_PROFILE=random');
  });
});

describe('GatewayStack service', () => {
  const template = synth();
  const litellm = containers(template)['llm-gateway'];

  test('runs one Fargate task definition with one container on the chosen architecture', () => {
    template.hasResourceProperties('AWS::ECS::TaskDefinition', {
      Cpu: '1024',
      Memory: '2048',
      NetworkMode: 'awsvpc',
      RequiresCompatibilities: ['FARGATE'],
      RuntimePlatform: { CpuArchitecture: 'ARM64', OperatingSystemFamily: 'LINUX' },
    });
    expect(Object.keys(containers(template))).toEqual(['llm-gateway']);
    expect(litellm.Essential).toBe(true);
  });

  test('honors cpuArchitecture=x86_64', () => {
    synth({ ...httpConfig, cpuArchitecture: 'x86_64' }).hasResourceProperties(
      'AWS::ECS::TaskDefinition',
      { RuntimePlatform: { CpuArchitecture: 'X86_64', OperatingSystemFamily: 'LINUX' } },
    );
  });

  test('LiteLLM exposes the ALB target port', () => {
    expect(litellm.PortMappings).toEqual([expect.objectContaining({ ContainerPort: 4000 })]);
    expect(litellm.DependsOn).toBeUndefined();
  });

  test('the container receives the catalog and the routing profile as plain settings', () => {
    const env = environment(template);
    expect(Object.keys(env).sort()).toEqual([
      'AWS_REGION',
      'DB_NAME',
      'JSON_LOGS',
      'LITELLM_CONFIG_TEXT',
      'LITELLM_LOCAL_MODEL_COST_MAP',
      'LITELLM_LOG',
      'SWITCHYARD_CONFIG_TEXT',
      'TRUSTED_PROXY_CIDRS',
    ]);
    expect(env.LITELLM_CONFIG_TEXT).toContain('model_list:');
    expect(env.LITELLM_CONFIG_TEXT).toContain('master_key: os.environ/LITELLM_MASTER_KEY');
    expect(env.SWITCHYARD_CONFIG_TEXT).toContain('algorithm = "stage"');
    expect(env).toEqual(
      expect.objectContaining({
        AWS_REGION: REGION,
        DB_NAME: 'litellm',
        JSON_LOGS: 'true',
        // The cost map bundled in the pinned image, not a remote file.
        LITELLM_LOCAL_MODEL_COST_MAP: 'True',
      }),
    );
  });

  test('writes its logs to the encrypted LiteLLM log group', () => {
    expect(litellm.LogConfiguration?.LogDriver).toBe('awslogs');
    expect(litellm.LogConfiguration?.Options['awslogs-group']).toEqual({
      Ref: expect.stringMatching(/^GatewayLiteLLMLogs/) as string,
    });
  });

  test('LiteLLM is the load balancer target with a local health check', () => {
    expect(litellm.HealthCheck?.Command[1]).toContain('http://127.0.0.1:4000/health/liveliness');
    template.hasResourceProperties('AWS::ECS::Service', {
      LoadBalancers: [Match.objectLike({ ContainerName: 'llm-gateway', ContainerPort: 4000 })],
      LaunchType: 'FARGATE',
      DeploymentConfiguration: Match.objectLike({
        DeploymentCircuitBreaker: { Enable: true, Rollback: true },
        MinimumHealthyPercent: 100,
      }),
    });
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
      HealthCheckPath: '/health/liveliness',
      TargetGroupAttributes: Match.arrayWith([
        { Key: 'deregistration_delay.timeout_seconds', Value: '30' },
      ]),
    });
  });

  test('exposes the outputs the README and smoke test rely on', () => {
    // Exact keys: scripts/smoke-test.sh queries them with OutputKey=='...'.
    const all = outputs(template);
    for (const name of [
      'RoutingProfile',
      'GatewayUrl',
      'AdminUiUrl',
      'UiLoginSecretArn',
      'MasterKeySecretArn',
      'GoogleCredentialsSecretArn',
      'MasterKeyCommand',
      'SmokeTestCommand',
      'ClusterName',
      'ServiceName',
      'AlarmTopicArn',
      'DashboardUrl',
    ]) {
      expect(all).toHaveProperty(name);
    }
    // Key rotation forces a new deployment of exactly this service.
    const [cluster] = only(template, 'AWS::ECS::Cluster');
    const [service] = only(template, 'AWS::ECS::Service');
    expect(all.ClusterName.Value).toEqual({ Ref: cluster });
    expect(all.ServiceName.Value).toEqual({ 'Fn::GetAtt': [service, 'Name'] });
    expect(render(all.MasterKeyCommand.Value)).toMatch(
      /^echo "sk-\$\(aws secretsmanager get-secret-value --region eu-west-1 --secret-id \$\{GatewayMasterKey.+\} --query SecretString --output text\)"$/,
    );
    expect(render(all.SmokeTestCommand.Value)).toBe(
      `STACK_NAME=${STACK_NAME} AWS_REGION=${REGION} ROUTING_PROFILE=stage scripts/smoke-test.sh`,
    );
    expect(render(all.AdminUiUrl.Value)).toMatch(
      /^http:\/\/\$\{GatewayServiceLB.+\.DNSName\}\/ui\/$/,
    );
    expect(all.AdminUiUrl.Description).toBe(
      `LiteLLM Admin UI, reachable from ${ADMIN_CIDR} only; sign-in: password`,
    );
  });
});

describe('GatewayStack availability and scaling', () => {
  const template = synth();

  test('runs at least two tasks in the private subnets of both zones, with no public IP', () => {
    const [, service] = only(template, 'AWS::ECS::Service');
    expect(service.Properties.DesiredCount).toBe(2);
    const network = (
      service.Properties.NetworkConfiguration as {
        AwsvpcConfiguration: { AssignPublicIp: string; Subnets: unknown[] };
      }
    ).AwsvpcConfiguration;
    expect(network.AssignPublicIp).toBe('DISABLED');
    expect(network.Subnets.map(render)).toEqual([
      expect.stringMatching(/privateSubnet1/),
      expect.stringMatching(/privateSubnet2/),
    ]);
  });

  test('scales between desiredCount and maxCount on CPU and memory', () => {
    template.hasResourceProperties('AWS::ApplicationAutoScaling::ScalableTarget', {
      MinCapacity: 2,
      MaxCapacity: 6,
      ScalableDimension: 'ecs:service:DesiredCount',
      ServiceNamespace: 'ecs',
    });
    const policies = Object.values(
      resources(template, 'AWS::ApplicationAutoScaling::ScalingPolicy'),
    ).map((policy) => {
      const tracking = policy.Properties.TargetTrackingScalingPolicyConfiguration as {
        PredefinedMetricSpecification: { PredefinedMetricType: string };
        TargetValue: number;
        ScaleOutCooldown: number;
        ScaleInCooldown: number;
      };
      // Scale out faster than in.
      expect(tracking.ScaleOutCooldown).toBeLessThan(tracking.ScaleInCooldown);
      return [tracking.PredefinedMetricSpecification.PredefinedMetricType, tracking.TargetValue];
    });
    expect(policies.sort()).toEqual([
      ['ECSServiceAverageCPUUtilization', 60],
      ['ECSServiceAverageMemoryUtilization', 75],
    ]);
  });

  test('follows desiredCount and maxCount', () => {
    const larger = synth({ ...httpConfig, desiredCount: 3, maxCount: 9 });
    larger.hasResourceProperties('AWS::ECS::Service', { DesiredCount: 3 });
    larger.hasResourceProperties('AWS::ApplicationAutoScaling::ScalableTarget', {
      MinCapacity: 3,
      MaxCapacity: 9,
    });
    // The alarm on healthy tasks follows the minimum.
    larger.hasResourceProperties('AWS::CloudWatch::Alarm', {
      MetricName: 'HealthyHostCount',
      Threshold: 3,
      ComparisonOperator: 'LessThanThreshold',
    });
  });

  test('a rolling deployment never drops below the running tasks', () => {
    template.hasResourceProperties('AWS::ECS::Service', {
      DeploymentConfiguration: Match.objectLike({
        MinimumHealthyPercent: 100,
        MaximumPercent: 200,
      }),
      // The first task to start runs the database migrations.
      HealthCheckGracePeriodSeconds: 240,
    });
    expect(containers(template)['llm-gateway'].HealthCheck?.StartPeriod).toBe(180);
  });
});

describe('GatewayStack secrets and settings', () => {
  const password = synth(httpConfig);
  const sso = synth(httpsConfig);

  test.each(VARIANTS)(
    '%s: no secret value is in the plain environment or the template',
    (_name, config) => {
      const template = synth(config);
      const env = environment(template);
      for (const [name, value] of Object.entries(env)) {
        // The one reference: the CIDR block of the VPC the stack creates.
        if (name === 'TRUSTED_PROXY_CIDRS') {
          expect(value).toEqual({
            'Fn::GetAtt': [expect.stringMatching(/^NetworkVpc/), 'CidrBlock'],
          });
          continue;
        }
        // Literal text only: no dynamic reference that resolves to a secret.
        expect(typeof value).toBe('string');
        expect(value as string).not.toContain('{{resolve:');
        if (!name.endsWith('_CONFIG_TEXT')) {
          expect(name).not.toMatch(/KEY|SECRET|PASSWORD|TOKEN|CLIENT_ID|DB_HOST|DB_USER|UI_USER/);
        }
      }
      const json = JSON.stringify(template.toJSON());
      expect(json).not.toMatch(/sk-[A-Za-z0-9]{20,}/);
      // The only dynamic references are the database's own credentials.
      expect(json.match(/\{\{resolve:[a-z-]+/g)).toEqual([
        '{{resolve:secretsmanager',
        '{{resolve:secretsmanager',
      ]);
      const [, database] = only(template, 'AWS::RDS::DBInstance');
      expect(render(database.Properties.MasterUsername)).toContain('{{resolve:secretsmanager');
      expect(render(database.Properties.MasterUserPassword)).toContain('{{resolve:secretsmanager');
    },
  );

  test('the master key suffix is generated and injected as a secret', () => {
    password.hasResourceProperties('AWS::SecretsManager::Secret', {
      Description: Match.stringLikeRegexp('master key suffix'),
      GenerateSecretString: { ExcludePunctuation: true, PasswordLength: 48 },
    });
    expect(secrets(password).LITELLM_MASTER_KEY_SUFFIX).toMatch(
      /^\$\{GatewayMasterKey[0-9A-F]+\}$/,
    );
    expect(environment(password)).not.toHaveProperty('LITELLM_MASTER_KEY');
    expect(secrets(password)).not.toHaveProperty('LITELLM_MASTER_KEY');
  });

  test('the database connection fields come from the attached database secret', () => {
    for (const [name, field] of [
      ['DB_HOST', 'host'],
      ['DB_PORT', 'port'],
      ['DB_USERNAME', 'username'],
      ['DB_PASSWORD', 'password'],
    ]) {
      expect(secrets(password)[name]).toMatch(
        new RegExp(`^\\$\\{DatabaseCredentialsAttachment[0-9A-F]+\\}:${field}::$`),
      );
    }
    expect(environment(password)).not.toHaveProperty('DATABASE_URL');
    expect(secrets(password)).not.toHaveProperty('DATABASE_URL');
  });

  test('uiAuth=password: the container gets exactly the settings and a generated login', () => {
    expect(Object.keys(secrets(password)).sort()).toEqual(
      [...SETTINGS, ...STORED_SECRETS, 'UI_USERNAME', 'UI_PASSWORD'].sort(),
    );
    expect(Object.keys(parameters(password)).sort()).toEqual([...SETTINGS].sort());
    password.hasResourceProperties('AWS::SecretsManager::Secret', {
      Description: Match.stringLikeRegexp('Admin UI username and password'),
      GenerateSecretString: {
        GenerateStringKey: 'password',
        ExcludePunctuation: true,
        PasswordLength: 32,
        SecretStringTemplate: '{"username":"admin"}',
      },
    });
    // The master key, the database user, the UI login, and the Gemini key placeholder.
    password.resourceCountIs('AWS::SecretsManager::Secret', 4);
    expect(secrets(password).UI_USERNAME).toMatch(/^\$\{GatewayUiLogin[0-9A-F]+\}:username::$/);
    expect(secrets(password).UI_PASSWORD).toMatch(/^\$\{GatewayUiLogin[0-9A-F]+\}:password::$/);
    expect(outputs(password).UiLoginSecretArn.Value).toEqual({
      Ref: expect.stringMatching(/^GatewayUiLogin/) as string,
    });
    // Nothing of the SSO sign-in is configured.
    expect(JSON.stringify(password.toJSON())).not.toMatch(
      /GENERIC_|auth0|PROXY_LOGOUT_URL|AUTO_REDIRECT_UI_LOGIN_TO_SSO/i,
    );
  });

  test('uiAuth=sso: the login page goes straight to Auth0 unless ssoAutoRedirect=false', () => {
    // Password sign-in is off with SSO, so the login page has nothing else to offer.
    expect(parameters(sso).AUTO_REDIRECT_UI_LOGIN_TO_SSO).toBe('true');
    const manual = synth({ ...httpsConfig, ssoAutoRedirect: false });
    expect(parameters(manual).AUTO_REDIRECT_UI_LOGIN_TO_SSO).toBe('false');
    // LiteLLM redirects only when an SSO client is configured; password mode has none.
    expect(parameters(password)).not.toHaveProperty('AUTO_REDIRECT_UI_LOGIN_TO_SSO');
  });

  test('OCR is on by default; its switch, location and limits are settings, not image content', () => {
    // The shared test configuration and the context default agree.
    expect(httpsConfig.ocrEnabled).toBe(true);
    expect(parameters(synth({ ...httpsConfig, ocrEnabled: false })).OCR_ENABLED).toBe('false');
    expect(parameters(sso)).toEqual(
      expect.objectContaining({
        OCR_ENABLED: 'true',
        OCR_VERTEX_LOCATION: 'europe-west4',
        OCR_MAX_FILE_MB: '15',
        OCR_MAX_PAGES: '100',
      }),
    );
    const on = synth({
      ...httpsConfig,
      ocrEnabled: true,
      ocrVertexLocation: 'global',
      ocrMaxFileMb: 8,
      ocrMaxPages: 40,
    });
    expect(parameters(on)).toEqual(
      expect.objectContaining({
        OCR_ENABLED: 'true',
        OCR_VERTEX_LOCATION: 'global',
        OCR_MAX_FILE_MB: '8',
        OCR_MAX_PAGES: '40',
      }),
    );
    // OCR shares the Google key: no secret of its own, and no Bedrock grant.
    on.resourceCountIs('AWS::SecretsManager::Secret', 3);
    expect(JSON.stringify(policyStatements(on, /^TaskRole/))).not.toMatch(/mistral-ocr|ocr/i);
  });

  test('the user ID claim is sub, which Auth0 always sends', () => {
    expect(parameters(sso).GENERIC_USER_ID_ATTRIBUTE).toBe('sub');
  });

  test('a licence key is injected from Secrets Manager only when a secret is named', () => {
    expect(secrets(sso).LITELLM_LICENSE).toBeUndefined();
    const licensed = synth({
      ...httpsConfig,
      litellmLicenseSecretName: 'afxm-llm-gateway/test/license',
    });
    expect(JSON.stringify(secrets(licensed).LITELLM_LICENSE)).toContain(
      'secret:afxm-llm-gateway/test/license',
    );
    expect(JSON.stringify(environment(licensed))).not.toContain('LITELLM_LICENSE');
  });

  test('uiAuth=sso: the container gets the Auth0 endpoints and no password login', () => {
    expect(Object.keys(secrets(sso)).sort()).toEqual(
      [
        ...SETTINGS,
        ...SSO_SETTINGS,
        ...STORED_SECRETS,
        'GENERIC_CLIENT_ID',
        'GENERIC_CLIENT_SECRET',
      ].sort(),
    );
    const settings = parameters(sso);
    expect(Object.keys(settings).sort()).toEqual([...SETTINGS, ...SSO_SETTINGS].sort());
    expect(settings).toEqual(
      expect.objectContaining({
        GENERIC_AUTHORIZATION_ENDPOINT:
          'https://id.example.com/authorize?audience=https%3A%2F%2Ftenant.eu.auth0.com%2Fuserinfo',
        GENERIC_TOKEN_ENDPOINT: 'https://id.example.com/oauth/token',
        GENERIC_USERINFO_ENDPOINT: 'https://id.example.com/userinfo',
        GENERIC_SCOPE: 'openid email profile',
        // LiteLLM reads a dotted claim name as a path, so the dots are escaped.
        GENERIC_ROLE_MAPPINGS_GROUP_CLAIM: 'https://id\\.example\\.com/roles',
        GENERIC_ROLE_MAPPINGS_DEFAULT_ROLE: 'internal_user_viewer',
        ALLOWED_EMAIL_DOMAINS: UNSET,
      }),
    );
    // Only the Auth0 admin role maps to the LiteLLM admin role.
    expect(JSON.parse(settings.GENERIC_ROLE_MAPPINGS_ROLES)).toEqual({
      proxy_admin: [AUTH0.adminRole],
    });
    expect(CLIENT_ID_PLACEHOLDER).toBe('__CLIENT_ID__');
    expect(settings.PROXY_LOGOUT_URL).toBe(
      'https://id.example.com/v2/logout?client_id=__CLIENT_ID__' +
        '&returnTo=https%3A%2F%2Fllm-gateway.example.com%2Fui%2F',
    );
    expect(secrets(sso)).not.toHaveProperty('UI_USERNAME');
    expect(secrets(sso)).not.toHaveProperty('UI_PASSWORD');
    expect(outputs(sso)).not.toHaveProperty('UiLoginSecretArn');
    expect(outputs(sso).AdminUiUrl).toEqual({
      Value: 'https://llm-gateway.example.com/ui/',
      Description: `LiteLLM Admin UI, reachable from ${ADMIN_CIDR} only; sign-in: sso`,
    });
    // The master key, the database user, and the Gemini key placeholder; the
    // Auth0 client is not created here.
    sso.resourceCountIs('AWS::SecretsManager::Secret', 3);
  });

  test('uiAuth=sso: the Auth0 client ID and secret come from the imported secret', () => {
    const arn = `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:${AUTH0.secretName}`;
    expect(secrets(sso).GENERIC_CLIENT_ID).toBe(`${arn}:client_id::`);
    expect(secrets(sso).GENERIC_CLIENT_SECRET).toBe(`${arn}:client_secret::`);
    // Neither is an SSM parameter, a plain variable, or a template value.
    expect(parameters(sso)).not.toHaveProperty('GENERIC_CLIENT_ID');
    expect(parameters(sso)).not.toHaveProperty('GENERIC_CLIENT_SECRET');
    expect(Object.keys(environment(sso)).join(' ')).not.toMatch(/GENERIC|CLIENT/);
    // The execution role may read that secret, and only by its name.
    const read = policyStatements(sso, /^GatewayTaskExecutionRole/).filter((s) =>
      [s.Action].flat().includes('secretsmanager:GetSecretValue'),
    );
    const readable = read.flatMap((s) => renderAll(s.Resource));
    expect(readable).toContain(`${arn}-??????`);
    expect(readable).not.toContain('*');
  });

  test('SSO settings follow the configuration', () => {
    const custom = parameters(
      synth({
        ...httpsConfig,
        envName: 'uat',
        auth0: { ...AUTH0, issuer: 'https://login.example.org', adminRole: 'GATEWAY-ADMINS' },
        allowedEmailDomains: 'example.com,example.org',
        uiLogoUrl: 'https://cdn.example.com/logo.svg',
        uiFaviconUrl: 'https://cdn.example.com/favicon.ico',
      }),
      'uat',
    );
    expect(custom.ALLOWED_EMAIL_DOMAINS).toBe('example.com,example.org');
    expect(custom.GENERIC_TOKEN_ENDPOINT).toBe('https://login.example.org/oauth/token');
    expect(custom.GENERIC_ROLE_MAPPINGS_GROUP_CLAIM).toBe('https://login\\.example\\.org/roles');
    expect(JSON.parse(custom.GENERIC_ROLE_MAPPINGS_ROLES)).toEqual({
      proxy_admin: ['GATEWAY-ADMINS'],
    });
    expect(custom.UI_LOGO_PATH).toBe('https://cdn.example.com/logo.svg');
    expect(custom.LITELLM_FAVICON_URL).toBe('https://cdn.example.com/favicon.ico');
  });

  test.each(VARIANTS)(
    '%s: the surface switches are SSM settings, and the base URL is the listener',
    (_name, config) => {
      const template = synth(config);
      const settings = parameters(template);
      expect(LITELLM_SURFACE_FLAGS).toEqual({
        DISABLE_ADMIN_UI: 'False',
        NO_DOCS: 'False',
        NO_REDOC: 'False',
        NO_OPENAPI: 'False',
      });
      expect(settings).toEqual(expect.objectContaining(LITELLM_SURFACE_FLAGS));
      for (const flag of Object.keys(LITELLM_SURFACE_FLAGS)) {
        expect(environment(template)).not.toHaveProperty(flag);
        expect(secrets(template)[flag]).toMatch(
          new RegExp(`^arn:aws:ssm:${REGION}:${ACCOUNT}:parameter\\$\\{GatewaySetting`),
        );
      }
      const url = render(outputs(template).GatewayUrl.Value);
      expect(url).toMatch(config.allowPlainHttp ? /^http:\/\/\$\{/ : /^https:\/\/llm-gateway\./);
      const [, baseUrl] = Object.entries(resources(template, 'AWS::SSM::Parameter')).find(([id]) =>
        id.startsWith('GatewaySettingPROXYBASEURL'),
      )!;
      expect(render(baseUrl.Properties.Value)).toBe(url);
      const [, cors] = Object.entries(resources(template, 'AWS::SSM::Parameter')).find(([id]) =>
        id.startsWith('GatewaySettingLITELLMCORSORIGINS'),
      )!;
      // One origin, never "*".
      expect(render(cors.Properties.Value)).toBe(url);
      // The brand files in the image, unless uiLogoUrl or uiFaviconUrl is set.
      expect(settings.UI_LOGO_PATH).toBe(BRAND_LOGO_PATH);
      expect(settings.LITELLM_FAVICON_URL).toBe(BRAND_ICON_PATH);
    },
  );

  test.each(VARIANTS)(
    '%s: every container secret is read from SSM or Secrets Manager',
    (_name, config) => {
      const template = synth(config);
      const parameterIds = Object.keys(resources(template, 'AWS::SSM::Parameter'));
      const sources = Object.entries(secrets(template));
      const fromSsm = sources.filter(([, source]) => source.startsWith('arn:aws:ssm:'));
      // One container variable per parameter the stack creates.
      expect(fromSsm.map(([, source]) => /\$\{(\w+)\}$/.exec(source)?.[1]).sort()).toEqual(
        parameterIds.sort(),
      );
      for (const [name, source] of sources.filter(([, s]) => !s.startsWith('arn:aws:ssm:'))) {
        expect([name, source]).toEqual([
          name,
          expect.stringMatching(
            /^(\$\{(GatewayMasterKey|GatewayUiLogin|GatewayGoogleCredentials|DatabaseCredentialsAttachment)[0-9A-F]+\}|arn:aws:secretsmanager:)/,
          ),
        ]);
      }
    },
  );
});

describe('GatewayStack Gemini on Vertex AI (optional)', () => {
  const template = synth();
  const [keyId] = only(template, 'AWS::KMS::Key');
  const googleSecrets = (variant: Template): [string, Resource][] =>
    Object.entries(resources(variant, 'AWS::SecretsManager::Secret')).filter(([id]) =>
      id.startsWith('GatewayGoogleCredentials'),
    );

  test.each(VARIANTS)(
    '%s: creates the credentials secret with {} and the stack key, and nothing else',
    (_name, config) => {
      const found = googleSecrets(synth(config));
      expect(found).toHaveLength(1);
      const [, secret] = found[0];
      expect(secret.Properties).toEqual({
        Name: 'afxm-llm-gateway/test/google-credentials',
        Description: 'Google service-account key for Gemini on Vertex AI; {} turns Gemini off',
        KmsKeyId: { 'Fn::GetAtt': [keyId, 'Arn'] },
        // Not a secret: the value that keeps Gemini off until an operator stores a key.
        SecretString: '{}',
      });
      expect(secret.Properties).not.toHaveProperty('GenerateSecretString');
    },
  );

  test('the secret name follows the environment', () => {
    const [[, secret]] = googleSecrets(synth({ ...httpConfig, envName: 'uat' }));
    expect(secret.Properties.Name).toBe('afxm-llm-gateway/uat/google-credentials');
  });

  test.each(VARIANTS)(
    '%s: the key reaches the container as a secret, never as plain environment',
    (_name, config) => {
      const variant = synth(config);
      const [[secretId]] = googleSecrets(variant);
      // The whole secret value, not one JSON field of it.
      expect(secrets(variant).GOOGLE_CREDENTIALS_JSON).toBe(`\${${secretId}}`);
      const env = environment(variant);
      expect(env).not.toHaveProperty('GOOGLE_CREDENTIALS_JSON');
      for (const name of Object.keys(env)) {
        expect(name).not.toMatch(/GOOGLE|VERTEX|GEMINI/);
      }
      expect(parameters(variant)).not.toHaveProperty('GOOGLE_CREDENTIALS_JSON');
    },
  );

  test('the template holds no service-account key material', () => {
    for (const [, config] of VARIANTS) {
      const json = JSON.stringify(synth(config).toJSON());
      expect(json).not.toMatch(/private_key|client_email|service_account|BEGIN [A-Z ]*PRIVATE KEY/);
      // No project and no location is written into the catalog the container reads.
      const env = environment(synth(config));
      expect(env.LITELLM_CONFIG_TEXT).toBe(loadLiteLLMConfig(CATALOG_PATH, {}).text);
      expect(env.LITELLM_CONFIG_TEXT as string).not.toMatch(/vertex_project/);
      // A location is written only for a pinned model, and only an EU one or global.
      const locations = [
        ...(env.LITELLM_CONFIG_TEXT as string).matchAll(/^\s+vertex_location: (\S+)$/gm),
      ].map((match) => match[1]);
      expect(new Set(locations)).toEqual(new Set(['eu', 'global']));
      expect(env.LITELLM_CONFIG_TEXT as string).toContain(
        'vertex_credentials: os.environ/GOOGLE_CREDENTIALS_JSON',
      );
    }
  });

  test('the execution role may read the secret; the task role may not', () => {
    const [[secretId]] = googleSecrets(template);
    const reads = (statement: PolicyStatement): boolean =>
      JSON.stringify(statement.Resource).includes(secretId);
    const readers = Object.entries(resources(template, 'AWS::IAM::Policy'))
      .filter(([, policy]) =>
        (policy.Properties.PolicyDocument as { Statement: PolicyStatement[] }).Statement.some(
          reads,
        ),
      )
      .map(([id]) => id);
    expect(readers).toHaveLength(1);
    expect(readers[0]).toMatch(/ExecutionRole/);
    for (const statement of policyStatements(template, /ExecutionRole/).filter(reads)) {
      expect(statement.Effect).toBe('Allow');
      expect([statement.Action].flat().sort()).toEqual([
        'secretsmanager:DescribeSecret',
        'secretsmanager:GetSecretValue',
      ]);
      expect(statement.Resource).toEqual({ Ref: secretId });
    }
  });

  test.each(VARIANTS)(
    '%s: the task role policy names no Vertex AI or Gemini resource',
    (_name, config) => {
      const variant = synth(config);
      const statements = policyStatements(variant, /^TaskRoleDefaultPolicy/);
      // Exactly the Bedrock statements a catalog without Gemini gets.
      expect(statements.map((s) => s.Sid)).toEqual(BEDROCK_SIDS);
      const bedrockOnly = bedrockInvokeGrant(
        [
          ...catalogEntries(loadLiteLLMConfig(CATALOG_PATH, {})).map((e) => e.model),
          ...Object.values(BEDROCK_WILDCARDS).map((w) => w.model),
          ...EMBEDDING_MODELS.map((id) => OPEN_PREFIX + id),
        ],
        REGION,
        ACCOUNT,
      );
      expect(renderAll(statements[0].Resource)).toEqual(bedrockOnly.profileArns);
      expect(renderAll(statements[1].Resource)).toEqual(bedrockOnly.profileModelArns);
      expect(renderAll(statements[2].Resource)).toEqual(bedrockOnly.directModelArns);
      expect(bedrockOnly.profileArns).toHaveLength(9 + EMBEDDING_PROFILES.length);
      // google.gemma-* is Gemma on Amazon Bedrock; nothing names Gemini or Vertex AI.
      expect(JSON.stringify(statements)).not.toMatch(/gemini|vertex|aiplatform/i);
      // No policy in the stack grants an action on anything but AWS services.
      const actions = policyStatements(variant).flatMap((s) => [s.Action].flat());
      expect(actions.join(' ')).not.toMatch(/gemini|vertex|google|aiplatform/i);
    },
  );

  test('the Vertex AI location is an SSM setting: europe-west1 unless set', () => {
    expect(parameters(template).VERTEXAI_LOCATION).toBe('europe-west1');
    expect(secrets(template).VERTEXAI_LOCATION).toMatch(
      new RegExp(
        `^arn:aws:ssm:${REGION}:${ACCOUNT}:parameter\\$\\{GatewaySettingVERTEXAILOCATION[0-9A-F]+\\}$`,
      ),
    );
    const moved = synth({ ...httpConfig, vertexLocation: 'europe-west4' });
    expect(parameters(moved).VERTEXAI_LOCATION).toBe('europe-west4');
    // Only the parameter value differs.
    expect(parameters(moved)).toEqual({
      ...parameters(template),
      VERTEXAI_LOCATION: 'europe-west4',
    });
  });

  test('the output names the secret an operator stores the key in', () => {
    const [[secretId]] = googleSecrets(template);
    for (const [, config] of VARIANTS) {
      const [[variantSecretId]] = googleSecrets(synth(config));
      expect(outputs(synth(config)).GoogleCredentialsSecretArn).toEqual({
        Value: { Ref: variantSecretId },
        Description: 'Secret for the Gemini service-account key; {} keeps Gemini off',
      });
    }
    expect(secretId).toMatch(/^GatewayGoogleCredentials[0-9A-F]+$/);
  });
});

describe('GatewayStack Admin UI Chat page', () => {
  const setting = (template: Template): [string, Resource] => {
    const found = Object.entries(resources(template, 'AWS::SSM::Parameter')).filter(([id]) =>
      id.startsWith('GatewaySettingGATEWAYUISETTINGS'),
    );
    expect(found).toHaveLength(1);
    return found[0];
  };

  test.each(VARIANTS)('%s: the Chat page is on unless enableChatUi is false', (_name, config) => {
    const template = synth(config);
    const [id, parameter] = setting(template);
    expect(parameter.Properties.Name).toBe('/afxm-llm-gateway/test/GATEWAY_UI_SETTINGS');
    expect(parameter.Properties.Value).toBe('{"enable_chat_ui":true}');
    expect(secrets(template).GATEWAY_UI_SETTINGS).toBe(
      `arn:aws:ssm:${REGION}:${ACCOUNT}:parameter\${${id}}`,
    );
    expect(environment(template)).not.toHaveProperty('GATEWAY_UI_SETTINGS');
  });

  test('enableChatUi=false writes the switch off, and changes nothing else', () => {
    const on = synth(httpConfig);
    const off = synth({ ...httpConfig, enableChatUi: false });
    expect(setting(off)[1].Properties.Value).toBe('{"enable_chat_ui":false}');
    expect(JSON.parse(parameters(off).GATEWAY_UI_SETTINGS)).toEqual({ enable_chat_ui: false });
    expect(parameters(off)).toEqual({
      ...parameters(on),
      GATEWAY_UI_SETTINGS: '{"enable_chat_ui":false}',
    });
    expect(secrets(off)).toEqual(secrets(on));
    expect(environment(off)).toEqual(environment(on));
  });
});

describe('GatewayStack ingress', () => {
  const NOT_FOUND_DEFAULT = [
    {
      Type: 'fixed-response',
      FixedResponseConfig: {
        StatusCode: '404',
        ContentType: 'text/plain',
        MessageBody: 'Not found',
      },
    },
  ];
  interface Rule {
    Priority: number;
    Conditions: Record<string, unknown>[];
    Actions: Record<string, unknown>[];
    ListenerArn: unknown;
  }
  const rules = (template: Template): Rule[] =>
    Object.values(resources(template, 'AWS::ElasticLoadBalancingV2::ListenerRule'))
      .map((rule) => rule.Properties as unknown as Rule)
      .sort((a, b) => a.Priority - b.Priority);
  const loadBalancerIngress = (template: Template) => {
    const groups = Object.values(resources(template, 'AWS::EC2::SecurityGroup')).filter((group) =>
      /-alb$/.test(String(group.Properties.GroupName)),
    );
    expect(groups).toHaveLength(1);
    return (
      groups[0].Properties.SecurityGroupIngress as {
        CidrIp: string;
        FromPort: number;
        ToPort: number;
        IpProtocol: string;
      }[]
    ).map((rule) => {
      expect(rule.IpProtocol).toBe('tcp');
      expect(rule.ToPort).toBe(rule.FromPort);
      return `${rule.CidrIp}:${rule.FromPort}`;
    });
  };

  test('forwards the model APIs and the health check, and no management path', () => {
    expect(API_PATHS).toEqual([
      '/v1/chat/completions',
      '/v1/messages',
      '/v1/messages/count_tokens',
      '/v1/models',
      '/health/liveliness',
    ]);
    // One listener rule holds at most five values, and none may be a pattern.
    expect(API_PATHS.length).toBeLessThanOrEqual(5);
    for (const path of API_PATHS) expect(path).toMatch(/^\/[a-z0-9_/]+$/);
    expect(API_PATHS.join(' ')).not.toMatch(/key|user|team|ui|sso|docs|openapi|config|spend/);
  });

  test.each(VARIANTS)(
    '%s listener: API paths for every allowed client, the rest for the admin network, else 404',
    (_name, config, port) => {
      const template = synth(config);
      const listeners = Object.entries(
        resources(template, 'AWS::ElasticLoadBalancingV2::Listener'),
      ).filter(([, listener]) => listener.Properties.Port === port);
      expect(listeners).toHaveLength(1);
      const [listenerId, listener] = listeners[0];
      expect(listener.Properties.DefaultActions).toEqual(NOT_FOUND_DEFAULT);

      const [targetGroup] = only(template, 'AWS::ElasticLoadBalancingV2::TargetGroup');
      const forward = [
        expect.objectContaining({ Type: 'forward', TargetGroupArn: { Ref: targetGroup } }),
      ];
      const [api, ocr, extra, admin, ...more] = rules(template);
      expect(more).toEqual([]);

      // Rule 12: embeddings and the Responses API, as exact paths. /v1/responses/<id> stays
      // closed: a Bedrock model stores no response to fetch or continue.
      expect(EXTRA_API_PATHS).toEqual(['/v1/embeddings', '/v1/responses']);
      expect(extra.Priority).toBe(12);
      expect(extra.Conditions).toEqual([
        { Field: 'path-pattern', PathPatternConfig: { Values: EXTRA_API_PATHS } },
      ]);
      expect(extra.Actions).toEqual(forward);
      expect(extra.ListenerArn).toEqual({ Ref: listenerId });
      expect(JSON.stringify(EXTRA_API_PATHS)).not.toMatch(/\*|\?/);

      // Rule 11: the OCR endpoint. A rule holds five paths, so it has its own.
      expect(OCR_PATHS).toEqual(['/v1/ocr']);
      expect(ocr.Priority).toBe(11);
      expect(ocr.Conditions).toEqual([
        { Field: 'path-pattern', PathPatternConfig: { Values: OCR_PATHS } },
      ]);
      expect(ocr.Actions).toEqual(forward);
      expect(ocr.ListenerArn).toEqual({ Ref: listenerId });

      // Rule 10: the API paths, with no source condition beyond the security group.
      expect(api.Priority).toBe(10);
      expect(api.Conditions).toEqual([
        { Field: 'path-pattern', PathPatternConfig: { Values: API_PATHS } },
      ]);
      expect(api.Actions).toEqual(forward);
      expect(api.ListenerArn).toEqual({ Ref: listenerId });

      // Rule 20: everything else LiteLLM serves, for the admin network only.
      expect(admin.Priority).toBe(20);
      expect(admin.Conditions).toEqual([
        { Field: 'source-ip', SourceIpConfig: { Values: [ADMIN_CIDR] } },
      ]);
      expect(admin.Actions).toEqual(forward);
      expect(admin.ListenerArn).toEqual({ Ref: listenerId });

      // No rule or default forwards on any other ground.
      const forwards = JSON.stringify(template.toJSON()).match(/"Type":"forward"/g);
      expect(forwards).toHaveLength(4);

      if (port === 443) {
        const redirects = Object.values(
          resources(template, 'AWS::ElasticLoadBalancingV2::Listener'),
        ).filter((l) => l.Properties.Port === 80);
        expect(redirects).toHaveLength(1);
        expect(redirects[0].Properties.DefaultActions).toEqual([
          {
            Type: 'redirect',
            RedirectConfig: { Port: '443', Protocol: 'HTTPS', StatusCode: 'HTTP_301' },
          },
        ]);
      }
    },
  );

  test('the admin rule never matches a world-open or the client range by accident', () => {
    const wide = synth({ ...httpsConfig, adminCidrs: ['198.51.100.7/32'] });
    expect(rules(wide)[3].Conditions).toEqual([
      { Field: 'source-ip', SourceIpConfig: { Values: ['198.51.100.7/32'] } },
    ]);
    // An admin network outside allowedCidr is let in by the security group too.
    expect(loadBalancerIngress(wide).sort()).toEqual(
      [
        `${ALLOWED_CIDR}:443`,
        `${ALLOWED_CIDR}:80`,
        '198.51.100.7/32:443',
        '198.51.100.7/32:80',
      ].sort(),
    );
  });

  test('adminCidr equal to allowedCidr opens the listener once', () => {
    const same = synth({ ...httpConfig, adminCidrs: [ALLOWED_CIDR] });
    expect(loadBalancerIngress(same)).toEqual([`${ALLOWED_CIDR}:80`]);
    expect(rules(same)[3].Conditions).toEqual([
      { Field: 'source-ip', SourceIpConfig: { Values: [ALLOWED_CIDR] } },
    ]);
  });

  test('with allowPlainHttp: HTTP listener on 80, open only to the two networks', () => {
    const template = synth();
    template.resourceCountIs('AWS::ElasticLoadBalancingV2::Listener', 1);
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Port: 80,
      Protocol: 'HTTP',
    });
    expect(loadBalancerIngress(template)).toEqual([`${ALLOWED_CIDR}:80`, `${ADMIN_CIDR}:80`]);
  });

  test('with a domain: HTTPS on 443 with an ACM certificate, HTTP redirect, and a Route 53 alias', () => {
    const template = synth(httpsConfig);
    template.resourceCountIs('AWS::ElasticLoadBalancingV2::Listener', 2);
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Port: 443,
      Protocol: 'HTTPS',
    });
    template.hasResourceProperties('AWS::CertificateManager::Certificate', {
      DomainName: 'llm-gateway.example.com',
      ValidationMethod: 'DNS',
    });
    template.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: 'llm-gateway.example.com.',
      Type: 'A',
    });
    expect(loadBalancerIngress(template).sort()).toEqual(
      [`${ALLOWED_CIDR}:443`, `${ALLOWED_CIDR}:80`, `${ADMIN_CIDR}:443`, `${ADMIN_CIDR}:80`].sort(),
    );
  });

  test('with an existing certificate: HTTPS on 443 with that ARN, and no certificate or DNS record', () => {
    const template = synth(certArnConfig);
    template.resourceCountIs('AWS::ElasticLoadBalancingV2::Listener', 2);
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Port: 443,
      Protocol: 'HTTPS',
      Certificates: [{ CertificateArn: CERTIFICATE_ARN }],
    });
    template.resourceCountIs('AWS::CertificateManager::Certificate', 0);
    template.resourceCountIs('AWS::Route53::RecordSet', 0);
    const all = outputs(template);
    expect(all.GatewayUrl.Value).toBe('https://llm-gateway.example.com');
    expect(all.LoadBalancerDnsName.Description).toMatch(/llm-gateway\.example\.com.*CNAME/);
    expect(outputs(synth(httpsConfig))).not.toHaveProperty('LoadBalancerDnsName');
  });

  test('refuses to synthesize without HTTPS settings or the plain-HTTP opt-in', () => {
    expect(() => synthStack({ ...httpConfig, allowPlainHttp: false })).toThrow(
      /no HTTPS settings[\s\S]*allowPlainHttp=true/,
    );
  });

  test('refuses a certificate from another Region', () => {
    expect(() =>
      synthStack({
        ...certArnConfig,
        certificateArn: CERTIFICATE_ARN.replace('eu-west-1', 'us-east-1'),
      }),
    ).toThrow(/certificateArn is in us-east-1/);
  });

  test('with allowPlainHttp: one synth warning and the GatewayUrl description flag plain HTTP', () => {
    const stack = synthStack(httpConfig);
    const warnings = Annotations.fromStack(stack).findWarning('*', Match.anyValue());
    expect(warnings).toHaveLength(1);
    expect(warnings[0].entry.data).toMatch(/plain HTTP/);
    expect(outputs(synth()).GatewayUrl.Description).toMatch(/plain HTTP/);
  });

  test.each([httpsConfig, certArnConfig])(
    'with HTTPS: synthesizes without warning annotations',
    (config) => {
      const stack = synthStack(config);
      expect(Annotations.fromStack(stack).findWarning('*', Match.anyValue())).toEqual([]);
      expect(Annotations.fromStack(stack).findError('*', Match.anyValue())).toEqual([]);
      expect(outputs(synth(config)).GatewayUrl.Description).not.toMatch(/plain HTTP/);
    },
  );

  test.each(VARIANTS)(
    '%s: the load balancer covers long turns, drops invalid headers, and logs access',
    (_name, config) => {
      const template = synth(config);
      const [bucketId, bucket] = only(template, 'AWS::S3::Bucket');
      template.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
        Scheme: 'internet-facing',
        LoadBalancerAttributes: Match.arrayWith([
          { Key: 'idle_timeout.timeout_seconds', Value: '600' },
          { Key: 'routing.http.drop_invalid_header_fields.enabled', Value: 'true' },
          { Key: 'access_logs.s3.enabled', Value: 'true' },
          { Key: 'access_logs.s3.bucket', Value: { Ref: bucketId } },
        ]),
      });
      expect(bucket.Properties.PublicAccessBlockConfiguration).toEqual({
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      });
      expect(bucket.Properties.BucketEncryption).toBeDefined();
      expect(bucket.Properties.LifecycleConfiguration).toEqual({
        Rules: [{ ExpirationInDays: 90, Status: 'Enabled' }],
      });
      expect(bucket.DeletionPolicy).toBe('Retain');
      // Requests to the bucket over plain HTTP are denied.
      const [, policy] = only(template, 'AWS::S3::BucketPolicy');
      expect(
        (policy.Properties.PolicyDocument as { Statement: PolicyStatement[] }).Statement,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            Effect: 'Deny',
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          }),
        ]),
      );
    },
  );

  test.each(VARIANTS)('%s: never opens a security group ingress to the world', (_name, config) => {
    const template = synth(config);
    interface IngressRule {
      CidrIp?: unknown;
      CidrIpv6?: unknown;
    }
    const inline = Object.values(resources(template, 'AWS::EC2::SecurityGroup')).flatMap(
      (group) => (group.Properties.SecurityGroupIngress as IngressRule[] | undefined) ?? [],
    );
    const standalone = Object.values(resources(template, 'AWS::EC2::SecurityGroupIngress')).map(
      (rule) => rule.Properties as IngressRule,
    );
    const all = [...inline, ...standalone];
    expect(all.length).toBeGreaterThan(0);
    for (const rule of all) {
      expect(rule.CidrIp).not.toBe('0.0.0.0/0');
      expect(rule.CidrIpv6).not.toBe('::/0');
    }
    // The only literal ranges let in are the two configured networks.
    const literal = all.map((rule) => rule.CidrIp).filter((cidr) => typeof cidr === 'string');
    expect(new Set(literal)).toEqual(new Set([ALLOWED_CIDR, ADMIN_CIDR]));
  });
});

describe('GatewayStack WAF', () => {
  const template = synth();
  interface WafRule {
    Name: string;
    Priority: number;
    Statement: Record<string, unknown>;
    Action?: Record<string, unknown>;
    VisibilityConfig: { SampledRequestsEnabled: boolean; CloudWatchMetricsEnabled: boolean };
  }
  const [, acl] = only(template, 'AWS::WAFv2::WebACL');
  const wafRules = acl.Properties.Rules as WafRule[];

  test('attaches a regional web ACL with reputation, known-bad-inputs, rate, and size rules', () => {
    expect(acl.Properties.Scope).toBe('REGIONAL');
    expect(acl.Properties.DefaultAction).toEqual({ Allow: {} });
    expect(wafRules.map((rule) => [rule.Priority, rule.Name])).toEqual([
      [0, 'AWSManagedRulesAmazonIpReputationList'],
      [1, 'AWSManagedRulesKnownBadInputsRuleSet'],
      [2, 'RateLimitPerIp'],
      [3, 'RequestSizeLimit'],
    ]);
    expect(wafRules[0].Statement).toEqual({
      ManagedRuleGroupStatement: {
        VendorName: 'AWS',
        Name: 'AWSManagedRulesAmazonIpReputationList',
      },
    });
    expect(wafRules[2]).toEqual(
      expect.objectContaining({
        Action: { Block: {} },
        Statement: { RateBasedStatement: { Limit: 2000, AggregateKeyType: 'IP' } },
      }),
    );
    template.hasResourceProperties('AWS::WAFv2::WebACLAssociation', {
      ResourceArn: { Ref: Match.stringLikeRegexp('GatewayServiceLB') },
    });
  });

  test('blocks an oversize request by its Content-Length with 413', () => {
    expect(wafRules[3].Statement).toEqual({
      RegexMatchStatement: {
        RegexString: OVERSIZE_CONTENT_LENGTH,
        FieldToMatch: { SingleHeader: { Name: 'content-length' } },
        TextTransformations: [{ Priority: 0, Type: 'NONE' }],
      },
    });
    expect(wafRules[3].Action).toEqual({ Block: { CustomResponse: { ResponseCode: 413 } } });
  });

  test.each([
    ['5', false],
    ['0', false],
    ['8192', false],
    ['1048576', false],
    ['9999999', false],
    ['10000000', false],
    ['19999999', false],
    ['20000000', true],
    ['20000001', true],
    ['29999999', true],
    ['99999999', true],
    ['100000000', true],
    ['123456789012', true],
  ])('Content-Length %s is oversize: %s', (contentLength, oversize) => {
    expect(MAX_REQUEST_BYTES).toBe(20_000_000);
    expect(new RegExp(OVERSIZE_CONTENT_LENGTH).test(contentLength)).toBe(oversize);
    expect(Number(contentLength) >= MAX_REQUEST_BYTES).toBe(oversize);
  });

  test('the size pattern agrees with the limit across every length of number', () => {
    const pattern = new RegExp(OVERSIZE_CONTENT_LENGTH);
    for (let digits = 1; digits <= 12; digits++) {
      const low = 10 ** (digits - 1);
      for (const n of [low, low + 1, 2 * low - 1, 2 * low, 5 * low, 10 * low - 1]) {
        expect([n, pattern.test(String(n))]).toEqual([n, n >= MAX_REQUEST_BYTES]);
      }
    }
    // The whole header value must be a number: no partial match.
    for (const value of ['', 'abc', '20000000abc', ' 20000000', '2e7', '-20000000']) {
      expect(pattern.test(value)).toBe(false);
    }
    // AWS WAF regex strings are limited to 200 characters.
    expect(OVERSIZE_CONTENT_LENGTH.length).toBeLessThanOrEqual(200);
  });

  test('does not use the generic body rule set that blocks agent payloads', () => {
    expect(JSON.stringify(template.toJSON())).not.toContain('AWSManagedRulesCommonRuleSet');
  });

  test('keeps no sampled requests, which would store the Authorization header', () => {
    const visibility = [
      acl.Properties.VisibilityConfig as WafRule['VisibilityConfig'],
      ...wafRules.map((rule) => rule.VisibilityConfig),
    ];
    expect(visibility).toHaveLength(5);
    for (const config of visibility) {
      expect(config).toEqual(
        expect.objectContaining({ SampledRequestsEnabled: false, CloudWatchMetricsEnabled: true }),
      );
    }
  });
});

describe('GatewayStack observability', () => {
  const template = synth();
  const [topicId, topic] = only(template, 'AWS::SNS::Topic');
  const alarms = Object.entries(resources(template, 'AWS::CloudWatch::Alarm'));
  const alarm = (name: string): Record<string, unknown> => {
    const found = alarms.filter(
      ([id]) => id.replace(/[0-9A-F]{8}$/, '') === `Observability${name}`,
    );
    expect(found).toHaveLength(1);
    return found[0][1].Properties;
  };

  test('the alarm topic is encrypted, refuses plain HTTP, and has no subscriber by default', () => {
    expect(topic.Properties.KmsMasterKeyId).toBeDefined();
    expect(topic.Properties.DisplayName).toBe('afxm-llm-gateway test alarms');
    template.hasResourceProperties('AWS::SNS::TopicPolicy', {
      Topics: [{ Ref: topicId }],
      PolicyDocument: {
        Statement: [
          Match.objectLike({
            Effect: 'Deny',
            Action: 'sns:Publish',
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          }),
        ],
      },
    });
    template.resourceCountIs('AWS::SNS::Subscription', 0);
    expect(outputs(template).AlarmTopicArn.Value).toEqual({ Ref: topicId });
  });

  test('alarmEmail subscribes that address to the topic', () => {
    synth({ ...httpConfig, alarmEmail: 'ops@example.com' }).hasResourceProperties(
      'AWS::SNS::Subscription',
      { Protocol: 'email', Endpoint: 'ops@example.com', TopicArn: { Ref: topicId } },
    );
  });

  test('every alarm notifies the topic when it fires and when it clears', () => {
    expect(alarms.map(([id]) => id.replace(/^Observability|[0-9A-F]{8}$/g, '')).sort()).toEqual([
      'DailyCost',
      'DatabaseCpu',
      'DatabaseStorage',
      'FallbackFailures',
      'Http5xx',
      'Latency',
      'Throttles',
      'UnhealthyTasks',
    ]);
    for (const [, resource] of alarms) {
      expect(resource.Properties.AlarmActions).toEqual([{ Ref: topicId }]);
      expect(resource.Properties.OKActions).toEqual([{ Ref: topicId }]);
      expect(resource.Properties.AlarmDescription).toEqual(expect.stringMatching(/\S{3,}/));
      expect(resource.Properties.ActionsEnabled).not.toBe(false);
    }
  });

  test('5xx: target and load balancer errors together, ten in five minutes', () => {
    const properties = alarm('Http5xx');
    const metrics = properties.Metrics as {
      Id: string;
      Expression?: string;
      ReturnData?: boolean;
      MetricStat?: {
        Metric: { Namespace: string; MetricName: string };
        Period: number;
        Stat: string;
      };
    }[];
    expect(metrics.find((m) => m.Expression)).toEqual(
      expect.objectContaining({ Expression: 'target + elb', ReturnData: true }),
    );
    expect(
      metrics
        .filter((m) => m.MetricStat)
        .map((m) => [
          m.Id,
          m.MetricStat?.Metric.Namespace,
          m.MetricStat?.Metric.MetricName,
          m.MetricStat?.Period,
          m.MetricStat?.Stat,
        ]),
    ).toEqual([
      ['target', 'AWS/ApplicationELB', 'HTTPCode_Target_5XX_Count', 300, 'Sum'],
      ['elb', 'AWS/ApplicationELB', 'HTTPCode_ELB_5XX_Count', 300, 'Sum'],
    ]);
    expect(properties).toEqual(
      expect.objectContaining({
        Threshold: 10,
        EvaluationPeriods: 1,
        ComparisonOperator: 'GreaterThanOrEqualToThreshold',
        TreatMissingData: 'notBreaching',
      }),
    );
  });

  test('latency: p95 response time at the configured threshold for 15 minutes', () => {
    expect(alarm('Latency')).toEqual(
      expect.objectContaining({
        Namespace: 'AWS/ApplicationELB',
        MetricName: 'TargetResponseTime',
        ExtendedStatistic: 'p95',
        Period: 300,
        EvaluationPeriods: 3,
        Threshold: 60,
        ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      }),
    );
    synth({ ...httpConfig, latencyAlarmSeconds: 25 }).hasResourceProperties(
      'AWS::CloudWatch::Alarm',
      { MetricName: 'TargetResponseTime', Threshold: 25 },
    );
  });

  test('throttles and failed fallbacks: the gateway metrics, with no dimension', () => {
    expect(METRIC_NAMESPACE).toBe('AfxmLlmGateway');
    expect(alarm('Throttles')).toEqual(
      expect.objectContaining({
        Namespace: METRIC_NAMESPACE,
        MetricName: 'Throttles',
        Statistic: 'Sum',
        Period: 300,
        Threshold: 5,
        EvaluationPeriods: 1,
        TreatMissingData: 'notBreaching',
      }),
    );
    expect(alarm('FallbackFailures')).toEqual(
      expect.objectContaining({
        Namespace: METRIC_NAMESPACE,
        MetricName: 'FallbackFailures',
        Statistic: 'Sum',
        Threshold: 1,
      }),
    );
    // A dimension would match no series: the totals are emitted without one.
    expect(alarm('Throttles')).not.toHaveProperty('Dimensions');
    expect(alarm('FallbackFailures')).not.toHaveProperty('Dimensions');
  });

  test('cost: estimated spend per day at the configured threshold', () => {
    expect(alarm('DailyCost')).toEqual(
      expect.objectContaining({
        Namespace: METRIC_NAMESPACE,
        MetricName: 'CostUSD',
        Statistic: 'Sum',
        Period: 86400,
        EvaluationPeriods: 1,
        Threshold: 50,
        ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      }),
    );
    expect(alarm('DailyCost')).not.toHaveProperty('Dimensions');
    synth({ ...httpConfig, dailyCostAlarmUsd: 125.5 }).hasResourceProperties(
      'AWS::CloudWatch::Alarm',
      {
        MetricName: 'CostUSD',
        Threshold: 125.5,
        AlarmDescription: Match.stringLikeRegexp('125.5 USD'),
      },
    );
  });

  test('health: too few healthy tasks, database CPU, and database storage', () => {
    expect(alarm('UnhealthyTasks')).toEqual(
      expect.objectContaining({
        MetricName: 'HealthyHostCount',
        Statistic: 'Minimum',
        Threshold: 2,
        ComparisonOperator: 'LessThanThreshold',
        // No data means no healthy task.
        TreatMissingData: 'breaching',
      }),
    );
    const [database] = only(template, 'AWS::RDS::DBInstance');
    const dimensions = [{ Name: 'DBInstanceIdentifier', Value: { Ref: database } }];
    expect(alarm('DatabaseCpu')).toEqual(
      expect.objectContaining({
        Namespace: 'AWS/RDS',
        MetricName: 'CPUUtilization',
        Threshold: 80,
        Dimensions: dimensions,
      }),
    );
    expect(alarm('DatabaseStorage')).toEqual(
      expect.objectContaining({
        Namespace: 'AWS/RDS',
        MetricName: 'FreeStorageSpace',
        Threshold: 2 * 1024 ** 3,
        ComparisonOperator: 'LessThanThreshold',
        Dimensions: dimensions,
      }),
    );
  });

  describe('dashboard', () => {
    const [dashboardId, dashboard] = only(template, 'AWS::CloudWatch::Dashboard');
    const body = render(dashboard.Properties.DashboardBody);
    interface Widget {
      type: string;
      properties: {
        title?: string;
        metrics?: unknown[][];
        markdown?: string;
        alarms?: string[];
        query?: string;
        view?: string;
      };
    }
    const widgets = (JSON.parse(body) as { widgets: Widget[] }).widgets;
    const titled = (title: RegExp): Widget => {
      const found = widgets.filter((w) => title.test(w.properties.title ?? ''));
      expect(found).toHaveLength(1);
      return found[0];
    };

    test('is named after the environment and linked from an output', () => {
      expect(dashboard.Properties.DashboardName).toBe('afxm-llm-gateway-test');
      // Database health sits beside the load balancer and task graphs.
      expect(body).toContain('AWS/RDS');
      expect(body).toContain('DatabaseConnections');
      expect(render(outputs(template).DashboardUrl.Value)).toBe(
        `https://${REGION}.console.aws.amazon.com/cloudwatch/home?region=${REGION}#dashboards/dashboard/\${${dashboardId}}`,
      );
    });

    test('shows every model family: the Bedrock families of the catalog, and Gemini', () => {
      expect(FAMILY_NAMES).toEqual([
        'claude',
        'nova',
        'ergo',
        'openai',
        'meta',
        'mistral',
        'xai',
        'zai',
        'moonshot',
        'qwen',
        'nvidia',
        'minimax',
        'gemma',
        'gemini',
      ]);
      for (const [title, metric] of [
        [/^Requests by model family/, 'Requests'],
        [/^Latency p95 by model family/, 'LatencyMs'],
      ] as const) {
        expect(titled(title).properties.metrics?.map((m) => m.slice(0, 4))).toEqual(
          FAMILY_NAMES.map((family) => [METRIC_NAMESPACE, metric, 'Family', family]),
        );
      }
      expect(
        titled(/^Tokens by model family/).properties.metrics?.map((m) => m.slice(1, 4)),
      ).toEqual([
        ...FAMILY_NAMES.map((family) => ['InputTokens', 'Family', family]),
        ...FAMILY_NAMES.map((family) => ['OutputTokens', 'Family', family]),
      ]);
    });

    test('shows the region served by model calls from the llm_request log lines', () => {
      const widget = titled(/^Model calls by region served/);
      expect(widget.type).toBe('log');
      expect(widget.properties.view).toBe('table');
      // The log group is the gateway's own (a reference to it), and Region is the
      // field metrics.py writes.
      expect(widget.properties.query).toMatch(/^SOURCE '\$\{GatewayLiteLLMLogs\w+\}' \| /);
      expect(widget.properties.query).toContain('filter event = "llm_request"');
      expect(widget.properties.query).toMatch(/stats sum\(Requests\) as requests.* by Region/);
    });

    test('shows requests, latency, tokens, cost, errors, throttles, and fallbacks', () => {
      const headline = titled(/^Last 24 hours/).properties.metrics?.map((m) => m[1]);
      expect(headline).toEqual([
        'Requests',
        'Errors',
        'Throttles',
        'Fallbacks',
        'InputTokens',
        'OutputTokens',
        'CostUSD',
      ]);
      expect(
        titled(/^Latency per model call/).properties.metrics?.map(
          (m) => (m[2] as { stat: string }).stat,
        ),
      ).toEqual(['p50', 'p95', 'p99']);
      // Per model, per key, and per team series are found when the dashboard is viewed.
      const searches = [
        ...body.matchAll(/SEARCH\('\{AfxmLlmGateway,([A-Za-z,]+)\} MetricName=\\"(\w+)\\"/g),
      ]
        .map((m) => `${m[2]} by ${m[1]}`)
        .sort();
      expect(searches).toEqual([
        'CostUSD by KeyAlias',
        'CostUSD by ModelGroup,Model',
        'CostUSD by Team',
        'Errors by ModelGroup,Model',
        'Fallbacks by ModelGroup',
        'LatencyMs by ModelGroup,Model',
        'OcrCostUSD by KeyAlias',
        'OcrCostUSD by Team',
        'Requests by ModelGroup,Model',
      ]);
      expect(body).toContain('FallbackFailures');
      for (const metric of [
        'RequestCount',
        'HTTPCode_Target_5XX_Count',
        'HTTPCode_ELB_5XX_Count',
        'TargetResponseTime',
        'CPUUtilization',
        'MemoryUtilization',
        'HealthyHostCount',
      ]) {
        expect(body).toContain(`"${metric}"`);
      }
    });

    test('shows OCR requests, errors, pages, latency, cost per key and team, and the region served', () => {
      expect(OCR_REGIONS).toEqual(['eu', 'global']);
      expect(titled(/^OCR: requests and errors/).properties.metrics?.map((m) => m[1])).toEqual([
        'OcrRequests',
        'OcrErrors',
      ]);
      expect(
        titled(/^OCR: pages processed, by region served/).properties.metrics?.map((m) =>
          m.slice(0, 4),
        ),
      ).toEqual([
        [METRIC_NAMESPACE, 'OcrPages', 'Region', 'eu'],
        [METRIC_NAMESPACE, 'OcrPages', 'Region', 'global'],
      ]);
      expect(
        titled(/^OCR: requests by region served/).properties.metrics?.map((m) => m.slice(1, 4)),
      ).toEqual([
        ['OcrRequests', 'Region', 'eu'],
        ['OcrRequests', 'Region', 'global'],
      ]);
      expect(
        titled(/^OCR: latency/).properties.metrics?.map((m) => (m[2] as { stat: string }).stat),
      ).toEqual(['p50', 'p95']);
      expect(JSON.stringify(titled(/^OCR: cost \(USD\) by team/).properties)).toContain(
        'OcrCostUSD',
      );
      expect(JSON.stringify(titled(/^OCR: cost \(USD\) by key/).properties)).toContain(
        'OcrCostUSD',
      );
    });

    test('lists the catalog prices its cost figures use', () => {
      const text = widgets.find((w) => w.type === 'text')?.properties.markdown ?? '';
      const entries = catalogEntries(loadLiteLLMConfig(CATALOG_PATH, {}));
      expect(entries).toHaveLength(5);
      for (const entry of entries) {
        const row = text.split('\n').find((line) => line.startsWith(`| ${entry.catalogId} |`));
        expect(row?.split('|').map((cell) => cell.trim())).toEqual([
          '',
          entry.catalogId,
          entry.tier,
          entry.bedrockId,
          (entry.inputCostPerToken * 1e6).toFixed(3),
          (entry.outputCostPerToken * 1e6).toFixed(3),
          '',
        ]);
      }
      // USD per million tokens, as the header says.
      expect(text).toContain(
        '| claude-sonnet | complex | eu.anthropic.claude-sonnet-5-5 | 2.200 | 11.000 |',
      );
    });

    test('shows the state of every alarm', () => {
      const status = widgets.find((w) => w.type === 'alarm');
      expect(status?.properties.alarms).toHaveLength(8);
      expect(status?.properties.alarms?.sort()).toEqual(
        alarms.map(([id]) => `\${${id}.Arn}`).sort(),
      );
    });
  });
});

describe('GatewayStack optional features', () => {
  const FEATURE_VARIABLES = ['GUARDRAIL_ID', 'GUARDRAIL_VERSION', 'REQUEST_LOG_BUCKET'];

  test('all are off by default: no guardrail, no request-log bucket, both intervals 0', () => {
    const template = synth(httpsConfig);
    template.resourceCountIs('AWS::Bedrock::Guardrail', 0);
    template.resourceCountIs('AWS::Bedrock::GuardrailVersion', 0);
    template.resourceCountIs('AWS::S3::Bucket', 1); // the access-log bucket
    expect(parameters(template)).toEqual(
      expect.objectContaining({
        RESPONSE_CACHE_TTL_SECONDS: '0',
        HEALTH_CHECK_INTERVAL_SECONDS: '0',
      }),
    );
    for (const name of FEATURE_VARIABLES) expect(environment(template)).not.toHaveProperty(name);
    const actions = policyStatements(template).flatMap((s) => [s.Action].flat());
    expect(actions).not.toContain('bedrock:ApplyGuardrail');
    expect(actions.filter((a) => a.startsWith('s3:'))).toEqual([]);
  });

  test('the response cache and the health checks reach the task as settings', () => {
    const template = synth({
      ...httpsConfig,
      enableRedis: true,
      responseCacheTtlSeconds: 120,
      healthCheckIntervalSeconds: 3600,
    });
    expect(parameters(template)).toEqual(
      expect.objectContaining({
        RESPONSE_CACHE_TTL_SECONDS: '120',
        HEALTH_CHECK_INTERVAL_SECONDS: '3600',
      }),
    );
    // The cache the answers go to is the one the counters use.
    expect(environment(template)).toHaveProperty('REDIS_HOST');
  });

  test('enableGuardrail: one guardrail with a version, applied by the task role only', () => {
    const template = synth({ ...httpsConfig, enableGuardrail: true });
    const [guardrailId, guardrail] = only(template, 'AWS::Bedrock::Guardrail');
    const [versionId, version] = only(template, 'AWS::Bedrock::GuardrailVersion');
    expect(guardrail.Properties.Name).toBe('afxm-llm-gateway-test');
    const filters = (
      guardrail.Properties.ContentPolicyConfig as {
        FiltersConfig: { Type: string; InputStrength: string; OutputStrength: string }[];
      }
    ).FiltersConfig;
    expect(filters).toEqual([
      ...CONTENT_FILTERS.map((Type) => ({
        Type,
        InputStrength: 'MEDIUM',
        OutputStrength: 'MEDIUM',
      })),
      { Type: 'PROMPT_ATTACK', InputStrength: 'MEDIUM', OutputStrength: 'NONE' },
    ]);
    expect(CONTENT_FILTERS).toEqual(['SEXUAL', 'VIOLENCE', 'HATE', 'INSULTS', 'MISCONDUCT']);
    // Sensitive information is masked, not blocked: the request still gets an answer.
    expect(guardrail.Properties.SensitiveInformationPolicyConfig).toEqual({
      PiiEntitiesConfig: MASKED_ENTITIES.map((Type) => ({ Type, Action: 'ANONYMIZE' })),
    });
    expect(MASKED_ENTITIES).toEqual(
      expect.arrayContaining(['EMAIL', 'PHONE', 'INTERNATIONAL_BANK_ACCOUNT_NUMBER', 'PASSWORD']),
    );
    expect(MASKED_ENTITIES).not.toContain('NAME');
    expect(version.Properties.GuardrailIdentifier).toEqual({
      'Fn::GetAtt': [guardrailId, 'GuardrailId'],
    });
    expect(environment(template)).toEqual(
      expect.objectContaining({
        GUARDRAIL_ID: { 'Fn::GetAtt': [guardrailId, 'GuardrailId'] },
        GUARDRAIL_VERSION: { 'Fn::GetAtt': [versionId, 'Version'] },
      }),
    );
    const apply = policyStatements(template).filter((s) =>
      [s.Action].flat().includes('bedrock:ApplyGuardrail'),
    );
    expect(apply).toEqual([
      {
        Sid: 'ApplyTheGatewayGuardrail',
        Effect: 'Allow',
        Action: 'bedrock:ApplyGuardrail',
        Resource: { 'Fn::GetAtt': [guardrailId, 'GuardrailArn'] },
      },
    ]);
  });

  test('enableRequestLog: an encrypted bucket the task role can only write under requests/', () => {
    const template = synth({ ...httpsConfig, enableRequestLog: true });
    const buckets = Object.entries(resources(template, 'AWS::S3::Bucket')).filter(([id]) =>
      id.startsWith('RequestLog'),
    );
    expect(buckets).toHaveLength(1);
    const [bucketId, bucket] = buckets[0];
    expect(bucket.DeletionPolicy).toBe('Retain');
    expect(bucket.Properties).toEqual(
      expect.objectContaining({
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [
            {
              BucketKeyEnabled: true,
              ServerSideEncryptionByDefault: {
                SSEAlgorithm: 'aws:kms',
                KMSMasterKeyID: expect.anything() as unknown,
              },
            },
          ],
        },
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        LifecycleConfiguration: {
          Rules: [{ ExpirationInDays: REQUEST_LOG_DAYS, Status: 'Enabled' }],
        },
      }),
    );
    expect(environment(template).REQUEST_LOG_BUCKET).toEqual({ Ref: bucketId });
    expect([REQUEST_LOG_PREFIX, REQUEST_LOG_DAYS]).toEqual(['requests', 90]);
    const statements = policyStatements(template, /^TaskRoleDefaultPolicy/);
    // Write only: no read, list, or delete.
    expect(statements.filter((s) => [s.Action].flat().some((a) => a.startsWith('s3:')))).toEqual([
      {
        Sid: 'WriteRequestRecords',
        Effect: 'Allow',
        Action: 's3:PutObject',
        Resource: { 'Fn::Join': ['', [{ 'Fn::GetAtt': [bucketId, 'Arn'] }, '/requests/*']] },
      },
    ]);
    const [keyId] = only(template, 'AWS::KMS::Key');
    expect(statements.filter((s) => [s.Action].flat().some((a) => a.startsWith('kms:')))).toEqual([
      {
        Sid: 'EncryptRequestRecords',
        Effect: 'Allow',
        Action: 'kms:GenerateDataKey',
        Resource: { 'Fn::GetAtt': [keyId, 'Arn'] },
      },
    ]);
  });
});

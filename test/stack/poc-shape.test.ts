import * as cdk from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import type { GatewayConfig } from '../../lib/config';
import { GatewayStack } from '../../lib/gateway-stack';
import { IMAGES_KEPT, RegistryStack } from '../../lib/registry-stack';
import {
  ACCOUNT,
  CERTIFICATE_ARN,
  certArnConfig,
  DB_SUBNETS,
  HOSTED_ZONE_CONTEXT,
  HOSTED_ZONE_ID,
  httpConfig,
  httpsConfig,
  pocConfig,
  PRIVATE_SUBNETS,
  REGION,
  VPC_ID,
} from './helpers';

interface Resource {
  Type: string;
  Properties: Record<string, unknown>;
  DeletionPolicy?: string;
  UpdateReplacePolicy?: string;
}

function synthStack(config: GatewayConfig): GatewayStack {
  const app = new cdk.App({ context: HOSTED_ZONE_CONTEXT });
  return new GatewayStack(app, 'TestStack', {
    config,
    env: { account: ACCOUNT, region: REGION },
    modelOverrideEnv: {},
  });
}
const synth = (config: GatewayConfig) => Template.fromStack(synthStack(config));
const resources = (template: Template, type: string) =>
  Object.values(template.findResources(type) as Record<string, Resource>);
const only = (template: Template, type: string): Resource => {
  const found = resources(template, type);
  expect(found).toHaveLength(1);
  return found[0];
};
const types = (template: Template) =>
  Object.values(template.toJSON().Resources as Record<string, Resource>).map((r) => r.Type);
const parameters = (template: Template): Record<string, string> =>
  Object.fromEntries(
    resources(template, 'AWS::SSM::Parameter').map((p) => [
      String(p.Properties.Name).split('/').pop()!,
      p.Properties.Value as string,
    ]),
  );
const outputs = (template: Template) =>
  template.toJSON().Outputs as Record<string, { Value: unknown; Description?: string }>;
const privateIds = PRIVATE_SUBNETS.map((s) => s.subnetId);
const dbIds = DB_SUBNETS.map((s) => s.subnetId);

describe('private POC shape: existing VPC, internal load balancer, registry image', () => {
  const stack = synthStack(pocConfig);
  const template = Template.fromStack(stack);

  test('creates no network resource and never touches the default security group', () => {
    const all = types(template);
    for (const type of [
      'AWS::EC2::VPC',
      'AWS::EC2::Subnet',
      'AWS::EC2::NatGateway',
      'AWS::EC2::RouteTable',
      'AWS::EC2::Route',
      'AWS::EC2::SubnetRouteTableAssociation',
      'AWS::EC2::InternetGateway',
      'AWS::EC2::VPCGatewayAttachment',
      'AWS::EC2::EIP',
      'AWS::EC2::FlowLog',
      'AWS::EC2::VPCEndpoint',
      'Custom::VpcRestrictDefaultSG',
      'AWS::Lambda::Function',
      'AWS::WAFv2::WebACL',
      'AWS::WAFv2::WebACLAssociation',
      'AWS::CertificateManager::Certificate',
    ]) {
      expect(all).not.toContain(type);
    }
    expect(all.filter((t) => t.startsWith('AWS::EC2::') && !/SecurityGroup/.test(t))).toEqual([]);
    for (const group of resources(template, 'AWS::EC2::SecurityGroup')) {
      expect(group.Properties.VpcId).toBe(VPC_ID);
    }
    expect(stack.network.imported).toBe(true);
    expect(stack.network.flowLogGroup).toBeUndefined();
    expect(stack.network.interfaceEndpoints).toEqual([]);
    expect(stack.waf).toBeUndefined();
  });

  test('uses the zones of the given subnets and needs no lookup', () => {
    expect(stack.availabilityZones).toEqual(['eu-west-1a', 'eu-west-1b']);
    expect(cdk.App.of(stack)!.synth().manifest.missing ?? []).toEqual([]);
    const zones = synthStack({
      ...pocConfig,
      vpc: {
        ...pocConfig.vpc!,
        privateSubnets: [
          { subnetId: 'subnet-0aaaaaaaaaaaaaaa1', availabilityZone: 'eu-west-1c' },
          { subnetId: 'subnet-0bbbbbbbbbbbbbbb2', availabilityZone: 'eu-west-1a' },
          { subnetId: 'subnet-0eeeeeeeeeeeeeee5', availabilityZone: 'eu-west-1c' },
        ],
      },
    });
    expect(zones.availabilityZones).toEqual(['eu-west-1a', 'eu-west-1c']);
  });

  test('the load balancer is internal, in the private subnets, open to each listed network', () => {
    const loadBalancer = only(template, 'AWS::ElasticLoadBalancingV2::LoadBalancer');
    expect(loadBalancer.Properties.Scheme).toBe('internal');
    expect(loadBalancer.Properties.Subnets).toEqual(privateIds);
    expect(loadBalancer.Properties.LoadBalancerAttributes).toEqual(
      expect.arrayContaining([
        { Key: 'idle_timeout.timeout_seconds', Value: '600' },
        { Key: 'routing.http.drop_invalid_header_fields.enabled', Value: 'true' },
        { Key: 'access_logs.s3.enabled', Value: 'true' },
      ]),
    );
    const group = resources(template, 'AWS::EC2::SecurityGroup').find((g) =>
      /-alb$/.test(String(g.Properties.GroupName)),
    );
    const ingress = (
      group?.Properties.SecurityGroupIngress as { CidrIp: string; FromPort: number }[]
    ).map((rule) => `${rule.CidrIp}:${rule.FromPort}`);
    expect(ingress.sort()).toEqual(
      ['10.166.0.0/16:443', '10.166.0.0/16:80', '172.0.0.0/8:443', '172.0.0.0/8:80'].sort(),
    );
    expect(JSON.stringify(template.toJSON())).not.toContain(
      '"CidrIp":"0.0.0.0/0","Description":"G',
    );
    // The admin rule lists both admin networks.
    const admin = resources(template, 'AWS::ElasticLoadBalancingV2::ListenerRule').find(
      (rule) => rule.Properties.Priority === 20,
    );
    expect(admin?.Properties.Conditions).toEqual([
      { Field: 'source-ip', SourceIpConfig: { Values: ['10.166.0.0/16', '172.0.0.0/8'] } },
    ]);
    expect(outputs(template).AdminUiUrl.Description).toMatch(
      /reachable from 10\.166\.0\.0\/16, 172\.0\.0\.0\/8 only/,
    );
  });

  test('HTTPS with the reused certificate, and HTTP redirects to it', () => {
    const listeners = resources(template, 'AWS::ElasticLoadBalancingV2::Listener');
    expect(listeners).toHaveLength(2);
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Port: 443,
      Protocol: 'HTTPS',
      Certificates: [{ CertificateArn: CERTIFICATE_ARN }],
    });
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Port: 80,
      DefaultActions: [
        {
          Type: 'redirect',
          RedirectConfig: { Port: '443', Protocol: 'HTTPS', StatusCode: 'HTTP_301' },
        },
      ],
    });
  });

  test('adds one alias record per name to the imported zone, and nothing else to it', () => {
    const records = resources(template, 'AWS::Route53::RecordSet');
    expect(records.map((r) => r.Properties.Name).sort()).toEqual([
      'llm-dashboard.example.com.',
      'llm-gateway.example.com.',
    ]);
    for (const record of records) {
      expect(record.Properties.Type).toBe('A');
      expect(record.Properties.HostedZoneId).toBe(HOSTED_ZONE_ID);
      expect(record.Properties.AliasTarget).toEqual(
        expect.objectContaining({
          HostedZoneId: {
            'Fn::GetAtt': [
              expect.stringMatching(/^GatewayInternalLoadBalancer/),
              'CanonicalHostedZoneID',
            ],
          },
        }),
      );
    }
    expect(types(template).filter((t) => t.startsWith('AWS::Route53::'))).toEqual([
      'AWS::Route53::RecordSet',
      'AWS::Route53::RecordSet',
    ]);
  });

  test('the Admin UI, the SSO return, and the first CORS origin use the UI name', () => {
    const settings = parameters(template);
    expect(settings.PROXY_BASE_URL).toBe('https://llm-dashboard.example.com');
    expect(settings.LITELLM_CORS_ORIGINS).toBe(
      'https://llm-dashboard.example.com,https://llm-gateway.example.com',
    );
    expect(settings.PROXY_LOGOUT_URL).toContain(
      `returnTo=${encodeURIComponent('https://llm-dashboard.example.com/ui/')}`,
    );
    const all = outputs(template);
    expect(all.GatewayUrl.Value).toBe('https://llm-gateway.example.com');
    expect(all.UiUrl.Value).toBe('https://llm-dashboard.example.com');
    expect(all.AdminUiUrl.Value).toBe('https://llm-dashboard.example.com/ui/');
    expect(all.LoadBalancerDnsName.Description).toMatch(/alias records of llm-gateway/);
    expect(stack.gateway.uiUrl).toBe('https://llm-dashboard.example.com');
  });

  test('runs one task without a public address, from the registry image, with no asset', () => {
    const service = only(template, 'AWS::ECS::Service');
    expect(service.Properties.DesiredCount).toBe(1);
    const network = (
      service.Properties.NetworkConfiguration as {
        AwsvpcConfiguration: { AssignPublicIp: string; Subnets: string[] };
      }
    ).AwsvpcConfiguration;
    expect(network.AssignPublicIp).toBe('DISABLED');
    expect(network.Subnets).toEqual(privateIds);
    template.hasResourceProperties('AWS::ApplicationAutoScaling::ScalableTarget', {
      MinCapacity: 1,
      MaxCapacity: 3,
    });
    const task = only(template, 'AWS::ECS::TaskDefinition');
    expect(task.Properties.Cpu).toBe('1024');
    expect(task.Properties.Memory).toBe('2048');
    const [container] = task.Properties.ContainerDefinitions as { Image: unknown }[];
    expect(JSON.stringify(container.Image)).toContain('/afxm-llm-gateway/gateway:0a1b2c3');
    expect(JSON.stringify(container.Image)).toContain(`${ACCOUNT}.dkr.ecr.${REGION}.`);
    expect(JSON.stringify(container.Image)).not.toContain('cdk-hnb659fds-container-assets');
    const assembly = cdk.App.of(stack)!.synth();
    const assets = assembly.getStackByName('TestStack').assets;
    expect(assets.filter((a) => a.packaging === 'container-image')).toEqual([]);
    // The execution role pulls from that repository only.
    const pull = resources(template, 'AWS::IAM::Policy')
      .flatMap(
        (p) =>
          (p.Properties.PolicyDocument as { Statement: { Action: unknown; Resource: unknown }[] })
            .Statement,
      )
      .find((s) => [s.Action].flat().includes('ecr:BatchGetImage'));
    expect(JSON.stringify(pull?.Resource)).toContain(':repository/afxm-llm-gateway/gateway');
  });

  test('the database: smallest class, the given subnets, and every protection kept', () => {
    const instance = only(template, 'AWS::RDS::DBInstance');
    const keyArn = { 'Fn::GetAtt': [expect.stringMatching(/^Key/), 'Arn'] };
    expect(instance.Properties).toEqual(
      expect.objectContaining({
        DBInstanceClass: 'db.t4g.micro',
        AllocatedStorage: '20',
        MaxAllocatedStorage: 50,
        MultiAZ: false,
        StorageEncrypted: true,
        KmsKeyId: keyArn,
        BackupRetentionPeriod: 7,
        DeletionProtection: true,
        PubliclyAccessible: false,
        EnablePerformanceInsights: true,
      }),
    );
    expect(instance.DeletionPolicy).toBe('Snapshot');
    const subnetGroup = only(template, 'AWS::RDS::DBSubnetGroup');
    expect(subnetGroup.Properties.SubnetIds).toEqual(dbIds);
    expect(instance.Properties.DBSubnetGroupName).toEqual({
      Ref: expect.stringMatching(/^DatabaseInstanceSubnetGroup/) as string,
    });
    // One way in: the task security group, on the database port.
    const ingress = resources(template, 'AWS::EC2::SecurityGroupIngress').filter((rule) =>
      /^DatabaseInstanceSecurityGroup/.test(
        (rule.Properties.GroupId as { 'Fn::GetAtt': string[] })['Fn::GetAtt'][0],
      ),
    );
    expect(ingress).toHaveLength(1);
    expect(ingress[0].Properties.SourceSecurityGroupId).toEqual({
      'Fn::GetAtt': [expect.stringMatching(/^GatewayServiceSecurityGroup/), 'GroupId'],
    });
    expect(ingress[0].Properties).not.toHaveProperty('CidrIp');
  });

  test('every log group the stack creates keeps 14 days', () => {
    const groups = resources(template, 'AWS::Logs::LogGroup');
    // No flow log group: the VPC is not ours.
    expect(groups).toHaveLength(2);
    for (const group of groups) {
      expect(group.Properties.RetentionInDays).toBe(14);
      expect(group.Properties.KmsKeyId).toBeDefined();
    }
  });

  test('warns about the single task and the missing web ACL, and about nothing else', () => {
    const warnings = Annotations.fromStack(stack)
      .findWarning('*', Match.anyValue())
      .map((w) => w.entry.data as string);
    expect(warnings).toHaveLength(2);
    expect(warnings.join('\n')).toMatch(/desiredCount=1[\s\S]*outage/);
    expect(warnings.join('\n')).toMatch(/enableWaf=false/);
    expect(Annotations.fromStack(stack).findError('*', Match.anyValue())).toEqual([]);
    // The alarms and the dashboard are still there.
    template.resourceCountIs('AWS::CloudWatch::Alarm', 8);
    template.resourceCountIs('AWS::CloudWatch::Dashboard', 1);
    expect(outputs(template)).toHaveProperty('DashboardUrl');
  });

  test('the bare UI name redirects to /ui/, before every other rule', () => {
    const rule = resources(template, 'AWS::ElasticLoadBalancingV2::ListenerRule')
      .map((r) => r.Properties)
      .find((p) => p.Priority === 5);
    expect(rule?.Conditions).toEqual([
      { Field: 'host-header', HostHeaderConfig: { Values: [pocConfig.uiDomainName] } },
      { Field: 'path-pattern', PathPatternConfig: { Values: ['/'] } },
    ]);
    expect(rule?.Actions).toEqual([
      { Type: 'redirect', RedirectConfig: { Path: '/ui/', StatusCode: 'HTTP_302' } },
    ]);
  });

  test('one shared cache node: Valkey, encrypted, with a token, open to the tasks only', () => {
    const node = only(template, 'AWS::ElastiCache::ReplicationGroup');
    expect(node.Properties).toMatchObject({
      ReplicationGroupId: 'afxm-llm-gateway-test',
      Engine: 'valkey',
      CacheNodeType: 'cache.t4g.micro',
      NumCacheClusters: 1,
      Port: 6380,
      TransitEncryptionEnabled: true,
      AtRestEncryptionEnabled: true,
      SnapshotRetentionLimit: 0,
    });
    expect(JSON.stringify(node.Properties.AuthToken)).toMatch(/resolve:secretsmanager/);
    const subnets = only(template, 'AWS::ElastiCache::SubnetGroup');
    expect(subnets.Properties.SubnetIds).toEqual(dbIds);
    const group = resources(template, 'AWS::EC2::SecurityGroup').find((g) =>
      /-cache$/.test(String(g.Properties.GroupName)),
    );
    expect(group?.Properties.SecurityGroupIngress).toBeUndefined();
    const task = only(template, 'AWS::ECS::TaskDefinition');
    const container = (
      task.Properties.ContainerDefinitions as {
        Environment: { Name: string; Value: unknown }[];
        Secrets: { Name: string }[];
      }[]
    )[0];
    const env = Object.fromEntries(container.Environment.map((e) => [e.Name, e.Value]));
    expect(env).toMatchObject({ REDIS_PORT: '6380', REDIS_SSL: 'True' });
    expect(env.REDIS_HOST).toEqual({
      'Fn::GetAtt': [expect.any(String), 'PrimaryEndPoint.Address'],
    });
    expect(container.Secrets.map((x) => x.Name)).toContain('REDIS_PASSWORD');
  });

  test('enableRedis=false creates no cache and sets no REDIS variable', () => {
    const without = synth({ ...pocConfig, enableRedis: false });
    without.resourceCountIs('AWS::ElastiCache::ReplicationGroup', 0);
    without.resourceCountIs('AWS::ElastiCache::SubnetGroup', 0);
    expect(JSON.stringify(without.toJSON())).not.toMatch(/REDIS_/);
  });

  test('every nameable resource follows the naming convention, with no generated name', () => {
    const names = (type: string, property: string) =>
      resources(template, type)
        .map((r) => r.Properties[property] as string)
        .sort();
    const base = 'afxm-llm-gateway-test';
    expect(names('AWS::ECS::Cluster', 'ClusterName')).toEqual([base]);
    expect(names('AWS::ECS::Service', 'ServiceName')).toEqual([base]);
    expect(names('AWS::ECS::TaskDefinition', 'Family')).toEqual([base]);
    expect(names('AWS::ElasticLoadBalancingV2::LoadBalancer', 'Name')).toEqual([base]);
    expect(names('AWS::ElasticLoadBalancingV2::TargetGroup', 'Name')).toEqual([base]);
    expect(names('AWS::RDS::DBInstance', 'DBInstanceIdentifier')).toEqual([base]);
    expect(names('AWS::CloudWatch::Dashboard', 'DashboardName')).toEqual([base]);
    expect(names('AWS::KMS::Alias', 'AliasName')).toEqual([`alias/${base}`]);
    expect(names('AWS::EC2::SecurityGroup', 'GroupName')).toEqual(
      ['alb', 'cache', 'db', 'tasks'].map((role) => `${base}-${role}`),
    );
    expect(names('AWS::IAM::Role', 'RoleName')).toEqual([`${base}-execution`, `${base}-task`]);
    expect(names('AWS::SNS::Topic', 'TopicName')).toEqual([`${base}-alarms`]);
    expect(names('AWS::ApplicationAutoScaling::ScalingPolicy', 'PolicyName')).toEqual([
      `${base}-cpu`,
      `${base}-memory`,
    ]);
    const alarms = names('AWS::CloudWatch::Alarm', 'AlarmName');
    expect(alarms).toHaveLength(8);
    for (const alarm of alarms)
      expect(alarm).toMatch(/^afxm-llm-gateway-test-[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(alarms).toContain(`${base}-http-5xx`);
    // The database secret keeps a generated name: renaming it replaces the database.
    expect(names('AWS::SecretsManager::Secret', 'Name').filter(Boolean)).toEqual(
      ['cache', 'google-credentials', 'master-key'].map((n) => `afxm-llm-gateway/test/${n}`),
    );
    expect(names('AWS::Logs::LogGroup', 'LogGroupName')).toEqual([
      '/afxm-llm-gateway/test/litellm',
      `/aws/rds/instance/${base}/postgresql`,
    ]);
    // The pattern's generated outputs repeated GatewayUrl and LoadBalancerDnsName.
    for (const key of Object.keys(outputs(template))) expect(key).not.toMatch(/[0-9A-F]{8}$/);
  });
});

describe('existing VPC with vpcEndpoints=true', () => {
  const stack = synthStack({ ...pocConfig, vpcEndpoints: true });
  const template = Template.fromStack(stack);

  test('creates interface endpoints in the private subnets, open to the VPC range only', () => {
    const endpoints = resources(template, 'AWS::EC2::VPCEndpoint');
    expect(endpoints.map((e) => e.Properties.ServiceName).sort()).toEqual(
      ['bedrock-runtime', 'ecr.api', 'ecr.dkr', 'logs', 'secretsmanager', 'ssm', 'sts'].map(
        (service) => `com.amazonaws.${REGION}.${service}`,
      ),
    );
    for (const endpoint of endpoints) {
      expect(endpoint.Properties.VpcEndpointType).toBe('Interface');
      expect(endpoint.Properties.VpcId).toBe(VPC_ID);
      expect(endpoint.Properties.SubnetIds).toEqual(privateIds);
      expect(endpoint.Properties.PrivateDnsEnabled).toBe(true);
      // A gateway endpoint would need the VPC's route tables.
      expect(endpoint.Properties).not.toHaveProperty('RouteTableIds');
    }
    const groups = resources(template, 'AWS::EC2::SecurityGroup').filter((g) =>
      /Network\/Vpc\//.test(String(g.Properties.GroupDescription)),
    );
    for (const group of groups) {
      expect(group.Properties.SecurityGroupIngress).toEqual([
        expect.objectContaining({ CidrIp: '10.166.0.0/16', FromPort: 443, ToPort: 443 }),
      ]);
    }
    expect(groups).toHaveLength(7);
    expect(stack.network.bedrockEndpoint).toBeDefined();
  });

  test('says in a synth annotation that the S3 gateway endpoint is skipped', () => {
    const info = Annotations.fromStack(stack).findInfo('*', Match.anyValue());
    expect(info.map((i) => i.entry.data as string).join('\n')).toMatch(
      /Amazon S3 gateway endpoint is not[\s\S]*route tables/,
    );
    expect(types(template)).not.toContain('AWS::EC2::Route');
  });
});

describe('the options one at a time, on a VPC the stack creates', () => {
  test('defaults: public load balancer, asset image, web ACL, 1024/2048 task, db.t4g.small', () => {
    const template = synth(certArnConfig);
    expect(only(template, 'AWS::ElasticLoadBalancingV2::LoadBalancer').Properties.Scheme).toBe(
      'internet-facing',
    );
    template.resourceCountIs('AWS::WAFv2::WebACL', 1);
    template.resourceCountIs('AWS::EC2::VPC', 1);
    const task = only(template, 'AWS::ECS::TaskDefinition');
    expect([task.Properties.Cpu, task.Properties.Memory]).toEqual(['1024', '2048']);
    expect(JSON.stringify(task.Properties.ContainerDefinitions)).toContain('container-assets');
    expect(only(template, 'AWS::RDS::DBInstance').Properties).toEqual(
      expect.objectContaining({
        DBInstanceClass: 'db.t4g.small',
        AllocatedStorage: '20',
        MaxAllocatedStorage: 100,
        EnablePerformanceInsights: true,
      }),
    );
    expect(outputs(template)).not.toHaveProperty('UiUrl');
    expect(parameters(template).LITELLM_CORS_ORIGINS).toBe('https://llm-gateway.example.com');
  });

  test('internal=true in a new VPC puts the load balancer in the private subnets', () => {
    const template = synth({ ...certArnConfig, internal: true });
    const loadBalancer = only(template, 'AWS::ElasticLoadBalancingV2::LoadBalancer');
    expect(loadBalancer.Properties.Scheme).toBe('internal');
    const subnets = loadBalancer.Properties.Subnets as { Ref: string }[];
    expect(subnets).toHaveLength(2);
    for (const subnet of subnets) expect(subnet.Ref).toMatch(/privateSubnet/);
    template.resourceCountIs('AWS::EC2::VPC', 1);
  });

  test('vpcEndpoints=false in a new VPC leaves the NAT gateway to carry the traffic', () => {
    const template = synth({ ...httpConfig, vpcEndpoints: false });
    template.resourceCountIs('AWS::EC2::VPCEndpoint', 0);
    template.resourceCountIs('AWS::EC2::NatGateway', 1);
    template.resourceCountIs('AWS::EC2::FlowLog', 1);
  });

  test('task size, database size and storage, and Performance Insights follow the settings', () => {
    const template = synth({
      ...httpConfig,
      taskCpu: 512,
      taskMemoryMiB: 1024,
      dbInstanceSize: 'medium',
      dbAllocatedGb: 40,
      dbMaxAllocatedGb: 40,
      dbPerformanceInsights: false,
      logRetentionDays: 30,
    });
    const task = only(template, 'AWS::ECS::TaskDefinition');
    expect([task.Properties.Cpu, task.Properties.Memory]).toEqual(['512', '1024']);
    const instance = only(template, 'AWS::RDS::DBInstance');
    expect(instance.Properties).toEqual(
      expect.objectContaining({
        DBInstanceClass: 'db.t4g.medium',
        AllocatedStorage: '40',
        MaxAllocatedStorage: 40,
      }),
    );
    expect(instance.Properties.EnablePerformanceInsights).not.toBe(true);
    expect(instance.Properties).not.toHaveProperty('PerformanceInsightsKMSKeyId');
    const groups = resources(template, 'AWS::Logs::LogGroup');
    expect(groups).toHaveLength(3);
    for (const group of groups) expect(group.Properties.RetentionInDays).toBe(30);
    expect(
      only(synth({ ...httpConfig, dbInstanceSize: 'large' }), 'AWS::RDS::DBInstance').Properties
        .DBInstanceClass,
    ).toBe('db.t4g.large');
  });

  test('hosted zone by lookup with more names: one certificate for all, a record for each', () => {
    const template = synth({
      ...httpsConfig,
      additionalDomainNames: ['llm-dashboard.example.com'],
      uiDomainName: 'llm-dashboard.example.com',
    });
    expect(only(template, 'AWS::CertificateManager::Certificate').Properties).toEqual(
      expect.objectContaining({
        DomainName: 'llm-gateway.example.com',
        SubjectAlternativeNames: ['llm-dashboard.example.com'],
        ValidationMethod: 'DNS',
      }),
    );
    expect(
      resources(template, 'AWS::Route53::RecordSet')
        .map((r) => r.Properties.Name)
        .sort(),
    ).toEqual(['llm-dashboard.example.com.', 'llm-gateway.example.com.']);
    expect(parameters(template).PROXY_BASE_URL).toBe('https://llm-dashboard.example.com');
  });

  test('imported zone without a certificate: the stack creates one, validated in that zone', () => {
    const template = synth({ ...httpsConfig, hostedZoneId: HOSTED_ZONE_ID });
    const certificate = only(template, 'AWS::CertificateManager::Certificate');
    expect(certificate.Properties.DomainName).toBe('llm-gateway.example.com');
    expect(certificate.Properties).not.toHaveProperty('SubjectAlternativeNames');
    expect(certificate.Properties.DomainValidationOptions).toEqual([
      { DomainName: 'llm-gateway.example.com', HostedZoneId: HOSTED_ZONE_ID },
    ]);
    expect(only(template, 'AWS::Route53::RecordSet').Properties.HostedZoneId).toBe(HOSTED_ZONE_ID);
    expect(outputs(template)).not.toHaveProperty('LoadBalancerDnsName');
  });

  test('existing certificate and more names, no zone: no record, every name a CORS origin', () => {
    const template = synth({
      ...certArnConfig,
      additionalDomainNames: ['llm-dashboard.example.com', 'llm-api.example.com'],
    });
    template.resourceCountIs('AWS::Route53::RecordSet', 0);
    expect(parameters(template).PROXY_BASE_URL).toBe('https://llm-gateway.example.com');
    expect(parameters(template).LITELLM_CORS_ORIGINS).toBe(
      'https://llm-gateway.example.com,https://llm-dashboard.example.com,https://llm-api.example.com',
    );
    expect(outputs(template).LoadBalancerDnsName.Description).toMatch(
      /llm-gateway\.example\.com, llm-dashboard\.example\.com, llm-api\.example\.com.*CNAME/,
    );
  });

  test('enableWaf=false alone: no web ACL, one warning, everything else in place', () => {
    const stack = synthStack({ ...certArnConfig, enableWaf: false });
    const template = Template.fromStack(stack);
    template.resourceCountIs('AWS::WAFv2::WebACL', 0);
    template.resourceCountIs('AWS::WAFv2::WebACLAssociation', 0);
    template.resourceCountIs('AWS::CloudWatch::Alarm', 8);
    const warnings = Annotations.fromStack(stack).findWarning('*', Match.anyValue());
    expect(warnings).toHaveLength(1);
    expect(warnings[0].entry.data).toMatch(/no AWS WAF web ACL/);
  });

  test('a repository other than the default is used as named', () => {
    const template = synth({ ...httpConfig, image: { repository: 'team/gateway', tag: '1.4.0' } });
    const task = only(template, 'AWS::ECS::TaskDefinition');
    expect(JSON.stringify(task.Properties.ContainerDefinitions)).toContain('/team/gateway:1.4.0');
  });
});

describe('RegistryStack', () => {
  const app = new cdk.App();
  const stack = new RegistryStack(app, 'Registry', {
    envName: 'test',
    env: { account: ACCOUNT, region: REGION },
  });
  const template = Template.fromStack(stack);

  test('holds one repository and its key, and nothing else', () => {
    expect(types(template).sort()).toEqual([
      'AWS::ECR::Repository',
      'AWS::KMS::Alias',
      'AWS::KMS::Key',
    ]);
  });

  test('the repository: fixed name, immutable tags, scan on push, our key, last ten images', () => {
    const repository = only(template, 'AWS::ECR::Repository');
    expect(repository.Properties).toEqual(
      expect.objectContaining({
        RepositoryName: 'afxm-llm-gateway/gateway',
        ImageTagMutability: 'IMMUTABLE',
        ImageScanningConfiguration: { ScanOnPush: true },
        EncryptionConfiguration: {
          EncryptionType: 'KMS',
          KmsKey: { 'Fn::GetAtt': [expect.stringMatching(/^Key/), 'Arn'] },
        },
      }),
    );
    expect(IMAGES_KEPT).toBe(10);
    const policy = JSON.parse(
      (repository.Properties.LifecyclePolicy as { LifecyclePolicyText: string })
        .LifecyclePolicyText,
    ) as { rules: { selection: Record<string, unknown>; action: { type: string } }[] };
    expect(policy.rules).toHaveLength(1);
    expect(policy.rules[0].selection).toEqual(
      expect.objectContaining({ countType: 'imageCountMoreThan', countNumber: 10 }),
    );
    expect(policy.rules[0].action).toEqual({ type: 'expire' });
    expect(repository.DeletionPolicy).toBe('Retain');
    expect(repository.UpdateReplacePolicy).toBe('Retain');
  });

  test('the key rotates and outlives the stack', () => {
    const key = only(template, 'AWS::KMS::Key');
    expect(key.Properties.EnableKeyRotation).toBe(true);
    expect(key.DeletionPolicy).toBe('Retain');
  });

  test('outputs the URI and the name under pinned logical IDs', () => {
    const all = outputs(template);
    expect(Object.keys(all).sort()).toEqual(['RepositoryName', 'RepositoryUri']);
    expect(JSON.stringify(all.RepositoryUri.Value)).toContain('.dkr.ecr.');
  });

  test('takes another repository name', () => {
    const other = new RegistryStack(new cdk.App(), 'Other', {
      envName: 'test',
      repositoryName: 'team/gateway',
    });
    expect(only(Template.fromStack(other), 'AWS::ECR::Repository').Properties.RepositoryName).toBe(
      'team/gateway',
    );
  });
});

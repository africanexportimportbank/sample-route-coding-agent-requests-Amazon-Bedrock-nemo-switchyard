/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return --
   the synthesized template is untyped JSON, and these tests read deep into it */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import type { GatewayConfig } from '../../lib/config';
import { GatewayStack } from '../../lib/gateway-stack';
import {
  CLICKHOUSE_PORT,
  LENS_MODEL_PATHS,
  LENS_PORT,
  LENS_SNAPSHOTS_KEPT,
  LENS_TRACE_PATHS,
} from '../../lib/lens';
import { RegistryStack } from '../../lib/registry-stack';
import {
  ACCOUNT,
  HOSTED_ZONE_CONTEXT,
  httpConfig,
  httpsConfig,
  lensConfig,
  pocEgressConfig,
  REGION,
} from './helpers';

interface Resource {
  Type: string;
  Properties: Record<string, any>;
  DependsOn?: string[];
}
interface Container {
  Name: string;
  Image: unknown;
  Memory?: number;
  HealthCheck: { Retries: number; Interval: number; Timeout: number; StartPeriod: number };
  Environment?: { Name: string; Value: unknown }[];
  Secrets?: { Name: string; ValueFrom: unknown }[];
  PortMappings?: { ContainerPort: number }[];
  ReadonlyRootFilesystem?: boolean;
  LinuxParameters?: Record<string, any>;
  MountPoints?: Record<string, unknown>[];
  DependsOn?: Record<string, unknown>[];
  RestartPolicy?: Record<string, unknown>;
}

const ROOT = path.resolve(__dirname, '..', '..');
const withLens: GatewayConfig = { ...httpsConfig, lens: lensConfig };
const withContent: GatewayConfig = { ...httpsConfig, lens: { ...lensConfig, storeContent: true } };

const cache = new Map<string, Record<string, Resource>>();
function synth(config: GatewayConfig): Record<string, Resource> {
  const key = JSON.stringify(config);
  let found = cache.get(key);
  if (!found) {
    const app = new cdk.App({ context: HOSTED_ZONE_CONTEXT });
    const stack = new GatewayStack(app, 'LensStack', {
      config,
      env: { account: ACCOUNT, region: REGION },
      modelOverrideEnv: {},
    });
    found = Template.fromStack(stack).toJSON().Resources as Record<string, Resource>;
    cache.set(key, found);
  }
  return found;
}
function ofType(resources: Record<string, Resource>, type: string): [string, Resource][] {
  return Object.entries(resources).filter(([, r]) => r.Type === type);
}
function one(resources: Record<string, Resource>, type: string, id: RegExp): [string, Resource] {
  const found = ofType(resources, type).filter(([logicalId]) => id.test(logicalId));
  expect(found.map(([logicalId]) => logicalId)).toHaveLength(1);
  return found[0];
}
function containers(resources: Record<string, Resource>, id: RegExp): Record<string, Container> {
  const [, task] = one(resources, 'AWS::ECS::TaskDefinition', id);
  return Object.fromEntries(
    (task.Properties.ContainerDefinitions as Container[]).map((c) => [c.Name, c]),
  );
}
const values = (list: { Name: string; Value: unknown }[] | undefined) =>
  Object.fromEntries((list ?? []).map((e) => [e.Name, e.Value]));
const names = (list: { Name: string }[] | undefined) => (list ?? []).map((e) => e.Name).sort();

describe('Lens is off by default', () => {
  test('no Lens resource, variable, listener, or rule without enableLens', () => {
    const resources = synth(httpsConfig);
    expect(Object.keys(resources).filter((id) => id.startsWith('Lens'))).toEqual([]);
    expect(ofType(resources, 'AWS::EC2::Instance')).toEqual([]);
    expect(
      ofType(resources, 'AWS::ElasticLoadBalancingV2::Listener')
        .map(([, l]) => l.Properties.Port)
        .sort(),
    ).toEqual([443, 80]);
    const gateway = containers(resources, /^GatewayTask/)['llm-gateway'];
    expect(
      [...names(gateway.Environment), ...names(gateway.Secrets)].filter((n) => /LENS/.test(n)),
    ).toEqual([]);
  });
});

describe('Lens (enableLens=true)', () => {
  const resources = synth(withLens);

  test('four generated secrets, encrypted with the stack key, none in the template', () => {
    const secrets = ofType(resources, 'AWS::SecretsManager::Secret').filter(([id]) =>
      id.startsWith('Lens'),
    );
    expect(secrets.map(([, s]) => s.Properties.Name).sort()).toEqual([
      'afxm-llm-gateway/test/lens/admin-token',
      'afxm-llm-gateway/test/lens/clickhouse-password',
      'afxm-llm-gateway/test/lens/gateway-secret',
      'afxm-llm-gateway/test/lens/service-token',
    ]);
    for (const [, secret] of secrets) {
      expect(secret.Properties.GenerateSecretString).toEqual({
        ExcludePunctuation: true,
        PasswordLength: 64,
      });
      expect(secret.Properties.KmsKeyId).toBeDefined();
      expect(secret.Properties.SecretString).toBeUndefined();
    }
  });

  test('the gateway gets the address, the two shared secrets, and content off', () => {
    const gateway = containers(resources, /^GatewayTask/)['llm-gateway'];
    const environment = values(gateway.Environment);
    expect(environment.LITELLM_LENS_URL).toBe(`https://llm-gateway.example.com:${LENS_PORT}`);
    expect(environment.LITELLM_LENS_PUBLIC_URL).toBe('https://llm-gateway.example.com');
    expect(environment.LENS_STORE_CONTENT).toBe('false');
    const secretNames = names(gateway.Secrets);
    expect(secretNames).toEqual(
      expect.arrayContaining(['LENS_GATEWAY_SECRET', 'LITELLM_LENS_SERVICE_TOKEN']),
    );
    // The gateway never sees the two credentials that are Lens's own.
    expect(secretNames).not.toContain('LENS_ADMIN_TOKEN');
    expect(secretNames).not.toContain('CLICKHOUSE_PASSWORD');
    expect(
      values(containers(synth(withContent), /^GatewayTask/)['llm-gateway'].Environment)
        .LENS_STORE_CONTENT,
    ).toBe('true');
  });

  test('two tasks on the instance, ClickHouse and Lens, with the settings of the Lens Compose file', () => {
    const [, clickhouseTask] = one(resources, 'AWS::ECS::TaskDefinition', /^LensClickHouseTask/);
    expect(clickhouseTask.Properties).toMatchObject({
      Family: 'llm-clickhouse-test',
      NetworkMode: 'awsvpc',
      RequiresCompatibilities: ['EC2'],
      Volumes: [{ Name: 'clickhouse-data', Host: { SourcePath: '/var/lib/lens-clickhouse' } }],
    });
    const [, task] = one(resources, 'AWS::ECS::TaskDefinition', /^LensTask/);
    expect(task.Properties).toMatchObject({
      Family: 'llm-lens-test',
      NetworkMode: 'awsvpc',
      RequiresCompatibilities: ['EC2'],
    });
    expect(task.Properties.Volumes ?? []).toEqual([]);
    // One container in each task, named like its service.
    expect(Object.keys(containers(resources, /^LensClickHouseTask/))).toEqual(['llm-clickhouse']);
    expect(Object.keys(containers(resources, /^LensTask/))).toEqual(['llm-lens']);
    const clickhouse = containers(resources, /^LensClickHouseTask/)['llm-clickhouse'];
    const lens = containers(resources, /^LensTask/)['llm-lens'];
    expect(clickhouse.Memory).toBe(4096);
    expect(values(clickhouse.Environment)).toEqual({
      CLICKHOUSE_USER: 'lens',
      CLICKHOUSE_DB: 'lens',
      CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT: '1',
      // CDK adds the Region to a task with its own network interface on an instance.
      AWS_REGION: REGION,
    });
    expect(names(clickhouse.Secrets)).toEqual(['CLICKHOUSE_PASSWORD']);
    expect(clickhouse.MountPoints).toEqual([
      { ContainerPath: '/var/lib/clickhouse', ReadOnly: false, SourceVolume: 'clickhouse-data' },
    ]);
    // ClickHouse publishes its HTTP port only; the security group admits Lens alone.
    expect(clickhouse.PortMappings?.map((p) => p.ContainerPort)).toEqual([CLICKHOUSE_PORT]);

    expect(lens.Memory).toBe(2048);
    expect(values(lens.Environment)).toEqual({
      LENS_MODE: 'standalone',
      LENS_PUBLIC_URL: 'https://llm-gateway.example.com',
      LENS_GATEWAY_PUBLIC_URL: 'https://llm-gateway.example.com',
      LENS_SIGN_IN_LINK: 'false',
      CLICKHOUSE_HOST: 'llm-clickhouse.test.afxm-llm-gateway.internal',
      CLICKHOUSE_USER: 'lens',
      CLICKHOUSE_DATABASE: 'lens',
      AGENT_TRACING_RETENTION_DAYS: '14',
      AWS_REGION: REGION,
    });
    expect(names(lens.Secrets)).toEqual([
      'CLICKHOUSE_PASSWORD',
      'LENS_ADMIN_TOKEN',
      'LENS_GATEWAY_SECRET',
      'LITELLM_LENS_SERVICE_TOKEN',
    ]);
    expect(lens.PortMappings?.map((p) => p.ContainerPort)).toEqual([LENS_PORT]);
    expect(lens.ReadonlyRootFilesystem).toBe(true);
    expect(lens.LinuxParameters).toMatchObject({
      Capabilities: { Drop: ['ALL'] },
      Tmpfs: [{ ContainerPath: '/tmp', Size: 1024, MountOptions: ['rw', 'noexec', 'nosuid'] }],
    });
    // Lens exits while ClickHouse does not answer; it restarts inside its task.
    expect(lens.RestartPolicy).toEqual({ Enabled: true, RestartAttemptPeriod: 60 });
    // No model provider credential and no analysis model setting: Lens gets its models from the gateway.
    const all = [...names(lens.Environment), ...names(lens.Secrets)];
    expect(all.filter((n) => /API_KEY|ANALYSIS_MODELS|GATEWAY_API/.test(n))).toEqual([]);
  });

  test('the container health checks stay inside the limits of Amazon ECS', () => {
    // Amazon ECS refuses the task definition at deploy, not at synth: retries 1 to 10,
    // interval 5 to 300 s, timeout 2 to 60 s, start period 0 to 300 s.
    const checks = [/^LensTask/, /^LensClickHouseTask/, /^GatewayTask/]
      .flatMap((id) => Object.values(containers(resources, id)))
      .map((container) => container.HealthCheck);
    expect(checks).toHaveLength(3);
    for (const check of checks) {
      expect(check.Retries).toBeGreaterThanOrEqual(1);
      expect(check.Retries).toBeLessThanOrEqual(10);
      expect(check.Interval).toBeGreaterThanOrEqual(5);
      expect(check.Interval).toBeLessThanOrEqual(300);
      expect(check.Timeout).toBeGreaterThanOrEqual(2);
      expect(check.Timeout).toBeLessThanOrEqual(60);
      expect(check.StartPeriod).toBeLessThanOrEqual(300);
    }
  });

  test('the instance: pinned image, private subnet, no inbound rule, encrypted volumes that stay', () => {
    const [, instance] = one(resources, 'AWS::EC2::Instance', /^LensInstance/);
    expect(instance.Properties).toMatchObject({
      ImageId: 'ami-0123456789abcdef0',
      InstanceType: 't4g.large',
      DisableApiTermination: true,
      PropagateTagsToVolumeOnCreation: true,
    });
    expect(instance.Properties.NetworkInterfaces).toBeUndefined();
    const [root, data] = instance.Properties.BlockDeviceMappings as Record<string, any>[];
    expect(root).toMatchObject({
      DeviceName: '/dev/xvda',
      Ebs: { Encrypted: true, VolumeType: 'gp3' },
    });
    expect(data).toMatchObject({
      DeviceName: '/dev/xvdf',
      Ebs: { Encrypted: true, VolumeType: 'gp3', VolumeSize: 30, DeleteOnTermination: false },
    });
    expect(data.Ebs.KmsKeyId).toBeDefined();
    expect(data.Ebs.SnapshotId).toBeUndefined();
    const [, template] = one(resources, 'AWS::EC2::LaunchTemplate', /^LensInstance/);
    expect(template.Properties.LaunchTemplateData.MetadataOptions).toMatchObject({
      HttpTokens: 'required',
    });
    const [, group] = one(resources, 'AWS::EC2::SecurityGroup', /^LensInstanceSecurityGroup/);
    expect(group.Properties.GroupName).toBe('afxm-llm-gateway-test-lens-instance');
    expect(group.Properties.SecurityGroupIngress).toBeUndefined();
    const userData = JSON.stringify(instance.Properties.UserData);
    expect(userData).toContain('ECS_CLUSTER=');
    expect(userData).toContain('/var/lib/lens-clickhouse');
    expect(userData).toContain('mkfs.xfs');
  });

  test('a restore creates the data volume from the snapshot', () => {
    const restored = synth({
      ...httpsConfig,
      lens: { ...lensConfig, dataSnapshotId: 'snap-0123456789abcdef0', dataVolumeGb: 60 },
    });
    const [, instance] = one(restored, 'AWS::EC2::Instance', /^LensInstance/);
    expect(instance.Properties.BlockDeviceMappings[1].Ebs).toMatchObject({
      SnapshotId: 'snap-0123456789abcdef0',
      VolumeSize: 60,
      DeleteOnTermination: false,
    });
  });

  test('daily snapshots of the tagged volumes', () => {
    const [, policy] = one(resources, 'AWS::DLM::LifecyclePolicy', /^LensSnapshots/);
    expect(policy.Properties.State).toBe('ENABLED');
    expect(policy.Properties.PolicyDetails).toMatchObject({
      ResourceTypes: ['VOLUME'],
      TargetTags: [{ Key: 'afxm-llm-gateway:backup', Value: 'afxm-llm-gateway-test-lens' }],
      Schedules: [
        {
          CreateRule: { Interval: 24, IntervalUnit: 'HOURS', Times: ['01:00'] },
          RetainRule: { Count: LENS_SNAPSHOTS_KEPT },
        },
      ],
    });
    const [, instance] = one(resources, 'AWS::EC2::Instance', /^LensInstance/);
    expect(instance.Properties.Tags).toEqual(
      expect.arrayContaining([
        { Key: 'afxm-llm-gateway:backup', Value: 'afxm-llm-gateway-test-lens' },
      ]),
    );
  });

  test('the three services are named exactly llm-gateway, llm-lens, and llm-clickhouse', () => {
    expect(
      ofType(resources, 'AWS::ECS::Service')
        .map(([, service]) => service.Properties.ServiceName as string)
        .sort(),
    ).toEqual(['llm-clickhouse', 'llm-gateway', 'llm-lens']);
    expect(
      ofType(resources, 'AWS::ECS::TaskDefinition')
        .map(([, task]) => task.Properties.Family as string)
        .sort(),
    ).toEqual(['llm-clickhouse-test', 'llm-gateway-test', 'llm-lens-test']);
    expect(
      ofType(resources, 'AWS::Logs::LogGroup')
        .map(([, group]) => group.Properties.LogGroupName as string)
        .filter((name) => name.includes('/llm-')),
    ).toEqual(
      expect.arrayContaining([
        '/afxm-llm-gateway/test/llm-gateway',
        '/afxm-llm-gateway/test/llm-lens',
        '/afxm-llm-gateway/test/llm-clickhouse',
      ]),
    );
  });

  test.each([
    ['llm-lens', /^LensService[0-9A-F]{8}$/],
    ['llm-clickhouse', /^LensClickHouseService[0-9A-F]{8}$/],
  ])('%s: one task that stops before its replacement starts', (serviceName, id) => {
    const [, service] = one(resources, 'AWS::ECS::Service', id);
    expect(service.Properties).toMatchObject({
      ServiceName: serviceName,
      LaunchType: 'EC2',
      DesiredCount: 1,
      DeploymentConfiguration: {
        MinimumHealthyPercent: 0,
        MaximumPercent: 100,
        DeploymentCircuitBreaker: { Enable: true, Rollback: true },
      },
    });
    expect(service.Properties.NetworkConfiguration.AwsvpcConfiguration.AssignPublicIp).toBe(
      'DISABLED',
    );
  });

  test('Lens finds ClickHouse by a private name, and starts after it', () => {
    const [, namespace] = one(resources, 'AWS::ServiceDiscovery::PrivateDnsNamespace', /^Lens/);
    expect(namespace.Properties.Name).toBe('test.afxm-llm-gateway.internal');
    const [discoveryId, discovery] = one(resources, 'AWS::ServiceDiscovery::Service', /^Lens/);
    expect(discovery.Properties).toMatchObject({
      Name: 'llm-clickhouse',
      DnsConfig: { DnsRecords: [{ Type: 'A', TTL: 10 }] },
    });
    const [clickhouseId, clickhouse] = one(
      resources,
      'AWS::ECS::Service',
      /^LensClickHouseService[0-9A-F]{8}$/,
    );
    expect(clickhouse.Properties.ServiceRegistries).toEqual([
      { RegistryArn: { 'Fn::GetAtt': [discoveryId, 'Arn'] } },
    ]);
    const [, lens] = one(resources, 'AWS::ECS::Service', /^LensService[0-9A-F]{8}$/);
    expect(lens.DependsOn).toContain(clickhouseId);
    expect(lens.Properties.ServiceRegistries ?? []).toEqual([]);
  });

  test('ClickHouse accepts its HTTP port from the Lens task only', () => {
    const [clickhouseGroupId, clickhouseGroup] = one(
      resources,
      'AWS::EC2::SecurityGroup',
      /^LensClickHouseSecurityGroup/,
    );
    expect(clickhouseGroup.Properties.GroupName).toBe('afxm-llm-gateway-test-clickhouse');
    expect(clickhouseGroup.Properties.SecurityGroupIngress ?? []).toEqual([]);
    const [lensGroupId] = one(resources, 'AWS::EC2::SecurityGroup', /^LensTaskSecurityGroup/);
    const into = ofType(resources, 'AWS::EC2::SecurityGroupIngress')
      .map(([, rule]) => rule.Properties)
      .filter((rule) => rule.GroupId['Fn::GetAtt'][0] === clickhouseGroupId);
    expect(into).toEqual([
      expect.objectContaining({
        FromPort: CLICKHOUSE_PORT,
        ToPort: CLICKHOUSE_PORT,
        SourceSecurityGroupId: { 'Fn::GetAtt': [lensGroupId, 'GroupId'] },
      }),
    ]);
  });

  test('only the gateway tasks reach the Lens listener, and only the load balancer reaches Lens', () => {
    const [listenerId, listener] = one(
      resources,
      'AWS::ElasticLoadBalancingV2::Listener',
      /^LensListener/,
    );
    expect(listener.Properties).toMatchObject({ Port: LENS_PORT, Protocol: 'HTTPS' });
    expect(listener.Properties.Certificates).toHaveLength(1);
    expect(listenerId).toBeDefined();
    const [, targetGroup] = one(
      resources,
      'AWS::ElasticLoadBalancingV2::TargetGroup',
      /^LensTargetGroup/,
    );
    expect(targetGroup.Properties).toMatchObject({
      Name: 'afxm-llm-gateway-test-lens',
      Port: LENS_PORT,
      Protocol: 'HTTP',
      TargetType: 'ip',
      HealthCheckPath: '/health/ready',
    });
    const [taskGroupId] = one(resources, 'AWS::EC2::SecurityGroup', /^LensTaskSecurityGroup/);
    const [gatewayGroupId] = one(
      resources,
      'AWS::EC2::SecurityGroup',
      /^GatewayServiceSecurityGroup/,
    );
    const ingress = ofType(resources, 'AWS::EC2::SecurityGroupIngress').map(
      ([, r]) => r.Properties,
    );
    const onLensPort = ingress.filter((r) => r.FromPort === LENS_PORT);
    // Into the load balancer on 4318: the gateway tasks. Into Lens on 4318: the load balancer.
    const [albGroupId] = one(
      resources,
      'AWS::EC2::SecurityGroup',
      /^GatewayServiceLBSecurityGroup/,
    );
    expect(
      onLensPort
        .map((r) => [r.GroupId['Fn::GetAtt'][0], r.SourceSecurityGroupId['Fn::GetAtt'][0]])
        .sort(),
    ).toEqual(
      [
        [albGroupId, gatewayGroupId],
        [taskGroupId, albGroupId],
      ].sort(),
    );
    for (const rule of onLensPort) expect(rule.CidrIp).toBeUndefined();
    // No CIDR opens the Lens port on any group.
    for (const [, group] of ofType(resources, 'AWS::EC2::SecurityGroup')) {
      for (const rule of (group.Properties.SecurityGroupIngress ?? []) as Record<string, any>[]) {
        expect(rule.FromPort).not.toBe(LENS_PORT);
      }
    }
    // Lens calls the gateway models through the load balancer on 443.
    const fromLens = ingress.filter(
      (r) => r.SourceSecurityGroupId?.['Fn::GetAtt']?.[0] === taskGroupId,
    );
    expect(fromLens.map((r) => r.FromPort).sort()).toEqual([443, CLICKHOUSE_PORT]);
  });

  test('listener rules: Lens model paths from inside the VPC, agent traces only with lensStoreContent', () => {
    const rules = (config: GatewayConfig) =>
      Object.fromEntries(
        ofType(synth(config), 'AWS::ElasticLoadBalancingV2::ListenerRule').map(([, r]) => [
          r.Properties.Priority,
          r.Properties.Conditions as Record<string, any>[],
        ]),
      ) as Record<number, Record<string, any>[] | undefined>;
    const off = rules(withLens);
    const modelRule = off[13] ?? [];
    expect(modelRule).toHaveLength(2);
    expect(modelRule.find((c) => c.Field === 'path-pattern')?.PathPatternConfig.Values).toEqual(
      LENS_MODEL_PATHS,
    );
    expect(modelRule.find((c) => c.Field === 'source-ip')?.SourceIpConfig.Values).toHaveLength(1);
    expect(LENS_MODEL_PATHS.length + 1).toBeLessThanOrEqual(5);
    expect(off[14]).toBeUndefined();
    const paths = (conditions: Record<string, any>[]) =>
      conditions.flatMap((c) => (c.PathPatternConfig?.Values ?? []) as string[]);
    for (const conditions of Object.values(off)) {
      for (const tracePath of LENS_TRACE_PATHS)
        expect(paths(conditions ?? [])).not.toContain(tracePath);
    }
    const on = rules(withContent);
    expect(paths(on[14] ?? [])).toEqual(['/v1/traces', '/v1/logs']);
    expect(rules(httpsConfig)[13]).toBeUndefined();
  });

  test('plain HTTP shape: the Lens listener is HTTP on the load balancer name', () => {
    const http = synth({ ...httpConfig, lens: lensConfig });
    const [, listener] = one(http, 'AWS::ElasticLoadBalancingV2::Listener', /^LensListener/);
    expect(listener.Properties.Protocol).toBe('HTTP');
    const url = JSON.stringify(
      values(containers(http, /^GatewayTask/)['llm-gateway'].Environment).LITELLM_LENS_URL,
    );
    expect(url).toContain('http://');
    expect(url).toContain(`:${LENS_PORT}`);
  });

  test('existing VPC with own egress: Lens sits in the first new task subnet', () => {
    const poc = synth({ ...pocEgressConfig, lens: lensConfig });
    const [, instance] = one(poc, 'AWS::EC2::Instance', /^LensInstance/);
    expect(JSON.stringify(instance.Properties.SubnetId)).toMatch(/Egress/i);
    expect(ofType(poc, 'AWS::EC2::VPC')).toEqual([]);
  });
});

describe('Lens images', () => {
  test('with imageTag both come from Amazon ECR beside the gateway image, under the same tag', () => {
    const resources = synth({
      ...withLens,
      image: { repository: 'afxm-llm-gateway/gateway', tag: 'abc1234' },
    });
    const lens = containers(resources, /^LensTask/)['llm-lens'];
    const clickhouse = containers(resources, /^LensClickHouseTask/)['llm-clickhouse'];
    expect(JSON.stringify(lens.Image)).toContain('/afxm-llm-gateway/lens:abc1234');
    expect(JSON.stringify(clickhouse.Image)).toContain('/afxm-llm-gateway/clickhouse:abc1234');
  });

  test('the registry stack creates the two repositories only with Lens', () => {
    const repositories = (lens: boolean) => {
      const app = new cdk.App();
      const stack = new RegistryStack(app, 'Registry', {
        envName: 'test',
        lens,
        env: { account: ACCOUNT, region: REGION },
      });
      return Object.values(Template.fromStack(stack).findResources('AWS::ECR::Repository')).map(
        (r) => r.Properties,
      );
    };
    expect(repositories(false).map((r) => r.RepositoryName)).toEqual(['afxm-llm-gateway/gateway']);
    const withRepositories = repositories(true);
    expect(withRepositories.map((r) => r.RepositoryName).sort()).toEqual([
      'afxm-llm-gateway/clickhouse',
      'afxm-llm-gateway/gateway',
      'afxm-llm-gateway/lens',
    ]);
    for (const repository of withRepositories) {
      expect(repository).toMatchObject({
        ImageTagMutability: 'IMMUTABLE',
        ImageScanningConfiguration: { ScanOnPush: true },
        EncryptionConfiguration: { EncryptionType: 'KMS' },
      });
    }
  });

  test('both Dockerfiles pin their base image by digest, on the releases Lens names', () => {
    const from = (file: string) =>
      fs
        .readFileSync(path.join(ROOT, 'docker', 'lens', file), 'utf8')
        .split('\n')
        .filter((line) => line.startsWith('FROM '));
    expect(from('Dockerfile')).toEqual([
      expect.stringMatching(/^FROM ghcr\.io\/berriai\/lens:0\.15\.0@sha256:[0-9a-f]{64}$/),
    ]);
    expect(from(path.join('clickhouse', 'Dockerfile'))).toEqual([
      expect.stringMatching(
        /^FROM docker\.io\/clickhouse\/clickhouse-server:26\.9\.6\.6@sha256:[0-9a-f]{64}$/,
      ),
    ]);
    const keeper = fs.readFileSync(
      path.join(ROOT, 'docker', 'lens', 'clickhouse', 'config.d', 'lens-keeper.xml'),
      'utf8',
    );
    expect(keeper).toContain('<keeper_map_path_prefix>/lens/keeper-map</keeper_map_path_prefix>');
  });
});

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call --
   A synthesized template is untyped JSON. */
import * as cdk from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import type { GatewayConfig } from '../../lib/config';
import { GatewayStack } from '../../lib/gateway-stack';
import { ACCOUNT, ownVpcConfig, REGION, TRANSIT_GATEWAY_ID } from './helpers';

interface Resource {
  Type: string;
  Properties: Record<string, any>;
  DependsOn?: string[];
  DeletionPolicy?: string;
}

function synthStack(config: GatewayConfig): GatewayStack {
  return new GatewayStack(new cdk.App(), 'OwnVpcStack', {
    config,
    env: { account: ACCOUNT, region: REGION },
    modelOverrideEnv: {},
  });
}
const all = (stack: GatewayStack) =>
  Template.fromStack(stack).toJSON().Resources as Record<string, Resource>;
const ofType = (resources: Record<string, Resource>, type: string): [string, Resource][] =>
  Object.entries(resources).filter(([, resource]) => resource.Type === type);

/** An IPv4 address as a number, and whether it lies in the private address space (RFC 1918). */
const number = (address: string) =>
  address.split('.').reduce((sum, octet) => sum * 256 + Number(octet), 0);
function isPrivate(cidr: string): boolean {
  const [address, prefix] = cidr.split('/');
  const first = number(address);
  const last = first + 2 ** (32 - Number(prefix)) - 1;
  return [
    ['10.0.0.0', 8],
    ['172.16.0.0', 12],
    ['192.168.0.0', 16],
  ].some(([base, bits]) => {
    const start = number(base as string);
    return first >= start && last <= start + 2 ** (32 - (bits as number)) - 1;
  });
}

describe('a VPC of its own, attached to the transit gateway', () => {
  const stack = synthStack(ownVpcConfig);
  const resources = all(stack);
  const subnets = ofType(resources, 'AWS::EC2::Subnet');
  const routes = ofType(resources, 'AWS::EC2::Route').map(([, route]) => route.Properties);

  test('the VPC has the configured CIDR, and six /24 subnets inside it in two zones', () => {
    const [[, vpc]] = ofType(resources, 'AWS::EC2::VPC');
    expect(vpc.Properties).toMatchObject({
      CidrBlock: '10.30.0.0/20',
      EnableDnsHostnames: true,
      EnableDnsSupport: true,
    });
    expect(vpc.Properties.Tags).toContainEqual({ Key: 'Name', Value: 'afxm-llm-gateway-test' });
    expect(subnets.map(([, subnet]) => subnet.Properties.CidrBlock).sort()).toEqual([
      '10.30.0.0/24',
      '10.30.1.0/24',
      '10.30.2.0/24',
      '10.30.3.0/24',
      '10.30.4.0/24',
      '10.30.5.0/24',
    ]);
    for (const tier of ['public', 'private', 'data']) {
      expect(
        subnets
          .filter(([id]) => id.includes(`${tier}Subnet`))
          .map(([, subnet]) => subnet.Properties.AvailabilityZone),
      ).toEqual([`${REGION}a`, `${REGION}b`]);
    }
  });

  test('nothing gets a public address, and nothing is open to the internet', () => {
    for (const [id, subnet] of subnets) {
      expect([id, subnet.Properties.MapPublicIpOnLaunch]).toEqual([id, false]);
    }
    for (const [id, service] of ofType(resources, 'AWS::ECS::Service')) {
      expect([
        id,
        service.Properties.NetworkConfiguration.AwsvpcConfiguration.AssignPublicIp,
      ]).toEqual([id, 'DISABLED']);
    }
    const [[, balancer]] = ofType(resources, 'AWS::ElasticLoadBalancingV2::LoadBalancer');
    expect(balancer.Properties.Scheme).toBe('internal');
    for (const subnet of balancer.Properties.Subnets as { Ref: string }[]) {
      expect(subnet.Ref).toMatch(/privateSubnet/);
    }
    const [[, instance]] = ofType(resources, 'AWS::EC2::Instance');
    expect(instance.Properties.SubnetId.Ref).toMatch(/privateSubnet/);
    expect(instance.Properties.NetworkInterfaces).toBeUndefined();
    const [[, database]] = ofType(resources, 'AWS::RDS::DBInstance');
    expect(database.Properties.PubliclyAccessible).toBe(false);
    // The one Elastic IP address is the NAT gateway's.
    expect(ofType(resources, 'AWS::EC2::EIP')).toHaveLength(1);
    expect(ofType(resources, 'AWS::EC2::NatGateway')).toHaveLength(1);
    // No security group rule, on a group or on its own, admits the internet.
    const rules = [
      ...ofType(resources, 'AWS::EC2::SecurityGroup').flatMap(
        ([, group]) => (group.Properties.SecurityGroupIngress ?? []) as Record<string, any>[],
      ),
      ...ofType(resources, 'AWS::EC2::SecurityGroupIngress').map(([, rule]) => rule.Properties),
    ];
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) {
      expect(rule.CidrIp).not.toBe('0.0.0.0/0');
      expect(rule.CidrIpv6).toBeUndefined();
    }
  });

  test('the load balancer admits the VPN networks only', () => {
    const [[, group]] = ofType(resources, 'AWS::EC2::SecurityGroup').filter(
      ([, g]) => g.Properties.GroupName === 'afxm-llm-gateway-test-alb',
    );
    const cidrRules = (group.Properties.SecurityGroupIngress as Record<string, any>[]).filter(
      (rule) => rule.CidrIp !== undefined,
    );
    expect(cidrRules.map((rule) => [rule.CidrIp, rule.FromPort]).sort()).toEqual([
      ['172.16.0.0/12', 443],
      ['172.16.0.0/12', 80],
    ]);
  });

  test('the attachment uses the private subnets and changes nothing of the transit gateway', () => {
    const attachments = ofType(resources, 'AWS::EC2::TransitGatewayAttachment');
    expect(attachments).toHaveLength(1);
    const [, attachment] = attachments[0];
    expect(attachment.Properties.TransitGatewayId).toBe(TRANSIT_GATEWAY_ID);
    expect(attachment.Properties.Options).toEqual({ DnsSupport: 'enable' });
    const subnetIds = (attachment.Properties.SubnetIds as { Ref: string }[]).map((s) => s.Ref);
    expect(subnetIds).toHaveLength(2);
    for (const id of subnetIds) expect(id).toMatch(/privateSubnet/);
    // No transit gateway, route table, association, or propagation of its own.
    const types = Object.values(resources).map((r) => r.Type);
    for (const type of types) {
      if (type.startsWith('AWS::EC2::TransitGateway'))
        expect(type).toBe('AWS::EC2::TransitGatewayAttachment');
    }
  });

  test('only private networks are routed to the transit gateway, from the private subnets only', () => {
    const toTransitGateway = ofType(resources, 'AWS::EC2::Route').filter(
      ([, route]) => route.Properties.TransitGatewayId !== undefined,
    );
    expect(
      toTransitGateway
        .map(([, route]) => [
          route.Properties.RouteTableId.Ref.replace(/RouteTable.*/, ''),
          route.Properties.DestinationCidrBlock,
        ])
        .sort(),
    ).toEqual([
      ['NetworkVpcprivateSubnet1', '172.16.0.0/12'],
      ['NetworkVpcprivateSubnet1', '192.168.10.0/24'],
      ['NetworkVpcprivateSubnet2', '172.16.0.0/12'],
      ['NetworkVpcprivateSubnet2', '192.168.10.0/24'],
    ]);
    const [[attachmentId]] = ofType(resources, 'AWS::EC2::TransitGatewayAttachment');
    for (const [, route] of toTransitGateway) {
      expect(route.Properties.TransitGatewayId).toBe(TRANSIT_GATEWAY_ID);
      expect(isPrivate(route.Properties.DestinationCidrBlock)).toBe(true);
      expect(route.DependsOn).toContain(attachmentId);
    }
  });

  test('public addresses leave through the NAT gateway: the default route is the only other one', () => {
    const defaults = routes.filter((route) => route.DestinationCidrBlock === '0.0.0.0/0');
    // Two private route tables to the NAT gateway, two public ones to the internet gateway.
    expect(defaults.filter((route) => route.NatGatewayId !== undefined)).toHaveLength(2);
    expect(defaults.filter((route) => route.GatewayId !== undefined)).toHaveLength(2);
    for (const route of routes) {
      // Every route is the default route or a private network: no public range
      // (172.0.0.0/8 held Vertex AI's addresses) goes anywhere but the internet.
      if (route.DestinationCidrBlock !== '0.0.0.0/0')
        expect(isPrivate(route.DestinationCidrBlock)).toBe(true);
    }
    // The database subnets have no route out at all.
    for (const [, route] of ofType(resources, 'AWS::EC2::Route')) {
      expect(route.Properties.RouteTableId.Ref).not.toMatch(/dataSubnet/);
    }
  });

  test('a flow log of rejected traffic, and the S3 gateway endpoint without the interface endpoints', () => {
    const [[, flowLog]] = ofType(resources, 'AWS::EC2::FlowLog');
    expect(flowLog.Properties).toMatchObject({ ResourceType: 'VPC', TrafficType: 'REJECT' });
    expect(
      ofType(resources, 'AWS::EC2::VPCEndpoint').map(([, e]) => e.Properties.VpcEndpointType),
    ).toEqual(['Gateway']);
  });

  test('vpcEndpoints=true adds the interface endpoints, STS among them', () => {
    const withEndpoints = all(synthStack({ ...ownVpcConfig, vpcEndpoints: true }));
    const services = ofType(withEndpoints, 'AWS::EC2::VPCEndpoint')
      .filter(([, e]) => e.Properties.VpcEndpointType === 'Interface')
      .map(([, e]) => (e.Properties.ServiceName as string).split('.').slice(3).join('.'))
      .sort();
    expect(services).toEqual([
      'bedrock-runtime',
      'ecr.api',
      'ecr.dkr',
      'logs',
      'secretsmanager',
      'ssm',
      'sts',
    ]);
  });

  test('transitGatewayRoutes=false: the attachment without a route, and a warning', () => {
    const pending = synthStack({
      ...ownVpcConfig,
      createdVpc: {
        ...ownVpcConfig.createdVpc!,
        transitGateway: { ...ownVpcConfig.createdVpc!.transitGateway!, routes: false },
      },
    });
    const pendingResources = all(pending);
    expect(ofType(pendingResources, 'AWS::EC2::TransitGatewayAttachment')).toHaveLength(1);
    expect(
      ofType(pendingResources, 'AWS::EC2::Route').filter(
        ([, route]) => route.Properties.TransitGatewayId !== undefined,
      ),
    ).toEqual([]);
    Annotations.fromStack(pending).hasWarning(
      '*',
      Match.stringLikeRegexp('deploy again with -c transitGatewayRoutes=true'),
    );
  });

  test('without a transit gateway there is no attachment and no route to one', () => {
    const plain = all(
      synthStack({ ...ownVpcConfig, createdVpc: { cidr: '10.30.0.0/20', privateDns: false } }),
    );
    expect(ofType(plain, 'AWS::EC2::TransitGatewayAttachment')).toEqual([]);
    expect(ofType(plain, 'AWS::Route53::HostedZone')).toEqual([]);
    expect(JSON.stringify(plain)).not.toContain('tgw-');
  });

  test('private zones: each name of the load balancer resolves to it inside the VPC only', () => {
    const zones = ofType(resources, 'AWS::Route53::HostedZone');
    expect(zones.map(([, zone]) => zone.Properties.Name).sort()).toEqual([
      'llm-dashboard.example.com.',
      'llm-gateway.example.com.',
    ]);
    const [[vpcId]] = ofType(resources, 'AWS::EC2::VPC');
    for (const [, zone] of zones) {
      expect(zone.Properties.VPCs).toEqual([{ VPCId: { Ref: vpcId }, VPCRegion: REGION }]);
    }
    const records = ofType(resources, 'AWS::Route53::RecordSet');
    // No public record: the certificate is given, and no public zone is named.
    expect(records).toHaveLength(2);
    const zoneIds = zones.map(([id]) => id);
    for (const [, record] of records) {
      expect(record.Properties.Type).toBe('A');
      expect(zoneIds).toContain(record.Properties.HostedZoneId.Ref);
      expect(record.Properties.AliasTarget.DNSName['Fn::Join'][1][0]).toBe('dualstack.');
    }
  });

  test('the database is restored from the snapshot, with a new password and the fixed identifier', () => {
    const [[, database]] = ofType(resources, 'AWS::RDS::DBInstance');
    expect(database.Properties).toMatchObject({
      DBSnapshotIdentifier: 'afxm-llm-gateway-poc-move',
      DBInstanceIdentifier: 'afxm-llm-gateway-test',
      DeletionProtection: true,
      PubliclyAccessible: false,
    });
    // What a restore inherits from the snapshot is not set.
    for (const inherited of ['DBName', 'MasterUsername', 'KmsKeyId', 'StorageEncrypted']) {
      expect(database.Properties[inherited]).toBeUndefined();
    }
    expect(JSON.stringify(database.Properties.MasterUserPassword)).toContain(
      'resolve:secretsmanager',
    );
    expect(database.DeletionPolicy).toBe('Snapshot');
    // The tasks read the connection fields from the secret of the restored instance.
    const [[, attachment]] = ofType(resources, 'AWS::SecretsManager::SecretTargetAttachment');
    expect(attachment.Properties.TargetType).toBe('AWS::RDS::DBInstance');
  });

  test('without a snapshot the database is created empty and encrypted with the stack key', () => {
    const withoutSnapshot: GatewayConfig = { ...ownVpcConfig, dbSnapshotId: undefined };
    const [[, database]] = ofType(all(synthStack(withoutSnapshot)), 'AWS::RDS::DBInstance');
    expect(database.Properties.DBSnapshotIdentifier).toBeUndefined();
    expect(database.Properties).toMatchObject({ DBName: 'litellm', StorageEncrypted: true });
    expect(database.Properties.KmsKeyId).toBeDefined();
  });

  test('the resources of the stack, by type', () => {
    // A change in what the stack creates shows here first. Update with `yarn jest -u`.
    const counts: Record<string, number> = {};
    for (const resource of Object.values(resources)) {
      counts[resource.Type] = (counts[resource.Type] ?? 0) + 1;
    }
    expect(
      Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b))),
    ).toMatchSnapshot();
  });

  test('the names of the stack: three exact service names, and the environment everywhere else', () => {
    const named = (type: string, property: string) =>
      ofType(resources, type)
        .map(([, resource]) => resource.Properties[property] as string)
        .filter((name) => typeof name === 'string')
        .sort();
    expect({
      cluster: named('AWS::ECS::Cluster', 'ClusterName'),
      services: named('AWS::ECS::Service', 'ServiceName'),
      families: named('AWS::ECS::TaskDefinition', 'Family'),
      containers: ofType(resources, 'AWS::ECS::TaskDefinition')
        .flatMap(([, task]) =>
          (task.Properties.ContainerDefinitions as { Name: string }[]).map((c) => c.Name),
        )
        .sort(),
      logGroups: named('AWS::Logs::LogGroup', 'LogGroupName'),
      namespace: named('AWS::ServiceDiscovery::PrivateDnsNamespace', 'Name'),
      discovery: named('AWS::ServiceDiscovery::Service', 'Name'),
      securityGroups: named('AWS::EC2::SecurityGroup', 'GroupName'),
      roles: named('AWS::IAM::Role', 'RoleName'),
      secrets: named('AWS::SecretsManager::Secret', 'Name'),
      loadBalancer: named('AWS::ElasticLoadBalancingV2::LoadBalancer', 'Name'),
      targetGroups: named('AWS::ElasticLoadBalancingV2::TargetGroup', 'Name'),
      database: named('AWS::RDS::DBInstance', 'DBInstanceIdentifier'),
    }).toMatchSnapshot();
  });
});

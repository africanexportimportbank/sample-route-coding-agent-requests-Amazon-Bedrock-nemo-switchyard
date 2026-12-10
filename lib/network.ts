import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import type { CreatedVpcConfig, ImportedVpcConfig, OwnEgressConfig, SubnetRef } from './config';
import { pathName, resourceName } from './naming';

export interface GatewayNetworkProps {
  /** Key that encrypts the VPC flow log group. */
  readonly encryptionKey: kms.IKey;
  readonly logRetention: logs.RetentionDays;
  /** Environment name; part of the flow log group name. */
  readonly envName: string;
  /** An existing VPC to use. Unset: the construct creates the VPC. */
  readonly importedVpc?: ImportedVpcConfig;
  /** The VPC to create, when none is imported: its CIDR and its transit gateway. */
  readonly createdVpc?: CreatedVpcConfig;
  /** Create the interface endpoints. The S3 gateway endpoint of a created VPC does not depend on it. */
  readonly vpcEndpoints: boolean;
}

/**
 * Network of the gateway, in one of three shapes.
 *
 * A VPC the stack creates (the default), across two Availability Zones:
 * public subnets (the NAT gateway, and the load balancer when it faces the
 * internet), private subnets for the tasks and an internal load balancer, and
 * isolated subnets for the database and the cache. No subnet gives an instance
 * a public address. One NAT gateway, in one zone, is the way out to Auth0 and
 * Vertex AI, and to AWS without the interface endpoints: if that zone fails,
 * the tasks of the other zone lose their way out until it returns (one NAT
 * gateway per zone would cost a second hourly charge). The S3 gateway endpoint
 * (no charge) serves the image layers. With `vpcEndpoints`, interface
 * endpoints keep the AWS traffic off the NAT gateway: Amazon Bedrock Runtime
 * (prompts and responses), Secrets Manager and Systems Manager (task secrets),
 * CloudWatch Logs, Amazon ECR, and AWS STS. A flow log records rejected traffic.
 *
 * With a transit gateway, the VPC is attached to it through the private
 * subnets, and the private route tables get one route per private network
 * behind it (the VPN): only those, so that public addresses keep going to the
 * NAT gateway. The transit gateway itself is never changed. A transit gateway
 * shared by another account leaves the attachment pending until its owner
 * accepts it; the routes are added afterwards (`transitGatewayRoutes=true`).
 *
 * Or an existing VPC, imported by its IDs with no lookup. The construct then
 * creates no VPC, subnet, NAT gateway, route, or flow log, and leaves the
 * VPC's default security group and route tables alone. The tasks reach AWS and
 * Auth0 through the routes that VPC already has, unless `vpcEndpoints` adds
 * interface endpoints to the private subnets.
 *
 * Or an existing VPC with the gateway's own way out (`importedVpc.egress`),
 * for a VPC whose route tables send public addresses elsewhere. The construct
 * adds new private subnets for the tasks, one new public subnet with a NAT
 * gateway and its Elastic IP address, and a route table for each: the public
 * one routes to the VPC's existing internet gateway, the private one to the
 * new NAT gateway. The load balancer and the database stay in the existing
 * subnets. No existing subnet, route table, route, or VPC attribute changes.
 */
export class GatewayNetwork extends Construct {
  public readonly vpc: ec2.IVpc;
  /** True when the VPC was imported rather than created here. */
  public readonly imported: boolean;
  /** Subnets of the Fargate tasks, and of the interface endpoints. */
  public readonly taskSubnets: ec2.SubnetSelection;
  /**
   * Subnets of an internal load balancer: the task subnets, except with the
   * own-egress mode of an existing VPC, where it stays in the existing private
   * subnets its clients already reach.
   */
  public readonly loadBalancerSubnets: ec2.SubnetSelection;
  /** Subnets of the database. */
  public readonly dbSubnets: ec2.SubnetSelection;
  public readonly bedrockEndpoint?: ec2.InterfaceVpcEndpoint;
  public readonly interfaceEndpoints: ec2.InterfaceVpcEndpoint[] = [];
  /** Subnets the construct added to an existing VPC (own egress); empty otherwise. */
  public readonly ownSubnets: ec2.CfnSubnet[] = [];
  /**
   * The routes and associations that give the own task subnets their way out.
   * The service waits for them, so that no task starts before it can pull its image.
   */
  public readonly ownEgressRoutes: cdk.CfnResource[] = [];
  /** Flow log of rejected traffic; only for a VPC the construct creates. */
  public readonly flowLogGroup?: logs.LogGroup;
  /** The attachment of a created VPC to the transit gateway, when one is configured. */
  public readonly transitGatewayAttachment?: ec2.CfnTransitGatewayAttachment;
  /** Routes from the private subnets to the networks behind the transit gateway. */
  public readonly transitGatewayRoutes: ec2.CfnRoute[] = [];

  constructor(scope: Construct, id: string, props: GatewayNetworkProps) {
    super(scope, id);
    const imported = props.importedVpc;
    this.imported = imported !== undefined;

    if (imported) {
      const zones = [...new Set(imported.privateSubnets.map((s) => s.availabilityZone))].sort();
      this.vpc = ec2.Vpc.fromVpcAttributes(this, 'Vpc', {
        vpcId: imported.vpcId,
        vpcCidrBlock: imported.vpcCidr,
        availabilityZones: zones,
      });
      const subnets = (prefix: string, refs: readonly SubnetRef[]) =>
        refs.map((ref, index) => {
          const subnet = ec2.Subnet.fromSubnetAttributes(this, `${prefix}Subnet${index + 1}`, {
            subnetId: ref.subnetId,
            availabilityZone: ref.availabilityZone,
          });
          cdk.Annotations.of(subnet).acknowledgeWarning(
            '@aws-cdk/aws-ec2:noSubnetRouteTableId',
            'The stack never reads or changes the route tables of an existing VPC.',
          );
          return subnet;
        });
      this.loadBalancerSubnets = { subnets: subnets('App', imported.privateSubnets) };
      this.dbSubnets = { subnets: subnets('Db', imported.dbSubnets) };
      this.taskSubnets = imported.egress
        ? { subnets: this.createOwnEgress(imported.vpcId, imported.egress, props.envName) }
        : this.loadBalancerSubnets;
    } else {
      const created = props.createdVpc;
      const vpc = new ec2.Vpc(this, 'Vpc', {
        vpcName: resourceName(props.envName),
        ...(created ? { ipAddresses: ec2.IpAddresses.cidr(created.cidr) } : {}),
        maxAzs: 2,
        natGateways: 1,
        restrictDefaultSecurityGroup: true,
        subnetConfiguration: [
          {
            name: 'public',
            subnetType: ec2.SubnetType.PUBLIC,
            cidrMask: 24,
            // Nothing launched here gets a public address by default. The NAT
            // gateway and an internet-facing load balancer bring their own.
            mapPublicIpOnLaunch: false,
          },
          { name: 'private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 24 },
          { name: 'data', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
        ],
      });
      this.vpc = vpc;
      this.taskSubnets = { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS };
      this.loadBalancerSubnets = this.taskSubnets;
      this.dbSubnets = { subnetType: ec2.SubnetType.PRIVATE_ISOLATED };

      this.flowLogGroup = new logs.LogGroup(this, 'FlowLogs', {
        logGroupName: `/${pathName(props.envName, 'vpc-flow-logs')}`,
        retention: props.logRetention,
        encryptionKey: props.encryptionKey,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      vpc.addFlowLog('FlowLog', {
        destination: ec2.FlowLogDestination.toCloudWatchLogs(this.flowLogGroup),
        trafficType: ec2.FlowLogTrafficType.REJECT,
      });
      // Image layers and the load balancer's access logs travel to Amazon S3
      // without the NAT gateway. A gateway endpoint has no hourly charge.
      vpc.addGatewayEndpoint('S3', {
        service: ec2.GatewayVpcEndpointAwsService.S3,
        subnets: [{ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }],
      });

      const transitGateway = created?.transitGateway;
      if (transitGateway) {
        // One attachment address in each private subnet. Nothing of the transit
        // gateway is changed: its owner accepts the attachment and owns its routes.
        const attachment = new ec2.CfnTransitGatewayAttachment(this, 'TransitGatewayAttachment', {
          transitGatewayId: transitGateway.transitGatewayId,
          vpcId: vpc.vpcId,
          subnetIds: vpc.privateSubnets.map((subnet) => subnet.subnetId),
          options: { DnsSupport: 'enable' },
          tags: [{ key: 'Name', value: resourceName(props.envName) }],
        });
        this.transitGatewayAttachment = attachment;
        if (transitGateway.routes) {
          vpc.privateSubnets.forEach((subnet, zone) => {
            transitGateway.cidrs.forEach((cidr, index) => {
              const route = new ec2.CfnRoute(this, `TransitGatewayRoute${zone + 1}x${index + 1}`, {
                routeTableId: subnet.routeTable.routeTableId,
                destinationCidrBlock: cidr,
                transitGatewayId: transitGateway.transitGatewayId,
              });
              route.addDependency(attachment);
              this.transitGatewayRoutes.push(route);
            });
          });
        } else {
          cdk.Annotations.of(this).addWarningV2(
            'afxm-llm-gateway:transit-gateway-routes-off',
            `The VPC is attached to ${transitGateway.transitGatewayId}, but has no route to ` +
              `${transitGateway.cidrs.join(', ')} yet: clients behind the transit gateway cannot ` +
              'reach the load balancer. Once the attachment is available (the owner of a shared ' +
              'transit gateway accepts it), deploy again with -c transitGatewayRoutes=true.',
          );
        }
      }
    }

    if (!props.vpcEndpoints) return;

    const endpoint = (name: string, service: ec2.InterfaceVpcEndpointAwsService) =>
      this.vpc.addInterfaceEndpoint(name, {
        service,
        privateDnsEnabled: true,
        subnets: this.taskSubnets,
      });
    this.bedrockEndpoint = endpoint(
      'BedrockRuntime',
      ec2.InterfaceVpcEndpointAwsService.BEDROCK_RUNTIME,
    );
    this.interfaceEndpoints.push(
      this.bedrockEndpoint,
      endpoint('SecretsManager', ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER),
      endpoint('Ssm', ec2.InterfaceVpcEndpointAwsService.SSM),
      endpoint('Logs', ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS),
      endpoint('EcrApi', ec2.InterfaceVpcEndpointAwsService.ECR),
      endpoint('EcrDocker', ec2.InterfaceVpcEndpointAwsService.ECR_DOCKER),
    );
    // STS too: the AWS SDK calls it by its regional name.
    this.interfaceEndpoints.push(endpoint('Sts', ec2.InterfaceVpcEndpointAwsService.STS));
    if (imported) {
      // A gateway endpoint is a route in the VPC's route tables, which belong
      // to the VPC's owner. Amazon ECR image layers travel through the VPC's
      // existing route to Amazon S3.
      cdk.Annotations.of(this).addInfo(
        'vpcEndpoints=true with an existing VPC: the interface endpoints are created in the ' +
          `${imported.egress ? 'new task' : 'private'} subnets, but the Amazon S3 gateway ` +
          "endpoint is not, because it would change the VPC's route tables. Image layers reach " +
          (imported.egress
            ? "Amazon S3 through the stack's own NAT gateway."
            : "Amazon S3 through the VPC's own route (its NAT gateway, or an S3 gateway " +
              'endpoint its owner adds).'),
      );
    }
  }

  /**
   * The gateway's own subnets and NAT gateway in an existing VPC. Returns the
   * new private subnets. Every resource here is new; the only existing thing
   * named is the internet gateway, as the target of one new route.
   */
  private createOwnEgress(vpcId: string, egress: OwnEgressConfig, envName: string): ec2.ISubnet[] {
    const named = <T extends cdk.CfnResource>(resource: T, role: string): T => {
      cdk.Tags.of(resource).add('Name', resourceName(envName, role));
      return resource;
    };
    // The zone letter names a subnet; a second subnet in the same zone gets a number.
    const seen = new Map<string, number>();
    const suffix = (availabilityZone: string): string => {
      const count = (seen.get(availabilityZone) ?? 0) + 1;
      seen.set(availabilityZone, count);
      return `${availabilityZone.slice(-1)}${count > 1 ? count : ''}`;
    };

    const publicSubnet = named(
      new ec2.CfnSubnet(this, 'EgressPublicSubnet', {
        vpcId,
        cidrBlock: egress.publicSubnet.cidr,
        availabilityZone: egress.publicSubnet.availabilityZone,
        // Only the NAT gateway lives here, and it brings its own Elastic IP address.
        mapPublicIpOnLaunch: false,
      }),
      `egress-public-${egress.publicSubnet.availabilityZone.slice(-1)}`,
    );
    this.ownSubnets.push(publicSubnet);
    const publicRouteTable = named(
      new ec2.CfnRouteTable(this, 'EgressPublicRouteTable', { vpcId }),
      'egress-public',
    );
    this.ownEgressRoutes.push(
      new ec2.CfnRoute(this, 'EgressPublicRoute', {
        routeTableId: publicRouteTable.ref,
        destinationCidrBlock: '0.0.0.0/0',
        gatewayId: egress.internetGatewayId,
      }),
      new ec2.CfnSubnetRouteTableAssociation(this, 'EgressPublicRouteTableAssociation', {
        subnetId: publicSubnet.ref,
        routeTableId: publicRouteTable.ref,
      }),
    );
    const address = named(new ec2.CfnEIP(this, 'EgressEip', { domain: 'vpc' }), 'egress');
    const natGateway = named(
      new ec2.CfnNatGateway(this, 'EgressNatGateway', {
        subnetId: publicSubnet.ref,
        allocationId: address.attrAllocationId,
        connectivityType: 'public',
      }),
      'egress',
    );

    // No route to a transit gateway: the tasks only answer the load balancer
    // and call the database and the cache, all over the VPC's local route.
    const privateRouteTable = named(
      new ec2.CfnRouteTable(this, 'EgressPrivateRouteTable', { vpcId }),
      'egress-private',
    );
    this.ownEgressRoutes.push(
      new ec2.CfnRoute(this, 'EgressPrivateRoute', {
        routeTableId: privateRouteTable.ref,
        destinationCidrBlock: '0.0.0.0/0',
        natGatewayId: natGateway.ref,
      }),
    );
    const subnets = egress.privateSubnets.map((subnet, index) => {
      const created = named(
        new ec2.CfnSubnet(this, `EgressPrivateSubnet${index + 1}`, {
          vpcId,
          cidrBlock: subnet.cidr,
          availabilityZone: subnet.availabilityZone,
          mapPublicIpOnLaunch: false,
        }),
        `egress-private-${suffix(subnet.availabilityZone)}`,
      );
      this.ownSubnets.push(created);
      this.ownEgressRoutes.push(
        new ec2.CfnSubnetRouteTableAssociation(
          this,
          `EgressPrivateRouteTableAssociation${index + 1}`,
          { subnetId: created.ref, routeTableId: privateRouteTable.ref },
        ),
      );
      return ec2.Subnet.fromSubnetAttributes(this, `TaskSubnet${index + 1}`, {
        subnetId: created.ref,
        availabilityZone: subnet.availabilityZone,
        routeTableId: privateRouteTable.ref,
      });
    });

    cdk.Annotations.of(this).addInfo(
      'Own egress in the existing VPC: the stack created its own NAT gateway (one Elastic IP ' +
        `address) in a new public subnet (${egress.publicSubnet.cidr}), and new private subnets ` +
        `for the tasks (${egress.privateSubnets.map((s) => s.cidr).join(', ')}) whose only ` +
        "route out is that NAT gateway. The VPC's own route tables send part of the public " +
        'address space to another target, so Vertex AI and Auth0 were not reachable through ' +
        `them. The existing internet gateway ${egress.internetGatewayId} is the target of one ` +
        'new route and is not changed; no existing subnet, route table, or route is changed. ' +
        'The load balancer and the database stay in the existing subnets.',
    );
    return subnets;
  }
}

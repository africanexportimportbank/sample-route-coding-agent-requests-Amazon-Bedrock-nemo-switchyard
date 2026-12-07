import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import type { ImportedVpcConfig, SubnetRef } from './config';
import { pathName } from './naming';

export interface GatewayNetworkProps {
  /** Key that encrypts the VPC flow log group. */
  readonly encryptionKey: kms.IKey;
  readonly logRetention: logs.RetentionDays;
  /** Environment name; part of the flow log group name. */
  readonly envName: string;
  /** An existing VPC to use. Unset: the construct creates the VPC. */
  readonly importedVpc?: ImportedVpcConfig;
  /** Create the interface endpoints (and, in a VPC the construct creates, the S3 gateway endpoint). */
  readonly vpcEndpoints: boolean;
}

/**
 * Network of the gateway, in one of two shapes.
 *
 * A VPC the stack creates, across two Availability Zones: public subnets for
 * the load balancer, private subnets for the Fargate tasks, and isolated
 * subnets for the database. Interface endpoints keep the AWS traffic on the
 * AWS network: Amazon Bedrock Runtime (prompts and responses), Secrets Manager
 * and Systems Manager (task secrets), CloudWatch Logs, and Amazon ECR, plus
 * the S3 gateway endpoint that serves the image layers. One NAT gateway
 * remains for the single destination outside AWS: the Auth0 token and userinfo
 * endpoints the Admin UI sign-in calls.
 *
 * Or an existing VPC, imported by its IDs with no lookup. The construct then
 * creates no VPC, subnet, NAT gateway, route, or flow log, and leaves the
 * VPC's default security group and route tables alone. The tasks reach AWS and
 * Auth0 through the routes that VPC already has, unless `vpcEndpoints` adds
 * interface endpoints to the private subnets.
 */
export class GatewayNetwork extends Construct {
  public readonly vpc: ec2.IVpc;
  /** True when the VPC was imported rather than created here. */
  public readonly imported: boolean;
  /** Subnets of the Fargate tasks, and of an internal load balancer. */
  public readonly appSubnets: ec2.SubnetSelection;
  /** Subnets of the database. */
  public readonly dbSubnets: ec2.SubnetSelection;
  public readonly bedrockEndpoint?: ec2.InterfaceVpcEndpoint;
  public readonly interfaceEndpoints: ec2.InterfaceVpcEndpoint[] = [];
  /** Flow log of rejected traffic; only for a VPC the construct creates. */
  public readonly flowLogGroup?: logs.LogGroup;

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
      this.appSubnets = { subnets: subnets('App', imported.privateSubnets) };
      this.dbSubnets = { subnets: subnets('Db', imported.dbSubnets) };
    } else {
      const vpc = new ec2.Vpc(this, 'Vpc', {
        maxAzs: 2,
        natGateways: 1,
        restrictDefaultSecurityGroup: true,
        subnetConfiguration: [
          { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
          { name: 'private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 24 },
          { name: 'data', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
        ],
      });
      this.vpc = vpc;
      this.appSubnets = { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS };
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
    }

    if (!props.vpcEndpoints) return;

    const endpoint = (name: string, service: ec2.InterfaceVpcEndpointAwsService) =>
      this.vpc.addInterfaceEndpoint(name, {
        service,
        privateDnsEnabled: true,
        subnets: this.appSubnets,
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
    if (imported) {
      // STS too: in a VPC whose route to the internet may be closed later, the
      // AWS SDK calls it by its regional name.
      this.interfaceEndpoints.push(endpoint('Sts', ec2.InterfaceVpcEndpointAwsService.STS));
      // A gateway endpoint is a route in the VPC's route tables, which belong
      // to the VPC's owner. Amazon ECR image layers travel through the VPC's
      // existing route to Amazon S3.
      cdk.Annotations.of(this).addInfo(
        'vpcEndpoints=true with an existing VPC: the interface endpoints are created in the ' +
          'private subnets, but the Amazon S3 gateway endpoint is not, because it would change ' +
          "the VPC's route tables. Image layers reach Amazon S3 through the VPC's own route " +
          '(its NAT gateway, or an S3 gateway endpoint its owner adds).',
      );
    } else {
      this.vpc.addGatewayEndpoint('S3', {
        service: ec2.GatewayVpcEndpointAwsService.S3,
        subnets: [{ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }],
      });
    }
  }
}

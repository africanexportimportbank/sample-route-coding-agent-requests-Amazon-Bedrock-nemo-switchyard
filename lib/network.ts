import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

export interface GatewayNetworkProps {
  /** Key that encrypts the VPC flow log group. */
  readonly encryptionKey: kms.IKey;
  readonly logRetention: logs.RetentionDays;
}

/**
 * VPC for the gateway across two Availability Zones: public subnets for the
 * load balancer, private subnets for the Fargate tasks, and isolated subnets
 * for the database.
 *
 * Interface endpoints keep the AWS traffic on the AWS network: Amazon Bedrock
 * Runtime (prompts and responses), Secrets Manager and Systems Manager (task
 * secrets), CloudWatch Logs, and Amazon ECR, plus the S3 gateway endpoint that
 * serves the image layers. One NAT gateway remains for the single destination
 * outside AWS: the Auth0 token and userinfo endpoints the Admin UI sign-in calls.
 */
export class GatewayNetwork extends Construct {
  public readonly vpc: ec2.Vpc;
  public readonly bedrockEndpoint: ec2.InterfaceVpcEndpoint;
  public readonly interfaceEndpoints: ec2.InterfaceVpcEndpoint[];
  public readonly flowLogGroup: logs.LogGroup;

  constructor(scope: Construct, id: string, props: GatewayNetworkProps) {
    super(scope, id);

    this.vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 1,
      restrictDefaultSecurityGroup: true,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 24 },
        { name: 'data', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });

    this.flowLogGroup = new logs.LogGroup(this, 'FlowLogs', {
      retention: props.logRetention,
      encryptionKey: props.encryptionKey,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    this.vpc.addFlowLog('FlowLog', {
      destination: ec2.FlowLogDestination.toCloudWatchLogs(this.flowLogGroup),
      trafficType: ec2.FlowLogTrafficType.REJECT,
    });

    const endpoint = (name: string, service: ec2.InterfaceVpcEndpointAwsService) =>
      this.vpc.addInterfaceEndpoint(name, {
        service,
        privateDnsEnabled: true,
        subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      });
    this.bedrockEndpoint = endpoint(
      'BedrockRuntime',
      ec2.InterfaceVpcEndpointAwsService.BEDROCK_RUNTIME,
    );
    this.interfaceEndpoints = [
      this.bedrockEndpoint,
      endpoint('SecretsManager', ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER),
      endpoint('Ssm', ec2.InterfaceVpcEndpointAwsService.SSM),
      endpoint('Logs', ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS),
      endpoint('EcrApi', ec2.InterfaceVpcEndpointAwsService.ECR),
      endpoint('EcrDocker', ec2.InterfaceVpcEndpointAwsService.ECR_DOCKER),
    ];
    this.vpc.addGatewayEndpoint('S3', {
      service: ec2.GatewayVpcEndpointAwsService.S3,
      subnets: [{ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }],
    });
  }
}

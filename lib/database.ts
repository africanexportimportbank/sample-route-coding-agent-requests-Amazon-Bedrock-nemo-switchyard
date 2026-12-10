import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import type { DbInstanceSize } from './config';
import { nameSecurityGroup, resourceName } from './naming';

export const POSTGRES_VERSION = '17.11';
/** Database LiteLLM creates its tables in. */
export const DATABASE_NAME = 'litellm';
const INSTANCE_SIZES: Record<DbInstanceSize, ec2.InstanceSize> = {
  micro: ec2.InstanceSize.MICRO,
  small: ec2.InstanceSize.SMALL,
  medium: ec2.InstanceSize.MEDIUM,
  large: ec2.InstanceSize.LARGE,
};

export interface GatewayDatabaseProps {
  readonly vpc: ec2.IVpc;
  /** Subnets of the DB subnet group the instance creates. */
  readonly subnets: ec2.SubnetSelection;
  readonly instanceSize: DbInstanceSize;
  /** Storage in GiB, and the size storage autoscaling may grow it to. */
  readonly allocatedGb: number;
  readonly maxAllocatedGb: number;
  readonly performanceInsights: boolean;
  readonly encryptionKey: kms.IKey;
  readonly multiAz: boolean;
  /** Environment name; part of the instance identifier and its log group name. */
  readonly envName: string;
  readonly logRetention: logs.RetentionDays;
}

/**
 * PostgreSQL for LiteLLM's keys, teams, users, and spend records. The Admin UI
 * and per-key cost tracking need it; prompts and responses are not stored
 * (`store_prompts_in_spend_logs: false` in the catalog).
 *
 * The instance sits in a DB subnet group made of the database subnets (the
 * isolated subnets of a VPC the stack creates), is not publicly accessible,
 * accepts TLS connections only, and those only from the task security group,
 * is encrypted with the stack key, and is snapshotted when the stack is deleted.
 */
export class GatewayDatabase extends Construct {
  public readonly instance: rds.DatabaseInstance;
  /** `{username, password, host, port, dbname}` once attached to the instance. */
  public readonly secret: secretsmanager.ISecret;
  public readonly logGroup: logs.LogGroup;

  constructor(scope: Construct, id: string, props: GatewayDatabaseProps) {
    super(scope, id);

    // No punctuation: start.sh places the password in a connection URL as is.
    const credentials = new secretsmanager.Secret(this, 'Credentials', {
      // No secretName: the instance takes its user from this secret, so renaming it
      // would replace the database. Find it by its description or the stack resources.
      description: 'LiteLLM database user',
      encryptionKey: props.encryptionKey,
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ username: 'litellm' }),
        generateStringKey: 'password',
        excludePunctuation: true,
        passwordLength: 40,
      },
    });

    const engine = rds.DatabaseInstanceEngine.postgres({
      // Same major version as the local Compose database. Listed for eu-west-1 by
      // `aws rds describe-db-engine-versions --engine postgres`.
      version: rds.PostgresEngineVersion.of(POSTGRES_VERSION, '17'),
    });
    // RDS writes to this group by name. Creating it here sets its retention and
    // key without the custom resource that `cloudwatchLogsRetention` deploys.
    const instanceIdentifier = resourceName(props.envName);
    this.logGroup = new logs.LogGroup(this, 'Logs', {
      logGroupName: `/aws/rds/instance/${instanceIdentifier}/postgresql`,
      retention: props.logRetention,
      encryptionKey: props.encryptionKey,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    this.instance = new rds.DatabaseInstance(this, 'Instance', {
      engine,
      instanceIdentifier,
      vpc: props.vpc,
      vpcSubnets: props.subnets,
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, INSTANCE_SIZES[props.instanceSize]),
      multiAz: props.multiAz,
      allocatedStorage: props.allocatedGb,
      maxAllocatedStorage: props.maxAllocatedGb,
      storageType: rds.StorageType.GP3,
      storageEncrypted: true,
      storageEncryptionKey: props.encryptionKey,
      databaseName: DATABASE_NAME,
      credentials: rds.Credentials.fromSecret(credentials),
      parameterGroup: new rds.ParameterGroup(this, 'Parameters', {
        engine,
        description: 'LiteLLM gateway: TLS connections only',
        parameters: { 'rds.force_ssl': '1' },
      }),
      backupRetention: cdk.Duration.days(7),
      copyTagsToSnapshot: true,
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.SNAPSHOT,
      autoMinorVersionUpgrade: true,
      publiclyAccessible: false,
      cloudwatchLogsExports: ['postgresql'],
      enablePerformanceInsights: props.performanceInsights,
      ...(props.performanceInsights
        ? { performanceInsightEncryptionKey: props.encryptionKey }
        : {}),
    });
    this.instance.node.addDependency(this.logGroup);
    nameSecurityGroup(
      this.instance.connections.securityGroups[0],
      resourceName(props.envName, 'db'),
      'LLM gateway database: PostgreSQL from the tasks',
    );
    // The attachment adds host, port, and dbname to the secret.
    this.secret = this.instance.secret!;
  }
}

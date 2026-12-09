import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import { pathName, resourceName } from './naming';

/** Not the default 6379. */
export const CACHE_PORT = 6380;
/** Valkey: the Redis-compatible engine of Amazon ElastiCache, at a lower node price than Redis OSS. */
export const CACHE_ENGINE = 'valkey';
export const CACHE_ENGINE_VERSION = '8.2';

export interface GatewayCacheProps {
  readonly vpc: ec2.IVpc;
  /** Subnets of the cache subnet group: the database subnets. */
  readonly subnets: ec2.SubnetSelection;
  readonly encryptionKey: kms.IKey;
  /** Node type, for example cache.t4g.micro. */
  readonly nodeType: string;
  readonly envName: string;
}

/**
 * One Valkey node (Amazon ElastiCache) that the LiteLLM tasks share.
 *
 * LiteLLM keeps rate-limit counters, budget windows, and spend counters in
 * each worker's memory. With more than one worker or task, a limit is then
 * enforced once per worker and spend can overshoot. With this node they are
 * shared. By default it holds counters only: no prompt, no response. With
 * `responseCacheTtlSeconds` it also holds chat answers, for that many seconds
 * at most, under a hash of the request. Either way it has no replica and no
 * snapshot: if it is lost, LiteLLM falls back to its in-memory counters and
 * answers every request from the model until it is back.
 *
 * TLS in transit, the stack key at rest, a generated AUTH token in Secrets
 * Manager, and a security group that admits only the tasks.
 */
export class GatewayCache extends Construct {
  public readonly securityGroup: ec2.SecurityGroup;
  /** The AUTH token (REDIS_PASSWORD). */
  public readonly authSecret: secretsmanager.Secret;
  public readonly host: string;
  public readonly port = CACHE_PORT;

  constructor(scope: Construct, id: string, props: GatewayCacheProps) {
    super(scope, id);
    const name = resourceName(props.envName);

    this.securityGroup = new ec2.SecurityGroup(this, 'SecurityGroup', {
      vpc: props.vpc,
      securityGroupName: resourceName(props.envName, 'cache'),
      description: 'LLM gateway cache: Valkey from the tasks',
      allowAllOutbound: false,
    });
    // An AUTH token is 16 to 128 printable characters; no punctuation keeps it URL-safe.
    this.authSecret = new secretsmanager.Secret(this, 'AuthToken', {
      secretName: pathName(props.envName, 'cache'),
      description: 'LLM gateway cache AUTH token (REDIS_PASSWORD)',
      encryptionKey: props.encryptionKey,
      generateSecretString: { excludePunctuation: true, passwordLength: 48 },
    });
    const subnetGroup = new elasticache.CfnSubnetGroup(this, 'Subnets', {
      cacheSubnetGroupName: name,
      description: 'LLM gateway cache subnets',
      subnetIds: props.vpc.selectSubnets(props.subnets).subnetIds,
    });
    const group = new elasticache.CfnReplicationGroup(this, 'Node', {
      replicationGroupId: name,
      replicationGroupDescription: 'LLM gateway: shared rate-limit, budget, and spend counters',
      engine: CACHE_ENGINE,
      engineVersion: CACHE_ENGINE_VERSION,
      cacheNodeType: props.nodeType,
      numCacheClusters: 1,
      automaticFailoverEnabled: false,
      multiAzEnabled: false,
      port: CACHE_PORT,
      cacheSubnetGroupName: subnetGroup.ref,
      securityGroupIds: [this.securityGroup.securityGroupId],
      transitEncryptionEnabled: true,
      atRestEncryptionEnabled: true,
      kmsKeyId: props.encryptionKey.keyId,
      // A dynamic reference: CloudFormation reads the token from Secrets Manager
      // at deploy time, so the template never holds it.
      authToken: this.authSecret.secretValue.unsafeUnwrap(),
      autoMinorVersionUpgrade: true,
      snapshotRetentionLimit: 0,
    });
    group.addDependency(subnetGroup);
    group.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    this.host = group.attrPrimaryEndPointAddress;
  }
}

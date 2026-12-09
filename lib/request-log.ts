import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

/** Key prefix of the records; REQUEST_LOG_PREFIX in switchyard_gateway/features.py. */
export const REQUEST_LOG_PREFIX = 'requests';
/** Days a request record is kept. */
export const REQUEST_LOG_DAYS = 90;

export interface GatewayRequestLogProps {
  readonly encryptionKey: kms.IKey;
  /** Role that writes the records: the task role. */
  readonly taskRole: iam.IRole;
}

/**
 * The bucket of the request log (`enableRequestLog=true`): one JSON record per
 * request, written by LiteLLM's `s3_v2` callback under `requests/`.
 *
 * The catalog keeps `turn_off_message_logging: true`, and the container
 * refuses to start the callback without it, so a record holds the key, team,
 * model, token counts, cost, and timings, and no prompt or answer text. The
 * task role may write under the prefix and nothing else: it cannot read, list,
 * or delete a record.
 */
export class GatewayRequestLog extends Construct {
  public readonly bucket: s3.Bucket;

  constructor(scope: Construct, id: string, props: GatewayRequestLogProps) {
    super(scope, id);
    this.bucket = new s3.Bucket(this, 'Bucket', {
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: props.encryptionKey,
      bucketKeyEnabled: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      versioned: false,
      lifecycleRules: [{ expiration: cdk.Duration.days(REQUEST_LOG_DAYS) }],
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    // Not bucket.grantPut: it adds s3:Abort* and the key's re-encrypt actions, which a
    // single PutObject of a small record does not need.
    props.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'WriteRequestRecords',
        actions: ['s3:PutObject'],
        resources: [this.bucket.arnForObjects(`${REQUEST_LOG_PREFIX}/*`)],
      }),
    );
    props.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'EncryptRequestRecords',
        actions: ['kms:GenerateDataKey'],
        resources: [props.encryptionKey.keyArn],
      }),
    );
  }
}

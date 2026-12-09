import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as kms from 'aws-cdk-lib/aws-kms';
import { Construct } from 'constructs';
import { DEFAULT_IMAGE_REPOSITORY } from './config';
import { resourceName } from './naming';

/** Images kept in the repository; older ones expire. */
export const IMAGES_KEPT = 10;

export interface RegistryStackProps extends cdk.StackProps {
  /** Environment name, for the key description. */
  readonly envName: string;
  /** Repository name. Defaults to afxm-llm-gateway/gateway, the default of `imageRepository`. */
  readonly repositoryName?: string;
}

/**
 * Amazon ECR repository of the gateway image. It is deployed before the
 * gateway stack: scripts/build-push.sh pushes the image here, and the gateway
 * stack runs it with `-c imageTag=<tag>`.
 *
 * Tags are immutable, so a tag names one image for good. Images are scanned
 * on push and encrypted with a customer managed key. The repository and the
 * key outlive the stack.
 */
export class RegistryStack extends cdk.Stack {
  public readonly encryptionKey: kms.Key;
  public readonly repository: ecr.Repository;

  constructor(scope: Construct, id: string, props: RegistryStackProps) {
    super(scope, id, props);

    this.encryptionKey = new kms.Key(this, 'Key', {
      description: `afxm-llm-gateway ${props.envName}: gateway image repository`,
      enableKeyRotation: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    this.encryptionKey.addAlias(`alias/${resourceName(props.envName, 'registry')}`);
    this.repository = new ecr.Repository(this, 'Repository', {
      repositoryName: props.repositoryName ?? DEFAULT_IMAGE_REPOSITORY,
      imageTagMutability: ecr.TagMutability.IMMUTABLE,
      imageScanOnPush: true,
      encryption: ecr.RepositoryEncryption.KMS,
      encryptionKey: this.encryptionKey,
      lifecycleRules: [
        { description: `Keep the last ${IMAGES_KEPT} images`, maxImageCount: IMAGES_KEPT },
      ],
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // Logical IDs are pinned so scripts can query them by exact OutputKey.
    const output = (outputId: string, value: string, description: string) =>
      new cdk.CfnOutput(this, outputId, { value, description }).overrideLogicalId(outputId);
    output(
      'RepositoryUri',
      this.repository.repositoryUri,
      'Push the gateway image here (scripts/build-push.sh)',
    );
    output('RepositoryName', this.repository.repositoryName, 'Value of -c imageRepository');
  }
}

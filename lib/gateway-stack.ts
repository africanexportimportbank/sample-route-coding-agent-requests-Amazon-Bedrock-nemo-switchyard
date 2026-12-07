import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { BEDROCK_INVOKE_ACTIONS, bedrockInvokeGrant } from './bedrock-policy';
import type { GatewayConfig } from './config';
import { GatewayDatabase } from './database';
import { GatewayService } from './gateway-service';
import { acknowledgeKnownFindings } from './nag-suppressions';
import { GatewayNetwork } from './network';
import { GatewayObservability } from './observability';
import { GatewayWaf } from './waf';
import {
  catalogEntries,
  loadLiteLLMConfig,
  profileDirectory,
  loadSwitchyardConfig,
  validateRoutingConfig,
  type LiteLLMConfig,
  type SwitchyardConfig,
} from './routing-config';

/** Retention of every log group the stack creates. */
export const LOG_RETENTION = logs.RetentionDays.THREE_MONTHS;

export interface GatewayStackProps extends cdk.StackProps {
  readonly config: GatewayConfig;
  /** Override the configuration files (tests). Defaults to the catalog and the selected profile. */
  readonly litellmConfigPath?: string;
  readonly switchyardConfigPath?: string;
  /** Environment the GATEWAY_MODEL_<CATALOG_ID> overrides are read from. Defaults to process.env. */
  readonly modelOverrideEnv?: Readonly<Record<string, string | undefined>>;
}

/**
 * Afreximbank LLM gateway: LiteLLM with the NVIDIA Switchyard routing plugin
 * in front of the EU inference profiles of Amazon Bedrock.
 */
export class GatewayStack extends cdk.Stack {
  public readonly config: GatewayConfig;
  public readonly litellm: LiteLLMConfig;
  public readonly switchyard: SwitchyardConfig;
  public readonly encryptionKey: kms.Key;
  public readonly network: GatewayNetwork;
  public readonly database: GatewayDatabase;
  public readonly taskRole: iam.Role;
  public readonly gateway: GatewayService;
  public readonly waf: GatewayWaf;
  public readonly observability: GatewayObservability;

  /**
   * Two named zones when the Region is known, so synth needs no AWS lookup and
   * no cdk.context.json. Every commercial EU Region has zones a and b.
   */
  override get availabilityZones(): string[] {
    return cdk.Token.isUnresolved(this.region)
      ? super.availabilityZones
      : [`${this.region}a`, `${this.region}b`];
  }

  constructor(scope: Construct, id: string, props: GatewayStackProps) {
    super(scope, id, props);
    this.config = props.config;

    // Fail at synth time if the catalog or the routing profile is inconsistent.
    this.litellm = loadLiteLLMConfig(props.litellmConfigPath, props.modelOverrideEnv);
    this.switchyard = loadSwitchyardConfig(
      props.switchyardConfigPath ??
        path.join(profileDirectory(props.config.routingProfile), 'switchyard.toml'),
    );
    const problems = validateRoutingConfig(this.litellm, this.switchyard);
    if (problems.length > 0) {
      throw new Error(`Routing configuration is inconsistent:\n  - ${problems.join('\n  - ')}`);
    }

    // One customer managed key for the secrets, the database, the log groups,
    // and the alarm topic.
    this.encryptionKey = new kms.Key(this, 'Key', {
      description: `afxm-llm-gateway ${props.config.envName}: secrets, database, logs, alarms`,
      enableKeyRotation: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    this.encryptionKey.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowCloudWatchLogsToUseTheKey',
        actions: [
          'kms:Encrypt*',
          'kms:Decrypt*',
          'kms:ReEncrypt*',
          'kms:GenerateDataKey*',
          'kms:Describe*',
        ],
        principals: [new iam.ServicePrincipal(`logs.${this.region}.amazonaws.com`)],
        resources: ['*'],
        conditions: {
          ArnLike: {
            'kms:EncryptionContext:aws:logs:arn': `arn:${this.partition}:logs:${this.region}:${this.account}:log-group:*`,
          },
        },
      }),
    );

    this.network = new GatewayNetwork(this, 'Network', {
      encryptionKey: this.encryptionKey,
      logRetention: LOG_RETENTION,
    });
    this.database = new GatewayDatabase(this, 'Database', {
      vpc: this.network.vpc,
      encryptionKey: this.encryptionKey,
      multiAz: props.config.dbMultiAz,
      envName: props.config.envName,
      logRetention: LOG_RETENTION,
    });

    // Derive the Amazon Bedrock permissions from the catalog: the role may
    // invoke the catalog's inference profiles, and their foundation models only
    // through those profiles.
    this.taskRole = new iam.Role(this, 'TaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      description: 'LLM gateway task role: invoke the catalog models on Amazon Bedrock',
    });
    const grant = bedrockInvokeGrant(
      // Gemini runs on Vertex AI and needs no AWS permission.
      this.litellm.models.map((m) => m.model).filter((model) => model.startsWith('bedrock/')),
      this.region,
      this.account,
      this.partition,
    );
    if (grant.profileArns.length > 0) {
      this.taskRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'InvokeCatalogInferenceProfiles',
          actions: BEDROCK_INVOKE_ACTIONS,
          resources: grant.profileArns,
        }),
      );
      this.taskRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'InvokeModelsThroughCatalogProfilesOnly',
          actions: BEDROCK_INVOKE_ACTIONS,
          resources: grant.profileModelArns,
          // StringLike: the family wildcard groups make some of these ARNs patterns.
          conditions: {
            'ForAnyValue:StringLike': { 'bedrock:InferenceProfileArn': grant.profileArns },
          },
        }),
      );
    }
    if (grant.directModelArns.length > 0) {
      this.taskRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'InvokeCatalogModels',
          actions: BEDROCK_INVOKE_ACTIONS,
          resources: grant.directModelArns,
        }),
      );
    }

    this.gateway = new GatewayService(this, 'Gateway', {
      vpc: this.network.vpc,
      config: this.config,
      taskRole: this.taskRole,
      switchyardConfigText: this.switchyard.text,
      litellmConfigText: this.litellm.text,
      modelOverrides: this.litellm.overrides,
      database: this.database,
      encryptionKey: this.encryptionKey,
      logRetention: LOG_RETENTION,
    });

    this.waf = new GatewayWaf(this, 'Waf', { loadBalancer: this.gateway.loadBalancer });

    this.observability = new GatewayObservability(this, 'Observability', {
      config: this.config,
      loadBalancer: this.gateway.loadBalancer,
      targetGroup: this.gateway.service.targetGroup,
      service: this.gateway.service.service,
      database: this.database.instance,
      encryptionKey: this.encryptionKey,
      catalog: catalogEntries(this.litellm),
    });

    acknowledgeKnownFindings(this);
  }
}

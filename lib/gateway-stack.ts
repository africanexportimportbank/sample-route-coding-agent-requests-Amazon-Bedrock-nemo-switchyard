import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecrAssets from 'aws-cdk-lib/aws-ecr-assets';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as route53Targets from 'aws-cdk-lib/aws-route53-targets';
import { GatewayCache } from './cache';
import { resourceName } from './naming';
import { Construct } from 'constructs';
import { BEDROCK_INVOKE_ACTIONS, bedrockInvokeGrant } from './bedrock-policy';
import { lensRepositories, type GatewayConfig } from './config';
import { GatewayDatabase } from './database';
import { GatewayService } from './gateway-service';
import { GatewayGuardrail } from './guardrail';
import { GatewayLens } from './lens';
import { GatewayRequestLog } from './request-log';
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

/**
 * IAM allows 10,240 characters of inline policy on a role. The Bedrock grant
 * may take this much of it; the rest is for the other statements of the role.
 */
const MAX_BEDROCK_GRANT_CHARACTERS = 9000;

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
  /** Unset with enableRedis=false. */
  public readonly cache?: GatewayCache;
  /** Unset with enableWaf=false. */
  public readonly waf?: GatewayWaf;
  /** Only with enableGuardrail=true. */
  public readonly guardrail?: GatewayGuardrail;
  /** Only with enableRequestLog=true. */
  public readonly requestLog?: GatewayRequestLog;
  /** Only with enableLens=true. */
  public readonly lens?: GatewayLens;
  public readonly observability: GatewayObservability;

  /**
   * Two named zones when the Region is known, so synth needs no AWS lookup and
   * no cdk.context.json. Every commercial EU Region has zones a and b. With an
   * existing VPC: the zones of its private subnets.
   */
  override get availabilityZones(): string[] {
    // The base constructor may read this before `config` is assigned.
    const imported = (this.config as GatewayConfig | undefined)?.vpc;
    if (imported) {
      return [...new Set(imported.privateSubnets.map((s) => s.availabilityZone))].sort();
    }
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

    // Every value loadGatewayConfig accepts is a member of the enum.
    const logRetention = props.config.logRetentionDays as logs.RetentionDays;
    this.network = new GatewayNetwork(this, 'Network', {
      envName: props.config.envName,
      encryptionKey: this.encryptionKey,
      logRetention,
      vpcEndpoints: props.config.vpcEndpoints,
      ...(props.config.vpc ? { importedVpc: props.config.vpc } : {}),
      ...(props.config.createdVpc ? { createdVpc: props.config.createdVpc } : {}),
    });
    this.database = new GatewayDatabase(this, 'Database', {
      vpc: this.network.vpc,
      subnets: this.network.dbSubnets,
      encryptionKey: this.encryptionKey,
      multiAz: props.config.dbMultiAz,
      instanceSize: props.config.dbInstanceSize,
      allocatedGb: props.config.dbAllocatedGb,
      maxAllocatedGb: props.config.dbMaxAllocatedGb,
      performanceInsights: props.config.dbPerformanceInsights,
      envName: props.config.envName,
      logRetention,
      ...(props.config.dbSnapshotId ? { snapshotId: props.config.dbSnapshotId } : {}),
    });

    this.encryptionKey.addAlias(`alias/${resourceName(props.config.envName)}`);

    // Derive the Amazon Bedrock permissions from the catalog: the role may
    // invoke the catalog's inference profiles, and their foundation models only
    // through those profiles.
    this.taskRole = new iam.Role(this, 'TaskRole', {
      roleName: resourceName(props.config.envName, 'task'),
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
    // The profile ARNs appear twice (resources and condition). The wildcard
    // groups keep the grant to one pattern per family; fail here, not at
    // deploy, without them.
    const grantSize =
      2 * grant.profileArns.join().length +
      grant.profileModelArns.join().length +
      grant.directModelArns.join().length;
    if (grantSize > MAX_BEDROCK_GRANT_CHARACTERS) {
      throw new Error(
        `The Amazon Bedrock grant for the catalog is ${grantSize} characters, over what an inline ` +
          'role policy holds. Keep the wildcard group of each family in profiles/litellm.yaml: ' +
          'its pattern replaces the exact ARNs of the family.',
      );
    }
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
      taskSubnets: this.network.taskSubnets,
      loadBalancerSubnets: this.network.loadBalancerSubnets,
      config: this.config,
      taskRole: this.taskRole,
      switchyardConfigText: this.switchyard.text,
      litellmConfigText: this.litellm.text,
      modelOverrides: this.litellm.overrides,
      database: this.database,
      encryptionKey: this.encryptionKey,
      logRetention,
    });
    // Own egress in an existing VPC: no task starts before its subnet has a
    // route to the internet, or it could not pull its image.
    for (const route of this.network.ownEgressRoutes) {
      // On the service resource itself, so that its security group does not wait too.
      this.gateway.service.service.node.defaultChild!.node.addDependency(route);
    }

    // Private zones, one per name of the load balancer, seen by this VPC only:
    // the tasks (the gateway calling Lens, Lens calling the gateway) reach this
    // stack's load balancer by its names, whatever the public records say.
    if (this.config.createdVpc?.privateDns && this.config.domainName) {
      const target = route53.RecordTarget.fromAlias(
        new route53Targets.LoadBalancerTarget(this.gateway.loadBalancer),
      );
      [this.config.domainName, ...this.config.additionalDomainNames].forEach((zoneName, index) => {
        const zone = new route53.PrivateHostedZone(this, `PrivateZone${index + 1}`, {
          zoneName,
          vpc: this.network.vpc,
          comment: `afxm-llm-gateway ${this.config.envName}: ${zoneName} inside the VPC`,
        });
        new route53.ARecord(this, `PrivateRecord${index + 1}`, { zone, target });
      });
    }

    if (this.config.enableRedis) {
      this.cache = new GatewayCache(this, 'Cache', {
        vpc: this.network.vpc,
        subnets: this.network.dbSubnets,
        encryptionKey: this.encryptionKey,
        nodeType: this.config.redisNodeType,
        envName: this.config.envName,
      });
      this.gateway.useCache(this.cache);
    }

    // Optional features: the container turns each on when it finds the variables.
    if (this.config.enableGuardrail) {
      this.guardrail = new GatewayGuardrail(this, 'Guardrail', {
        envName: this.config.envName,
        taskRole: this.taskRole,
      });
      this.gateway.addEnvironment('GUARDRAIL_ID', this.guardrail.guardrailId);
      this.gateway.addEnvironment('GUARDRAIL_VERSION', this.guardrail.guardrailVersion);
    }
    if (this.config.enableRequestLog) {
      this.requestLog = new GatewayRequestLog(this, 'RequestLog', {
        encryptionKey: this.encryptionKey,
        taskRole: this.taskRole,
      });
      this.gateway.addEnvironment('REQUEST_LOG_BUCKET', this.requestLog.bucket.bucketName);
    }

    if (this.config.lens) {
      // The two Lens images: from Amazon ECR beside the gateway image and under
      // the same tag, or built by CDK from docker/lens like the gateway asset.
      const lensImage = (construct: string, repository: string, directory: string) =>
        this.config.image
          ? ecs.ContainerImage.fromEcrRepository(
              ecr.Repository.fromRepositoryName(this, `${construct}Repository`, repository),
              this.config.image.tag,
            )
          : ecs.ContainerImage.fromDockerImageAsset(
              new ecrAssets.DockerImageAsset(this, `${construct}Image`, {
                directory: path.resolve(__dirname, '..', 'docker', directory),
                platform: ecrAssets.Platform.LINUX_ARM64,
              }),
            );
      const repositories = lensRepositories(this.config.image?.repository ?? '');
      this.lens = new GatewayLens(this, 'Lens', {
        vpc: this.network.vpc,
        taskSubnets: this.network.taskSubnets,
        envName: this.config.envName,
        lens: this.config.lens,
        cluster: this.gateway.cluster,
        loadBalancer: this.gateway.loadBalancer,
        listener: this.gateway.service.listener,
        gatewayTargetGroup: this.gateway.service.targetGroup,
        gatewayTasks: this.gateway.service.service,
        ...(this.gateway.certificate ? { certificate: this.gateway.certificate } : {}),
        loadBalancerHost: this.gateway.certificate
          ? this.config.domainName!
          : this.gateway.loadBalancer.loadBalancerDnsName,
        uiUrl: this.gateway.uiUrl,
        lensImage: lensImage('Lens', repositories.lens, 'lens'),
        clickhouseImage: lensImage(
          'ClickHouse',
          repositories.clickhouse,
          path.join('lens', 'clickhouse'),
        ),
        encryptionKey: this.encryptionKey,
        logRetention,
      });
      this.gateway.useLens(this.lens, this.config.lens.storeContent);
      for (const route of this.network.ownEgressRoutes) {
        this.lens.instance.node.addDependency(route);
      }
    }

    if (this.config.enableWaf) {
      this.waf = new GatewayWaf(this, 'Waf', { loadBalancer: this.gateway.loadBalancer });
    } else {
      cdk.Annotations.of(this).addWarningV2(
        'afxm-llm-gateway:no-waf',
        'enableWaf=false: the load balancer has no AWS WAF web ACL, so there is no per-IP rate ' +
          'limit, no 20 MB request size limit, and no reputation or known-bad-inputs rule. The ' +
          'security group allowlist is the only filter in front of the gateway.',
      );
    }
    if (this.config.desiredCount < 2) {
      cdk.Annotations.of(this).addWarningV2(
        'afxm-llm-gateway:single-task',
        'desiredCount=1: the gateway runs one task, in one Availability Zone. A task failure, a ' +
          'deployment that replaces it badly, or a zone failure is an outage until a new task ' +
          'is healthy. Use desiredCount=2 or more outside a low-cost test.',
      );
    }

    this.observability = new GatewayObservability(this, 'Observability', {
      config: this.config,
      loadBalancer: this.gateway.loadBalancer,
      targetGroup: this.gateway.service.targetGroup,
      service: this.gateway.service.service,
      database: this.database.instance,
      encryptionKey: this.encryptionKey,
      logGroup: this.gateway.logGroup,
      catalog: catalogEntries(this.litellm),
    });

    acknowledgeKnownFindings(this);
  }
}

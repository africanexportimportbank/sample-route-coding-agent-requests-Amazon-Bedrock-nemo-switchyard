import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecrAssets from 'aws-cdk-lib/aws-ecr-assets';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ecsPatterns from 'aws-cdk-lib/aws-ecs-patterns';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as route53Targets from 'aws-cdk-lib/aws-route53-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { GatewayCache } from './cache';
import type { GatewayLens } from './lens';
import {
  nameSecurityGroup,
  pathName,
  resourceName,
  SERVICE_NAMES,
  serviceLogGroupName,
  taskFamily,
} from './naming';
import { Construct } from 'constructs';
import { ConfigValidationError, LISTENER_HINT, type GatewayConfig } from './config';
import { DATABASE_NAME, type GatewayDatabase } from './database';

/** Port LiteLLM listens on, reachable through the ALB security group. */
const LITELLM_PORT = 4000;
/** End-to-end idle timeout. Long agent turns need more than the 60 s default. */
const IDLE_TIMEOUT = cdk.Duration.minutes(10);
/**
 * Paths the load balancer forwards for every allowed client: the OpenAI and
 * Anthropic compatible APIs and the health check. Five values is the most one
 * listener rule holds, so the OCR endpoint has a rule of its own.
 */
export const API_PATHS = [
  '/v1/chat/completions',
  '/v1/messages',
  '/v1/messages/count_tokens',
  '/v1/models',
  '/health/liveliness',
];
/** `POST /v1/ocr`; LiteLLM answers it only when OCR is enabled and the key may use it. */
export const OCR_PATHS = ['/v1/ocr'];
/**
 * `POST /v1/embeddings` (the embedding models of the catalog) and
 * `POST /v1/responses` (the OpenAI Responses API over the same chat groups).
 * Exact paths: `/v1/responses/<id>` stays closed, because a Bedrock model
 * stores no response to fetch, cancel, or continue.
 */
export const EXTRA_API_PATHS = ['/v1/embeddings', '/v1/responses'];
/**
 * LiteLLM surface switches, stored as SSM parameters per environment and read
 * by the task at start. "False" serves the Admin UI and the API docs; the load
 * balancer forwards them (and every path outside API_PATHS) only for
 * `adminCidr`, because LiteLLM answers several of those routes without a key.
 */
export const LITELLM_SURFACE_FLAGS = {
  DISABLE_ADMIN_UI: 'False',
  NO_DOCS: 'False',
  NO_REDOC: 'False',
  NO_OPENAPI: 'False',
} as const;
/** The Afreximbank logo and icon in the image, from assets/brand. */
export const BRAND_LOGO_PATH = '/app/brand/afrxm.png';
export const BRAND_ICON_PATH = '/app/brand/afrxm.png';
/** Value of an optional SSM parameter that is not set; start.sh drops the variable. */
export const UNSET = 'unset';
/** Placeholder start.sh replaces with the Auth0 client ID read from the secret. */
export const CLIENT_ID_PLACEHOLDER = '__CLIENT_ID__';

export interface GatewayServiceProps {
  readonly vpc: ec2.IVpc;
  /** Subnets of the tasks. */
  readonly taskSubnets: ec2.SubnetSelection;
  /** Subnets of the load balancer when it is internal. */
  readonly loadBalancerSubnets: ec2.SubnetSelection;
  readonly config: GatewayConfig;
  /** Task role with permission to invoke the configured Bedrock models. */
  readonly taskRole: iam.IRole;
  /** Full text of the selected plugin switchyard.toml, written to the container at start. */
  readonly switchyardConfigText: string;
  /** Full text of the model catalog (profiles/litellm.yaml), written to the container at start. */
  readonly litellmConfigText: string;
  /** GATEWAY_MODEL_<CATALOG_ID> overrides the catalog was validated with. */
  readonly modelOverrides: Readonly<Record<string, string>>;
  readonly database: GatewayDatabase;
  /** Key for the secrets, the parameters' log group, and the access log group. */
  readonly encryptionKey: kms.IKey;
  readonly logRetention: logs.RetentionDays;
}

/**
 * Fargate service that runs LiteLLM with the embedded Switchyard plugin:
 * desiredCount tasks (two by default) across two Availability Zones, scaled on
 * CPU and memory, behind an Application Load Balancer.
 */
export class GatewayService extends Construct {
  public readonly cluster: ecs.Cluster;
  public readonly taskDefinition: ecs.FargateTaskDefinition;
  public readonly service: ecsPatterns.ApplicationLoadBalancedFargateService;
  public readonly loadBalancer: elbv2.ApplicationLoadBalancer;
  public readonly masterKeySecret: secretsmanager.Secret;
  /** Generated Admin UI login, when uiAuth=password. */
  public readonly uiLoginSecret?: secretsmanager.Secret;
  /** Service-account key for Gemini on Vertex AI; `{}` until an operator sets it. */
  public readonly googleCredentialsSecret: secretsmanager.Secret;
  public readonly logGroup: logs.LogGroup;
  public readonly accessLogBucket?: s3.Bucket;
  public readonly scaling: ecs.ScalableTaskCount;
  /** `https://host` when a domain is configured, else `http://<alb-dns>`. */
  public readonly gatewayUrl: string;
  /** Base URL of the Admin UI: `https://<uiDomainName>` when set, else `gatewayUrl`. */
  public readonly uiUrl: string;
  /** Certificate of the listener. Unset with plain HTTP. */
  public readonly certificate?: acm.ICertificate;

  constructor(scope: Construct, id: string, props: GatewayServiceProps) {
    super(scope, id);
    const { vpc, config } = props;
    const stack = cdk.Stack.of(this);
    const arm = config.cpuArchitecture === 'arm64';

    // --- master key ------------------------------------------------------------
    // LiteLLM requires the key to start with "sk-". Secrets Manager generates the
    // random suffix; the container composes the full key at start so the
    // template never carries any part of it.
    const name = (role?: string) => resourceName(config.envName, role);
    this.masterKeySecret = new secretsmanager.Secret(this, 'MasterKey', {
      secretName: pathName(config.envName, 'master-key'),
      description: 'LiteLLM master key suffix; the full key is sk-<this value>',
      encryptionKey: props.encryptionKey,
      generateSecretString: { excludePunctuation: true, passwordLength: 48 },
    });

    // --- logs -------------------------------------------------------------------
    this.logGroup = new logs.LogGroup(this, 'LiteLLMLogs', {
      logGroupName: serviceLogGroupName(config.envName, SERVICE_NAMES.gateway),
      retention: props.logRetention,
      encryptionKey: props.encryptionKey,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // --- task definition --------------------------------------------------------
    this.taskDefinition = new ecs.FargateTaskDefinition(this, 'Task', {
      family: taskFamily(config.envName, SERVICE_NAMES.gateway),
      cpu: config.taskCpu,
      memoryLimitMiB: config.taskMemoryMiB,
      taskRole: props.taskRole,
      runtimePlatform: {
        cpuArchitecture: arm ? ecs.CpuArchitecture.ARM64 : ecs.CpuArchitecture.X86_64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });

    // With imageTag: the image scripts/build-push.sh pushed to the repository the
    // registry stack owns, and no asset. Without it: CDK builds the image.
    const image = config.image
      ? ecs.ContainerImage.fromEcrRepository(
          ecr.Repository.fromRepositoryName(this, 'GatewayRepository', config.image.repository),
          config.image.tag,
        )
      : ecs.ContainerImage.fromDockerImageAsset(
          new ecrAssets.DockerImageAsset(this, 'GatewayImage', {
            directory: path.resolve(__dirname, '..', 'docker', 'gateway'),
            // The Afreximbank logo and icon, copied to /app/brand in the image.
            buildContexts: { brand: path.resolve(__dirname, '..', 'assets', 'brand') },
            platform: arm ? ecrAssets.Platform.LINUX_ARM64 : ecrAssets.Platform.LINUX_AMD64,
          }),
        );

    this.taskDefinition.addContainer(SERVICE_NAMES.gateway, {
      containerName: SERVICE_NAMES.gateway,
      image,
      essential: true,
      portMappings: [{ containerPort: LITELLM_PORT, protocol: ecs.Protocol.TCP }],
      environment: {
        LITELLM_CONFIG_TEXT: props.litellmConfigText,
        SWITCHYARD_CONFIG_TEXT: props.switchyardConfigText,
        ...props.modelOverrides,
        AWS_REGION: stack.region,
        LITELLM_LOG: 'INFO',
        JSON_LOGS: 'true',
        // Use the cost map bundled in the pinned image so routing and model limits
        // don't change with a remote file.
        LITELLM_LOCAL_MODEL_COST_MAP: 'True',
        // The load balancer sits in this VPC: the container trusts its
        // X-Forwarded-For header, so LiteLLM sees the caller's address.
        TRUSTED_PROXY_CIDRS: props.vpc.vpcCidrBlock,
      },
      // Secrets and SSM settings are added below, once the listener URL is known.
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: SERVICE_NAMES.gateway,
        logGroup: this.logGroup,
      }),
      healthCheck: {
        command: [
          'CMD-SHELL',
          `python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:${LITELLM_PORT}/health/liveliness')"`,
        ],
        interval: cdk.Duration.seconds(10),
        timeout: cdk.Duration.seconds(5),
        retries: 5,
        // The first task to start runs the database migrations.
        startPeriod: cdk.Duration.seconds(180),
      },
    });

    // --- listener: HTTPS unless plain HTTP is explicitly allowed ----------------
    let tls: Pick<
      ecsPatterns.ApplicationLoadBalancedFargateServiceProps,
      'certificate' | 'domainName' | 'domainZone' | 'redirectHTTP' | 'protocol'
    > = {};
    const importCertificate = (certificateArn: string) => {
      const certificateRegion = certificateArn.split(':')[3];
      if (!cdk.Token.isUnresolved(stack.region) && certificateRegion !== stack.region) {
        throw new ConfigValidationError(
          `certificateArn is in ${certificateRegion}, but the stack deploys to ${stack.region}. ` +
            'The load balancer needs an ACM certificate in its own Region.',
        );
      }
      return acm.Certificate.fromCertificateArn(this, 'Certificate', certificateArn);
    };
    // The zone, when the stack adds records to it. It only ever adds records.
    let zone: route53.IHostedZone | undefined;
    if (config.domainName && config.hostedZone) {
      // With hostedZoneId the zone is named by its attributes: no lookup, no
      // credentials at synth. Without it CDK looks the zone up by name.
      zone = config.hostedZoneId
        ? route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
            hostedZoneId: config.hostedZoneId,
            zoneName: config.hostedZone,
          })
        : route53.HostedZone.fromLookup(this, 'Zone', { domainName: config.hostedZone });
      tls = {
        certificate: config.certificateArn
          ? importCertificate(config.certificateArn)
          : new acm.Certificate(this, 'Certificate', {
              domainName: config.domainName,
              ...(config.additionalDomainNames.length > 0
                ? { subjectAlternativeNames: [...config.additionalDomainNames] }
                : {}),
              validation: acm.CertificateValidation.fromDns(zone),
            }),
        domainName: config.domainName,
        domainZone: zone,
        redirectHTTP: true,
        protocol: elbv2.ApplicationProtocol.HTTPS,
      };
    } else if (config.domainName && config.certificateArn) {
      // An existing ACM certificate, for example for a domain whose DNS isn't in
      // Route 53. The stack creates no certificate and no DNS record; the
      // LoadBalancerDnsName output names the target for the reader's record.
      tls = {
        certificate: importCertificate(config.certificateArn),
        redirectHTTP: true,
        protocol: elbv2.ApplicationProtocol.HTTPS,
      };
    } else if (config.allowPlainHttp) {
      // Plain HTTP only by explicit opt-in (docs/DECISIONS.md). Say so on every
      // synth and deploy.
      cdk.Annotations.of(this).addWarningV2(
        'afxm-llm-gateway:plain-http-listener',
        'The gateway listener is plain HTTP because allowPlainHttp=true is set. ' +
          'The master key (the Authorization header), prompts, tool results and source code, ' +
          'and model responses cross the network unencrypted. Use HTTP only for a short test ' +
          'with non-sensitive code from your own /32, then rotate the key, and run cdk destroy ' +
          'when you finish. To serve HTTPS, remove allowPlainHttp and pass -c domainName=<host> ' +
          'with -c hostedZone=<zone> or -c certificateArn=<arn>.',
      );
    } else {
      throw new ConfigValidationError(`The gateway has no HTTPS settings. ${LISTENER_HINT}`);
    }

    // --- service + load balancer ---------------------------------------------
    this.cluster = new ecs.Cluster(this, 'Cluster', {
      clusterName: name(),
      vpc,
      containerInsightsV2: ecs.ContainerInsights.ENABLED,
    });

    // An internal load balancer has no public address. It sits in the task
    // subnets, or in the existing private subnets when the tasks have subnets
    // of their own (own egress in an existing VPC). It is created here so that its subnets can be named: an imported
    // VPC has no subnet groups for the pattern to select from.
    const internalLoadBalancer = config.internal
      ? new elbv2.ApplicationLoadBalancer(this, 'InternalLoadBalancer', {
          loadBalancerName: name(),
          vpc,
          internetFacing: false,
          vpcSubnets: props.loadBalancerSubnets,
          idleTimeout: IDLE_TIMEOUT,
        })
      : undefined;

    this.service = new ecsPatterns.ApplicationLoadBalancedFargateService(this, 'Service', {
      cluster: this.cluster,
      // Exactly this name; the cluster carries the environment (lib/naming.ts).
      serviceName: SERVICE_NAMES.gateway,
      taskDefinition: this.taskDefinition,
      desiredCount: config.desiredCount,
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      taskSubnets: props.taskSubnets,
      assignPublicIp: false,
      publicLoadBalancer: !config.internal,
      // No 0.0.0.0/0 ingress: the allowlist below is the only way in.
      openListener: false,
      ...(internalLoadBalancer
        ? { loadBalancer: internalLoadBalancer }
        : { idleTimeout: IDLE_TIMEOUT, loadBalancerName: name() }),
      circuitBreaker: { enable: true, rollback: true },
      healthCheckGracePeriod: cdk.Duration.seconds(240),
      ...tls,
    });
    this.loadBalancer = this.service.loadBalancer;
    // Names the pattern has no property for. See lib/naming.ts.
    (this.service.targetGroup.node.defaultChild as elbv2.CfnTargetGroup).name = name();
    nameSecurityGroup(
      this.loadBalancer.connections.securityGroups[0],
      name('alb'),
      'LLM gateway load balancer: HTTPS from the allowed networks',
    );
    nameSecurityGroup(
      this.service.service.connections.securityGroups[0],
      name('tasks'),
      'LLM gateway tasks: port 4000 from the load balancer',
    );
    (this.taskDefinition.obtainExecutionRole().node.defaultChild as iam.CfnRole).roleName =
      name('execution');
    // The pattern's own outputs repeat GatewayUrl and LoadBalancerDnsName under generated names.
    this.service.node.tryRemoveChild('LoadBalancerDNS');
    this.service.node.tryRemoveChild('ServiceURL');
    // The pattern adds the alias record of domainName; the other names follow it.
    if (zone) {
      const target = route53.RecordTarget.fromAlias(
        new route53Targets.LoadBalancerTarget(this.loadBalancer),
      );
      config.additionalDomainNames.forEach((recordName, index) => {
        new route53.ARecord(this, `AdditionalName${index + 1}`, { zone, recordName, target });
      });
    }
    // Drop headers whose names are not letters, digits, and hyphens (for example,
    // names with an underscore) before they reach LiteLLM. The headers the
    // gateway's clients send and the ones LiteLLM reads keys from all qualify.
    this.loadBalancer.setAttribute('routing.http.drop_invalid_header_fields.enabled', 'true');

    this.service.targetGroup.configureHealthCheck({
      path: '/health/liveliness',
      interval: cdk.Duration.seconds(15),
      healthyThresholdCount: 2,
      unhealthyThresholdCount: 3,
    });
    this.service.targetGroup.setAttribute('deregistration_delay.timeout_seconds', '30');

    // Clients reach the model APIs and the health check. Everything else
    // LiteLLM serves (Admin UI, SSO callback, API docs, key and team management)
    // is forwarded only for the admin network; other sources get 404.
    // The bare UI name opens the Admin UI: / goes to /ui/. Only with a name of
    // its own; on a shared name, / stays LiteLLM's API documentation.
    if (config.uiDomainName && config.uiDomainName !== config.domainName) {
      this.service.listener.addAction('UiRoot', {
        priority: 5,
        conditions: [
          elbv2.ListenerCondition.hostHeaders([config.uiDomainName]),
          elbv2.ListenerCondition.pathPatterns(['/']),
        ],
        action: elbv2.ListenerAction.redirect({ path: '/ui/', permanent: false }),
      });
    }
    this.service.listener.addAction('ApiPaths', {
      priority: 10,
      conditions: [elbv2.ListenerCondition.pathPatterns(API_PATHS)],
      action: elbv2.ListenerAction.forward([this.service.targetGroup]),
    });
    this.service.listener.addAction('OcrPaths', {
      priority: 11,
      conditions: [elbv2.ListenerCondition.pathPatterns(OCR_PATHS)],
      action: elbv2.ListenerAction.forward([this.service.targetGroup]),
    });
    this.service.listener.addAction('ExtraApiPaths', {
      priority: 12,
      conditions: [elbv2.ListenerCondition.pathPatterns(EXTRA_API_PATHS)],
      action: elbv2.ListenerAction.forward([this.service.targetGroup]),
    });
    this.service.listener.addAction('AdminNetwork', {
      priority: 20,
      conditions: [elbv2.ListenerCondition.sourceIps([...config.adminCidrs])],
      action: elbv2.ListenerAction.forward([this.service.targetGroup]),
    });
    // A raw override, not listener.addAction('Default', ...): the pattern has
    // already set a forward default action, and replacing it through the typed
    // API emits the listenerExistingDefaultActionReplaced warning.
    (this.service.listener.node.defaultChild as elbv2.CfnListener).addPropertyOverride(
      'DefaultActions',
      [
        {
          Type: 'fixed-response',
          FixedResponseConfig: {
            StatusCode: '404',
            ContentType: 'text/plain',
            MessageBody: 'Not found',
          },
        },
      ],
    );

    // With a certificate: HTTPS on 443, plus 80 for the redirect to HTTPS. Without
    // one (allowPlainHttp=true only) the pattern's listener is plain HTTP on port
    // 80: the master key and every prompt and response cross the network
    // unencrypted between the client and the load balancer. The synth warning
    // above and the GatewayUrl output description say so.
    const listenerPort = tls.certificate ? 443 : 80;
    const sources = [...new Set([...config.allowedCidrs, ...config.adminCidrs])];
    for (const cidr of sources) {
      const peer = ec2.Peer.ipv4(cidr);
      const who = config.allowedCidrs.includes(cidr) ? 'Gateway clients' : 'Gateway admins';
      this.loadBalancer.connections.allowFrom(peer, ec2.Port.tcp(listenerPort), `${who} (${cidr})`);
      if (tls.certificate) {
        this.loadBalancer.connections.allowFrom(peer, ec2.Port.tcp(80), 'HTTP to HTTPS redirect');
      }
    }

    if (tls.certificate) this.certificate = tls.certificate;
    this.gatewayUrl = tls.certificate
      ? `https://${config.domainName}`
      : `http://${this.loadBalancer.loadBalancerDnsName}`;
    this.uiUrl =
      tls.certificate && config.uiDomainName ? `https://${config.uiDomainName}` : this.gatewayUrl;
    // The UI host first, then every other name the listener answers on.
    const origins = tls.certificate
      ? [
          ...new Set([
            this.uiUrl,
            this.gatewayUrl,
            ...config.additionalDomainNames.map((name) => `https://${name}`),
          ]),
        ]
      : [this.gatewayUrl];

    // --- access logs --------------------------------------------------------------
    // Load balancer access logs record the path, status, and timing of every
    // request, never a header or a body. They need a concrete Region.
    if (!cdk.Token.isUnresolved(stack.region)) {
      this.accessLogBucket = new s3.Bucket(this, 'AccessLogs', {
        // Application Load Balancer log delivery supports SSE-S3 only.
        encryption: s3.BucketEncryption.S3_MANAGED,
        blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
        enforceSSL: true,
        versioned: false,
        lifecycleRules: [{ expiration: cdk.Duration.days(90) }],
        removalPolicy: cdk.RemovalPolicy.RETAIN,
      });
      this.loadBalancer.logAccessLogs(this.accessLogBucket, 'alb');
    }

    // --- settings from SSM and Secrets Manager -------------------------------------
    // Each setting is an SSM parameter under /afxm-llm-gateway/<env>/, read by
    // the task at start, so a value can be changed per environment without a
    // template change (then force a new deployment). Secret values come from
    // Secrets Manager; none of them appears in the template.
    const container = this.taskDefinition.defaultContainer!;
    const parameter = (name: string, value: string, description: string) => {
      const param = new ssm.StringParameter(this, `Setting${name}`, {
        parameterName: `/afxm-llm-gateway/${config.envName}/${name}`,
        stringValue: value,
        description,
      });
      container.addSecret(name, ecs.Secret.fromSsmParameter(param));
    };
    for (const [name, value] of Object.entries(LITELLM_SURFACE_FLAGS)) {
      parameter(name, value, 'LiteLLM surface switch; the load balancer limits who reaches it');
    }
    parameter('PROXY_BASE_URL', this.uiUrl, 'Base URL of the gateway as the Admin UI sees it');
    parameter(
      'LITELLM_CORS_ORIGINS',
      origins.join(','),
      'Origins allowed to call the API from a browser',
    );
    parameter(
      'GATEWAY_UI_SETTINGS',
      JSON.stringify({ enable_chat_ui: config.enableChatUi }),
      'Admin UI switches the gateway applies at start (Chat page)',
    );
    parameter(
      'UI_LOGO_PATH',
      config.uiLogoUrl ?? BRAND_LOGO_PATH,
      'Admin UI logo: an HTTPS URL or a path in the image',
    );
    parameter(
      'LITELLM_FAVICON_URL',
      config.uiFaviconUrl ?? BRAND_ICON_PATH,
      'Admin UI favicon: an HTTPS URL or a path in the image',
    );

    container.addSecret(
      'LITELLM_MASTER_KEY_SUFFIX',
      ecs.Secret.fromSecretsManager(this.masterKeySecret),
    );
    // Gemini on Vertex AI is off until this secret holds a service-account key.
    // The stack creates it with {} (not a secret); set the key afterwards with
    // `aws secretsmanager put-secret-value` and force a new deployment. A later
    // stack update leaves the stored value alone.
    this.googleCredentialsSecret = new secretsmanager.Secret(this, 'GoogleCredentials', {
      secretName: `afxm-llm-gateway/${config.envName}/google-credentials`,
      description: 'Google service-account key for Gemini on Vertex AI; {} turns Gemini off',
      encryptionKey: props.encryptionKey,
      secretStringValue: cdk.SecretValue.unsafePlainText('{}'),
    });
    container.addSecret(
      'GOOGLE_CREDENTIALS_JSON',
      ecs.Secret.fromSecretsManager(this.googleCredentialsSecret),
    );
    parameter(
      'VERTEXAI_LOCATION',
      config.vertexLocation,
      'Vertex AI location for Gemini: an EU location, or global',
    );
    // OCR on Vertex AI shares the Google key. The flag is on by default; the
    // container drops OCR while the key is {}.
    parameter('OCR_ENABLED', String(config.ocrEnabled), 'Serve POST /v1/ocr: true or false');
    parameter(
      'OCR_VERTEX_LOCATION',
      config.ocrVertexLocation,
      'Vertex AI location for the OCR model: an EU location, or global',
    );
    parameter('OCR_MAX_FILE_MB', String(config.ocrMaxFileMb), 'Largest OCR document, in MB');
    parameter('OCR_MAX_PAGES', String(config.ocrMaxPages), 'Most pages one OCR request may read');
    // Optional features the container applies at start (switchyard_gateway/features.py); 0 is off.
    parameter(
      'RESPONSE_CACHE_TTL_SECONDS',
      String(config.responseCacheTtlSeconds),
      'Seconds an identical chat request is answered from the shared cache; 0 is off',
    );
    parameter(
      'HEALTH_CHECK_INTERVAL_SECONDS',
      String(config.healthCheckIntervalSeconds),
      'Seconds between background health checks of the priced models; 0 is off',
    );

    // start.sh composes DATABASE_URL from these fields.
    const db = props.database;
    for (const [name, field] of Object.entries({
      DB_HOST: 'host',
      DB_PORT: 'port',
      DB_USERNAME: 'username',
      DB_PASSWORD: 'password',
    })) {
      container.addSecret(name, ecs.Secret.fromSecretsManager(db.secret, field));
    }
    container.addEnvironment('DB_NAME', DATABASE_NAME);
    db.instance.connections.allowDefaultPortFrom(this.service.service, 'LiteLLM tasks');

    if (config.uiAuth === 'sso' && config.auth0) {
      const { issuer, tenantDomain, adminRole, secretName } = config.auth0;
      // Created outside the stack (scripts/auth0-setup.sh prints the command),
      // so the client secret never passes through CloudFormation.
      const auth0 = secretsmanager.Secret.fromSecretNameV2(this, 'Auth0Client', secretName);
      container.addSecret('GENERIC_CLIENT_ID', ecs.Secret.fromSecretsManager(auth0, 'client_id'));
      container.addSecret(
        'GENERIC_CLIENT_SECRET',
        ecs.Secret.fromSecretsManager(auth0, 'client_secret'),
      );
      // The tenant's default audience is another API; ask for the userinfo
      // audience, which needs no grant. It is always the canonical tenant domain.
      const audience = encodeURIComponent(`https://${tenantDomain}/userinfo`);
      parameter(
        'GENERIC_AUTHORIZATION_ENDPOINT',
        `${issuer}/authorize?audience=${audience}`,
        'Auth0 authorization endpoint',
      );
      parameter('GENERIC_TOKEN_ENDPOINT', `${issuer}/oauth/token`, 'Auth0 token endpoint');
      parameter('GENERIC_USERINFO_ENDPOINT', `${issuer}/userinfo`, 'Auth0 userinfo endpoint');
      parameter('GENERIC_SCOPE', 'openid email profile', 'OIDC scopes');
      // Password sign-in is off with SSO, so the login page has nothing else to offer.
      parameter(
        'AUTO_REDIRECT_UI_LOGIN_TO_SSO',
        String(config.ssoAutoRedirect),
        'Send the Admin UI login page straight to Auth0: true or false',
      );
      // Auth0 identifies a user by `sub`; LiteLLM's default is preferred_username,
      // which Auth0 does not send.
      parameter('GENERIC_USER_ID_ATTRIBUTE', 'sub', 'Claim that identifies the user');
      // LiteLLM reads a dotted claim name as a path, so the dots are escaped.
      parameter(
        'GENERIC_ROLE_MAPPINGS_GROUP_CLAIM',
        `${issuer.replaceAll('.', '\\.')}/roles`,
        'Claim that carries the Auth0 roles',
      );
      parameter(
        'GENERIC_ROLE_MAPPINGS_ROLES',
        JSON.stringify({ proxy_admin: [adminRole] }),
        'Auth0 role to LiteLLM role mapping',
      );
      parameter(
        'GENERIC_ROLE_MAPPINGS_DEFAULT_ROLE',
        'internal_user_viewer',
        'LiteLLM role of a user without a mapped Auth0 role',
      );
      parameter(
        'ALLOWED_EMAIL_DOMAINS',
        config.allowedEmailDomains ?? UNSET,
        'E-mail domains allowed to sign in, or unset',
      );
      parameter(
        'PROXY_LOGOUT_URL',
        `${issuer}/v2/logout?client_id=${CLIENT_ID_PLACEHOLDER}&returnTo=` +
          encodeURIComponent(`${this.uiUrl}/ui/`),
        'Auth0 logout URL; start.sh fills in the client ID',
      );
    } else {
      this.uiLoginSecret = new secretsmanager.Secret(this, 'UiLogin', {
        secretName: pathName(config.envName, 'ui-login'),
        description: 'LiteLLM Admin UI username and password (uiAuth=password)',
        encryptionKey: props.encryptionKey,
        generateSecretString: {
          secretStringTemplate: JSON.stringify({ username: 'admin' }),
          generateStringKey: 'password',
          excludePunctuation: true,
          passwordLength: 32,
        },
      });
      container.addSecret(
        'UI_USERNAME',
        ecs.Secret.fromSecretsManager(this.uiLoginSecret, 'username'),
      );
      container.addSecret(
        'UI_PASSWORD',
        ecs.Secret.fromSecretsManager(this.uiLoginSecret, 'password'),
      );
    }

    if (config.litellmLicenseSecretName) {
      // A plain-text secret created outside the stack, like the Auth0 client.
      container.addSecret(
        'LITELLM_LICENSE',
        ecs.Secret.fromSecretsManager(
          secretsmanager.Secret.fromSecretNameV2(
            this,
            'LiteLLMLicense',
            config.litellmLicenseSecretName,
          ),
        ),
      );
    }

    // --- autoscaling ----------------------------------------------------------------
    this.scaling = this.service.service.autoScaleTaskCount({
      minCapacity: config.desiredCount,
      maxCapacity: config.maxCount,
    });
    this.scaling.scaleOnCpuUtilization('Cpu', {
      policyName: name('cpu'),
      targetUtilizationPercent: 60,
      scaleOutCooldown: cdk.Duration.seconds(60),
      scaleInCooldown: cdk.Duration.minutes(5),
    });
    this.scaling.scaleOnMemoryUtilization('Memory', {
      policyName: name('memory'),
      targetUtilizationPercent: 75,
      scaleOutCooldown: cdk.Duration.seconds(60),
      scaleInCooldown: cdk.Duration.minutes(5),
    });

    // --- outputs ----------------------------------------------------------------
    // Logical IDs are pinned so scripts can query them by exact OutputKey.
    const output = (id: string, value: string, description: string) => {
      const out = new cdk.CfnOutput(this, id, { value, description });
      out.overrideLogicalId(id);
      return out;
    };
    output('RoutingProfile', config.routingProfile ?? 'stage', 'Active routing profile');
    output(
      'GatewayUrl',
      this.gatewayUrl,
      tls.certificate
        ? 'Base URL of the gateway. OpenAI-compatible API under /v1'
        : 'Base URL of the gateway over plain HTTP, for short tests only: the master key, ' +
            'prompts, and responses cross the network unencrypted. OpenAI-compatible API under /v1',
    );
    output(
      'AdminUiUrl',
      `${this.uiUrl}/ui/`,
      `LiteLLM Admin UI, reachable from ${config.adminCidrs.join(', ')} only; sign-in: ${config.uiAuth}`,
    );
    if (tls.certificate && config.uiDomainName) {
      output('UiUrl', this.uiUrl, 'Base URL of the Admin UI and of the SSO callback');
    }
    if (this.uiLoginSecret) {
      output(
        'UiLoginSecretArn',
        this.uiLoginSecret.secretArn,
        'Secrets Manager secret holding the Admin UI username and password',
      );
    }
    output(
      'GoogleCredentialsSecretArn',
      this.googleCredentialsSecret.secretArn,
      'Secret for the Gemini service-account key; {} keeps Gemini off',
    );
    if (config.certificateArn) {
      output(
        'LoadBalancerDnsName',
        this.loadBalancer.loadBalancerDnsName,
        zone
          ? `DNS name of the load balancer; the alias records of ${[config.domainName, ...config.additionalDomainNames].join(', ')} point at it`
          : `Point ${[config.domainName, ...config.additionalDomainNames].join(', ')} at this name with a CNAME record (or an alias record in Route 53)`,
      );
    }
    output(
      'MasterKeySecretArn',
      this.masterKeySecret.secretArn,
      'Secrets Manager secret holding the master key suffix (full key is sk-<value>)',
    );
    // Key rotation forces a new deployment of this service (see RUNBOOK.md).
    output('ClusterName', this.cluster.clusterName, 'ECS cluster that runs the gateway');
    output('ServiceName', this.service.service.serviceName, 'ECS service that runs the gateway');
    output(
      'MasterKeyCommand',
      `echo "sk-$(aws secretsmanager get-secret-value --region ${stack.region} ` +
        `--secret-id ${this.masterKeySecret.secretArn} --query SecretString --output text)"`,
      'Prints the LiteLLM master key',
    );
    output(
      'SmokeTestCommand',
      `STACK_NAME=${cdk.Aws.STACK_NAME} AWS_REGION=${stack.region} ROUTING_PROFILE=${config.routingProfile ?? 'stage'} scripts/smoke-test.sh`,
      'Runs the end-to-end smoke test against this deployment',
    );
  }

  /** Add a non-secret environment variable to the gateway container. */
  /**
   * Connect the gateway to LiteLLM Lens. Setting `LITELLM_LENS_URL` is what
   * turns Lens on in LiteLLM. Browsers and agents use the gateway's own
   * address: Lens has none.
   */
  public useLens(lens: GatewayLens, storeContent: boolean): void {
    const container = this.taskDefinition.defaultContainer!;
    container.addEnvironment('LITELLM_LENS_URL', lens.url);
    container.addEnvironment('LITELLM_LENS_PUBLIC_URL', this.uiUrl);
    container.addEnvironment('LENS_STORE_CONTENT', storeContent ? 'true' : 'false');
    container.addSecret(
      'LITELLM_LENS_SERVICE_TOKEN',
      ecs.Secret.fromSecretsManager(lens.serviceTokenSecret),
    );
    container.addSecret('LENS_GATEWAY_SECRET', ecs.Secret.fromSecretsManager(lens.gatewaySecret));
  }

  public addEnvironment(name: string, value: string): void {
    this.taskDefinition.defaultContainer!.addEnvironment(name, value);
  }

  /**
   * Point LiteLLM at the shared cache. LiteLLM builds its coordination Redis
   * from these variables when the configuration names none, and uses it for
   * rate limits, budgets, and spend counters across workers and tasks.
   */
  public useCache(cache: GatewayCache): void {
    const container = this.taskDefinition.defaultContainer!;
    container.addEnvironment('REDIS_HOST', cache.host);
    container.addEnvironment('REDIS_PORT', String(cache.port));
    container.addEnvironment('REDIS_SSL', 'True');
    container.addSecret('REDIS_PASSWORD', ecs.Secret.fromSecretsManager(cache.authSecret));
    cache.securityGroup.connections.allowFrom(
      this.service.service,
      ec2.Port.tcp(cache.port),
      'LiteLLM tasks',
    );
  }
}

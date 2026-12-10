/**
 * Deployment configuration, read from CDK context (`-c key=value` or cdk.json).
 *
 * Validation fails closed: a missing or world-open `allowedCidr` stops synth
 * before any template is produced, and so does a listener with no HTTPS
 * settings unless `allowPlainHttp=true` opts in to plain HTTP. The same holds
 * for an existing VPC described in part, and for an image tag that does not
 * name one image.
 */

export type CpuArchitecture = 'arm64' | 'x86_64';

/** How admins sign in to the LiteLLM Admin UI. */
export type UiAuth = 'sso' | 'password';

export interface Auth0Config {
  /** Issuer the tokens carry: the tenant's custom domain when it has one. */
  readonly issuer: string;
  /** Canonical tenant domain (`<tenant>.<region>.auth0.com`); names the userinfo audience. */
  readonly tenantDomain: string;
  /** Auth0 role mapped to LiteLLM proxy_admin. Everyone else is a viewer. */
  readonly adminRole: string;
  /** Secrets Manager secret holding `{"client_id": ..., "client_secret": ...}`. */
  readonly secretName: string;
}

export interface SubnetRef {
  readonly subnetId: string;
  readonly availabilityZone: string;
}

/** A subnet the stack creates in an existing VPC. */
export interface NewSubnet {
  readonly cidr: string;
  readonly availabilityZone: string;
}

/**
 * The gateway's own way out of an existing VPC: new private subnets for the
 * tasks, and one new public subnet with a NAT gateway. For a VPC whose route
 * tables send public addresses somewhere else (a transit gateway, for example).
 */
export interface OwnEgressConfig {
  /** New private subnets of the tasks, one per entry of `privateSubnetAzs`, in that order. */
  readonly privateSubnets: readonly NewSubnet[];
  /** New public subnet that holds only the NAT gateway, in the first zone. */
  readonly publicSubnet: NewSubnet;
  /** The VPC's existing internet gateway: the target of one new route, never changed. */
  readonly internetGatewayId: string;
}

export interface ImportedVpcConfig {
  readonly vpcId: string;
  /** IPv4 CIDR of the VPC; the interface endpoints accept HTTPS from it. */
  readonly vpcCidr: string;
  /**
   * Existing subnets of the load balancer, in at least two Availability Zones.
   * The tasks run there too, unless `egress` gives them subnets of their own.
   */
  readonly privateSubnets: readonly SubnetRef[];
  /** Subnets of the database. The private subnets unless set. */
  readonly dbSubnets: readonly SubnetRef[];
  /** Set by `egressSubnetCidrs`, `egressPublicSubnetCidr`, and `internetGatewayId`. */
  readonly egress?: OwnEgressConfig;
}

/** The route from a VPC the stack creates to the networks behind a transit gateway (the VPN). */
export interface TransitGatewayConfig {
  /** An existing transit gateway, of this account or shared with it. Attached to, never changed. */
  readonly transitGatewayId: string;
  /** Private (RFC 1918) networks reached through it: the VPN ranges, never a public range. */
  readonly cidrs: readonly string[];
  /**
   * Add the routes to `cidrs`. False until the owner of a shared transit gateway
   * has accepted the attachment: a route to a pending attachment cannot be created.
   */
  readonly routes: boolean;
}

/** The VPC the stack creates when no `vpcId` is given. */
export interface CreatedVpcConfig {
  /** IPv4 CIDR of the VPC, /16 to /21: six /24 subnets must fit. */
  readonly cidr: string;
  readonly transitGateway?: TransitGatewayConfig;
  /**
   * One private hosted zone per name the load balancer serves, associated with
   * this VPC only, so that the tasks reach the load balancer by those names
   * whatever the public records say.
   */
  readonly privateDns: boolean;
}

export interface ImageConfig {
  readonly repository: string;
  readonly tag: string;
}

export type DbInstanceSize = 'micro' | 'small' | 'medium' | 'large';

export interface GatewayConfig {
  /** Directory under profiles/, selected at deployment. Defaults to stage. */
  readonly routingProfile?: string;
  /**
   * Environment name (poc, uat, prod). It names the SSM parameters and secrets
   * the tasks read (`/afxm-llm-gateway/<envName>/...`) and tags every resource.
   */
  readonly envName: string;
  /** Region the stack deploys to. An EU Region; eu-west-1 unless set. */
  readonly region: string;
  /**
   * IPv4 CIDRs allowed to reach the API paths on the load balancer, from
   * `allowedCidr` (one CIDR or a comma-separated list). Required; never 0.0.0.0/0.
   */
  readonly allowedCidrs: readonly string[];
  /**
   * IPv4 CIDRs allowed to reach everything else LiteLLM serves: the Admin UI,
   * the SSO callback, the API docs, and the management API. From `adminCidr`;
   * defaults to `allowedCidrs`. At most five: one listener rule holds them.
   */
  readonly adminCidrs: readonly string[];
  /**
   * An existing VPC to deploy into (`vpcId` and its companions). The stack then
   * creates no VPC, subnet, NAT gateway, route, or flow log, unless `vpc.egress`
   * asks for the gateway's own subnets and NAT gateway. Unset: a new VPC.
   */
  readonly vpc?: ImportedVpcConfig;
  /** The VPC the stack creates. Set exactly when `vpc` is not. */
  readonly createdVpc?: CreatedVpcConfig;
  /**
   * Interface endpoints for the AWS services the tasks call. On by default in a
   * VPC the stack creates, off in an imported one (its NAT gateway carries the traffic).
   */
  readonly vpcEndpoints: boolean;
  /** Internal load balancer in the private subnets. Required with an imported VPC. */
  readonly internal: boolean;
  /**
   * Admin UI sign-in: Auth0 through generic OIDC SSO, or a username and
   * password. Defaults to sso with HTTPS and to password on a plain-HTTP test.
   */
  readonly uiAuth: UiAuth;
  /** Auth0 settings for uiAuth=sso. None of them is a secret. */
  readonly auth0?: Auth0Config;
  /** E-mail domains allowed to sign in through SSO, comma separated. Optional. */
  readonly allowedEmailDomains?: string;
  /**
   * Secrets Manager secret whose value is the LiteLLM licence key. Optional;
   * needed for more than five SSO users.
   */
  readonly litellmLicenseSecretName?: string;
  /** Vertex AI location for the optional Gemini models. An EU location; europe-west1 unless set. */
  readonly vertexLocation: string;
  /** Serve POST /v1/ocr (Mistral OCR on Vertex AI). On by default; needs the Google key to answer. */
  readonly ocrEnabled: boolean;
  /** Vertex AI location of the OCR model: an EU location, or `global`. */
  readonly ocrVertexLocation: string;
  /** Largest OCR document, in MB, and most pages per request. */
  readonly ocrMaxFileMb: number;
  readonly ocrMaxPages: number;
  /** With SSO, send the Admin UI login page straight to the identity provider. */
  readonly ssoAutoRedirect: boolean;
  /** Show the Chat page in the Admin UI. On unless set to false. */
  readonly enableChatUi: boolean;
  /** HTTPS URL of the logo the Admin UI shows. Optional; LiteLLM's default otherwise. */
  readonly uiLogoUrl?: string;
  /** HTTPS URL of the Admin UI favicon. Optional. */
  readonly uiFaviconUrl?: string;
  /** Serve HTTPS on this name, with `hostedZone` or `certificateArn`. */
  readonly domainName?: string;
  /** Route 53 public hosted zone that contains `domainName`; CDK creates the certificate and alias. */
  readonly hostedZone?: string;
  /**
   * ID of `hostedZone`. With it the zone is imported by its attributes (no
   * lookup, no credentials at synth) and `certificateArn` may be reused.
   */
  readonly hostedZoneId?: string;
  /**
   * Existing ACM certificate for `domainName` in the stack's Region. Without
   * `hostedZoneId` CDK creates no DNS record.
   */
  readonly certificateArn?: string;
  /** More names the load balancer answers on; alias records when the zone is known. */
  readonly additionalDomainNames: readonly string[];
  /** Name the Admin UI is served on: `domainName` or one of `additionalDomainNames`. */
  readonly uiDomainName?: string;
  /** Explicit opt-in to a plain-HTTP listener for a short test. Never combined with HTTPS settings. */
  readonly allowPlainHttp?: boolean;
  /**
   * Minimum number of Fargate tasks, spread across the Availability Zones.
   * Two unless set; one is allowed for a low-cost test and is a single point of failure.
   */
  readonly desiredCount: number;
  /** Maximum number of Fargate tasks the service scales out to. */
  readonly maxCount: number;
  /** Run the PostgreSQL instance with a standby in a second Availability Zone. */
  readonly dbMultiAz: boolean;
  /** Size of the db.t4g database instance. */
  readonly dbInstanceSize: DbInstanceSize;
  /** Database storage in GiB, and the size storage autoscaling may grow it to. */
  readonly dbAllocatedGb: number;
  readonly dbMaxAllocatedGb: number;
  /** Performance Insights on the database (seven days of history at no charge). */
  readonly dbPerformanceInsights: boolean;
  /**
   * Create the database from this snapshot (name or ARN) instead of empty: a
   * move or a restore. Keep the key for the life of the database.
   */
  readonly dbSnapshotId?: string;
  /** Retention, in days, of every log group the stack creates. */
  readonly logRetentionDays: number;
  /** Fargate task size: CPU units and memory in MiB (2048, or the least the CPU value allows). */
  readonly taskCpu: number;
  readonly taskMemoryMiB: number;
  /** Attach the AWS WAF web ACL to the load balancer. On unless set to false. */
  readonly enableWaf: boolean;
  /**
   * Create the shared cache (one Amazon ElastiCache Valkey node) that makes
   * rate limits, budgets, and spend counters hold across workers and tasks.
   * On unless set to false.
   */
  readonly enableRedis: boolean;
  /** Cache node type, `cache.t4g.micro` unless set. */
  readonly redisNodeType: string;
  /**
   * Seconds an identical chat request is answered from the shared cache
   * (`RESPONSE_CACHE_TTL_SECONDS`). 0, the default, is off. The cache is shared
   * by all keys, so an answer one caller paid for can be served to another who
   * sends the same request; needs `enableRedis`.
   */
  readonly responseCacheTtlSeconds: number;
  /**
   * Seconds between background health checks of the priced models
   * (`HEALTH_CHECK_INTERVAL_SECONDS`). 0, the default, is off. Each check is
   * one billed one-token call per priced model, per task.
   */
  readonly healthCheckIntervalSeconds: number;
  /**
   * Create an Amazon Bedrock guardrail (content filters, prompt-attack filter,
   * masking of sensitive information) and apply it to every prompt and answer.
   * Off unless set to true.
   */
  readonly enableGuardrail: boolean;
  /**
   * Create an S3 bucket and write one metadata record per request to it (key,
   * team, model, tokens, cost, timings; no prompt or answer text). Off unless
   * set to true.
   */
  readonly enableRequestLog: boolean;
  /**
   * LiteLLM Lens beside the gateway (`enableLens=true`): the Lens service and
   * its ClickHouse on one EC2 instance. Unset: no Lens resource.
   */
  readonly lens?: LensConfig;
  /**
   * Gateway image in an Amazon ECR repository of this account (`imageTag`,
   * `imageRepository`). Unset: CDK builds the image as an asset.
   */
  readonly image?: ImageConfig;
  /** E-mail address subscribed to the alarm topic. Optional. */
  readonly alarmEmail?: string;
  /** Estimated model spend per day, in USD, that raises the cost alarm. */
  readonly dailyCostAlarmUsd: number;
  /** p95 response time, in seconds, that raises the latency alarm. */
  readonly latencyAlarmSeconds: number;
  /** CPU architecture for the Fargate tasks and the container images. */
  readonly cpuArchitecture: CpuArchitecture;
}

/** LiteLLM Lens (`enableLens=true`). */
export interface LensConfig {
  /**
   * Accept agent traces (`POST /v1/traces`, `/v1/logs`) and store them in Lens.
   * They carry prompts, replies, tool arguments and results. Default false:
   * Lens then holds the spend records only, which carry no message text.
   */
  readonly storeContent: boolean;
  /** Days Lens keeps traces (`AGENT_TRACING_RETENTION_DAYS`). */
  readonly retentionDays: number;
  /** EC2 instance type of the Lens instance (arm64). */
  readonly instanceType: string;
  /**
   * Amazon ECS-optimized Amazon Linux 2023 image (arm64) of the Lens instance,
   * pinned: a new image replaces the instance.
   */
  readonly amiId: string;
  /** Size of the encrypted ClickHouse volume, in GiB. */
  readonly dataVolumeGb: number;
  /** Create the ClickHouse volume from this snapshot (a restore). */
  readonly dataSnapshotId?: string;
}

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigValidationError';
  }
}

/** Minimal reader interface so the validator can be unit tested without a CDK app. */
export interface ContextReader {
  tryGetContext(key: string): unknown;
}

const CIDR_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/;

/**
 * Validate an IPv4 CIDR for use as an ingress allowlist. Rejects anything that
 * would open the gateway to the internet (prefix length 0 or an all-zeros
 * network, in any spelling) and IPv6 `::/0`.
 */
export function validateAllowedCidr(value: unknown, name = 'allowedCidr'): string {
  const hint =
    'Pass the network that may reach the gateway, for example: ' +
    `-c ${name}="$(curl -s https://checkip.amazonaws.com)/32"`;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigValidationError(`${name} is required. ${hint}`);
  }
  const cidr = value.trim();
  if (cidr === '::/0' || cidr.includes(':')) {
    throw new ConfigValidationError(
      `${name} "${cidr}" is not supported: use an IPv4 CIDR, and never a world-open range. ${hint}`,
    );
  }
  const match = CIDR_PATTERN.exec(cidr);
  if (!match) {
    throw new ConfigValidationError(
      `${name} "${cidr}" is not a valid IPv4 CIDR (a.b.c.d/n). ${hint}`,
    );
  }
  const octets = match.slice(1, 5).map(Number);
  const prefix = Number(match[5]);
  if (octets.some((o) => o > 255) || prefix > 32) {
    throw new ConfigValidationError(
      `${name} "${cidr}" is not a valid IPv4 CIDR (a.b.c.d/n). ${hint}`,
    );
  }
  if (prefix === 0 || octets.every((o) => o === 0)) {
    throw new ConfigValidationError(
      `${name} "${cidr}" would expose a billed Amazon Bedrock entry point to the whole internet. ` +
        `The gateway refuses 0.0.0.0/0 and /0 ranges. ${hint}`,
    );
  }
  return `${octets.join('.')}/${prefix}`;
}

/** One IPv4 CIDR, or several separated by commas, each held to validateAllowedCidr. */
export function validateAllowedCidrs(value: unknown, name = 'allowedCidr'): string[] {
  if (typeof value !== 'string' || !value.includes(',')) {
    return [validateAllowedCidr(value, name)];
  }
  return [...new Set(value.split(',').map((item) => validateAllowedCidr(item, name)))];
}

function readOptionalString(ctx: ContextReader, key: string): string | undefined {
  const value = ctx.tryGetContext(key);
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') {
    throw new ConfigValidationError(`${key} must be a string, got ${JSON.stringify(value)}`);
  }
  return value.trim();
}

/** A comma-separated list; undefined when the key is not set. Empty items are refused. */
function readList(ctx: ContextReader, key: string): string[] | undefined {
  const value = readOptionalString(ctx, key);
  if (value === undefined) return undefined;
  const items = value.split(',').map((item) => item.trim());
  if (items.some((item) => item === '')) {
    throw new ConfigValidationError(
      `${key} must be a comma-separated list with no empty item, got "${value}"`,
    );
  }
  if (new Set(items).size !== items.length) {
    throw new ConfigValidationError(`${key} lists a value twice: "${value}"`);
  }
  return items;
}

function readChoice<T extends string | number>(
  ctx: ContextReader,
  key: string,
  choices: readonly T[],
  fallback: T,
): T {
  const value = ctx.tryGetContext(key);
  if (value === undefined || value === null || value === '') return fallback;
  const found =
    typeof value === 'string' || typeof value === 'number'
      ? choices.find((choice) => String(choice) === String(value))
      : undefined;
  if (found === undefined) {
    throw new ConfigValidationError(
      `${key} must be one of ${choices.join(', ')}, got ${JSON.stringify(value)}`,
    );
  }
  return found;
}

export const DEFAULT_REGION = 'eu-west-1';
/** One task is allowed for a low-cost test; it is a single point of failure. */
export const MIN_TASKS = 1;
/** Tasks cover two Availability Zones unless desiredCount says otherwise. */
export const DEFAULT_TASKS = 2;
/** A listener rule holds at most five condition values; the admin rule spends them on source networks. */
const MAX_ADMIN_CIDRS = 5;
/** Each network adds up to two security group rules; a group holds 60 by default. */
const MAX_ALLOWED_CIDRS = 20;
const DB_INSTANCE_SIZES = ['micro', 'small', 'medium', 'large'] as const;
/** Retention periods CloudWatch Logs accepts, in days. */
const LOG_RETENTION_DAYS = [
  1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288,
  3653,
] as const;
const TASK_CPU_VALUES = [256, 512, 1024, 2048, 4096] as const;
/** Fargate memory sizes per CPU value, in MiB. */
const GIB = 1024;
/** Every whole GiB from min to max, in MiB. */
const gibSteps = (min: number, max: number): readonly number[] =>
  Array.from({ length: (max - min) / GIB + 1 }, (_, i) => min + i * GIB);
const TASK_MEMORY_SIZES: Record<number, readonly number[]> = {
  // Fargate has no 1536 MiB size for 0.25 vCPU.
  256: [512, 1024, 2048],
  512: gibSteps(1024, 4096),
  1024: gibSteps(2048, 8192),
  2048: gibSteps(4096, 16384),
  4096: gibSteps(8192, 30720),
};
export const DEFAULT_IMAGE_REPOSITORY = 'afxm-llm-gateway/gateway';
/**
 * The repositories of the two Lens images, beside the gateway's: the same
 * prefix, and the same tag (scripts/build-push.sh --image lens|clickhouse).
 */
export function lensRepositories(gatewayRepository: string): { lens: string; clickhouse: string } {
  const prefix = gatewayRepository.includes('/')
    ? gatewayRepository.slice(0, gatewayRepository.lastIndexOf('/') + 1)
    : `${gatewayRepository}-`;
  return { lens: `${prefix}lens`, clickhouse: `${prefix}clickhouse` };
}
const TRANSIT_GATEWAY_ID_PATTERN = /^tgw-([0-9a-f]{8}|[0-9a-f]{17})$/;
/** A DB snapshot of this account by name (manual, or `rds:` for an automated one), or by ARN. */
const DB_SNAPSHOT_PATTERN =
  /^(arn:aws[a-z-]*:rds:[a-z0-9-]+:\d{12}:snapshot:)?(rds:)?[A-Za-z][A-Za-z0-9]*(-[A-Za-z0-9]+)*$/;
/** CIDR of a VPC the stack creates, unless `vpcCidr` names another. */
export const DEFAULT_VPC_CIDR = '10.0.0.0/16';
/** The private address space (RFC 1918). */
const PRIVATE_RANGES = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'] as const;
const VPC_ID_PATTERN = /^vpc-([0-9a-f]{8}|[0-9a-f]{17})$/;
const SUBNET_ID_PATTERN = /^subnet-([0-9a-f]{8}|[0-9a-f]{17})$/;
const INTERNET_GATEWAY_ID_PATTERN = /^igw-([0-9a-f]{8}|[0-9a-f]{17})$/;
const HOSTED_ZONE_ID_PATTERN = /^Z[A-Z0-9]{1,31}$/;
/** A git commit SHA (short or full), or a version such as 1.2.3 or v1.2.3-rc.1. */
const IMAGE_TAG_PATTERN = /^([0-9a-f]{7,40}|v?\d+\.\d+\.\d+(-[0-9A-Za-z][0-9A-Za-z.-]*)?)$/;
const AMI_ID_PATTERN = /^ami-([0-9a-f]{8}|[0-9a-f]{17})$/;
const SNAPSHOT_ID_PATTERN = /^snap-([0-9a-f]{8}|[0-9a-f]{17})$/;
/** Instance types for Lens: 2 vCPUs and 8 GiB hold ClickHouse (4 GiB) and Lens (2 GiB). */
export const LENS_INSTANCE_TYPES = ['t4g.large', 't4g.xlarge', 'm7g.large', 'm7g.xlarge'] as const;
export const DEFAULT_LENS_RETENTION_DAYS = 14;
export const MAX_LENS_RETENTION_DAYS = 365;
export const DEFAULT_LENS_DATA_VOLUME_GB = 30;
export const MAX_LENS_DATA_VOLUME_GB = 500;
const IMAGE_REPOSITORY_PATTERN = /^(?=.{2,256}$)[a-z0-9]+([._/-][a-z0-9]+)*$/;

/** Valid Fargate memory sizes for a CPU value, as text for an error message. */
function taskMemoryRule(cpu: number): string {
  const sizes = TASK_MEMORY_SIZES[cpu];
  return sizes.every((size) => size % GIB === 0)
    ? `from ${sizes[0]} to ${sizes[sizes.length - 1]} in steps of ${GIB} for taskCpu=${cpu}`
    : `(${sizes.join(', ')}) for taskCpu=${cpu}`;
}

function validateVpcCidr(value: string): string {
  const match = CIDR_PATTERN.exec(value);
  const octets = match ? match.slice(1, 5).map(Number) : [];
  const prefix = match ? Number(match[5]) : -1;
  if (!match || octets.some((o) => o > 255) || prefix < 16 || prefix > 28) {
    throw new ConfigValidationError(
      `vpcCidr "${value}" must be the IPv4 CIDR of the VPC (a.b.c.d/16 to /28), for example 10.0.0.0/16`,
    );
  }
  return `${octets.join('.')}/${prefix}`;
}

interface Ipv4Block {
  readonly cidr: string;
  /** First and last address, as unsigned 32-bit numbers. */
  readonly first: number;
  readonly last: number;
}

const ipv4Number = (address: string): number =>
  address.split('.').reduce((sum, octet) => sum * 256 + Number(octet), 0);
const ipv4Text = (value: number): string =>
  [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join('.');

/** The block a valid CIDR names, starting at its network address. */
function ipv4Block(cidr: string): Ipv4Block {
  const [address, prefix] = cidr.split('/');
  const size = 2 ** (32 - Number(prefix));
  const first = ipv4Number(address) - (ipv4Number(address) % size);
  return { cidr: `${ipv4Text(first)}/${prefix}`, first, last: first + size - 1 };
}

/** One IPv4 CIDR of a subnet the stack creates: a network address, /16 to /28, inside the VPC. */
function readSubnetBlock(value: string, key: string, vpc: Ipv4Block): Ipv4Block {
  const match = CIDR_PATTERN.exec(value);
  const octets = match ? match.slice(1, 5).map(Number) : [];
  const prefix = match ? Number(match[5]) : -1;
  if (!match || octets.some((o) => o > 255) || prefix > 32) {
    throw new ConfigValidationError(
      `${key}: "${value}" is not an IPv4 CIDR (a.b.c.d/n), for example 10.0.192.0/24`,
    );
  }
  if (prefix < 16 || prefix > 28) {
    throw new ConfigValidationError(
      `${key}: "${value}" must be between /16 and /28, the sizes a subnet may have`,
    );
  }
  const block = ipv4Block(`${octets.join('.')}/${prefix}`);
  if (block.first !== ipv4Number(octets.join('.'))) {
    throw new ConfigValidationError(
      `${key}: "${value}" is not the first address of its block; use ${block.cidr}`,
    );
  }
  if (block.first < vpc.first || block.last > vpc.last) {
    throw new ConfigValidationError(`${key}: "${value}" is not inside vpcCidr ${vpc.cidr}`);
  }
  return block;
}

/**
 * The own-egress mode of an existing VPC: all three keys or none. Each new
 * subnet is inside the VPC and overlaps no other new subnet. Whether a block
 * is free in the VPC cannot be checked without a lookup; CloudFormation
 * refuses a block that is in use.
 */
function readOwnEgress(
  ctx: ContextReader,
  vpc: { readonly vpcCidr: string; readonly privateSubnets: readonly SubnetRef[] } | undefined,
): OwnEgressConfig | undefined {
  const keys = ['egressSubnetCidrs', 'egressPublicSubnetCidr', 'internetGatewayId'] as const;
  const cidrs = readList(ctx, keys[0]);
  const publicCidr = readOptionalString(ctx, keys[1]);
  const internetGatewayId = readOptionalString(ctx, keys[2]);
  const values = [cidrs, publicCidr, internetGatewayId];
  if (values.every((value) => value === undefined)) return undefined;
  const example =
    '-c egressSubnetCidrs=10.0.192.0/24,10.0.193.0/24 -c egressPublicSubnetCidr=10.0.194.0/28 ' +
    '-c internetGatewayId=igw-0123456789abcdef0';
  if (vpc === undefined) {
    throw new ConfigValidationError(
      'egressSubnetCidrs, egressPublicSubnetCidr, and internetGatewayId add subnets and a NAT ' +
        'gateway to an existing VPC and need vpcId. Remove them to let the stack create its own VPC.',
    );
  }
  if (cidrs === undefined || publicCidr === undefined || internetGatewayId === undefined) {
    const missing = keys.filter((_, index) => values[index] === undefined);
    throw new ConfigValidationError(
      'egressSubnetCidrs, egressPublicSubnetCidr, and internetGatewayId must be set together; ' +
        `${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} missing. Example: ${example}`,
    );
  }
  if (!INTERNET_GATEWAY_ID_PATTERN.test(internetGatewayId)) {
    throw new ConfigValidationError(
      `internetGatewayId "${internetGatewayId}" is not an internet gateway ID (igw-...)`,
    );
  }
  const zones = vpc.privateSubnets.map((subnet) => subnet.availabilityZone);
  if (cidrs.length !== zones.length) {
    throw new ConfigValidationError(
      'egressSubnetCidrs must name one CIDR per Availability Zone of privateSubnetAzs, in the ' +
        `same order: got ${cidrs.length} CIDR(s) for ${zones.length} zone(s) (${zones.join(',')})`,
    );
  }
  const vpcBlock = ipv4Block(vpc.vpcCidr);
  const privateBlocks = cidrs.map((cidr) => readSubnetBlock(cidr, 'egressSubnetCidrs', vpcBlock));
  const publicBlock = readSubnetBlock(publicCidr, 'egressPublicSubnetCidr', vpcBlock);
  const named = [
    ...privateBlocks.map((block) => ({ key: 'egressSubnetCidrs', block })),
    { key: 'egressPublicSubnetCidr', block: publicBlock },
  ];
  for (const [index, a] of named.entries()) {
    for (const b of named.slice(index + 1)) {
      if (a.block.first <= b.block.last && b.block.first <= a.block.last) {
        throw new ConfigValidationError(
          `${a.key} "${a.block.cidr}" overlaps ${b.key} "${b.block.cidr}"; each new subnet needs a block of its own`,
        );
      }
    }
  }
  return {
    privateSubnets: privateBlocks.map((block, index) => ({
      cidr: block.cidr,
      availabilityZone: zones[index],
    })),
    publicSubnet: { cidr: publicBlock.cidr, availabilityZone: zones[0] },
    internetGatewayId,
  };
}

/**
 * The VPC the stack creates: its CIDR, the optional transit gateway, and the
 * private zones. A network routed to the transit gateway must be private
 * address space: a wider range would send public addresses (Vertex AI, Auth0)
 * to the transit gateway instead of the NAT gateway.
 */
function readCreatedVpc(
  ctx: ContextReader,
  cidrValue: string | undefined,
  hasDomainName: boolean,
): CreatedVpcConfig {
  const cidr = validateVpcCidr(cidrValue ?? DEFAULT_VPC_CIDR);
  const vpcBlock = ipv4Block(cidr);
  if (vpcBlock.cidr !== cidr || Number(cidr.split('/')[1]) > 21) {
    throw new ConfigValidationError(
      `vpcCidr "${cidr}" must be the first address of a block from /16 to /21 (the VPC the stack ` +
        `creates holds six /24 subnets), for example ${DEFAULT_VPC_CIDR}`,
    );
  }
  const transitGatewayId = readOptionalString(ctx, 'transitGatewayId');
  const cidrs = readList(ctx, 'transitGatewayCidrs');
  const routesValue = ctx.tryGetContext('transitGatewayRoutes');
  let transitGateway: TransitGatewayConfig | undefined;
  if (transitGatewayId === undefined) {
    if (cidrs !== undefined || (routesValue !== undefined && routesValue !== '')) {
      throw new ConfigValidationError(
        'transitGatewayCidrs and transitGatewayRoutes need transitGatewayId, the transit gateway the VPN is behind',
      );
    }
  } else {
    if (!TRANSIT_GATEWAY_ID_PATTERN.test(transitGatewayId)) {
      throw new ConfigValidationError(
        `transitGatewayId "${transitGatewayId}" is not a transit gateway ID (tgw-...)`,
      );
    }
    if (cidrs === undefined) {
      throw new ConfigValidationError(
        'transitGatewayId needs transitGatewayCidrs, the private networks reached through it, ' +
          'for example -c transitGatewayCidrs=172.16.0.0/12',
      );
    }
    const privateBlocks = PRIVATE_RANGES.map(ipv4Block);
    const blocks = cidrs.map((value) => {
      const block = ipv4Block(validateAllowedCidr(value, 'transitGatewayCidrs'));
      if (!privateBlocks.some((range) => block.first >= range.first && block.last <= range.last)) {
        throw new ConfigValidationError(
          `transitGatewayCidrs: "${value}" is not inside the private address space ` +
            `(${PRIVATE_RANGES.join(', ')}). A route for a wider range sends public addresses, ` +
            'such as those of Vertex AI and Auth0, to the transit gateway.',
        );
      }
      if (block.first <= vpcBlock.last && vpcBlock.first <= block.last) {
        throw new ConfigValidationError(
          `transitGatewayCidrs: "${value}" overlaps vpcCidr ${cidr}; choose a VPC CIDR outside the networks behind the transit gateway`,
        );
      }
      return block.cidr;
    });
    transitGateway = {
      transitGatewayId,
      cidrs: [...new Set(blocks)],
      routes: readBoolean(ctx, 'transitGatewayRoutes', false),
    };
  }
  const privateDns = readBoolean(ctx, 'privateDns', false);
  if (privateDns && !hasDomainName) {
    throw new ConfigValidationError(
      'privateDns needs domainName: it creates a private hosted zone for each name the load balancer serves',
    );
  }
  return { cidr, ...(transitGateway !== undefined ? { transitGateway } : {}), privateDns };
}

/** Pair subnet IDs with their zones: at least two subnets, in at least two zones of the Region. */
function readSubnets(
  ctx: ContextReader,
  idsKey: string,
  azsKey: string,
  region: string,
): SubnetRef[] | undefined {
  const ids = readList(ctx, idsKey);
  const azs = readOptionalString(ctx, azsKey)
    ?.split(',')
    .map((az) => az.trim());
  if (ids === undefined && azs === undefined) return undefined;
  if (ids === undefined || azs === undefined) {
    throw new ConfigValidationError(
      `${idsKey} and ${azsKey} must be set together, for example: ` +
        `-c ${idsKey}=subnet-0aaa...,subnet-0bbb... -c ${azsKey}=${region}a,${region}b`,
    );
  }
  for (const id of ids) {
    if (!SUBNET_ID_PATTERN.test(id)) {
      throw new ConfigValidationError(`${idsKey}: "${id}" is not a subnet ID (subnet-...)`);
    }
  }
  if (ids.length < 2) {
    throw new ConfigValidationError(`${idsKey} must name at least two subnets, got ${ids.length}`);
  }
  if (azs.length !== ids.length) {
    throw new ConfigValidationError(
      `${azsKey} must name one Availability Zone per subnet of ${idsKey}, in the same order: ` +
        `got ${azs.length} zone(s) for ${ids.length} subnet(s)`,
    );
  }
  for (const az of azs) {
    if (!az.startsWith(region) || !/^[a-z]$/.test(az.slice(region.length))) {
      throw new ConfigValidationError(
        `${azsKey}: "${az}" is not an Availability Zone of ${region} (for example ${region}a)`,
      );
    }
  }
  if (new Set(azs).size < 2) {
    throw new ConfigValidationError(
      `${azsKey} must cover at least two different Availability Zones, got ${azs.join(',')}`,
    );
  }
  return ids.map((subnetId, index) => ({ subnetId, availabilityZone: azs[index] }));
}
/** An EU Vertex AI location, or `global` for a model served from nowhere else. */
const VERTEX_LOCATION = /^(eu|europe-[a-z]+\d+|global)$/;
/** The WAF refuses a request body above 20 MB; a multipart upload fits just under it. */
export const MAX_OCR_FILE_MB = 19;
/** Limits of the optional features; the same numbers as docker/gateway/switchyard_gateway/features.py. */
export const MAX_RESPONSE_CACHE_TTL_SECONDS = 3600;
export const MIN_HEALTH_CHECK_INTERVAL_SECONDS = 300;
export const MAX_HEALTH_CHECK_INTERVAL_SECONDS = 86400;

function readNumber(
  ctx: ContextReader,
  key: string,
  fallback: number,
  check: (n: number) => boolean,
  rule: string,
): number {
  const value = ctx.tryGetContext(key);
  if (value === undefined || value === null || value === '') return fallback;
  const n =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  if (!Number.isFinite(n) || !check(n)) {
    throw new ConfigValidationError(`${key} must be ${rule}, got ${JSON.stringify(value)}`);
  }
  return n;
}

function readBoolean(ctx: ContextReader, key: string, fallback: boolean): boolean {
  const value = ctx.tryGetContext(key);
  if (value === undefined || value === null || value === '') return fallback;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  throw new ConfigValidationError(`${key} must be true or false, got ${JSON.stringify(value)}`);
}

// At most 15 characters: afxm-llm-gateway-<envName> names the load balancer (32 at most).
const ENV_NAME_PATTERN = /^[a-z][a-z0-9-]{1,14}$/;
const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function readUiAuth(ctx: ContextReader, fallback: UiAuth): UiAuth {
  const value = ctx.tryGetContext('uiAuth');
  if (value === undefined || value === null || value === '') return fallback;
  if (value === 'sso' || value === 'password') return value;
  throw new ConfigValidationError(
    `uiAuth must be "sso" (Auth0) or "password", got ${JSON.stringify(value)}`,
  );
}

function readCpuArchitecture(ctx: ContextReader): CpuArchitecture {
  const value = ctx.tryGetContext('cpuArchitecture');
  if (value === undefined || value === null || value === '') return 'arm64';
  if (value === 'arm64' || value === 'x86_64') return value;
  throw new ConfigValidationError(
    `cpuArchitecture must be "arm64" or "x86_64", got ${JSON.stringify(value)}. Example: -c cpuArchitecture=x86_64`,
  );
}

const HOSTNAME_PATTERN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const CERTIFICATE_ARN_PATTERN = /^arn:aws[a-z-]*:acm:[a-z0-9-]+:\d{12}:certificate\/[A-Za-z0-9-]+$/;

/** How to serve HTTPS, or opt in to plain HTTP, named in every listener error. */
export const LISTENER_HINT =
  'Serve HTTPS with -c domainName=<host> plus either -c hostedZone=<Route 53 public hosted zone> ' +
  'or -c certificateArn=<ACM certificate ARN in the stack Region>. For a short test from your own ' +
  'IP address only, opt in to plain HTTP with -c allowPlainHttp=true.';

function readAllowPlainHttp(ctx: ContextReader): boolean {
  return readBoolean(ctx, 'allowPlainHttp', false);
}

/** Build and validate the configuration from CDK context. */
const LENS_KEYS = [
  'lensStoreContent',
  'lensRetentionDays',
  'lensInstanceType',
  'lensAmiId',
  'lensDataVolumeGb',
  'lensDataSnapshotId',
];

function readLens(ctx: ContextReader, cpuArchitecture: CpuArchitecture): LensConfig | undefined {
  if (!readBoolean(ctx, 'enableLens', false)) {
    const stray = LENS_KEYS.filter((key) => {
      const value = ctx.tryGetContext(key);
      return value !== undefined && value !== null && value !== '';
    });
    if (stray.length > 0) {
      throw new ConfigValidationError(`${stray.join(', ')} needs -c enableLens=true`);
    }
    return undefined;
  }
  if (cpuArchitecture !== 'arm64') {
    throw new ConfigValidationError(
      'enableLens needs cpuArchitecture=arm64 (the default): the Lens instance types are arm64',
    );
  }
  const amiId = readOptionalString(ctx, 'lensAmiId');
  if (amiId === undefined || !AMI_ID_PATTERN.test(amiId)) {
    throw new ConfigValidationError(
      'enableLens needs -c lensAmiId=ami-...: the Amazon ECS-optimized Amazon Linux 2023 image (arm64) ' +
        'of the Lens instance. It is pinned because a new image replaces the instance. Read the current ' +
        'one with: aws ssm get-parameter --name ' +
        '/aws/service/ecs/optimized-ami/amazon-linux-2023/arm64/recommended/image_id ' +
        '--query Parameter.Value --output text',
    );
  }
  const dataSnapshotId = readOptionalString(ctx, 'lensDataSnapshotId');
  if (dataSnapshotId !== undefined && !SNAPSHOT_ID_PATTERN.test(dataSnapshotId)) {
    throw new ConfigValidationError(
      `lensDataSnapshotId "${dataSnapshotId}" is not an EBS snapshot ID (snap-...)`,
    );
  }
  return {
    storeContent: readBoolean(ctx, 'lensStoreContent', false),
    retentionDays: readNumber(
      ctx,
      'lensRetentionDays',
      DEFAULT_LENS_RETENTION_DAYS,
      (n) => Number.isInteger(n) && n >= 1 && n <= MAX_LENS_RETENTION_DAYS,
      `an integer from 1 to ${MAX_LENS_RETENTION_DAYS}`,
    ),
    instanceType: readChoice(ctx, 'lensInstanceType', LENS_INSTANCE_TYPES, 't4g.large'),
    amiId,
    dataVolumeGb: readNumber(
      ctx,
      'lensDataVolumeGb',
      DEFAULT_LENS_DATA_VOLUME_GB,
      (n) => Number.isInteger(n) && n >= 20 && n <= MAX_LENS_DATA_VOLUME_GB,
      `an integer from 20 to ${MAX_LENS_DATA_VOLUME_GB}`,
    ),
    ...(dataSnapshotId !== undefined ? { dataSnapshotId } : {}),
  };
}

export function loadGatewayConfig(ctx: ContextReader): GatewayConfig {
  const allowedCidrs = validateAllowedCidrs(ctx.tryGetContext('allowedCidr'));
  if (allowedCidrs.length > MAX_ALLOWED_CIDRS) {
    throw new ConfigValidationError(
      `allowedCidr lists ${allowedCidrs.length} networks; at most ${MAX_ALLOWED_CIDRS} fit the load balancer security group. Use wider ranges.`,
    );
  }
  const domainName = readOptionalString(ctx, 'domainName');
  const hostedZone = readOptionalString(ctx, 'hostedZone');
  const hostedZoneId = readOptionalString(ctx, 'hostedZoneId');
  const certificateArn = readOptionalString(ctx, 'certificateArn');
  const additionalDomainNames = readList(ctx, 'additionalDomainNames') ?? [];
  const uiDomainName = readOptionalString(ctx, 'uiDomainName');
  const allowPlainHttp = readAllowPlainHttp(ctx);

  // Fail closed: an opt-in to plain HTTP never sits beside an HTTPS setting.
  if (
    allowPlainHttp &&
    ((domainName ?? hostedZone ?? hostedZoneId ?? certificateArn ?? uiDomainName) !== undefined ||
      additionalDomainNames.length > 0)
  ) {
    throw new ConfigValidationError(
      'allowPlainHttp=true cannot be combined with domainName, hostedZone, hostedZoneId, ' +
        'certificateArn, additionalDomainNames, or uiDomainName. ' +
        'Remove allowPlainHttp to serve HTTPS, or remove the HTTPS settings for a plain-HTTP test.',
    );
  }
  if (hostedZoneId !== undefined) {
    if (hostedZone === undefined || domainName === undefined) {
      throw new ConfigValidationError(
        'hostedZoneId needs hostedZone (the name of that zone) and domainName, for example: ' +
          '-c domainName=llm-gateway.example.com -c hostedZone=example.com -c hostedZoneId=Z0123456789ABCDEFGHIJ',
      );
    }
    if (!HOSTED_ZONE_ID_PATTERN.test(hostedZoneId)) {
      throw new ConfigValidationError(
        `hostedZoneId "${hostedZoneId}" is not a Route 53 hosted zone ID (Z followed by letters and digits)`,
      );
    }
  }
  if (certificateArn !== undefined) {
    if (domainName === undefined) {
      throw new ConfigValidationError(
        'certificateArn needs domainName, the name the certificate covers, for example: ' +
          '-c domainName=llm-gateway.example.com -c certificateArn=arn:aws:acm:...',
      );
    }
    if (hostedZone !== undefined && hostedZoneId === undefined) {
      throw new ConfigValidationError(
        'Set hostedZone (CDK creates the certificate and the DNS record) or certificateArn ' +
          '(you provide the certificate and the DNS record), not both. To reuse a certificate ' +
          'and have CDK create the DNS records, also pass -c hostedZoneId=<ID of the zone>.',
      );
    }
    if (!CERTIFICATE_ARN_PATTERN.test(certificateArn)) {
      throw new ConfigValidationError(
        `certificateArn "${certificateArn}" is not an ACM certificate ARN ` +
          '(arn:aws:acm:<region>:<account>:certificate/<id>)',
      );
    }
    if (!HOSTNAME_PATTERN.test(domainName)) {
      throw new ConfigValidationError(`domainName "${domainName}" must be a valid DNS name`);
    }
  } else if ((domainName === undefined) !== (hostedZone === undefined)) {
    throw new ConfigValidationError(
      'domainName and hostedZone must be set together, or domainName with certificateArn, ' +
        'for example: -c domainName=llm-gateway.example.com -c hostedZone=example.com',
    );
  }
  if (domainName !== undefined && hostedZone !== undefined) {
    if (!HOSTNAME_PATTERN.test(domainName) || !HOSTNAME_PATTERN.test(hostedZone)) {
      throw new ConfigValidationError(
        `domainName "${domainName}" and hostedZone "${hostedZone}" must be valid DNS names`,
      );
    }
    const dn = domainName.toLowerCase();
    const hz = hostedZone.toLowerCase();
    if (dn !== hz && !dn.endsWith(`.${hz}`)) {
      throw new ConfigValidationError(
        `domainName "${domainName}" must be inside hostedZone "${hostedZone}"`,
      );
    }
  }
  if (additionalDomainNames.length > 0 || uiDomainName !== undefined) {
    if (domainName === undefined) {
      throw new ConfigValidationError(
        'additionalDomainNames and uiDomainName need domainName, the first name of the gateway',
      );
    }
    const first = domainName.toLowerCase();
    const zone = hostedZone?.toLowerCase();
    for (const name of additionalDomainNames) {
      const lower = name.toLowerCase();
      if (!HOSTNAME_PATTERN.test(name)) {
        throw new ConfigValidationError(
          `additionalDomainNames: "${name}" must be a valid DNS name`,
        );
      }
      if (lower === first) {
        throw new ConfigValidationError(
          `additionalDomainNames repeats domainName "${domainName}"; list only the other names`,
        );
      }
      if (zone !== undefined && !lower.endsWith(`.${zone}`)) {
        throw new ConfigValidationError(
          `additionalDomainNames: "${name}" must be inside hostedZone "${hostedZone}"`,
        );
      }
    }
    if (
      uiDomainName !== undefined &&
      ![domainName, ...additionalDomainNames].includes(uiDomainName)
    ) {
      throw new ConfigValidationError(
        `uiDomainName "${uiDomainName}" must be domainName or one of additionalDomainNames ` +
          `(${[domainName, ...additionalDomainNames].join(', ')})`,
      );
    }
  }

  // HTTPS unless plain HTTP is explicitly allowed.
  if (domainName === undefined && !allowPlainHttp) {
    throw new ConfigValidationError(`No HTTPS settings were given. ${LISTENER_HINT}`);
  }
  const routingProfile = readOptionalString(ctx, 'routingProfile') ?? 'stage';
  if (!/^[a-z][a-z0-9-]*$/.test(routingProfile)) {
    throw new ConfigValidationError('routingProfile must name a directory under profiles/');
  }
  const envName = readOptionalString(ctx, 'envName') ?? 'poc';
  if (!ENV_NAME_PATTERN.test(envName)) {
    throw new ConfigValidationError(
      `envName "${envName}" must be 2 to 15 lowercase letters, digits, or hyphens, for example poc or uat`,
    );
  }
  const region = readOptionalString(ctx, 'region') ?? DEFAULT_REGION;
  if (!/^eu-[a-z]+-\d$/.test(region)) {
    throw new ConfigValidationError(
      `region "${region}" must be an EU Region such as eu-west-1: the gateway calls Amazon Bedrock from the EU (EU inference profiles, and a global one only for a model without an EU profile)`,
    );
  }
  const adminCidrValue = ctx.tryGetContext('adminCidr');
  const adminCidrs =
    adminCidrValue === undefined || adminCidrValue === null || adminCidrValue === ''
      ? allowedCidrs
      : validateAllowedCidrs(adminCidrValue, 'adminCidr');
  if (adminCidrs.length > MAX_ADMIN_CIDRS) {
    throw new ConfigValidationError(
      `adminCidr lists ${adminCidrs.length} networks; a load balancer listener rule holds at most ` +
        `${MAX_ADMIN_CIDRS} source networks. Use wider ranges` +
        (adminCidrValue === undefined || adminCidrValue === null || adminCidrValue === ''
          ? ', or set adminCidr (it defaults to allowedCidr).'
          : '.'),
    );
  }

  // --- network: a new VPC, or an existing one named by its IDs ---------------
  const vpcId = readOptionalString(ctx, 'vpcId');
  const vpcCidrValue = readOptionalString(ctx, 'vpcCidr');
  const privateSubnets = readSubnets(ctx, 'privateSubnetIds', 'privateSubnetAzs', region);
  const dbSubnets = readSubnets(ctx, 'dbSubnetIds', 'dbSubnetAzs', region);
  let vpc: ImportedVpcConfig | undefined;
  let createdVpc: CreatedVpcConfig | undefined;
  if (vpcId === undefined) {
    if (privateSubnets !== undefined || dbSubnets !== undefined) {
      throw new ConfigValidationError(
        'privateSubnetIds, privateSubnetAzs, dbSubnetIds, and dbSubnetAzs describe an ' +
          'existing VPC and need vpcId. Remove them to let the stack create its own VPC.',
      );
    }
    readOwnEgress(ctx, undefined);
    createdVpc = readCreatedVpc(ctx, vpcCidrValue, domainName !== undefined);
  } else {
    for (const key of [
      'transitGatewayId',
      'transitGatewayCidrs',
      'transitGatewayRoutes',
      'privateDns',
    ]) {
      const value = ctx.tryGetContext(key);
      if (value !== undefined && value !== null && value !== '') {
        throw new ConfigValidationError(
          `${key} belongs to a VPC the stack creates and cannot be combined with vpcId: ` +
            'the stack never changes the routes or the DNS of an existing VPC.',
        );
      }
    }
    if (!VPC_ID_PATTERN.test(vpcId)) {
      throw new ConfigValidationError(`vpcId "${vpcId}" is not a VPC ID (vpc-...)`);
    }
    if (vpcCidrValue === undefined || privateSubnets === undefined) {
      throw new ConfigValidationError(
        'vpcId needs vpcCidr, privateSubnetIds, and privateSubnetAzs, for example: ' +
          '-c vpcId=vpc-0123456789abcdef0 -c vpcCidr=10.0.0.0/16 ' +
          `-c privateSubnetIds=subnet-0aaa...,subnet-0bbb... -c privateSubnetAzs=${region}a,${region}b`,
      );
    }
    const vpcCidr = validateVpcCidr(vpcCidrValue);
    const egress = readOwnEgress(ctx, { vpcCidr, privateSubnets });
    vpc = {
      vpcId,
      vpcCidr,
      privateSubnets,
      dbSubnets: dbSubnets ?? privateSubnets,
      ...(egress !== undefined ? { egress } : {}),
    };
  }
  const internal = readBoolean(ctx, 'internal', false);
  if (vpc !== undefined && !internal) {
    throw new ConfigValidationError(
      'vpcId needs -c internal=true: in an existing VPC the stack is given private subnets only, ' +
        'so the load balancer is internal.',
    );
  }
  const vpcEndpoints = readBoolean(ctx, 'vpcEndpoints', vpc === undefined);

  // --- image: an asset CDK builds, or a tag in our Amazon ECR repository -----
  const imageTag = readOptionalString(ctx, 'imageTag');
  const imageRepository = readOptionalString(ctx, 'imageRepository');
  let image: ImageConfig | undefined;
  if (imageTag === undefined) {
    if (imageRepository !== undefined) {
      throw new ConfigValidationError(
        'imageRepository needs imageTag, the tag scripts/build-push.sh pushed, for example -c imageTag=0a1b2c3',
      );
    }
  } else {
    if (imageTag === 'latest' || !IMAGE_TAG_PATTERN.test(imageTag)) {
      throw new ConfigValidationError(
        `imageTag "${imageTag}" must be a git commit SHA (7 to 40 hex digits) or a version such as ` +
          '1.2.3, and never "latest": a deployment names the exact image it runs.',
      );
    }
    const repository = imageRepository ?? DEFAULT_IMAGE_REPOSITORY;
    if (!IMAGE_REPOSITORY_PATTERN.test(repository)) {
      throw new ConfigValidationError(
        `imageRepository "${repository}" is not an Amazon ECR repository name, for example ${DEFAULT_IMAGE_REPOSITORY}`,
      );
    }
    image = { repository, tag: imageTag };
  }
  const uiAuth = readUiAuth(ctx, allowPlainHttp ? 'password' : 'sso');
  // An SSO sign-in sends the authorization code and the session through the
  // browser; it needs HTTPS and a stable hostname for the Auth0 callback.
  if (uiAuth === 'sso' && allowPlainHttp) {
    throw new ConfigValidationError(
      'uiAuth=sso needs HTTPS: Auth0 only calls back to an https:// URL. ' +
        'Deploy with domainName, or use -c uiAuth=password for a plain-HTTP test.',
    );
  }
  let auth0: Auth0Config | undefined;
  if (uiAuth === 'sso') {
    const issuer = readOptionalString(ctx, 'auth0Issuer');
    const tenantDomain = readOptionalString(ctx, 'auth0TenantDomain');
    if (issuer === undefined || tenantDomain === undefined) {
      throw new ConfigValidationError(
        'uiAuth=sso needs auth0Issuer (for example https://id.example.com) and ' +
          'auth0TenantDomain (for example tenant.eu.auth0.com). Set them in cdk.json or with -c.',
      );
    }
    if (!/^https:\/\/[a-z0-9.-]+$/i.test(issuer)) {
      throw new ConfigValidationError(
        `auth0Issuer "${issuer}" must be https://<host> with no path`,
      );
    }
    if (!HOSTNAME_PATTERN.test(tenantDomain)) {
      throw new ConfigValidationError(`auth0TenantDomain "${tenantDomain}" must be a DNS name`);
    }
    const adminRole = readOptionalString(ctx, 'auth0AdminRole') ?? 'LLM_GATEWAY_ADMIN';
    if (!/^[A-Za-z0-9_-]+$/.test(adminRole)) {
      throw new ConfigValidationError('auth0AdminRole must be letters, digits, _ or -');
    }
    const secretName =
      readOptionalString(ctx, 'auth0SecretName') ?? `afxm-llm-gateway/${envName}/auth0`;
    if (!/^[A-Za-z0-9/_+=.@-]+$/.test(secretName)) {
      throw new ConfigValidationError(`auth0SecretName "${secretName}" is not a secret name`);
    }
    auth0 = { issuer, tenantDomain, adminRole, secretName };
  }
  const allowedEmailDomains = readOptionalString(ctx, 'allowedEmailDomains');
  if (
    allowedEmailDomains !== undefined &&
    !/^[a-z0-9.-]+(,[a-z0-9.-]+)*$/i.test(allowedEmailDomains)
  ) {
    throw new ConfigValidationError(
      'allowedEmailDomains must be a comma-separated list of domains, for example example.com',
    );
  }
  const httpsUrl = (key: string): string | undefined => {
    const value = readOptionalString(ctx, key);
    if (value !== undefined && !/^https:\/\/[^\s]+$/.test(value)) {
      throw new ConfigValidationError(`${key} must be an https:// URL, got "${value}"`);
    }
    return value;
  };
  const litellmLicenseSecretName = readOptionalString(ctx, 'litellmLicenseSecretName');
  if (
    litellmLicenseSecretName !== undefined &&
    !/^[A-Za-z0-9/_+=.@-]+$/.test(litellmLicenseSecretName)
  ) {
    throw new ConfigValidationError(
      `litellmLicenseSecretName "${litellmLicenseSecretName}" is not a secret name`,
    );
  }
  const vertexLocation = readOptionalString(ctx, 'vertexLocation') ?? 'europe-west1';
  if (!VERTEX_LOCATION.test(vertexLocation)) {
    throw new ConfigValidationError(
      `vertexLocation "${vertexLocation}" must be an EU Vertex AI location such as europe-west1, or global for a model served from nowhere else`,
    );
  }
  const ocrVertexLocation = readOptionalString(ctx, 'ocrVertexLocation') ?? 'europe-west4';
  if (!VERTEX_LOCATION.test(ocrVertexLocation)) {
    throw new ConfigValidationError(
      `ocrVertexLocation "${ocrVertexLocation}" must be an EU Vertex AI location such as europe-west4, or global`,
    );
  }
  const ocrMaxFileMb = readNumber(
    ctx,
    'ocrMaxFileMb',
    15,
    (n) => Number.isInteger(n) && n >= 1 && n <= MAX_OCR_FILE_MB,
    `an integer from 1 to ${MAX_OCR_FILE_MB} (the WAF refuses a request body above 20 MB)`,
  );
  const ocrMaxPages = readNumber(
    ctx,
    'ocrMaxPages',
    100,
    (n) => Number.isInteger(n) && n >= 1 && n <= 1000,
    'an integer from 1 to 1000',
  );
  const uiLogoUrl = httpsUrl('uiLogoUrl');
  const uiFaviconUrl = httpsUrl('uiFaviconUrl');
  const desiredCount = readNumber(
    ctx,
    'desiredCount',
    DEFAULT_TASKS,
    (n) => Number.isInteger(n) && n >= MIN_TASKS,
    `an integer >= ${MIN_TASKS} (${DEFAULT_TASKS} or more to survive a task or zone failure)`,
  );
  const dbAllocatedGb = readNumber(
    ctx,
    'dbAllocatedGb',
    20,
    (n) => Number.isInteger(n) && n >= 20 && n <= 65536,
    'an integer from 20 to 65536 (GiB of gp3 storage)',
  );
  const dbMaxAllocatedGb = readNumber(
    ctx,
    'dbMaxAllocatedGb',
    Math.max(100, dbAllocatedGb),
    (n) => Number.isInteger(n) && n >= dbAllocatedGb && n <= 65536,
    `an integer >= dbAllocatedGb (${dbAllocatedGb}) and at most 65536`,
  );
  const dbSnapshotId = readOptionalString(ctx, 'dbSnapshotId');
  if (dbSnapshotId !== undefined && !DB_SNAPSHOT_PATTERN.test(dbSnapshotId)) {
    throw new ConfigValidationError(
      `dbSnapshotId "${dbSnapshotId}" is not a DB snapshot name or ARN, for example afxm-llm-gateway-poc-move`,
    );
  }
  const logRetentionDays = readNumber(
    ctx,
    'logRetentionDays',
    90,
    (n) => (LOG_RETENTION_DAYS as readonly number[]).includes(n),
    `a CloudWatch Logs retention period (${LOG_RETENTION_DAYS.join(', ')})`,
  );
  const taskCpu = readChoice(ctx, 'taskCpu', TASK_CPU_VALUES, 1024);
  const memorySizes = TASK_MEMORY_SIZES[taskCpu];
  const taskMemoryMiB = readNumber(
    ctx,
    'taskMemoryMiB',
    // 2048 unless the task is too large for it; then the smallest size that fits.
    Math.max(2048, memorySizes[0]),
    (n) => memorySizes.includes(n),
    `a Fargate memory size in MiB ${taskMemoryRule(taskCpu)}`,
  );
  const maxCount = readNumber(
    ctx,
    'maxCount',
    Math.max(6, desiredCount),
    (n) => Number.isInteger(n) && n >= desiredCount,
    'an integer >= desiredCount',
  );
  const redisNodeType = readOptionalString(ctx, 'redisNodeType') ?? 'cache.t4g.micro';
  if (!/^cache\.[a-z0-9]+\.[a-z0-9]+$/.test(redisNodeType)) {
    throw new ConfigValidationError(
      `redisNodeType "${redisNodeType}" is not a cache node type, for example cache.t4g.micro`,
    );
  }
  const enableRedis = readBoolean(ctx, 'enableRedis', true);
  const responseCacheTtlSeconds = readNumber(
    ctx,
    'responseCacheTtlSeconds',
    0,
    (n) => Number.isInteger(n) && n >= 0 && n <= MAX_RESPONSE_CACHE_TTL_SECONDS,
    `an integer from 1 to ${MAX_RESPONSE_CACHE_TTL_SECONDS}, or 0 for no response cache`,
  );
  if (responseCacheTtlSeconds > 0 && !enableRedis) {
    throw new ConfigValidationError(
      'responseCacheTtlSeconds needs the shared cache: remove enableRedis=false, or set responseCacheTtlSeconds=0',
    );
  }
  const healthCheckIntervalSeconds = readNumber(
    ctx,
    'healthCheckIntervalSeconds',
    0,
    (n) =>
      Number.isInteger(n) &&
      (n === 0 ||
        (n >= MIN_HEALTH_CHECK_INTERVAL_SECONDS && n <= MAX_HEALTH_CHECK_INTERVAL_SECONDS)),
    `an integer from ${MIN_HEALTH_CHECK_INTERVAL_SECONDS} to ${MAX_HEALTH_CHECK_INTERVAL_SECONDS}, or 0 for no background health check`,
  );
  const cpuArchitecture = readCpuArchitecture(ctx);
  const lens = readLens(ctx, cpuArchitecture);
  const alarmEmail = readOptionalString(ctx, 'alarmEmail');
  if (alarmEmail !== undefined && !EMAIL_PATTERN.test(alarmEmail)) {
    throw new ConfigValidationError(`alarmEmail "${alarmEmail}" is not an e-mail address`);
  }
  const config: GatewayConfig = {
    routingProfile,
    envName,
    region,
    allowedCidrs,
    adminCidrs,
    ...(vpc !== undefined ? { vpc } : {}),
    ...(createdVpc !== undefined ? { createdVpc } : {}),
    vpcEndpoints,
    internal,
    uiAuth,
    ...(auth0 !== undefined ? { auth0 } : {}),
    ...(allowedEmailDomains !== undefined ? { allowedEmailDomains } : {}),
    ...(litellmLicenseSecretName !== undefined ? { litellmLicenseSecretName } : {}),
    vertexLocation,
    ocrEnabled: readBoolean(ctx, 'ocrEnabled', true),
    ocrVertexLocation,
    ocrMaxFileMb,
    ocrMaxPages,
    ssoAutoRedirect: readBoolean(ctx, 'ssoAutoRedirect', true),
    enableChatUi: readBoolean(ctx, 'enableChatUi', true),
    ...(uiLogoUrl !== undefined ? { uiLogoUrl } : {}),
    ...(uiFaviconUrl !== undefined ? { uiFaviconUrl } : {}),
    desiredCount,
    maxCount,
    dbMultiAz: readBoolean(ctx, 'dbMultiAz', true),
    dbInstanceSize: readChoice(ctx, 'dbInstanceSize', DB_INSTANCE_SIZES, 'small'),
    dbAllocatedGb,
    dbMaxAllocatedGb,
    dbPerformanceInsights: readBoolean(ctx, 'dbPerformanceInsights', true),
    ...(dbSnapshotId !== undefined ? { dbSnapshotId } : {}),
    logRetentionDays,
    taskCpu,
    taskMemoryMiB,
    enableWaf: readBoolean(ctx, 'enableWaf', true),
    enableRedis,
    redisNodeType,
    responseCacheTtlSeconds,
    healthCheckIntervalSeconds,
    enableGuardrail: readBoolean(ctx, 'enableGuardrail', false),
    enableRequestLog: readBoolean(ctx, 'enableRequestLog', false),
    ...(lens !== undefined ? { lens } : {}),
    ...(image !== undefined ? { image } : {}),
    ...(alarmEmail !== undefined ? { alarmEmail } : {}),
    dailyCostAlarmUsd: readNumber(ctx, 'dailyCostAlarmUsd', 50, (n) => n > 0, 'a positive number'),
    latencyAlarmSeconds: readNumber(
      ctx,
      'latencyAlarmSeconds',
      60,
      (n) => n > 0 && n <= 600,
      'between 1 and 600',
    ),
    cpuArchitecture,
    ...(domainName !== undefined ? { domainName } : {}),
    ...(hostedZone !== undefined ? { hostedZone } : {}),
    ...(hostedZoneId !== undefined ? { hostedZoneId } : {}),
    additionalDomainNames,
    ...(uiDomainName !== undefined ? { uiDomainName } : {}),
    ...(certificateArn !== undefined ? { certificateArn } : {}),
    ...(allowPlainHttp ? { allowPlainHttp: true } : {}),
  };
  return config;
}

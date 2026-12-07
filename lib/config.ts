/**
 * Deployment configuration, read from CDK context (`-c key=value` or cdk.json).
 *
 * Validation fails closed: a missing or world-open `allowedCidr` stops synth
 * before any template is produced, and so does a listener with no HTTPS
 * settings unless `allowPlainHttp=true` opts in to plain HTTP.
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
  /** IPv4 CIDR allowed to reach the API paths on the load balancer. Required; never 0.0.0.0/0. */
  readonly allowedCidr: string;
  /**
   * IPv4 CIDR allowed to reach everything else LiteLLM serves: the Admin UI,
   * the SSO callback, the API docs, and the management API. Defaults to
   * `allowedCidr`.
   */
  readonly adminCidr: string;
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
  /** Existing ACM certificate for `domainName` in the stack's Region; CDK creates no DNS record. */
  readonly certificateArn?: string;
  /** Explicit opt-in to a plain-HTTP listener for a short test. Never combined with HTTPS settings. */
  readonly allowPlainHttp?: boolean;
  /** Minimum number of Fargate tasks, spread across two Availability Zones. At least 2. */
  readonly desiredCount: number;
  /** Maximum number of Fargate tasks the service scales out to. */
  readonly maxCount: number;
  /** Run the PostgreSQL instance with a standby in a second Availability Zone. */
  readonly dbMultiAz: boolean;
  /** E-mail address subscribed to the alarm topic. Optional. */
  readonly alarmEmail?: string;
  /** Estimated model spend per day, in USD, that raises the cost alarm. */
  readonly dailyCostAlarmUsd: number;
  /** p95 response time, in seconds, that raises the latency alarm. */
  readonly latencyAlarmSeconds: number;
  /** CPU architecture for the Fargate tasks and the container images. */
  readonly cpuArchitecture: CpuArchitecture;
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

function readOptionalString(ctx: ContextReader, key: string): string | undefined {
  const value = ctx.tryGetContext(key);
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') {
    throw new ConfigValidationError(`${key} must be a string, got ${JSON.stringify(value)}`);
  }
  return value.trim();
}

export const DEFAULT_REGION = 'eu-west-1';
/** Tasks must cover two Availability Zones. */
export const MIN_TASKS = 2;
/** An EU Vertex AI location, or `global` for a model served from nowhere else. */
const VERTEX_LOCATION = /^(eu|europe-[a-z]+\d+|global)$/;
/** The WAF refuses a request body above 20 MB; a multipart upload fits just under it. */
export const MAX_OCR_FILE_MB = 19;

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

const ENV_NAME_PATTERN = /^[a-z][a-z0-9-]{1,19}$/;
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
export function loadGatewayConfig(ctx: ContextReader): GatewayConfig {
  const allowedCidr = validateAllowedCidr(ctx.tryGetContext('allowedCidr'));
  const domainName = readOptionalString(ctx, 'domainName');
  const hostedZone = readOptionalString(ctx, 'hostedZone');
  const certificateArn = readOptionalString(ctx, 'certificateArn');
  const allowPlainHttp = readAllowPlainHttp(ctx);

  // Fail closed: an opt-in to plain HTTP never sits beside an HTTPS setting.
  if (allowPlainHttp && (domainName ?? hostedZone ?? certificateArn) !== undefined) {
    throw new ConfigValidationError(
      'allowPlainHttp=true cannot be combined with domainName, hostedZone, or certificateArn. ' +
        'Remove allowPlainHttp to serve HTTPS, or remove the HTTPS settings for a plain-HTTP test.',
    );
  }
  if (certificateArn !== undefined) {
    if (domainName === undefined) {
      throw new ConfigValidationError(
        'certificateArn needs domainName, the name the certificate covers, for example: ' +
          '-c domainName=llm-gateway.example.com -c certificateArn=arn:aws:acm:...',
      );
    }
    if (hostedZone !== undefined) {
      throw new ConfigValidationError(
        'Set hostedZone (CDK creates the certificate and the DNS record) or certificateArn ' +
          '(you provide the certificate and the DNS record), not both',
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
      `envName "${envName}" must be 2 to 20 lowercase letters, digits, or hyphens, for example poc or uat`,
    );
  }
  const region = readOptionalString(ctx, 'region') ?? DEFAULT_REGION;
  if (!/^eu-[a-z]+-\d$/.test(region)) {
    throw new ConfigValidationError(
      `region "${region}" must be an EU Region such as eu-west-1: the gateway calls Amazon Bedrock from the EU (EU inference profiles, and a global one only for a model without an EU profile)`,
    );
  }
  const adminCidrValue = ctx.tryGetContext('adminCidr');
  const adminCidr =
    adminCidrValue === undefined || adminCidrValue === null || adminCidrValue === ''
      ? allowedCidr
      : validateAllowedCidr(adminCidrValue, 'adminCidr');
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
    MIN_TASKS,
    (n) => Number.isInteger(n) && n >= MIN_TASKS,
    `an integer >= ${MIN_TASKS} (one task per Availability Zone)`,
  );
  const maxCount = readNumber(
    ctx,
    'maxCount',
    Math.max(6, desiredCount),
    (n) => Number.isInteger(n) && n >= desiredCount,
    'an integer >= desiredCount',
  );
  const alarmEmail = readOptionalString(ctx, 'alarmEmail');
  if (alarmEmail !== undefined && !EMAIL_PATTERN.test(alarmEmail)) {
    throw new ConfigValidationError(`alarmEmail "${alarmEmail}" is not an e-mail address`);
  }
  const config: GatewayConfig = {
    routingProfile,
    envName,
    region,
    allowedCidr,
    adminCidr,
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
    ...(alarmEmail !== undefined ? { alarmEmail } : {}),
    dailyCostAlarmUsd: readNumber(ctx, 'dailyCostAlarmUsd', 50, (n) => n > 0, 'a positive number'),
    latencyAlarmSeconds: readNumber(
      ctx,
      'latencyAlarmSeconds',
      60,
      (n) => n > 0 && n <= 600,
      'between 1 and 600',
    ),
    cpuArchitecture: readCpuArchitecture(ctx),
    ...(domainName !== undefined ? { domainName } : {}),
    ...(hostedZone !== undefined ? { hostedZone } : {}),
    ...(certificateArn !== undefined ? { certificateArn } : {}),
    ...(allowPlainHttp ? { allowPlainHttp: true } : {}),
  };
  return config;
}

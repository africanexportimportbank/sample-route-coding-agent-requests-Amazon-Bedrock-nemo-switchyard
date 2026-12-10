import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ConfigValidationError,
  DEFAULT_REGION,
  loadGatewayConfig,
  MAX_HEALTH_CHECK_INTERVAL_SECONDS,
  MAX_OCR_FILE_MB,
  MAX_RESPONSE_CACHE_TTL_SECONDS,
  MIN_HEALTH_CHECK_INTERVAL_SECONDS,
  DEFAULT_TASKS,
  MIN_TASKS,
  validateAllowedCidr,
  validateAllowedCidrs,
  type ContextReader,
} from '../../lib/config';

function ctx(values: Record<string, unknown>): ContextReader {
  return { tryGetContext: (key: string) => values[key] };
}

const CERTIFICATE_ARN =
  'arn:aws:acm:eu-west-1:123456789012:certificate/11111111-2222-3333-4444-555555555555';
const CIDR = { allowedCidr: '203.0.113.0/24' };
/** The Auth0 settings uiAuth=sso needs; cdk.json carries the deployment's own. */
const AUTH0 = { auth0Issuer: 'https://id.example.com', auth0TenantDomain: 'tenant.eu.auth0.com' };
/** A plain-HTTP test deployment: the smallest valid context. */
const HTTP = { ...CIDR, allowPlainHttp: 'true' };
/** An HTTPS deployment with Auth0 sign-in. */
const HTTPS = {
  ...CIDR,
  ...AUTH0,
  domainName: 'llm-gateway.example.com',
  hostedZone: 'example.com',
};

const DEFAULTS = {
  routingProfile: 'stage',
  envName: 'poc',
  region: 'eu-west-1',
  allowedCidrs: ['203.0.113.0/24'],
  adminCidrs: ['203.0.113.0/24'],
  createdVpc: { cidr: '10.0.0.0/16', privateDns: false },
  vpcEndpoints: true,
  internal: false,
  additionalDomainNames: [],
  desiredCount: 2,
  maxCount: 6,
  dbMultiAz: true,
  dbInstanceSize: 'small',
  dbAllocatedGb: 20,
  dbMaxAllocatedGb: 100,
  dbPerformanceInsights: true,
  logRetentionDays: 90,
  taskCpu: 1024,
  taskMemoryMiB: 2048,
  enableWaf: true,
  enableRedis: true,
  redisNodeType: 'cache.t4g.micro',
  responseCacheTtlSeconds: 0,
  healthCheckIntervalSeconds: 0,
  enableGuardrail: false,
  enableRequestLog: false,
  enableChatUi: true,
  vertexLocation: 'europe-west1',
  ocrEnabled: true,
  ocrVertexLocation: 'europe-west4',
  ocrMaxFileMb: 15,
  ocrMaxPages: 100,
  ssoAutoRedirect: true,
  dailyCostAlarmUsd: 50,
  latencyAlarmSeconds: 60,
  cpuArchitecture: 'arm64',
};

describe('validateAllowedCidr', () => {
  test('accepts and normalizes a host and a network range', () => {
    expect(validateAllowedCidr('203.0.113.7/32')).toBe('203.0.113.7/32');
    expect(validateAllowedCidr(' 10.0.0.0/8 ')).toBe('10.0.0.0/8');
    expect(validateAllowedCidr('010.000.000.000/8')).toBe('10.0.0.0/8');
  });

  test.each([undefined, null, '', '   '])('requires a value (%p)', (value) => {
    expect(() => validateAllowedCidr(value)).toThrow(/allowedCidr is required/);
  });

  test.each(['0.0.0.0/0', '0.0.0.0/32', '0.0.0.0/8', '10.0.0.0/0', '203.0.113.7/0'])(
    'rejects the world-open range %s',
    (value) => {
      expect(() => validateAllowedCidr(value)).toThrow(/whole internet/);
    },
  );

  test('rejects IPv6 and ::/0', () => {
    expect(() => validateAllowedCidr('::/0')).toThrow(/IPv4/);
    expect(() => validateAllowedCidr('2001:db8::/32')).toThrow(/IPv4/);
  });

  test.each(['203.0.113.7', '203.0.113.7/33', '256.0.0.1/32', 'abc/24', '1.2.3/24'])(
    'rejects the malformed value %s',
    (value) => {
      expect(() => validateAllowedCidr(value)).toThrow(ConfigValidationError);
    },
  );

  test('names the setting it checks', () => {
    expect(() => validateAllowedCidr('0.0.0.0/0', 'adminCidr')).toThrow(
      /^adminCidr "0\.0\.0\.0\/0" would expose/,
    );
    expect(() => validateAllowedCidr(undefined, 'adminCidr')).toThrow(/-c adminCidr=/);
  });
});

describe('loadGatewayConfig: listener', () => {
  test.each([true, 'true'])(
    'applies defaults with allowPlainHttp=%p: two tasks, password sign-in',
    (allowPlainHttp) => {
      expect(loadGatewayConfig(ctx({ ...CIDR, allowPlainHttp }))).toEqual({
        ...DEFAULTS,
        uiAuth: 'password',
        allowPlainHttp: true,
      });
    },
  );

  test('applies defaults with HTTPS: Auth0 sign-in', () => {
    expect(loadGatewayConfig(ctx(HTTPS))).toEqual({
      ...DEFAULTS,
      uiAuth: 'sso',
      auth0: {
        issuer: 'https://id.example.com',
        tenantDomain: 'tenant.eu.auth0.com',
        adminRole: 'LLM_GATEWAY_ADMIN',
        secretName: 'afxm-llm-gateway/poc/auth0',
      },
      domainName: 'llm-gateway.example.com',
      hostedZone: 'example.com',
    });
  });

  test.each([undefined, false, 'false'])(
    'requires HTTPS settings or the plain-HTTP opt-in (allowPlainHttp=%p)',
    (allowPlainHttp) => {
      for (const uiAuth of [{}, { uiAuth: 'password' }]) {
        expect(() =>
          loadGatewayConfig(ctx({ ...CIDR, ...AUTH0, ...uiAuth, allowPlainHttp })),
        ).toThrow(/domainName[\s\S]*hostedZone[\s\S]*certificateArn[\s\S]*-c allowPlainHttp=true/);
      }
    },
  );

  test.each(['yes', 1])('rejects allowPlainHttp=%p', (allowPlainHttp) => {
    expect(() => loadGatewayConfig(ctx({ ...CIDR, allowPlainHttp }))).toThrow(
      /allowPlainHttp must be true or false/,
    );
  });

  test.each([
    { domainName: 'llm-gateway.example.com', hostedZone: 'example.com' },
    { domainName: 'llm-gateway.example.com', certificateArn: CERTIFICATE_ARN },
    { hostedZone: 'example.com' },
    { certificateArn: CERTIFICATE_ARN },
  ])('rejects allowPlainHttp=true with an HTTPS setting (%p)', (https) => {
    expect(() => loadGatewayConfig(ctx({ ...HTTP, ...https }))).toThrow(/cannot be combined/);
  });

  test('accepts allowPlainHttp=false beside HTTPS settings', () => {
    expect(loadGatewayConfig(ctx({ ...HTTPS, allowPlainHttp: 'false' }))).not.toHaveProperty(
      'allowPlainHttp',
    );
  });

  test('reads an existing certificate for the domain', () => {
    const config = loadGatewayConfig(
      ctx({
        ...CIDR,
        ...AUTH0,
        domainName: 'llm-gateway.example.com',
        certificateArn: CERTIFICATE_ARN,
      }),
    );
    expect(config.domainName).toBe('llm-gateway.example.com');
    expect(config.certificateArn).toBe(CERTIFICATE_ARN);
    expect(config).not.toHaveProperty('hostedZone');
    expect(config.uiAuth).toBe('sso');
  });

  test('rejects certificateArn without domainName or with hostedZone', () => {
    expect(() => loadGatewayConfig(ctx({ ...CIDR, certificateArn: CERTIFICATE_ARN }))).toThrow(
      /certificateArn needs domainName/,
    );
    expect(() => loadGatewayConfig(ctx({ ...HTTPS, certificateArn: CERTIFICATE_ARN }))).toThrow(
      /not both/,
    );
  });

  test.each([
    'arn:aws:iam::123456789012:server-certificate/gateway',
    'arn:aws:acm:eu-west-1:12345:certificate/abc',
    'arn:aws:acm:eu-west-1:123456789012:certificate/',
    'not-an-arn',
  ])('rejects the certificate ARN %s', (certificateArn) => {
    expect(() =>
      loadGatewayConfig(ctx({ ...CIDR, domainName: 'llm-gateway.example.com', certificateArn })),
    ).toThrow(/is not an ACM certificate ARN/);
  });

  test('fails without allowedCidr and names the flag to pass', () => {
    expect(() => loadGatewayConfig(ctx({}))).toThrow(/-c allowedCidr=/);
    expect(() => loadGatewayConfig(ctx({ ...HTTP, allowedCidr: '0.0.0.0/0' }))).toThrow(
      /whole internet/,
    );
  });

  test('requires domainName and hostedZone together', () => {
    expect(() => loadGatewayConfig(ctx({ ...CIDR, domainName: 'a.example.com' }))).toThrow(
      /set together/,
    );
    expect(() => loadGatewayConfig(ctx({ ...CIDR, hostedZone: 'example.com' }))).toThrow(
      /set together/,
    );
  });

  test('requires domainName to be inside hostedZone', () => {
    expect(() =>
      loadGatewayConfig(ctx({ ...CIDR, domainName: 'a.other.com', hostedZone: 'example.com' })),
    ).toThrow(/inside hostedZone/);
    expect(() =>
      loadGatewayConfig(ctx({ ...CIDR, domainName: 'not a host', hostedZone: 'example.com' })),
    ).toThrow(/valid DNS names/);
  });
});

describe('loadGatewayConfig: environment and Region', () => {
  test('reads every option', () => {
    expect(
      loadGatewayConfig(
        ctx({
          ...HTTPS,
          routingProfile: 'random',
          envName: 'uat',
          region: 'eu-central-1',
          adminCidr: '203.0.113.16/28',
          uiAuth: 'sso',
          auth0AdminRole: 'GATEWAY-ADMINS',
          auth0SecretName: 'shared/auth0/llm-gateway',
          allowedEmailDomains: 'example.com,example.org',
          uiLogoUrl: 'https://cdn.example.com/logo.svg',
          uiFaviconUrl: 'https://cdn.example.com/favicon.ico',
          enableChatUi: 'false',
          vertexLocation: 'europe-west4',
          ocrEnabled: 'false',
          ocrVertexLocation: 'global',
          ocrMaxFileMb: '10',
          ocrMaxPages: 250,
          ssoAutoRedirect: 'false',
          desiredCount: '3',
          maxCount: '9',
          dbMultiAz: 'false',
          alarmEmail: 'ops@example.com',
          dailyCostAlarmUsd: '125.5',
          latencyAlarmSeconds: 30,
          cpuArchitecture: 'x86_64',
        }),
      ),
    ).toEqual({
      ...DEFAULTS,
      routingProfile: 'random',
      envName: 'uat',
      region: 'eu-central-1',
      allowedCidrs: ['203.0.113.0/24'],
      adminCidrs: ['203.0.113.16/28'],
      uiAuth: 'sso',
      auth0: {
        issuer: 'https://id.example.com',
        tenantDomain: 'tenant.eu.auth0.com',
        adminRole: 'GATEWAY-ADMINS',
        secretName: 'shared/auth0/llm-gateway',
      },
      allowedEmailDomains: 'example.com,example.org',
      uiLogoUrl: 'https://cdn.example.com/logo.svg',
      uiFaviconUrl: 'https://cdn.example.com/favicon.ico',
      enableChatUi: false,
      vertexLocation: 'europe-west4',
      ocrEnabled: false,
      ocrVertexLocation: 'global',
      ocrMaxFileMb: 10,
      ocrMaxPages: 250,
      ssoAutoRedirect: false,
      desiredCount: 3,
      maxCount: 9,
      dbMultiAz: false,
      alarmEmail: 'ops@example.com',
      dailyCostAlarmUsd: 125.5,
      latencyAlarmSeconds: 30,
      cpuArchitecture: 'x86_64',
      domainName: 'llm-gateway.example.com',
      hostedZone: 'example.com',
    });
  });

  test('no longer reads retainLegacyLogs', () => {
    expect(loadGatewayConfig(ctx({ ...HTTP, retainLegacyLogs: true }))).not.toHaveProperty(
      'retainLegacyLogs',
    );
  });

  test.each(['poc', 'uat', 'prod', 'pre-prod-2'])('accepts envName %s', (envName) => {
    expect(loadGatewayConfig(ctx({ ...HTTP, envName })).envName).toBe(envName);
  });

  test.each(['P', 'Prod', 'uat_1', '1uat', 'x', 'a-name-longer-than-twenty', 'a/b', 'a b'])(
    'rejects envName %s: it names SSM parameters and secrets',
    (envName) => {
      expect(() => loadGatewayConfig(ctx({ ...HTTP, envName }))).toThrow(/envName ".*" must be/);
    },
  );

  test('deploys to eu-west-1 unless a Region is set', () => {
    expect(DEFAULT_REGION).toBe('eu-west-1');
    expect(loadGatewayConfig(ctx(HTTP)).region).toBe('eu-west-1');
  });

  test.each(['eu-west-1', 'eu-central-1', 'eu-north-1', 'eu-south-2'])(
    'accepts the EU Region %s',
    (region) => {
      expect(loadGatewayConfig(ctx({ ...HTTP, region })).region).toBe(region);
    },
  );

  test.each(['us-east-1', 'ap-southeast-1', 'af-south-1', 'me-central-1', 'eu', 'EU-WEST-1', '*'])(
    'rejects the Region %s: the gateway calls Amazon Bedrock from an EU Region',
    (region) => {
      expect(() => loadGatewayConfig(ctx({ ...HTTP, region }))).toThrow(
        /must be an EU Region such as eu-west-1/,
      );
    },
  );

  test('rejects a routing profile that is not a directory name', () => {
    expect(() => loadGatewayConfig(ctx({ ...HTTP, routingProfile: '../stage' }))).toThrow(
      /routingProfile must name a directory/,
    );
    expect(() => loadGatewayConfig(ctx({ ...HTTP, routingProfile: 7 }))).toThrow(
      /routingProfile must be a string/,
    );
  });

  test('rejects an unknown cpuArchitecture', () => {
    expect(() => loadGatewayConfig(ctx({ ...HTTP, cpuArchitecture: 'amd64' }))).toThrow(
      /cpuArchitecture must be "arm64" or "x86_64"/,
    );
  });
});

describe('loadGatewayConfig: admin network and sign-in', () => {
  test('adminCidr defaults to allowedCidr and is held to the same rules', () => {
    expect(loadGatewayConfig(ctx(HTTP)).adminCidrs).toEqual(['203.0.113.0/24']);
    expect(loadGatewayConfig(ctx({ ...HTTP, adminCidr: '' })).adminCidrs).toEqual([
      '203.0.113.0/24',
    ]);
    expect(loadGatewayConfig(ctx({ ...HTTP, adminCidr: ' 198.51.100.7/32 ' })).adminCidrs).toEqual([
      '198.51.100.7/32',
    ]);
    for (const adminCidr of ['0.0.0.0/0', '10.0.0.0/0', '::/0', 'office']) {
      expect(() => loadGatewayConfig(ctx({ ...HTTP, adminCidr }))).toThrow(/^adminCidr /);
    }
  });

  test('sign-in defaults to sso with HTTPS and to password on plain HTTP', () => {
    expect(loadGatewayConfig(ctx(HTTPS)).uiAuth).toBe('sso');
    expect(loadGatewayConfig(ctx(HTTP)).uiAuth).toBe('password');
    const password = loadGatewayConfig(ctx({ ...HTTPS, uiAuth: 'password' }));
    expect(password.uiAuth).toBe('password');
    // Auth0 settings from cdk.json are ignored when they are not used.
    expect(password).not.toHaveProperty('auth0');
    expect(loadGatewayConfig(ctx({ ...HTTP, ...AUTH0 }))).not.toHaveProperty('auth0');
  });

  test('rejects sso over plain HTTP: Auth0 calls back to an https:// URL only', () => {
    expect(() => loadGatewayConfig(ctx({ ...HTTP, ...AUTH0, uiAuth: 'sso' }))).toThrow(
      /uiAuth=sso needs HTTPS[\s\S]*-c uiAuth=password/,
    );
  });

  test.each(['oidc', 'none', true, 'SSO'])('rejects uiAuth=%p', (uiAuth) => {
    expect(() => loadGatewayConfig(ctx({ ...HTTPS, uiAuth }))).toThrow(
      /uiAuth must be "sso" \(Auth0\) or "password"/,
    );
  });

  test.each([{ auth0Issuer: undefined }, { auth0TenantDomain: undefined }, { auth0Issuer: '' }])(
    'sso requires the Auth0 issuer and tenant domain (%p)',
    (missing) => {
      expect(() => loadGatewayConfig(ctx({ ...HTTPS, ...missing }))).toThrow(
        /uiAuth=sso needs auth0Issuer .* and auth0TenantDomain/,
      );
    },
  );

  test.each([
    'http://id.example.com',
    'id.example.com',
    'https://id.example.com/',
    'https://id.example.com/tenant',
    'https://id.example.com?x=1',
  ])('rejects the Auth0 issuer %s', (auth0Issuer) => {
    expect(() => loadGatewayConfig(ctx({ ...HTTPS, auth0Issuer }))).toThrow(
      /auth0Issuer ".*" must be https:\/\/<host> with no path/,
    );
  });

  test.each(['https://tenant.eu.auth0.com', 'tenant', 'tenant.eu.auth0.com/path'])(
    'rejects the Auth0 tenant domain %s',
    (auth0TenantDomain) => {
      expect(() => loadGatewayConfig(ctx({ ...HTTPS, auth0TenantDomain }))).toThrow(
        /auth0TenantDomain ".*" must be a DNS name/,
      );
    },
  );

  test('rejects an Auth0 role or secret name with characters outside the allowed set', () => {
    expect(() => loadGatewayConfig(ctx({ ...HTTPS, auth0AdminRole: 'LLM ADMIN' }))).toThrow(
      /auth0AdminRole must be letters, digits, _ or -/,
    );
    expect(() => loadGatewayConfig(ctx({ ...HTTPS, auth0AdminRole: '"]}' }))).toThrow(
      /auth0AdminRole/,
    );
    expect(() => loadGatewayConfig(ctx({ ...HTTPS, auth0SecretName: 'auth0 secret' }))).toThrow(
      /auth0SecretName "auth0 secret" is not a secret name/,
    );
    expect(() =>
      loadGatewayConfig(ctx({ ...HTTPS, auth0SecretName: 'a:client_secret::' })),
    ).toThrow(/is not a secret name/);
  });

  test('the Auth0 secret name follows the environment', () => {
    expect(loadGatewayConfig(ctx({ ...HTTPS, envName: 'uat' })).auth0?.secretName).toBe(
      'afxm-llm-gateway/uat/auth0',
    );
  });

  test.each(['example.com', 'example.com,example.org', 'Example.COM'])(
    'accepts allowedEmailDomains %s',
    (allowedEmailDomains) => {
      expect(loadGatewayConfig(ctx({ ...HTTPS, allowedEmailDomains })).allowedEmailDomains).toBe(
        allowedEmailDomains,
      );
    },
  );

  test.each(['example.com, example.org', '@example.com', 'example.com;example.org', ','])(
    'rejects allowedEmailDomains %p',
    (allowedEmailDomains) => {
      expect(() => loadGatewayConfig(ctx({ ...HTTPS, allowedEmailDomains }))).toThrow(
        /allowedEmailDomains must be a comma-separated list of domains/,
      );
    },
  );

  test.each(['uiLogoUrl', 'uiFaviconUrl'])('%s must be an https:// URL', (key) => {
    for (const value of ['http://cdn.example.com/logo.svg', '/logo.svg', 'https://a b']) {
      expect(() => loadGatewayConfig(ctx({ ...HTTP, [key]: value }))).toThrow(
        new RegExp(`${key} must be an https:// URL`),
      );
    }
    expect(loadGatewayConfig(ctx(HTTP))).not.toHaveProperty(key);
  });
});

describe('loadGatewayConfig: Admin UI Chat page and Gemini location', () => {
  test.each([undefined, null, '', true, 'true'])(
    'shows the Chat page unless it is switched off (enableChatUi=%p)',
    (enableChatUi) => {
      expect(loadGatewayConfig(ctx({ ...HTTP, enableChatUi })).enableChatUi).toBe(true);
    },
  );

  test.each([false, 'false'])('hides the Chat page with enableChatUi=%p', (enableChatUi) => {
    expect(loadGatewayConfig(ctx({ ...HTTP, enableChatUi })).enableChatUi).toBe(false);
  });

  test.each(['no', 0, 'off', 'False'])('rejects enableChatUi=%p', (enableChatUi) => {
    expect(() => loadGatewayConfig(ctx({ ...HTTP, enableChatUi }))).toThrow(
      /^enableChatUi must be true or false, got /,
    );
  });

  test.each([undefined, null, ''])(
    'calls Gemini in europe-west1 unless a location is set (vertexLocation=%p)',
    (vertexLocation) => {
      expect(loadGatewayConfig(ctx({ ...HTTP, vertexLocation })).vertexLocation).toBe(
        'europe-west1',
      );
    },
  );

  test.each([
    'europe-west4',
    'europe-north1',
    'europe-southwest1',
    'europe-west12',
    'eu',
    // The region policy fallback, for a model Vertex AI serves from nowhere else.
    'global',
  ])('accepts the Vertex AI location %s (EU, or global)', (vertexLocation) => {
    expect(loadGatewayConfig(ctx({ ...HTTP, vertexLocation })).vertexLocation).toBe(vertexLocation);
  });

  test.each([
    'us-central1',
    'us',
    'Global',
    'global-1',
    'asia-northeast1',
    'me-west1',
    'eu-west-1',
    'europe-west',
    'europe',
    'Europe-West1',
    'europe-west1 us-central1',
    'us-europe-west1',
    '*',
  ])('rejects the location %s: Gemini runs in the EU, or global', (vertexLocation) => {
    expect(() => loadGatewayConfig(ctx({ ...HTTP, vertexLocation }))).toThrow(
      /^vertexLocation ".*" must be an EU Vertex AI location such as europe-west1, or global for a model served from nowhere else$/,
    );
    expect(() => loadGatewayConfig(ctx({ ...HTTP, vertexLocation }))).toThrow(
      ConfigValidationError,
    );
  });
});

describe('loadGatewayConfig: OCR and the SSO redirect', () => {
  test('OCR is on, in europe-west4, with a 15 MB and 100 page limit unless set', () => {
    const config = loadGatewayConfig(ctx(HTTP));
    expect(config.ocrEnabled).toBe(true);
    expect(loadGatewayConfig(ctx(HTTPS)).ocrEnabled).toBe(true);
    expect(config.ocrVertexLocation).toBe('europe-west4');
    expect(config.ocrMaxFileMb).toBe(15);
    expect(config.ocrMaxPages).toBe(100);
    expect(MAX_OCR_FILE_MB).toBe(19);
  });

  test.each([
    [true, true],
    ['true', true],
    [false, false],
    ['false', false],
  ])('reads ocrEnabled=%p', (ocrEnabled, expected) => {
    expect(loadGatewayConfig(ctx({ ...HTTP, ocrEnabled })).ocrEnabled).toBe(expected);
  });

  test.each(['yes', 1, 'on'])('rejects ocrEnabled=%p', (ocrEnabled) => {
    expect(() => loadGatewayConfig(ctx({ ...HTTP, ocrEnabled }))).toThrow(
      /^ocrEnabled must be true or false, got /,
    );
  });

  test.each(['europe-west4', 'europe-west1', 'eu', 'global'])(
    'accepts the OCR location %s (EU first, global as the fallback)',
    (ocrVertexLocation) => {
      expect(loadGatewayConfig(ctx({ ...HTTP, ocrVertexLocation })).ocrVertexLocation).toBe(
        ocrVertexLocation,
      );
    },
  );

  test.each(['us-central1', 'us', 'asia-northeast1', 'eu-west-1', 'Global', 'europe', '*'])(
    'rejects the OCR location %s',
    (ocrVertexLocation) => {
      expect(() => loadGatewayConfig(ctx({ ...HTTP, ocrVertexLocation }))).toThrow(
        /^ocrVertexLocation ".*" must be an EU Vertex AI location such as europe-west4, or global$/,
      );
    },
  );

  test.each([1, 19, '8'])('accepts ocrMaxFileMb=%p', (ocrMaxFileMb) => {
    expect(loadGatewayConfig(ctx({ ...HTTP, ocrMaxFileMb })).ocrMaxFileMb).toBe(
      Number(ocrMaxFileMb),
    );
  });

  test.each([0, 20, 50, -1, 1.5, 'big'])('rejects ocrMaxFileMb=%p', (ocrMaxFileMb) => {
    expect(() => loadGatewayConfig(ctx({ ...HTTP, ocrMaxFileMb }))).toThrow(
      /ocrMaxFileMb must be an integer from 1 to 19/,
    );
  });

  test.each([1, 1000, '40'])('accepts ocrMaxPages=%p', (ocrMaxPages) => {
    expect(loadGatewayConfig(ctx({ ...HTTP, ocrMaxPages })).ocrMaxPages).toBe(Number(ocrMaxPages));
  });

  test.each([0, 1001, -5, 2.5, 'many'])('rejects ocrMaxPages=%p', (ocrMaxPages) => {
    expect(() => loadGatewayConfig(ctx({ ...HTTP, ocrMaxPages }))).toThrow(
      /ocrMaxPages must be an integer from 1 to 1000/,
    );
  });

  test('the login page goes straight to SSO unless ssoAutoRedirect=false', () => {
    expect(loadGatewayConfig(ctx(HTTPS)).ssoAutoRedirect).toBe(true);
    expect(loadGatewayConfig(ctx({ ...HTTPS, ssoAutoRedirect: 'false' })).ssoAutoRedirect).toBe(
      false,
    );
    expect(() => loadGatewayConfig(ctx({ ...HTTPS, ssoAutoRedirect: 'no' }))).toThrow(
      /^ssoAutoRedirect must be true or false, got /,
    );
  });
});

describe('loadGatewayConfig: capacity and alarms', () => {
  test('runs two tasks unless set, and allows one for a low-cost test', () => {
    expect(MIN_TASKS).toBe(1);
    expect(DEFAULT_TASKS).toBe(2);
    expect(loadGatewayConfig(ctx(HTTP)).desiredCount).toBe(2);
    expect(loadGatewayConfig(ctx({ ...HTTP, desiredCount: 4 })).desiredCount).toBe(4);
    for (const one of [1, '1']) {
      const config = loadGatewayConfig(ctx({ ...HTTP, desiredCount: one }));
      expect(config.desiredCount).toBe(1);
      expect(config.maxCount).toBe(6);
    }
  });

  test.each([0, -1, 2.5, 'two', '0', true])('rejects desiredCount %p', (value) => {
    expect(() => loadGatewayConfig(ctx({ ...HTTP, desiredCount: value }))).toThrow(
      /desiredCount must be an integer >= 1/,
    );
  });

  test('maxCount defaults to six, or to desiredCount when that is larger', () => {
    expect(loadGatewayConfig(ctx(HTTP)).maxCount).toBe(6);
    expect(loadGatewayConfig(ctx({ ...HTTP, desiredCount: 8 })).maxCount).toBe(8);
    expect(loadGatewayConfig(ctx({ ...HTTP, desiredCount: 3, maxCount: 3 })).maxCount).toBe(3);
  });

  test.each([
    { maxCount: 1 },
    { maxCount: 0 },
    { desiredCount: 4, maxCount: 3 },
    { maxCount: 2.5 },
    { maxCount: 'many' },
  ])('rejects %p: maxCount is an integer >= desiredCount', (values) => {
    expect(() => loadGatewayConfig(ctx({ ...HTTP, ...values }))).toThrow(
      /maxCount must be an integer >= desiredCount/,
    );
  });

  test('the database has a standby in a second zone unless dbMultiAz=false', () => {
    expect(loadGatewayConfig(ctx(HTTP)).dbMultiAz).toBe(true);
    expect(loadGatewayConfig(ctx({ ...HTTP, dbMultiAz: false })).dbMultiAz).toBe(false);
    expect(loadGatewayConfig(ctx({ ...HTTP, dbMultiAz: 'true' })).dbMultiAz).toBe(true);
    expect(() => loadGatewayConfig(ctx({ ...HTTP, dbMultiAz: 'no' }))).toThrow(
      /dbMultiAz must be true or false/,
    );
  });

  test('reads and checks the alarm settings', () => {
    const config = loadGatewayConfig(ctx(HTTP));
    expect(config).not.toHaveProperty('alarmEmail');
    expect(config.dailyCostAlarmUsd).toBe(50);
    expect(config.latencyAlarmSeconds).toBe(60);
    for (const alarmEmail of ['ops', 'ops@example', 'ops @example.com', '@example.com']) {
      expect(() => loadGatewayConfig(ctx({ ...HTTP, alarmEmail }))).toThrow(
        /alarmEmail ".*" is not an e-mail address/,
      );
    }
    for (const dailyCostAlarmUsd of [0, -5, 'lots']) {
      expect(() => loadGatewayConfig(ctx({ ...HTTP, dailyCostAlarmUsd }))).toThrow(
        /dailyCostAlarmUsd must be a positive number/,
      );
    }
    // The load balancer ends a request after 600 seconds.
    for (const latencyAlarmSeconds of [0, -1, 601, 'slow']) {
      expect(() => loadGatewayConfig(ctx({ ...HTTP, latencyAlarmSeconds }))).toThrow(
        /latencyAlarmSeconds must be between 1 and 600/,
      );
    }
    expect(loadGatewayConfig(ctx({ ...HTTP, latencyAlarmSeconds: 600 })).latencyAlarmSeconds).toBe(
      600,
    );
  });
});

describe('cdk.json context', () => {
  const context = (
    JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', 'cdk.json'), 'utf8')) as {
      context: Record<string, unknown>;
    }
  ).context;

  test('never opts in to plain HTTP or names a network', () => {
    for (const key of ['allowPlainHttp', 'allowedCidr', 'adminCidr']) {
      expect(context).not.toHaveProperty(key);
    }
    expect(() => loadGatewayConfig(ctx(context))).toThrow(/allowedCidr is required/);
  });

  test('carries defaults that load: two to six tasks and the Auth0 tenant', () => {
    const config = loadGatewayConfig(
      ctx({
        ...context,
        ...CIDR,
        domainName: 'llm-gateway.example.com',
        hostedZone: 'example.com',
      }),
    );
    expect(config.envName).toBe(context.envName);
    expect(config.desiredCount).toBe(DEFAULT_TASKS);
    expect(config.maxCount).toBeGreaterThan(config.desiredCount);
    expect(config.cpuArchitecture).toBe('arm64');
    expect(config.region).toBe(DEFAULT_REGION);
    expect(config.uiAuth).toBe('sso');
    expect(config.auth0).toEqual({
      issuer: context.auth0Issuer,
      tenantDomain: context.auth0TenantDomain,
      adminRole: context.auth0AdminRole,
      secretName: `afxm-llm-gateway/${config.envName}/auth0`,
    });
  });

  test('holds no secret: the Auth0 client ID and secret live in Secrets Manager', () => {
    const keys = Object.keys(context).filter((key) => !key.startsWith('@aws-cdk'));
    expect(keys.join(' ')).not.toMatch(/secret(?!Name)|password|client|key/i);
  });
});

/** An HTTPS deployment into an existing VPC. */
const VPC = {
  vpcId: 'vpc-0123456789abcdef0',
  vpcCidr: '10.20.0.0/16',
  privateSubnetIds: 'subnet-0aaaaaaaaaaaaaaa1,subnet-0bbbbbbbbbbbbbbb2',
  privateSubnetAzs: 'eu-west-1a,eu-west-1b',
  internal: 'true',
};
const ZONE_ID = 'Z0123456789ABCDEFGHIJ';

describe('loadGatewayConfig: lists of networks', () => {
  test('validateAllowedCidrs reads one network or several, and drops repeats', () => {
    expect(validateAllowedCidrs('203.0.113.0/24')).toEqual(['203.0.113.0/24']);
    expect(validateAllowedCidrs('10.20.0.0/16,172.16.0.0/12')).toEqual([
      '10.20.0.0/16',
      '172.16.0.0/12',
    ]);
    expect(validateAllowedCidrs(' 10.0.0.0/8 , 10.0.0.0/8,192.168.1.0/24 ')).toEqual([
      '10.0.0.0/8',
      '192.168.1.0/24',
    ]);
    // A canonical /8 network is a valid range.
    expect(validateAllowedCidrs('172.16.0.0/12')).toEqual(['172.16.0.0/12']);
  });

  test.each([
    ['10.0.0.0/8,0.0.0.0/0', /whole internet/],
    ['0.0.0.0/0,10.0.0.0/8', /whole internet/],
    ['10.0.0.0/8,10.1.0.0/0', /whole internet/],
    ['10.0.0.0/8,::/0', /IPv4/],
    ['10.0.0.0/8,office', /not a valid IPv4 CIDR/],
    ['10.0.0.0/8,', /allowedCidr is required/],
    [',10.0.0.0/8', /allowedCidr is required/],
    ['10.0.0.0/8;10.1.0.0/16', /not a valid IPv4 CIDR/],
  ])('holds every element of %p to the single-network rules', (value, message) => {
    expect(() => validateAllowedCidrs(value)).toThrow(message);
    expect(() => loadGatewayConfig(ctx({ ...HTTP, allowedCidr: value }))).toThrow(message);
    expect(() => loadGatewayConfig(ctx({ ...HTTP, adminCidr: value }))).toThrow(
      new RegExp(message.source.replace('allowedCidr', 'adminCidr')),
    );
  });

  test('allowedCidr and adminCidr each take a list; adminCidr defaults to the whole list', () => {
    const both = loadGatewayConfig(ctx({ ...HTTP, allowedCidr: '10.20.0.0/16,172.16.0.0/12' }));
    expect(both.allowedCidrs).toEqual(['10.20.0.0/16', '172.16.0.0/12']);
    expect(both.adminCidrs).toEqual(['10.20.0.0/16', '172.16.0.0/12']);
    const split = loadGatewayConfig(
      ctx({ ...HTTP, allowedCidr: '10.20.0.0/16,172.16.0.0/12', adminCidr: '10.20.4.0/24' }),
    );
    expect(split.adminCidrs).toEqual(['10.20.4.0/24']);
  });

  test('refuses more admin networks than a listener rule holds, and too many client networks', () => {
    const six = [1, 2, 3, 4, 5, 6].map((n) => `10.${n}.0.0/16`).join(',');
    expect(() => loadGatewayConfig(ctx({ ...HTTP, adminCidr: six }))).toThrow(
      /adminCidr lists 6 networks; a load balancer listener rule holds at most 5 source networks\. Use wider ranges\.$/,
    );
    expect(() => loadGatewayConfig(ctx({ ...HTTP, allowedCidr: six }))).toThrow(
      /adminCidr lists 6 networks.*or set adminCidr/,
    );
    expect(
      loadGatewayConfig(ctx({ ...HTTP, allowedCidr: six, adminCidr: '10.1.0.0/16' })).allowedCidrs,
    ).toHaveLength(6);
    const many = Array.from({ length: 21 }, (_, n) => `10.${n + 1}.0.0/16`).join(',');
    expect(() => loadGatewayConfig(ctx({ ...HTTP, allowedCidr: many }))).toThrow(
      /allowedCidr lists 21 networks; at most 20/,
    );
  });
});

describe('loadGatewayConfig: existing VPC and internal load balancer', () => {
  test('a new VPC with endpoints and a public load balancer unless set', () => {
    const config = loadGatewayConfig(ctx(HTTP));
    expect(config).not.toHaveProperty('vpc');
    expect(config.vpcEndpoints).toBe(true);
    expect(config.internal).toBe(false);
    expect(loadGatewayConfig(ctx({ ...HTTP, internal: 'true' })).internal).toBe(true);
    expect(loadGatewayConfig(ctx({ ...HTTP, vpcEndpoints: 'false' })).vpcEndpoints).toBe(false);
  });

  test('reads an existing VPC; the database subnets default to the private ones', () => {
    const config = loadGatewayConfig(ctx({ ...HTTPS, ...VPC }));
    const privateSubnets = [
      { subnetId: 'subnet-0aaaaaaaaaaaaaaa1', availabilityZone: 'eu-west-1a' },
      { subnetId: 'subnet-0bbbbbbbbbbbbbbb2', availabilityZone: 'eu-west-1b' },
    ];
    expect(config.vpc).toEqual({
      vpcId: 'vpc-0123456789abcdef0',
      vpcCidr: '10.20.0.0/16',
      privateSubnets,
      dbSubnets: privateSubnets,
    });
    expect(config.internal).toBe(true);
    // Its NAT gateway carries the traffic unless endpoints are asked for.
    expect(config.vpcEndpoints).toBe(false);
    expect(loadGatewayConfig(ctx({ ...HTTPS, ...VPC, vpcEndpoints: true })).vpcEndpoints).toBe(
      true,
    );
  });

  test('reads separate database subnets, short IDs, and three subnets in two zones', () => {
    const config = loadGatewayConfig(
      ctx({
        ...HTTPS,
        ...VPC,
        vpcId: 'vpc-0a1b2c3d',
        privateSubnetIds: ' subnet-0a1b2c3d , subnet-1a1b2c3d,subnet-2a1b2c3d',
        privateSubnetAzs: 'eu-west-1a, eu-west-1b ,eu-west-1a',
        dbSubnetIds: 'subnet-0ccccccccccccccc3,subnet-0ddddddddddddddd4',
        dbSubnetAzs: 'eu-west-1b,eu-west-1c',
      }),
    );
    expect(config.vpc?.vpcId).toBe('vpc-0a1b2c3d');
    expect(config.vpc?.privateSubnets.map((s) => s.availabilityZone)).toEqual([
      'eu-west-1a',
      'eu-west-1b',
      'eu-west-1a',
    ]);
    expect(config.vpc?.dbSubnets).toEqual([
      { subnetId: 'subnet-0ccccccccccccccc3', availabilityZone: 'eu-west-1b' },
      { subnetId: 'subnet-0ddddddddddddddd4', availabilityZone: 'eu-west-1c' },
    ]);
  });

  test('the zones must be in the stack Region', () => {
    const frankfurt = {
      ...HTTPS,
      ...VPC,
      region: 'eu-central-1',
      privateSubnetAzs: 'eu-central-1a,eu-central-1b',
    };
    expect(loadGatewayConfig(ctx(frankfurt)).vpc?.privateSubnets[0].availabilityZone).toBe(
      'eu-central-1a',
    );
    expect(() =>
      loadGatewayConfig(ctx({ ...frankfurt, privateSubnetAzs: VPC.privateSubnetAzs })),
    ).toThrow(/privateSubnetAzs: "eu-west-1a" is not an Availability Zone of eu-central-1/);
  });

  test.each([
    [{ vpcId: 'vpc-123' }, /vpcId "vpc-123" is not a VPC ID/],
    [{ vpcId: 'VPC-0123456789abcdef0' }, /is not a VPC ID/],
    [{ vpcId: 'subnet-0123456789abcdef0' }, /is not a VPC ID/],
    [{ vpcCidr: undefined }, /vpcId needs vpcCidr, privateSubnetIds, and privateSubnetAzs/],
    [
      { privateSubnetIds: undefined, privateSubnetAzs: undefined },
      /vpcId needs vpcCidr, privateSubnetIds, and privateSubnetAzs/,
    ],
    [{ vpcCidr: '10.20.0.0' }, /vpcCidr "10\.20\.0\.0" must be the IPv4 CIDR of the VPC/],
    [{ vpcCidr: '10.0.0.0/8' }, /vpcCidr .* must be the IPv4 CIDR of the VPC/],
    [{ vpcCidr: '10.0.0.0/29' }, /vpcCidr .* must be the IPv4 CIDR of the VPC/],
    [{ vpcCidr: '300.0.0.0/16' }, /vpcCidr .* must be the IPv4 CIDR of the VPC/],
    [{ vpcCidr: 'fd00::/56' }, /vpcCidr .* must be the IPv4 CIDR of the VPC/],
    [{ privateSubnetAzs: undefined }, /privateSubnetIds and privateSubnetAzs must be set together/],
    [{ privateSubnetIds: undefined }, /privateSubnetIds and privateSubnetAzs must be set together/],
    [
      { privateSubnetIds: 'subnet-0aaaaaaaaaaaaaaa1', privateSubnetAzs: 'eu-west-1a' },
      /privateSubnetIds must name at least two subnets, got 1/,
    ],
    [
      { privateSubnetIds: 'subnet-0aaaaaaaaaaaaaaa1,sub-2' },
      /privateSubnetIds: "sub-2" is not a subnet ID/,
    ],
    [{ privateSubnetIds: 'subnet-0aaaaaaaaaaaaaaa1,vpc-0123456789abcdef0' }, /is not a subnet ID/],
    [
      { privateSubnetIds: 'subnet-0aaaaaaaaaaaaaaa1,,subnet-0bbbbbbbbbbbbbbb2' },
      /privateSubnetIds must be a comma-separated list with no empty item/,
    ],
    [
      { privateSubnetIds: 'subnet-0aaaaaaaaaaaaaaa1,subnet-0aaaaaaaaaaaaaaa1' },
      /privateSubnetIds lists a value twice/,
    ],
    [
      { privateSubnetAzs: 'eu-west-1a' },
      /privateSubnetAzs must name one Availability Zone per subnet.*got 1 zone\(s\) for 2 subnet\(s\)/,
    ],
    [
      { privateSubnetAzs: 'eu-west-1a,eu-west-1a' },
      /privateSubnetAzs must cover at least two different Availability Zones/,
    ],
    [
      { privateSubnetAzs: 'eu-west-1a,eu-central-1b' },
      /"eu-central-1b" is not an Availability Zone of eu-west-1/,
    ],
    [{ privateSubnetAzs: 'eu-west-1a,eu-west-1' }, /is not an Availability Zone of eu-west-1/],
    [{ privateSubnetAzs: 'eu-west-1a,eu-west-1ab' }, /is not an Availability Zone of eu-west-1/],
    [{ privateSubnetAzs: 'a,b' }, /is not an Availability Zone of eu-west-1/],
    [
      { dbSubnetIds: 'subnet-0ccccccccccccccc3,subnet-0ddddddddddddddd4' },
      /dbSubnetIds and dbSubnetAzs must be set together/,
    ],
    [{ dbSubnetAzs: 'eu-west-1a,eu-west-1b' }, /dbSubnetIds and dbSubnetAzs must be set together/],
    [
      { dbSubnetIds: 'subnet-0ccccccccccccccc3', dbSubnetAzs: 'eu-west-1a' },
      /dbSubnetIds must name at least two subnets/,
    ],
    [
      {
        dbSubnetIds: 'subnet-0ccccccccccccccc3,subnet-0ddddddddddddddd4',
        dbSubnetAzs: 'eu-west-1a,eu-west-1a',
      },
      /dbSubnetAzs must cover at least two different Availability Zones/,
    ],
    [{ internal: undefined }, /vpcId needs -c internal=true/],
    [{ internal: 'false' }, /vpcId needs -c internal=true/],
    [{ internal: 'yes' }, /internal must be true or false/],
    [{ vpcEndpoints: 'on' }, /vpcEndpoints must be true or false/],
    [{ vpcId: 7 }, /vpcId must be a string/],
  ])('rejects %p', (values, message) => {
    expect(() => loadGatewayConfig(ctx({ ...HTTPS, ...VPC, ...values }))).toThrow(message);
    expect(() => loadGatewayConfig(ctx({ ...HTTPS, ...VPC, ...values }))).toThrow(
      ConfigValidationError,
    );
  });

  test.each([
    { privateSubnetIds: VPC.privateSubnetIds, privateSubnetAzs: VPC.privateSubnetAzs },
    { dbSubnetIds: VPC.privateSubnetIds, dbSubnetAzs: VPC.privateSubnetAzs },
  ])('rejects %p without vpcId: it describes an existing VPC', (values) => {
    expect(() => loadGatewayConfig(ctx({ ...HTTP, ...values }))).toThrow(/need vpcId/);
  });

  test('plain HTTP stays allowed on an internal load balancer, by the same opt-in', () => {
    const config = loadGatewayConfig(ctx({ ...HTTP, ...VPC }));
    expect(config.allowPlainHttp).toBe(true);
    expect(config.internal).toBe(true);
    expect(config.uiAuth).toBe('password');
  });
});

/** The gateway's own task subnets and NAT gateway in that VPC. */
const EGRESS = {
  egressSubnetCidrs: '10.20.192.0/24,10.20.193.0/24',
  egressPublicSubnetCidr: '10.20.194.0/28',
  internetGatewayId: 'igw-0123456789abcdef0',
};

describe('loadGatewayConfig: own egress in an existing VPC', () => {
  const load = (values: Record<string, unknown> = {}) =>
    loadGatewayConfig(ctx({ ...HTTPS, ...VPC, ...EGRESS, ...values }));

  test('is off unless set', () => {
    expect(loadGatewayConfig(ctx({ ...HTTPS, ...VPC })).vpc).not.toHaveProperty('egress');
  });

  test('pairs each new private subnet with a zone, in order; the public one is in the first', () => {
    expect(load().vpc?.egress).toEqual({
      privateSubnets: [
        { cidr: '10.20.192.0/24', availabilityZone: 'eu-west-1a' },
        { cidr: '10.20.193.0/24', availabilityZone: 'eu-west-1b' },
      ],
      publicSubnet: { cidr: '10.20.194.0/28', availabilityZone: 'eu-west-1a' },
      internetGatewayId: 'igw-0123456789abcdef0',
    });
    // The existing subnets are still read: the load balancer stays there.
    expect(load().vpc?.privateSubnets.map((s) => s.subnetId)).toEqual(
      VPC.privateSubnetIds.split(','),
    );
  });

  test.each([
    [{ egressSubnetCidrs: ' 10.20.0.0/28 , 10.20.0.16/28' }, ['10.20.0.0/28', '10.20.0.16/28']],
    [{ egressSubnetCidrs: '10.20.010.0/24,10.20.11.0/24' }, ['10.20.10.0/24', '10.20.11.0/24']],
    [{ egressPublicSubnetCidr: '10.20.255.240/28' }, EGRESS.egressSubnetCidrs.split(',')],
    [{ internetGatewayId: 'igw-0a1b2c3d' }, EGRESS.egressSubnetCidrs.split(',')],
  ])('accepts %p', (values, cidrs) => {
    expect(load(values).vpc?.egress?.privateSubnets.map((s) => s.cidr)).toEqual(cidrs);
  });

  test('accepts three subnets when privateSubnetAzs names three, and a /16 that fills the VPC', () => {
    const three = load({
      privateSubnetIds: `${VPC.privateSubnetIds},subnet-0eeeeeeeeeeeeeee5`,
      privateSubnetAzs: 'eu-west-1c,eu-west-1a,eu-west-1c',
      egressSubnetCidrs: '10.20.192.0/24,10.20.193.0/24,10.20.195.0/24',
    });
    expect(three.vpc?.egress?.privateSubnets.map((s) => s.availabilityZone)).toEqual([
      'eu-west-1c',
      'eu-west-1a',
      'eu-west-1c',
    ]);
    expect(three.vpc?.egress?.publicSubnet.availabilityZone).toBe('eu-west-1c');
    expect(() => load({ egressSubnetCidrs: '10.20.0.0/16,10.20.193.0/24' })).toThrow(
      /egressSubnetCidrs "10.20.0.0\/16" overlaps egressSubnetCidrs "10.20.193.0\/24"/,
    );
  });

  test.each([
    [{ egressSubnetCidrs: undefined }, /must be set together; egressSubnetCidrs is missing/],
    [{ egressPublicSubnetCidr: undefined }, /egressPublicSubnetCidr is missing/],
    [{ internetGatewayId: undefined }, /internetGatewayId is missing/],
    [
      { egressSubnetCidrs: undefined, internetGatewayId: '' },
      /egressSubnetCidrs and internetGatewayId are missing/,
    ],
    [{ internetGatewayId: 'igw-123' }, /internetGatewayId "igw-123" is not an internet gateway ID/],
    [{ internetGatewayId: 'nat-0123456789abcdef0' }, /is not an internet gateway ID/],
    [{ internetGatewayId: 'IGW-0123456789abcdef0' }, /is not an internet gateway ID/],
    [{ internetGatewayId: 7 }, /internetGatewayId must be a string/],
    [
      { egressSubnetCidrs: '10.20.192.0/24' },
      /egressSubnetCidrs must name one CIDR per Availability Zone.*got 1 CIDR\(s\) for 2 zone\(s\)/,
    ],
    [
      { egressSubnetCidrs: '10.20.192.0/24,10.20.193.0/24,10.20.195.0/24' },
      /got 3 CIDR\(s\) for 2 zone\(s\) \(eu-west-1a,eu-west-1b\)/,
    ],
    [{ egressSubnetCidrs: '10.20.192.0/24,,10.20.193.0/24' }, /no empty item/],
    [
      { egressSubnetCidrs: '10.20.192.0/24,10.20.192.0/24' },
      /egressSubnetCidrs lists a value twice/,
    ],
    [
      { egressSubnetCidrs: '10.20.192.0/24,10.20.193.0' },
      /egressSubnetCidrs: "10.20.193.0" is not an IPv4 CIDR/,
    ],
    [{ egressSubnetCidrs: '10.20.192.0/24,10.20.256.0/24' }, /is not an IPv4 CIDR/],
    [{ egressSubnetCidrs: '10.20.192.0/24,fd00::/64' }, /is not an IPv4 CIDR/],
    [{ egressSubnetCidrs: '10.20.192.0/24,10.20.193.0/33' }, /is not an IPv4 CIDR/],
    [
      { egressSubnetCidrs: '10.20.192.0/24,10.20.193.0/29' },
      /egressSubnetCidrs: "10.20.193.0\/29" must be between \/16 and \/28/,
    ],
    [{ egressSubnetCidrs: '10.20.192.0/24,10.0.0.0/8' }, /must be between \/16 and \/28/],
    [
      { egressSubnetCidrs: '10.20.192.5/24,10.20.193.0/24' },
      /"10.20.192.5\/24" is not the first address of its block; use 10.20.192.0\/24/,
    ],
    [
      { egressSubnetCidrs: '10.20.192.0/24,10.167.0.0/24' },
      /egressSubnetCidrs: "10.167.0.0\/24" is not inside vpcCidr 10.20.0.0\/16/,
    ],
    [{ egressSubnetCidrs: '10.20.192.0/24,10.160.0.0/16' }, /is not inside vpcCidr/],
    [
      { egressSubnetCidrs: '10.20.192.0/24,10.20.192.128/25' },
      /egressSubnetCidrs "10.20.192.0\/24" overlaps egressSubnetCidrs "10.20.192.128\/25"/,
    ],
    [
      { egressPublicSubnetCidr: '10.20.193.16/28' },
      /egressSubnetCidrs "10.20.193.0\/24" overlaps egressPublicSubnetCidr "10.20.193.16\/28"/,
    ],
    [
      { egressPublicSubnetCidr: '10.20.192.0/20' },
      /egressSubnetCidrs "10.20.192.0\/24" overlaps egressPublicSubnetCidr/,
    ],
    [
      { egressPublicSubnetCidr: '192.168.0.0/28' },
      /egressPublicSubnetCidr: "192.168.0.0\/28" is not inside vpcCidr/,
    ],
    [{ egressPublicSubnetCidr: '10.20.194.0/30' }, /egressPublicSubnetCidr: .* must be between/],
    [{ egressPublicSubnetCidr: '10.20.194.1/28' }, /use 10.20.194.0\/28/],
    [{ egressPublicSubnetCidr: '10.20.194.0/28,10.20.195.0/28' }, /is not an IPv4 CIDR/],
  ])('rejects %p', (values, message) => {
    expect(() => load(values)).toThrow(message);
    expect(() => load(values)).toThrow(ConfigValidationError);
  });

  test('a subnet is held to the VPC block even when vpcCidr is not written as its first address', () => {
    expect(() => load({ vpcCidr: '10.20.7.9/16' })).not.toThrow();
    expect(() => load({ vpcCidr: '10.20.7.9/17' })).toThrow(/is not inside vpcCidr/);
  });

  test.each([
    EGRESS,
    { egressSubnetCidrs: EGRESS.egressSubnetCidrs },
    { egressPublicSubnetCidr: EGRESS.egressPublicSubnetCidr },
    { internetGatewayId: EGRESS.internetGatewayId },
  ])('rejects %p without vpcId: a VPC the stack creates has its own NAT gateway', (values) => {
    expect(() => loadGatewayConfig(ctx({ ...HTTP, ...values }))).toThrow(
      /egressSubnetCidrs, egressPublicSubnetCidr, and internetGatewayId .* need vpcId/,
    );
    expect(() => loadGatewayConfig(ctx({ ...HTTP, ...values }))).toThrow(ConfigValidationError);
  });
});

describe('loadGatewayConfig: imported hosted zone and more names', () => {
  const ZONE = { ...HTTPS, hostedZoneId: ZONE_ID };

  test('reads the zone ID, and lets the certificate be reused with it', () => {
    const config = loadGatewayConfig(ctx(ZONE));
    expect(config.hostedZoneId).toBe(ZONE_ID);
    expect(config.additionalDomainNames).toEqual([]);
    expect(config).not.toHaveProperty('certificateArn');
    expect(config).not.toHaveProperty('uiDomainName');
    const reused = loadGatewayConfig(ctx({ ...ZONE, certificateArn: CERTIFICATE_ARN }));
    expect(reused.certificateArn).toBe(CERTIFICATE_ARN);
    expect(reused.hostedZone).toBe('example.com');
    // Without the zone ID the old rule holds.
    expect(() => loadGatewayConfig(ctx({ ...HTTPS, certificateArn: CERTIFICATE_ARN }))).toThrow(
      /not both\. To reuse a certificate.*-c hostedZoneId=/,
    );
  });

  test.each([
    [{ hostedZone: undefined }, /hostedZoneId needs hostedZone .* and domainName/],
    [{ hostedZone: undefined, certificateArn: CERTIFICATE_ARN }, /hostedZoneId needs hostedZone/],
    [{ domainName: undefined, hostedZone: undefined }, /hostedZoneId needs hostedZone/],
    [
      { hostedZoneId: 'example.com' },
      /hostedZoneId "example\.com" is not a Route 53 hosted zone ID/,
    ],
    [{ hostedZoneId: '/hostedzone/Z0123456789ABC' }, /is not a Route 53 hosted zone ID/],
    [{ hostedZoneId: 'z0123456789abc' }, /is not a Route 53 hosted zone ID/],
    [{ hostedZoneId: 'Z' }, /is not a Route 53 hosted zone ID/],
    [{ certificateArn: 'not-an-arn' }, /is not an ACM certificate ARN/],
    [{ domainName: 'a.other.com' }, /inside hostedZone/],
  ])('rejects %p', (values, message) => {
    expect(() => loadGatewayConfig(ctx({ ...ZONE, ...values }))).toThrow(message);
  });

  test('reads more names and the UI name', () => {
    const config = loadGatewayConfig(
      ctx({
        ...ZONE,
        additionalDomainNames: ' llm-dashboard.example.com , llm-api.example.com',
        uiDomainName: 'llm-dashboard.example.com',
      }),
    );
    expect(config.additionalDomainNames).toEqual([
      'llm-dashboard.example.com',
      'llm-api.example.com',
    ]);
    expect(config.uiDomainName).toBe('llm-dashboard.example.com');
    expect(loadGatewayConfig(ctx({ ...ZONE, uiDomainName: HTTPS.domainName })).uiDomainName).toBe(
      HTTPS.domainName,
    );
    // With a certificate and no zone the names need not share a zone.
    const noZone = loadGatewayConfig(
      ctx({
        ...CIDR,
        ...AUTH0,
        domainName: 'llm-gateway.example.com',
        certificateArn: CERTIFICATE_ARN,
        additionalDomainNames: 'llm.example.org',
        uiDomainName: 'llm.example.org',
      }),
    );
    expect(noZone.additionalDomainNames).toEqual(['llm.example.org']);
  });

  test.each([
    [
      { additionalDomainNames: 'not a host' },
      /additionalDomainNames: "not a host" must be a valid DNS name/,
    ],
    [
      { additionalDomainNames: 'llm.other.com' },
      /additionalDomainNames: "llm\.other\.com" must be inside hostedZone "example\.com"/,
    ],
    [{ additionalDomainNames: 'example.com' }, /must be inside hostedZone/],
    [
      { additionalDomainNames: 'llm-gateway.example.com' },
      /additionalDomainNames repeats domainName/,
    ],
    [
      { additionalDomainNames: 'LLM-Gateway.example.com' },
      /additionalDomainNames repeats domainName/,
    ],
    [
      { additionalDomainNames: 'a.example.com,a.example.com' },
      /additionalDomainNames lists a value twice/,
    ],
    [
      { additionalDomainNames: 'a.example.com,' },
      /additionalDomainNames must be a comma-separated list with no empty item/,
    ],
    [{ additionalDomainNames: 7 }, /additionalDomainNames must be a string/],
    [
      { uiDomainName: 'llm-dashboard.example.com' },
      /uiDomainName "llm-dashboard\.example\.com" must be domainName or one of additionalDomainNames \(llm-gateway\.example\.com\)/,
    ],
    [
      { additionalDomainNames: 'a.example.com', uiDomainName: 'b.example.com' },
      /uiDomainName "b\.example\.com" must be domainName or one of additionalDomainNames \(llm-gateway\.example\.com, a\.example\.com\)/,
    ],
  ])('rejects %p', (values, message) => {
    expect(() => loadGatewayConfig(ctx({ ...ZONE, ...values }))).toThrow(message);
  });

  test.each([
    { hostedZoneId: ZONE_ID },
    { additionalDomainNames: 'a.example.com' },
    { uiDomainName: 'a.example.com' },
  ])('rejects allowPlainHttp=true with %p', (values) => {
    expect(() => loadGatewayConfig(ctx({ ...HTTP, ...values }))).toThrow(/cannot be combined/);
  });

  test('more names need domainName', () => {
    for (const values of [
      { additionalDomainNames: 'a.example.com' },
      { uiDomainName: 'a.example.com' },
    ]) {
      expect(() => loadGatewayConfig(ctx({ ...CIDR, ...values }))).toThrow(
        /additionalDomainNames and uiDomainName need domainName/,
      );
    }
  });
});

describe('loadGatewayConfig: sizes, retention, WAF, and the image', () => {
  test("today's values are the defaults", () => {
    const config = loadGatewayConfig(ctx(HTTP));
    expect(config).toEqual(
      expect.objectContaining({
        dbInstanceSize: 'small',
        dbAllocatedGb: 20,
        dbMaxAllocatedGb: 100,
        dbPerformanceInsights: true,
        logRetentionDays: 90,
        taskCpu: 1024,
        taskMemoryMiB: 2048,
        enableWaf: true,
        enableRedis: true,
        redisNodeType: 'cache.t4g.micro',
      }),
    );
    expect(config).not.toHaveProperty('image');
  });

  test.each(['micro', 'small', 'medium', 'large'])(
    'accepts dbInstanceSize=%s',
    (dbInstanceSize) => {
      expect(loadGatewayConfig(ctx({ ...HTTP, dbInstanceSize })).dbInstanceSize).toBe(
        dbInstanceSize,
      );
    },
  );

  test.each(['nano', 'xlarge', 'Micro', 'db.t4g.micro', 3, true])(
    'rejects dbInstanceSize=%p',
    (dbInstanceSize) => {
      expect(() => loadGatewayConfig(ctx({ ...HTTP, dbInstanceSize }))).toThrow(
        /dbInstanceSize must be one of micro, small, medium, large/,
      );
    },
  );

  test('reads the database storage; the ceiling follows a larger allocation', () => {
    const config = loadGatewayConfig(ctx({ ...HTTP, dbAllocatedGb: '30', dbMaxAllocatedGb: 50 }));
    expect([config.dbAllocatedGb, config.dbMaxAllocatedGb]).toEqual([30, 50]);
    expect(loadGatewayConfig(ctx({ ...HTTP, dbAllocatedGb: 200 })).dbMaxAllocatedGb).toBe(200);
    expect(loadGatewayConfig(ctx({ ...HTTP, dbMaxAllocatedGb: 20 })).dbMaxAllocatedGb).toBe(20);
    for (const dbAllocatedGb of [19, 0, -5, 20.5, 'big', 70000]) {
      expect(() => loadGatewayConfig(ctx({ ...HTTP, dbAllocatedGb }))).toThrow(
        /dbAllocatedGb must be an integer from 20 to 65536/,
      );
    }
    for (const values of [
      { dbMaxAllocatedGb: 19 },
      { dbAllocatedGb: 60, dbMaxAllocatedGb: 50 },
      { dbMaxAllocatedGb: 99.5 },
      { dbMaxAllocatedGb: 70000 },
      { dbMaxAllocatedGb: 'lots' },
    ]) {
      expect(() => loadGatewayConfig(ctx({ ...HTTP, ...values }))).toThrow(
        /dbMaxAllocatedGb must be an integer >= dbAllocatedGb \(\d+\)/,
      );
    }
  });

  test('reads dbPerformanceInsights and enableWaf', () => {
    const config = loadGatewayConfig(
      ctx({ ...HTTP, dbPerformanceInsights: 'false', enableWaf: false }),
    );
    expect(config.dbPerformanceInsights).toBe(false);
    expect(config.enableWaf).toBe(false);
    expect(() => loadGatewayConfig(ctx({ ...HTTP, dbPerformanceInsights: 'off' }))).toThrow(
      /dbPerformanceInsights must be true or false/,
    );
    expect(() => loadGatewayConfig(ctx({ ...HTTP, enableWaf: 'no' }))).toThrow(
      /enableWaf must be true or false/,
    );
  });

  test.each([1, 14, '30', 90, 365, 3653])('accepts logRetentionDays=%p', (logRetentionDays) => {
    expect(loadGatewayConfig(ctx({ ...HTTP, logRetentionDays })).logRetentionDays).toBe(
      Number(logRetentionDays),
    );
  });

  test.each([0, 2, 15, 45, 91, -14, 14.5, 'forever', 100000])(
    'rejects logRetentionDays=%p',
    (logRetentionDays) => {
      expect(() => loadGatewayConfig(ctx({ ...HTTP, logRetentionDays }))).toThrow(
        /logRetentionDays must be a CloudWatch Logs retention period \(1, 3, 5, 7, 14, 30,/,
      );
    },
  );

  test.each([
    [256, 512],
    [256, 1024],
    [256, 2048],
    ['512', '4096'],
    [1024, 2048],
    [1024, 8192],
    [2048, 4096],
    [2048, 16384],
    [4096, 8192],
    [4096, 30720],
  ])('accepts the Fargate size taskCpu=%p taskMemoryMiB=%p', (taskCpu, taskMemoryMiB) => {
    const config = loadGatewayConfig(ctx({ ...HTTP, taskCpu, taskMemoryMiB }));
    expect([config.taskCpu, config.taskMemoryMiB]).toEqual([
      Number(taskCpu),
      Number(taskMemoryMiB),
    ]);
  });

  test('the default memory is 2048 MiB, or the least a larger task allows', () => {
    const memory = (taskCpu: number) => loadGatewayConfig(ctx({ ...HTTP, taskCpu })).taskMemoryMiB;
    expect([256, 512, 1024, 2048, 4096].map(memory)).toEqual([2048, 2048, 2048, 4096, 8192]);
  });

  test.each([128, 1000, 8192, '1 vCPU', 1024.5, true])('rejects taskCpu=%p', (taskCpu) => {
    expect(() => loadGatewayConfig(ctx({ ...HTTP, taskCpu }))).toThrow(
      /taskCpu must be one of 256, 512, 1024, 2048, 4096/,
    );
  });

  test.each([
    [256, 256, /\(512, 1024, 2048\) for taskCpu=256/],
    // Fargate has no 1536 MiB size for 0.25 vCPU.
    [256, 1536, /for taskCpu=256/],
    [256, 4096, /for taskCpu=256/],
    [256, 768, /for taskCpu=256/],
    [512, 512, /from 1024 to 4096 in steps of 1024 for taskCpu=512/],
    [512, 1536, /for taskCpu=512/],
    [1024, 1024, /from 2048 to 8192 in steps of 1024 for taskCpu=1024/],
    [1024, 9216, /for taskCpu=1024/],
    [1024, 2500, /for taskCpu=1024/],
    [1024, 'lots', /for taskCpu=1024/],
    [2048, 2048, /from 4096 to 16384 in steps of 1024 for taskCpu=2048/],
    [4096, 4096, /from 8192 to 30720 in steps of 1024 for taskCpu=4096/],
    [4096, 31744, /for taskCpu=4096/],
  ])('rejects taskCpu=%p with taskMemoryMiB=%p', (taskCpu, taskMemoryMiB, message) => {
    expect(() => loadGatewayConfig(ctx({ ...HTTP, taskCpu, taskMemoryMiB }))).toThrow(message);
    expect(() => loadGatewayConfig(ctx({ ...HTTP, taskCpu, taskMemoryMiB }))).toThrow(
      /^taskMemoryMiB must be a Fargate memory size in MiB/,
    );
  });

  test.each(['0a1b2c3', '0000000', 'a'.repeat(40), '1.2.3', 'v1.2.3', '2.0.0-rc.1'])(
    'accepts imageTag=%s in the default repository',
    (imageTag) => {
      expect(loadGatewayConfig(ctx({ ...HTTP, imageTag })).image).toEqual({
        repository: 'afxm-llm-gateway/gateway',
        tag: imageTag,
      });
    },
  );

  test.each([
    'latest',
    'LATEST',
    'abc123',
    '0A1B2C3',
    'main',
    'a'.repeat(41),
    '1.2',
    'v1',
    '1.2.3-',
    'x:y',
  ])('rejects imageTag=%s', (imageTag) => {
    expect(() => loadGatewayConfig(ctx({ ...HTTP, imageTag }))).toThrow(
      /imageTag ".*" must be a git commit SHA \(7 to 40 hex digits\) or a version such as 1\.2\.3, and never "latest"/,
    );
  });

  test('reads imageRepository, which needs imageTag', () => {
    expect(
      loadGatewayConfig(ctx({ ...HTTP, imageTag: '0a1b2c3', imageRepository: 'team/llm.gateway' }))
        .image,
    ).toEqual({ repository: 'team/llm.gateway', tag: '0a1b2c3' });
    expect(() => loadGatewayConfig(ctx({ ...HTTP, imageRepository: 'team/gateway' }))).toThrow(
      /imageRepository needs imageTag/,
    );
    for (const imageRepository of [
      'Team/Gateway',
      '123456789012.dkr.ecr.eu-west-1.amazonaws.com/x:y',
      'team//gateway',
      '/gateway',
      'a',
    ]) {
      expect(() =>
        loadGatewayConfig(ctx({ ...HTTP, imageTag: '0a1b2c3', imageRepository })),
      ).toThrow(/imageRepository ".*" is not an Amazon ECR repository name/);
    }
  });

  test('reads the whole private POC shape', () => {
    const config = loadGatewayConfig(
      ctx({
        ...AUTH0,
        ...VPC,
        dbSubnetIds: 'subnet-0ccccccccccccccc3,subnet-0ddddddddddddddd4',
        dbSubnetAzs: 'eu-west-1a,eu-west-1b',
        allowedCidr: '10.20.0.0/16,172.16.0.0/12',
        adminCidr: '10.20.0.0/16,172.16.0.0/12',
        domainName: 'llm-gateway.example.com',
        additionalDomainNames: 'llm-dashboard.example.com',
        uiDomainName: 'llm-dashboard.example.com',
        hostedZone: 'example.com',
        hostedZoneId: ZONE_ID,
        certificateArn: CERTIFICATE_ARN,
        dbInstanceSize: 'micro',
        dbMultiAz: 'false',
        dbMaxAllocatedGb: '50',
        desiredCount: '1',
        maxCount: '3',
        logRetentionDays: '14',
        enableWaf: 'false',
        imageTag: '0000000',
      }),
    );
    expect(config).toEqual(
      expect.objectContaining({
        allowedCidrs: ['10.20.0.0/16', '172.16.0.0/12'],
        adminCidrs: ['10.20.0.0/16', '172.16.0.0/12'],
        internal: true,
        vpcEndpoints: false,
        uiAuth: 'sso',
        desiredCount: 1,
        maxCount: 3,
        dbInstanceSize: 'micro',
        dbMultiAz: false,
        dbMaxAllocatedGb: 50,
        logRetentionDays: 14,
        enableWaf: false,
        enableRedis: true,
        redisNodeType: 'cache.t4g.micro',
        image: { repository: 'afxm-llm-gateway/gateway', tag: '0000000' },
      }),
    );
  });
});

describe('optional features', () => {
  const base = { allowedCidr: '203.0.113.0/24', allowPlainHttp: 'true' };
  const load = (extra: Record<string, unknown>) =>
    loadGatewayConfig({ tryGetContext: (key: string) => ({ ...base, ...extra })[key] });

  test('all four are off unless asked for', () => {
    expect(load({})).toMatchObject({
      responseCacheTtlSeconds: 0,
      healthCheckIntervalSeconds: 0,
      enableGuardrail: false,
      enableRequestLog: false,
    });
    expect([
      MAX_RESPONSE_CACHE_TTL_SECONDS,
      MIN_HEALTH_CHECK_INTERVAL_SECONDS,
      MAX_HEALTH_CHECK_INTERVAL_SECONDS,
    ]).toEqual([3600, 300, 86400]);
  });

  test('the limits are the ones the container enforces (features.py)', () => {
    const source = fs.readFileSync(
      path.join(__dirname, '..', '..', 'docker', 'gateway', 'switchyard_gateway', 'features.py'),
      'utf8',
    );
    expect(source).toContain(
      `MAX_RESPONSE_CACHE_TTL_SECONDS = ${MAX_RESPONSE_CACHE_TTL_SECONDS}\n`,
    );
    expect(source).toContain(
      `MIN_HEALTH_CHECK_INTERVAL_SECONDS = ${MIN_HEALTH_CHECK_INTERVAL_SECONDS}\n`,
    );
    expect(source).toContain(
      `MAX_HEALTH_CHECK_INTERVAL_SECONDS = ${MAX_HEALTH_CHECK_INTERVAL_SECONDS}\n`,
    );
  });

  test.each([1, 60, '3600'])('accepts responseCacheTtlSeconds=%p', (value) => {
    expect(load({ responseCacheTtlSeconds: value }).responseCacheTtlSeconds).toBe(Number(value));
  });

  test.each([-1, 3601, 1.5, 'soon'])('rejects responseCacheTtlSeconds=%p', (value) => {
    expect(() => load({ responseCacheTtlSeconds: value })).toThrow(
      /responseCacheTtlSeconds must be an integer from 1 to 3600, or 0 for no response cache/,
    );
  });

  test('the response cache needs the shared cache', () => {
    expect(() => load({ responseCacheTtlSeconds: 60, enableRedis: 'false' })).toThrow(
      /responseCacheTtlSeconds needs the shared cache/,
    );
    expect(load({ responseCacheTtlSeconds: 0, enableRedis: 'false' }).enableRedis).toBe(false);
  });

  test.each([300, '3600', 86400])('accepts healthCheckIntervalSeconds=%p', (value) => {
    expect(load({ healthCheckIntervalSeconds: value }).healthCheckIntervalSeconds).toBe(
      Number(value),
    );
  });

  test.each([1, 299, 86401, 600.5, 'hourly'])('rejects healthCheckIntervalSeconds=%p', (value) => {
    expect(() => load({ healthCheckIntervalSeconds: value })).toThrow(
      /healthCheckIntervalSeconds must be an integer from 300 to 86400, or 0 for no background health check/,
    );
  });

  test('the guardrail and the request log are plain switches', () => {
    expect(load({ enableGuardrail: 'true', enableRequestLog: true })).toMatchObject({
      enableGuardrail: true,
      enableRequestLog: true,
    });
    expect(() => load({ enableGuardrail: 'yes' })).toThrow(/enableGuardrail must be true or false/);
    expect(() => load({ enableRequestLog: 1 })).toThrow(/enableRequestLog must be true or false/);
  });
});

describe('cache settings', () => {
  const base = { allowedCidr: '203.0.113.0/24', allowPlainHttp: 'true' };
  const load = (extra: Record<string, unknown>) =>
    loadGatewayConfig({ tryGetContext: (key: string) => ({ ...base, ...extra })[key] });

  test('the cache is on with one cache.t4g.micro node unless told otherwise', () => {
    expect(load({})).toMatchObject({ enableRedis: true, redisNodeType: 'cache.t4g.micro' });
    expect(load({ enableRedis: 'false' }).enableRedis).toBe(false);
    expect(load({ redisNodeType: 'cache.t4g.small' }).redisNodeType).toBe('cache.t4g.small');
  });

  test.each(['t4g.micro', 'cache.t4g', 'db.t4g.micro', 'cache.T4G.micro'])(
    'refuses redisNodeType=%s',
    (redisNodeType) => {
      expect(() => load({ redisNodeType })).toThrow(/not a cache node type/);
    },
  );
});

describe('loadGatewayConfig: the VPC the stack creates', () => {
  const TGW = { transitGatewayId: 'tgw-0123456789abcdef0', transitGatewayCidrs: '172.16.0.0/12' };
  const created = (values: Record<string, unknown> = {}) =>
    loadGatewayConfig(ctx({ ...HTTPS, ...values })).createdVpc;

  test('is the default: 10.0.0.0/16, no transit gateway, no private zone', () => {
    expect(created()).toEqual({ cidr: '10.0.0.0/16', privateDns: false });
    expect(loadGatewayConfig(ctx(HTTPS)).vpc).toBeUndefined();
  });

  test('vpcCidr without vpcId is the CIDR of the new VPC', () => {
    expect(created({ vpcCidr: '10.20.0.0/20' })?.cidr).toBe('10.20.0.0/20');
    expect(created({ vpcCidr: '10.20.0.0/21' })?.cidr).toBe('10.20.0.0/21');
  });

  test.each([
    ['10.20.0.0/22', /from \/16 to \/21/],
    ['10.20.1.0/20', /first address of a block/],
    ['10.20.0.0/15', /must be the IPv4 CIDR of the VPC/],
    ['not-a-cidr', /must be the IPv4 CIDR of the VPC/],
  ])('rejects vpcCidr %s for a new VPC', (vpcCidr, message) => {
    expect(() => created({ vpcCidr })).toThrow(message);
    expect(() => created({ vpcCidr })).toThrow(ConfigValidationError);
  });

  test('an existing VPC has no created VPC', () => {
    const config = loadGatewayConfig(
      ctx({
        ...HTTPS,
        vpcId: 'vpc-0123456789abcdef0',
        vpcCidr: '10.0.0.0/16',
        privateSubnetIds: 'subnet-0123456789abcdef0,subnet-0123456789abcdef1',
        privateSubnetAzs: 'eu-west-1a,eu-west-1b',
        internal: 'true',
      }),
    );
    expect(config.createdVpc).toBeUndefined();
    expect(config.vpc?.vpcId).toBe('vpc-0123456789abcdef0');
  });

  test('a transit gateway: attached first, routed once transitGatewayRoutes=true', () => {
    expect(created({ vpcCidr: '10.20.0.0/20', ...TGW })?.transitGateway).toEqual({
      transitGatewayId: 'tgw-0123456789abcdef0',
      cidrs: ['172.16.0.0/12'],
      routes: false,
    });
    expect(
      created({
        vpcCidr: '10.20.0.0/20',
        ...TGW,
        transitGatewayCidrs: '172.16.0.0/12, 192.168.10.0/24',
        transitGatewayRoutes: 'true',
      })?.transitGateway,
    ).toEqual({
      transitGatewayId: 'tgw-0123456789abcdef0',
      cidrs: ['172.16.0.0/12', '192.168.10.0/24'],
      routes: true,
    });
  });

  test.each([
    // The route that broke Vertex AI in the first POC: it holds public addresses.
    ['172.0.0.0/8'],
    ['172.217.0.0/16'],
    ['172.32.0.0/16'],
    ['11.0.0.0/8'],
    ['192.169.0.0/16'],
    ['8.8.8.0/24'],
  ])('refuses a route to the transit gateway for the public range %s', (cidr) => {
    expect(() => created({ ...TGW, transitGatewayCidrs: cidr })).toThrow(
      /not inside the private address space/,
    );
  });

  test.each([['10.0.0.0/8'], ['172.16.0.0/12'], ['192.168.0.0/16'], ['10.50.0.0/16']])(
    'accepts the private range %s behind the transit gateway',
    (cidr) => {
      expect(
        created({ vpcCidr: '100.64.0.0/20', ...TGW, transitGatewayCidrs: cidr })?.transitGateway
          ?.cidrs,
      ).toEqual([cidr]);
    },
  );

  test('refuses a world-open route, a range that holds the VPC, and half a setting', () => {
    expect(() => created({ ...TGW, transitGatewayCidrs: '0.0.0.0/0' })).toThrow(
      ConfigValidationError,
    );
    expect(() =>
      created({ vpcCidr: '10.20.0.0/20', ...TGW, transitGatewayCidrs: '10.0.0.0/8' }),
    ).toThrow(/overlaps vpcCidr 10\.20\.0\.0\/20/);
    expect(() => created({ transitGatewayId: TGW.transitGatewayId })).toThrow(
      /needs transitGatewayCidrs/,
    );
    expect(() => created({ transitGatewayCidrs: '172.16.0.0/12' })).toThrow(
      /need transitGatewayId/,
    );
    expect(() => created({ transitGatewayRoutes: 'true' })).toThrow(/need transitGatewayId/);
    expect(() => created({ ...TGW, transitGatewayId: 'tgw-xyz' })).toThrow(
      /not a transit gateway ID/,
    );
  });

  test('privateDns needs a domain name', () => {
    expect(created({ privateDns: 'true' })?.privateDns).toBe(true);
    expect(() => loadGatewayConfig(ctx({ ...HTTP, privateDns: 'true' }))).toThrow(
      /privateDns needs domainName/,
    );
  });

  test.each(['transitGatewayId', 'transitGatewayCidrs', 'transitGatewayRoutes', 'privateDns'])(
    '%s cannot be combined with an existing VPC',
    (key) => {
      expect(() =>
        loadGatewayConfig(
          ctx({
            ...HTTPS,
            vpcId: 'vpc-0123456789abcdef0',
            vpcCidr: '10.0.0.0/16',
            privateSubnetIds: 'subnet-0123456789abcdef0,subnet-0123456789abcdef1',
            privateSubnetAzs: 'eu-west-1a,eu-west-1b',
            internal: 'true',
            [key]: key === 'transitGatewayId' ? TGW.transitGatewayId : 'true',
          }),
        ),
      ).toThrow(/cannot be combined with vpcId/);
    },
  );
});

describe('loadGatewayConfig: database from a snapshot', () => {
  test('is unset by default', () => {
    expect(loadGatewayConfig(ctx(HTTPS)).dbSnapshotId).toBeUndefined();
  });

  test.each([
    'afxm-llm-gateway-poc-move-20261211',
    'rds:afxm-llm-gateway-poc-2026-12-10-03-07',
    'arn:aws:rds:eu-west-1:123456789012:snapshot:afxm-llm-gateway-poc-move',
  ])('accepts %s', (dbSnapshotId) => {
    expect(loadGatewayConfig(ctx({ ...HTTPS, dbSnapshotId })).dbSnapshotId).toBe(dbSnapshotId);
  });

  test.each(['snap-0123456789abcdef0 x', '-leading', 'two--hyphens', 'trailing-', 'a b'])(
    'rejects %p',
    (dbSnapshotId) => {
      expect(() => loadGatewayConfig(ctx({ ...HTTPS, dbSnapshotId }))).toThrow(
        /not a DB snapshot name or ARN/,
      );
    },
  );
});

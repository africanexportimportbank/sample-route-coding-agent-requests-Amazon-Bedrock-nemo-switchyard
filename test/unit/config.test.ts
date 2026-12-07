import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ConfigValidationError,
  DEFAULT_REGION,
  loadGatewayConfig,
  MAX_OCR_FILE_MB,
  MIN_TASKS,
  validateAllowedCidr,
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
  allowedCidr: '203.0.113.0/24',
  adminCidr: '203.0.113.0/24',
  desiredCount: 2,
  maxCount: 6,
  dbMultiAz: true,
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
      routingProfile: 'random',
      envName: 'uat',
      region: 'eu-central-1',
      allowedCidr: '203.0.113.0/24',
      adminCidr: '203.0.113.16/28',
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
    expect(loadGatewayConfig(ctx(HTTP)).adminCidr).toBe('203.0.113.0/24');
    expect(loadGatewayConfig(ctx({ ...HTTP, adminCidr: '' })).adminCidr).toBe('203.0.113.0/24');
    expect(loadGatewayConfig(ctx({ ...HTTP, adminCidr: ' 198.51.100.7/32 ' })).adminCidr).toBe(
      '198.51.100.7/32',
    );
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
  test('runs at least two tasks, one per Availability Zone', () => {
    expect(MIN_TASKS).toBe(2);
    expect(loadGatewayConfig(ctx(HTTP)).desiredCount).toBe(2);
    expect(loadGatewayConfig(ctx({ ...HTTP, desiredCount: 4 })).desiredCount).toBe(4);
  });

  test.each([1, '1', 0, -1, 2.5, 'two', '0', true])('rejects desiredCount %p', (value) => {
    expect(() => loadGatewayConfig(ctx({ ...HTTP, desiredCount: value }))).toThrow(
      /desiredCount must be an integer >= 2/,
    );
  });

  test('maxCount defaults to six, or to desiredCount when that is larger', () => {
    expect(loadGatewayConfig(ctx(HTTP)).maxCount).toBe(6);
    expect(loadGatewayConfig(ctx({ ...HTTP, desiredCount: 8 })).maxCount).toBe(8);
    expect(loadGatewayConfig(ctx({ ...HTTP, desiredCount: 3, maxCount: 3 })).maxCount).toBe(3);
  });

  test.each([
    { maxCount: 1 },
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
    expect(config.desiredCount).toBeGreaterThanOrEqual(MIN_TASKS);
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

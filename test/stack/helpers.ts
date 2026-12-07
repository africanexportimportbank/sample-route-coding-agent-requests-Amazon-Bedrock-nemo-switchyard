import type { GatewayConfig } from '../../lib/config';

export const ACCOUNT = '123456789012';
export const REGION = 'eu-west-1';
export const CERTIFICATE_ARN =
  'arn:aws:acm:eu-west-1:123456789012:certificate/11111111-2222-3333-4444-555555555555';

/** Pre-seeded Route 53 lookup so the hosted-zone variant synthesizes offline. */
export const HOSTED_ZONE_CONTEXT = {
  [`hosted-zone:account=${ACCOUNT}:domainName=example.com:region=${REGION}`]: {
    Id: '/hostedzone/Z0000000000000000000A',
    Name: 'example.com.',
  },
};

export const AUTH0 = {
  issuer: 'https://id.example.com',
  tenantDomain: 'tenant.eu.auth0.com',
  adminRole: 'LLM_GATEWAY_ADMIN',
  secretName: 'afxm-llm-gateway/test/auth0',
};

const common = {
  envName: 'test',
  region: REGION,
  allowedCidr: '203.0.113.0/24',
  adminCidr: '203.0.113.16/28',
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
} satisfies Partial<GatewayConfig>;

/** Plain HTTP, only by the explicit opt-in; the Admin UI signs in with a password. */
export const httpConfig: GatewayConfig = { ...common, uiAuth: 'password', allowPlainHttp: true };

/** HTTPS with a certificate and DNS record the stack creates; Auth0 sign-in. */
export const httpsConfig: GatewayConfig = {
  ...common,
  uiAuth: 'sso',
  auth0: AUTH0,
  domainName: 'llm-gateway.example.com',
  hostedZone: 'example.com',
};

/** HTTPS with an existing ACM certificate and no Route 53 hosted zone. */
export const certArnConfig: GatewayConfig = {
  ...common,
  uiAuth: 'sso',
  auth0: AUTH0,
  domainName: 'llm-gateway.example.com',
  certificateArn: CERTIFICATE_ARN,
};

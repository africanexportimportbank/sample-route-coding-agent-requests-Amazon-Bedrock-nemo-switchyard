import type { GatewayConfig, LensConfig } from '../../lib/config';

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
  allowedCidrs: ['203.0.113.0/24'],
  adminCidrs: ['203.0.113.16/28'],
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
  enableRedis: false,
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

export const HOSTED_ZONE_ID = 'Z0123456789ABCDEFGHIJ';
export const VPC_ID = 'vpc-0123456789abcdef0';
export const PRIVATE_SUBNETS = [
  { subnetId: 'subnet-0aaaaaaaaaaaaaaa1', availabilityZone: 'eu-west-1a' },
  { subnetId: 'subnet-0bbbbbbbbbbbbbbb2', availabilityZone: 'eu-west-1b' },
];
export const DB_SUBNETS = [
  { subnetId: 'subnet-0ccccccccccccccc3', availabilityZone: 'eu-west-1a' },
  { subnetId: 'subnet-0ddddddddddddddd4', availabilityZone: 'eu-west-1b' },
];

/**
 * The private, low-cost POC: an existing VPC, an internal load balancer, an
 * imported hosted zone with a reused certificate and two names, one task, the
 * smallest database, no web ACL, and the image from the Amazon ECR repository.
 */
export const pocConfig: GatewayConfig = {
  ...common,
  uiAuth: 'sso',
  auth0: AUTH0,
  allowedCidrs: ['10.20.0.0/16', '172.16.0.0/12'],
  adminCidrs: ['10.20.0.0/16', '172.16.0.0/12'],
  vpc: {
    vpcId: VPC_ID,
    vpcCidr: '10.20.0.0/16',
    privateSubnets: PRIVATE_SUBNETS,
    dbSubnets: DB_SUBNETS,
  },
  vpcEndpoints: false,
  internal: true,
  domainName: 'llm-gateway.example.com',
  additionalDomainNames: ['llm-dashboard.example.com'],
  uiDomainName: 'llm-dashboard.example.com',
  hostedZone: 'example.com',
  hostedZoneId: HOSTED_ZONE_ID,
  certificateArn: CERTIFICATE_ARN,
  desiredCount: 1,
  maxCount: 3,
  dbMultiAz: false,
  dbInstanceSize: 'micro',
  dbMaxAllocatedGb: 50,
  logRetentionDays: 14,
  enableWaf: false,
  enableRedis: true,
  image: { repository: 'afxm-llm-gateway/gateway', tag: '0a1b2c3' },
};

export const INTERNET_GATEWAY_ID = 'igw-0123456789abcdef0';
export const EGRESS = {
  privateSubnets: [
    { cidr: '10.20.192.0/24', availabilityZone: 'eu-west-1a' },
    { cidr: '10.20.193.0/24', availabilityZone: 'eu-west-1b' },
  ],
  publicSubnet: { cidr: '10.20.194.0/28', availabilityZone: 'eu-west-1a' },
  internetGatewayId: INTERNET_GATEWAY_ID,
};

/** The POC with the gateway's own task subnets and NAT gateway in the existing VPC. */
export const pocEgressConfig: GatewayConfig = {
  ...pocConfig,
  vpc: { ...pocConfig.vpc!, egress: EGRESS },
};

/** The same context as `-c` values, for loadGatewayConfig and bin/app.ts. */
export const POC_CONTEXT: Record<string, string> = {
  vpcId: VPC_ID,
  vpcCidr: '10.20.0.0/16',
  privateSubnetIds: PRIVATE_SUBNETS.map((s) => s.subnetId).join(','),
  privateSubnetAzs: PRIVATE_SUBNETS.map((s) => s.availabilityZone).join(','),
  dbSubnetIds: DB_SUBNETS.map((s) => s.subnetId).join(','),
  dbSubnetAzs: DB_SUBNETS.map((s) => s.availabilityZone).join(','),
  internal: 'true',
  allowedCidr: '10.20.0.0/16,172.16.0.0/12',
  adminCidr: '10.20.0.0/16,172.16.0.0/12',
  domainName: 'llm-gateway.example.com',
  additionalDomainNames: 'llm-dashboard.example.com',
  uiDomainName: 'llm-dashboard.example.com',
  hostedZone: 'example.com',
  hostedZoneId: HOSTED_ZONE_ID,
  certificateArn: CERTIFICATE_ARN,
  dbInstanceSize: 'micro',
  dbMultiAz: 'false',
  dbMaxAllocatedGb: '50',
  desiredCount: '1',
  maxCount: '3',
  logRetentionDays: '14',
  enableWaf: 'false',
  imageTag: '0a1b2c3',
};

/** LiteLLM Lens with its defaults: no agent traces, 14 days, one t4g.large. */
export const lensConfig: LensConfig = {
  storeContent: false,
  retentionDays: 14,
  instanceType: 't4g.large',
  amiId: 'ami-0123456789abcdef0',
  dataVolumeGb: 30,
};

export const TRANSIT_GATEWAY_ID = 'tgw-0123456789abcdef0';
/**
 * The POC in a VPC of its own: a VPC the stack creates and attaches to the
 * transit gateway the VPN is behind, an internal load balancer, private zones
 * for its two names, Lens, and the database restored from a snapshot.
 */
export const ownVpcConfig: GatewayConfig = {
  ...common,
  uiAuth: 'sso',
  auth0: AUTH0,
  allowedCidrs: ['172.16.0.0/12'],
  adminCidrs: ['172.16.0.0/12'],
  createdVpc: {
    cidr: '10.30.0.0/20',
    transitGateway: {
      transitGatewayId: TRANSIT_GATEWAY_ID,
      cidrs: ['172.16.0.0/12', '192.168.10.0/24'],
      routes: true,
    },
    privateDns: true,
  },
  vpcEndpoints: false,
  internal: true,
  domainName: 'llm-gateway.example.com',
  additionalDomainNames: ['llm-dashboard.example.com'],
  uiDomainName: 'llm-dashboard.example.com',
  certificateArn: CERTIFICATE_ARN,
  desiredCount: 1,
  maxCount: 3,
  dbMultiAz: false,
  dbInstanceSize: 'micro',
  dbMaxAllocatedGb: 50,
  dbSnapshotId: 'afxm-llm-gateway-poc-move',
  logRetentionDays: 14,
  enableWaf: false,
  enableRedis: true,
  image: { repository: 'afxm-llm-gateway/gateway', tag: '0a1b2c3' },
  lens: lensConfig,
};

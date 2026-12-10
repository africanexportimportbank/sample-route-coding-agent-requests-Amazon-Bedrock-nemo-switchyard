import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { bedrockInvokeGrant } from '../../lib/bedrock-policy';
import { loadGatewayConfig } from '../../lib/config';
import { GatewayStack } from '../../lib/gateway-stack';
import { CATALOG_PATH, loadLiteLLMConfig } from '../../lib/routing-config';
import { RegistryStack } from '../../lib/registry-stack';
import { ACCOUNT, CERTIFICATE_ARN, HOSTED_ZONE_CONTEXT, POC_CONTEXT, REGION } from './helpers';

const ROOT = path.resolve(__dirname, '..', '..');

/** The feature flags and defaults that `cdk synth` reads from cdk.json. */
const CDK_JSON_CONTEXT = (
  JSON.parse(fs.readFileSync(path.join(ROOT, 'cdk.json'), 'utf8')) as {
    context: Record<string, unknown>;
  }
).context;
const ENV_NAME = String(CDK_JSON_CONTEXT.envName);
const STACK_NAME = `AfxmLlmGateway-${ENV_NAME}`;

/** The `-c` values a reader passes to `cdk deploy`. */
const variants: Record<string, Record<string, string>> = {
  'http-optin': { allowedCidr: '203.0.113.0/24', allowPlainHttp: 'true' },
  https: {
    allowedCidr: '203.0.113.0/24',
    adminCidr: '203.0.113.16/28',
    domainName: 'llm-gateway.example.com',
    hostedZone: 'example.com',
  },
  'https-certarn': {
    allowedCidr: '203.0.113.0/24',
    domainName: 'llm-gateway.example.com',
    certificateArn: CERTIFICATE_ARN,
  },
  'https-password': {
    allowedCidr: '203.0.113.0/24',
    domainName: 'llm-gateway.example.com',
    certificateArn: CERTIFICATE_ARN,
    uiAuth: 'password',
    routingProfile: 'random',
    alarmEmail: 'ops@example.com',
  },
  // The private, low-cost POC: existing VPC, internal load balancer, image from Amazon ECR.
  'poc-existing-vpc': POC_CONTEXT,
  'existing-vpc-endpoints': { ...POC_CONTEXT, vpcEndpoints: 'true', enableWaf: 'true' },
};

interface ValidationReport {
  pluginReports?: {
    pluginName?: string;
    violations?: { ruleName: string; description?: string }[];
  }[];
}

interface PolicyStatement {
  Sid?: string;
  Action: string | string[];
  Resource: unknown;
  Condition?: Record<string, Record<string, unknown>>;
}

interface TemplateJson {
  Description?: string;
  Resources: Record<string, { Type: string; Properties?: Record<string, unknown> }>;
  Outputs: Record<string, { Value: unknown }>;
}

/**
 * test/stack/cdk-nag.test.ts builds the stack without cdk.json. This suite
 * builds the app the way bin/app.ts does, with the cdk.json context that
 * `cdk synth` loads, so cdk-nag checks the template readers deploy. That
 * context enables @aws-cdk/core:enablePartitionLiterals, which renders ARNs
 * with a literal partition instead of the AWS::Partition token.
 */
describe.each(Object.entries(variants))('cdk-nag AwsSolutions on the app (%s)', (_name, cli) => {
  let outdir: string;
  let synthError: unknown;
  let missing: unknown[];
  let awsSolutionsReports: NonNullable<ValidationReport['pluginReports']>;
  let template: TemplateJson;

  beforeAll(() => {
    outdir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdk-nag-app-'));
    const app = new cdk.App({
      outdir,
      context: { ...CDK_JSON_CONTEXT, ...HOSTED_ZONE_CONTEXT, ...cli },
    });
    const config = loadGatewayConfig(app.node);
    const stack = new GatewayStack(app, `AfxmLlmGateway-${config.envName}`, {
      config,
      env: { account: ACCOUNT, region: config.region },
      modelOverrideEnv: {},
    });
    const registry = new RegistryStack(app, `AfxmLlmGatewayRegistry-${config.envName}`, {
      envName: config.envName,
      env: { account: ACCOUNT, region: config.region },
    });
    for (const tagged of [stack, registry]) {
      cdk.Tags.of(tagged).add('Project', 'afxm-llm-gateway');
      cdk.Tags.of(tagged).add('Environment', config.envName);
      cdk.Tags.of(tagged).add('Env', config.envName);
    }
    cdk.Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));

    try {
      missing = app.synth().manifest.missing ?? [];
    } catch (error) {
      synthError = error;
    }

    const reportPath = path.join(outdir, 'validation-report.json');
    const report = fs.existsSync(reportPath)
      ? (JSON.parse(fs.readFileSync(reportPath, 'utf8')) as ValidationReport)
      : {};
    awsSolutionsReports = (report.pluginReports ?? []).filter(
      (p) => p.pluginName === 'AwsSolutions',
    );
    template = JSON.parse(
      fs.readFileSync(path.join(outdir, `${STACK_NAME}.template.json`), 'utf8'),
    ) as TemplateJson;
  });

  afterAll(() => {
    fs.rmSync(outdir, { recursive: true, force: true });
  });

  test('synthesizes without throwing and without a context lookup', () => {
    expect(synthError).toBeUndefined();
    // No Availability Zone lookup is seeded: the stack names its two zones.
    expect(missing).toEqual([]);
  });

  // The report omits a plugin with no violations, so an empty list is a pass.
  test('leaves no unacknowledged AwsSolutions finding', () => {
    const violations = awsSolutionsReports
      .flatMap((p) => p.violations ?? [])
      .map((v) => `${v.ruleName}: ${v.description ?? ''}`);
    expect(violations).toEqual([]);
  });

  test('renders the Bedrock resources with a literal partition', () => {
    const statements = Object.values(template.Resources)
      .filter((r) => r.Type === 'AWS::IAM::Policy')
      .flatMap((r) => (r.Properties?.PolicyDocument as { Statement: PolicyStatement[] }).Statement)
      .filter((s) => [s.Action].flat().includes('bedrock:InvokeModel'));
    expect(statements.map((s) => s.Sid)).toEqual([
      'InvokeCatalogInferenceProfiles',
      'InvokeModelsThroughCatalogProfilesOnly',
      'InvokeCatalogModels',
    ]);
    const [profiles, models, direct] = statements;
    const condition = models.Condition?.['ForAnyValue:StringLike']['bedrock:InferenceProfileArn'];
    for (const resource of [
      profiles.Resource,
      models.Resource,
      direct.Resource,
      condition,
    ].flat()) {
      expect(typeof resource).toBe('string');
    }

    const expected = bedrockInvokeGrant(
      // Gemini runs on Vertex AI and needs no AWS permission.
      loadLiteLLMConfig(CATALOG_PATH, {})
        .models.map((m) => m.model)
        .filter((model) => model.startsWith('bedrock/')),
      REGION,
      ACCOUNT,
      'aws',
    );
    expect(expected.profileModelArns).toContainEqual(
      expect.stringMatching(/^arn:aws:bedrock:eu-\*::foundation-model\/[^*]+\*$/),
    );
    expect(direct.Resource).toEqual(expected.directModelArns);
    expect(profiles.Resource).toEqual(expected.profileArns);
    expect(models.Resource).toEqual(expected.profileModelArns);
    expect(condition).toEqual(expected.profileArns);
  });

  test('signs admins in the way the listener allows', () => {
    const types = Object.values(template.Resources).map((r) => r.Type);
    const sso = cli.uiAuth !== 'password' && cli.allowPlainHttp !== 'true';
    expect(JSON.stringify(template).includes('GENERIC_CLIENT_SECRET')).toBe(sso);
    expect('UiLoginSecretArn' in template.Outputs).toBe(!sso);
    // The master key, the database user, and the Gemini key placeholder, plus
    // the generated UI login.
    expect(types.filter((t) => t === 'AWS::SecretsManager::Secret')).toHaveLength(sso ? 4 : 5); // the cache token is the extra one
    if (sso) {
      // The Auth0 tenant from cdk.json; the client secret stays in Secrets Manager.
      expect(JSON.stringify(template)).toContain(
        `${String(CDK_JSON_CONTEXT.auth0Issuer)}/oauth/token`,
      );
      expect(JSON.stringify(template)).toContain(
        `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:afxm-llm-gateway/${ENV_NAME}/auth0:client_secret::`,
      );
    }
  });

  test('tags every resource that takes tags with the project and the environment', () => {
    const tagged = Object.entries(template.Resources).filter(
      ([, r]) => r.Properties?.Tags !== undefined,
    );
    expect(tagged.length).toBeGreaterThan(cli.vpcId ? 20 : 30);
    for (const [id, resource] of tagged) {
      const tags = resource.Properties?.Tags;
      const map = Array.isArray(tags)
        ? Object.fromEntries(
            (tags as { Key: string; Value: string }[]).map((t) => [t.Key, t.Value]),
          )
        : (tags as Record<string, string>);
      expect([id, map]).toEqual([
        id,
        expect.objectContaining({
          Project: 'afxm-llm-gateway',
          Environment: ENV_NAME,
          Env: ENV_NAME,
        }),
      ]);
    }
    const types = new Set(tagged.map(([, r]) => r.Type));
    for (const type of [
      'AWS::KMS::Key',
      ...(cli.vpcId ? [] : ['AWS::EC2::VPC']),
      'AWS::RDS::DBInstance',
      'AWS::SecretsManager::Secret',
      'AWS::ECS::Service',
      'AWS::ECS::TaskDefinition',
      'AWS::ElasticLoadBalancingV2::LoadBalancer',
      'AWS::Logs::LogGroup',
      'AWS::SSM::Parameter',
      'AWS::SNS::Topic',
      'AWS::S3::Bucket',
      ...(cli.enableWaf === 'false' ? [] : ['AWS::WAFv2::WebACL']),
    ]) {
      expect(types).toContain(type);
    }
  });
});

/**
 * bin/app.ts itself, run the way the CDK CLI runs it: context in
 * CDK_CONTEXT_JSON, output in CDK_OUTDIR. Nothing here calls AWS; the CLI is
 * what resolves lookups and deploys.
 */
describe('bin/app.ts', () => {
  const outdirs: string[] = [];
  const run = (context: Record<string, unknown>, env: Record<string, string> = {}) => {
    const outdir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdk-app-'));
    outdirs.push(outdir);
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'bin/app.ts'], {
      cwd: ROOT,
      encoding: 'utf8',
      // A bare environment: no AWS credentials, profile, or GATEWAY_MODEL_* variable.
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        TMPDIR: os.tmpdir(),
        CDK_CONTEXT_JSON: JSON.stringify({ ...CDK_JSON_CONTEXT, ...context }),
        CDK_OUTDIR: outdir,
        CDK_DEFAULT_ACCOUNT: ACCOUNT,
        ...env,
      },
    });
    const stacks = fs
      .readdirSync(outdir)
      .filter((file) => file.endsWith('.template.json'))
      .map((file) => file.replace(/\.template\.json$/, ''));
    const manifestPath = path.join(outdir, 'manifest.json');
    const manifest = fs.existsSync(manifestPath)
      ? (JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
          missing?: unknown[];
          artifacts: Record<string, { type: string; environment?: string }>;
        })
      : undefined;
    const template = (name: string) =>
      JSON.parse(
        fs.readFileSync(path.join(outdir, `${name}.template.json`), 'utf8'),
      ) as TemplateJson;
    return { ...result, stacks, manifest, template, outdir };
  };

  afterAll(() => {
    for (const outdir of outdirs) fs.rmSync(outdir, { recursive: true, force: true });
  });

  test('names the stack after the environment, in the configured EU Region, with tags', () => {
    const app = run(
      { ...variants['http-optin'], envName: 'uat' },
      // The caller's default Region is not where the stack goes.
      { CDK_DEFAULT_REGION: 'us-east-1', AWS_REGION: 'us-east-1' },
    );
    expect(app.status).toBe(0);
    expect(app.stacks).toEqual(['AfxmLlmGateway-uat', 'AfxmLlmGatewayRegistry-uat']);
    expect(app.manifest?.artifacts['AfxmLlmGatewayRegistry-uat'].environment).toBe(
      `aws://${ACCOUNT}/eu-west-1`,
    );
    expect(app.manifest?.missing ?? []).toEqual([]);
    expect(app.manifest?.artifacts['AfxmLlmGateway-uat'].environment).toBe(
      `aws://${ACCOUNT}/eu-west-1`,
    );
    const template = app.template('AfxmLlmGateway-uat');
    expect(template.Description).toMatch(/Afreximbank LLM gateway/);
    const key = Object.values(template.Resources).find((r) => r.Type === 'AWS::KMS::Key');
    const tags = [
      { Key: 'Env', Value: 'uat' },
      { Key: 'Environment', Value: 'uat' },
      { Key: 'Project', Value: 'afxm-llm-gateway' },
    ];
    expect(key?.Properties?.Tags).toEqual(tags);
    const repository = Object.values(app.template('AfxmLlmGatewayRegistry-uat').Resources).find(
      (r) => r.Type === 'AWS::ECR::Repository',
    );
    expect(repository?.Properties?.Tags).toEqual(tags);
    const names = Object.values(template.Resources)
      .filter((r) => r.Type === 'AWS::SSM::Parameter')
      .map((r) => String(r.Properties?.Name));
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(name).toMatch(/^\/afxm-llm-gateway\/uat\//);
    // The plain-HTTP warning reaches the person who runs synth.
    expect(app.stderr + app.stdout).toMatch(/plain HTTP/);
  }, 60_000);

  test('honors -c region and the STACK_NAME variable', () => {
    const app = run(
      { ...variants['http-optin'], region: 'eu-central-1' },
      { STACK_NAME: 'LlmGatewayFrankfurt' },
    );
    expect(app.status).toBe(0);
    // STACK_NAME renames the gateway stack; the registry stack follows the environment.
    expect(app.stacks).toEqual(['AfxmLlmGatewayRegistry-poc', 'LlmGatewayFrankfurt']);
    expect(app.manifest?.artifacts.LlmGatewayFrankfurt.environment).toBe(
      `aws://${ACCOUNT}/eu-central-1`,
    );
    expect(JSON.stringify(app.template('LlmGatewayFrankfurt'))).toContain(
      `arn:aws:bedrock:eu-central-1:${ACCOUNT}:inference-profile/eu.anthropic.claude-*`,
    );
  }, 60_000);

  test('synthesizes the private POC shape offline: existing VPC, registry image, no lookup', () => {
    const app = run(POC_CONTEXT);
    expect(app.status).toBe(0);
    expect(app.stacks).toEqual(['AfxmLlmGateway-poc', 'AfxmLlmGatewayRegistry-poc']);
    expect(app.manifest?.missing ?? []).toEqual([]);
    // No image asset: the task runs the tag in the registry stack's repository.
    const assetManifests = fs.readdirSync(app.outdir).filter((f) => f.endsWith('.assets.json'));
    expect(assetManifests).toHaveLength(2);
    for (const file of assetManifests) {
      const manifest = JSON.parse(fs.readFileSync(path.join(app.outdir, file), 'utf8')) as {
        dockerImages?: Record<string, unknown>;
      };
      expect(manifest.dockerImages ?? {}).toEqual({});
    }
    const template = app.template('AfxmLlmGateway-poc');
    const types = Object.values(template.Resources).map((r) => r.Type);
    expect(types.filter((t) => t.startsWith('AWS::EC2::') && !/SecurityGroup/.test(t))).toEqual([]);
    expect(JSON.stringify(template)).toContain('/afxm-llm-gateway/gateway:0a1b2c3');
    expect(app.stderr + app.stdout).toMatch(/desiredCount=1/);
    expect(app.stderr + app.stdout).toMatch(/enableWaf=false/);
    expect(app.stderr + app.stdout).not.toMatch(/routeTableId/);
  }, 60_000);

  test.each([
    ['no allowedCidr', {}, /Configuration error: allowedCidr is required/],
    ['a world-open allowedCidr', { allowedCidr: '0.0.0.0/0' }, /whole internet/],
    ['no listener choice', { allowedCidr: '203.0.113.0/24' }, /No HTTPS settings were given/],
    [
      'a Region outside the EU',
      { ...variants['http-optin'], region: 'us-east-1' },
      /must be an EU Region/,
    ],
    ['no task', { ...variants['http-optin'], desiredCount: '0' }, /desiredCount must be/],
    [
      'an existing VPC without internal=true',
      { ...POC_CONTEXT, internal: 'false' },
      /vpcId needs -c internal=true/,
    ],
    ['the image tag latest', { ...variants['http-optin'], imageTag: 'latest' }, /never "latest"/],
  ])(
    'fails closed with %s: exit 1, a message, and no template',
    (_name, context, message) => {
      const app = run(context);
      expect(app.status).toBe(1);
      expect(app.stderr).toMatch(message);
      expect(app.stacks).toEqual([]);
    },
    60_000,
  );
});

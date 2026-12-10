import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import type { GatewayConfig } from '../../lib/config';
import { GatewayStack } from '../../lib/gateway-stack';
import { RegistryStack } from '../../lib/registry-stack';
import {
  ACCOUNT,
  certArnConfig,
  HOSTED_ZONE_CONTEXT,
  httpConfig,
  httpsConfig,
  lensConfig,
  pocConfig,
  pocEgressConfig,
  REGION,
} from './helpers';

const configs: Record<string, GatewayConfig> = {
  'http-optin': httpConfig,
  https: { ...httpsConfig, cpuArchitecture: 'x86_64', dbMultiAz: false },
  'https-certarn': certArnConfig,
  'poc-existing-vpc': pocConfig,
  'poc-own-egress': pocEgressConfig,
  'own-egress-endpoints': { ...pocEgressConfig, vpcEndpoints: true, enableWaf: true },
  'existing-vpc-endpoints': { ...pocConfig, vpcEndpoints: true, desiredCount: 2, enableWaf: true },
  'internal-new-vpc': { ...certArnConfig, internal: true, vpcEndpoints: false },
  'optional-features': {
    ...httpsConfig,
    enableRedis: true,
    responseCacheTtlSeconds: 60,
    healthCheckIntervalSeconds: 3600,
    enableGuardrail: true,
    enableRequestLog: true,
  },
  lens: { ...httpsConfig, lens: lensConfig },
  'lens-http-content': { ...httpConfig, lens: { ...lensConfig, storeContent: true } },
  'lens-poc-own-egress': {
    ...pocEgressConfig,
    lens: { ...lensConfig, dataSnapshotId: 'snap-0123456789abcdef0' },
  },
};

interface ValidationReport {
  pluginReports?: {
    pluginName?: string;
    violations?: { ruleName: string; severity?: string; description?: string }[];
  }[];
}

/**
 * cdk-nag v3 plugs into CDK's policy validation framework: `app.synth()` throws
 * when any unacknowledged finding remains, and the details land in
 * validation-report.json inside the cloud assembly.
 */
describe.each(Object.entries(configs))('cdk-nag AwsSolutions (%s)', (_name, config) => {
  test('synthesizes with no unacknowledged findings', () => {
    const outdir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdk-nag-'));
    const app = new cdk.App({ outdir, context: HOSTED_ZONE_CONTEXT });
    new GatewayStack(app, 'NagStack', { config, env: { account: ACCOUNT, region: REGION } });
    new RegistryStack(app, 'NagRegistry', {
      envName: config.envName,
      lens: config.lens !== undefined,
      env: { account: ACCOUNT, region: REGION },
    });
    cdk.Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));

    let synthError: unknown;
    try {
      app.synth();
    } catch (error) {
      synthError = error;
    }

    const reportPath = path.join(outdir, 'validation-report.json');
    const violations = fs.existsSync(reportPath)
      ? ((JSON.parse(fs.readFileSync(reportPath, 'utf8')) as ValidationReport).pluginReports ?? [])
          .flatMap((p) => p.violations ?? [])
          .map((v) => `${v.ruleName}: ${v.description ?? ''}`)
      : [];
    fs.rmSync(outdir, { recursive: true, force: true });

    expect(violations).toEqual([]);
    expect(synthError).toBeUndefined();
  });
});

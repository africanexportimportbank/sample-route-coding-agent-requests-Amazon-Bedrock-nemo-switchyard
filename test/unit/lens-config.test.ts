import {
  ConfigValidationError,
  DEFAULT_LENS_DATA_VOLUME_GB,
  DEFAULT_LENS_RETENTION_DAYS,
  lensRepositories,
  loadGatewayConfig,
  MAX_LENS_DATA_VOLUME_GB,
  MAX_LENS_RETENTION_DAYS,
  type ContextReader,
} from '../../lib/config';

const AMI = 'ami-0123456789abcdef0';
const BASE = { allowedCidr: '203.0.113.0/24', allowPlainHttp: 'true' };

function load(values: Record<string, unknown>) {
  const context: Record<string, unknown> = { ...BASE, ...values };
  const reader: ContextReader = { tryGetContext: (key: string) => context[key] };
  return loadGatewayConfig(reader);
}

describe('LiteLLM Lens settings', () => {
  test('Lens is off by default, and its keys need enableLens', () => {
    expect(load({}).lens).toBeUndefined();
    expect(load({ enableLens: 'false' }).lens).toBeUndefined();
    for (const [key, value] of [
      ['lensAmiId', AMI],
      ['lensStoreContent', 'true'],
      ['lensRetentionDays', 30],
      ['lensInstanceType', 't4g.xlarge'],
      ['lensDataVolumeGb', '50'],
      ['lensDataSnapshotId', 'snap-0123456789abcdef0'],
    ] as const) {
      expect(() => load({ [key]: value })).toThrow(`${key} needs -c enableLens=true`);
    }
  });

  test('the defaults keep message content out: no agent traces, 14 days, one t4g.large', () => {
    expect(load({ enableLens: 'true', lensAmiId: AMI }).lens).toEqual({
      storeContent: false,
      retentionDays: DEFAULT_LENS_RETENTION_DAYS,
      instanceType: 't4g.large',
      amiId: AMI,
      dataVolumeGb: DEFAULT_LENS_DATA_VOLUME_GB,
    });
    expect([DEFAULT_LENS_RETENTION_DAYS, DEFAULT_LENS_DATA_VOLUME_GB]).toEqual([14, 30]);
  });

  test('every key is read', () => {
    expect(
      load({
        enableLens: true,
        lensAmiId: AMI,
        lensStoreContent: 'true',
        lensRetentionDays: '30',
        lensInstanceType: 'm7g.large',
        lensDataVolumeGb: 100,
        lensDataSnapshotId: 'snap-0123456789abcdef0',
      }).lens,
    ).toEqual({
      storeContent: true,
      retentionDays: 30,
      instanceType: 'm7g.large',
      amiId: AMI,
      dataVolumeGb: 100,
      dataSnapshotId: 'snap-0123456789abcdef0',
    });
  });

  test('the instance image is required and pinned', () => {
    expect(() => load({ enableLens: 'true' })).toThrow(ConfigValidationError);
    expect(() => load({ enableLens: 'true' })).toThrow(/enableLens needs -c lensAmiId=ami-/);
    for (const amiId of ['latest', 'ami-xyz', 'ami-123', '{{resolve:ssm:/aws/service/ecs}}']) {
      expect(() => load({ enableLens: 'true', lensAmiId: amiId })).toThrow(/lensAmiId/);
    }
  });

  test('wrong values are refused', () => {
    const lens = { enableLens: 'true', lensAmiId: AMI };
    for (const [key, value, message] of [
      ['lensStoreContent', 'yes', /lensStoreContent must be true or false/],
      ['lensRetentionDays', 0, /lensRetentionDays must be an integer from 1 to 365/],
      ['lensRetentionDays', MAX_LENS_RETENTION_DAYS + 1, /lensRetentionDays/],
      ['lensRetentionDays', 1.5, /lensRetentionDays/],
      ['lensInstanceType', 't3.large', /lensInstanceType must be one of t4g.large/],
      ['lensDataVolumeGb', 19, /lensDataVolumeGb must be an integer from 20 to 500/],
      ['lensDataVolumeGb', MAX_LENS_DATA_VOLUME_GB + 1, /lensDataVolumeGb/],
      ['lensDataSnapshotId', 'vol-0123456789abcdef0', /not an EBS snapshot ID/],
      ['enableLens', 'yes', /enableLens must be true or false/],
    ] as const) {
      expect(() => load({ ...lens, [key]: value })).toThrow(message);
    }
    expect(() => load({ ...lens, cpuArchitecture: 'x86_64' })).toThrow(
      /enableLens needs cpuArchitecture=arm64/,
    );
  });

  test('the Lens repositories sit beside the gateway repository', () => {
    expect(lensRepositories('afxm-llm-gateway/gateway')).toEqual({
      lens: 'afxm-llm-gateway/lens',
      clickhouse: 'afxm-llm-gateway/clickhouse',
    });
    expect(lensRepositories('team/env/gateway')).toEqual({
      lens: 'team/env/lens',
      clickhouse: 'team/env/clickhouse',
    });
    expect(lensRepositories('gateway')).toEqual({
      lens: 'gateway-lens',
      clickhouse: 'gateway-clickhouse',
    });
  });
});

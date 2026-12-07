import {
  BEDROCK_INVOKE_ACTIONS,
  bedrockInvokeGrant,
  bedrockInvokeResources,
  bedrockModelId,
  isInferenceProfile,
} from '../../lib/bedrock-policy';
import { CATALOG_PATH, catalogEntries, loadLiteLLMConfig } from '../../lib/routing-config';

const region = 'eu-west-1';
const account = '123456789012';

describe('bedrockModelId', () => {
  test('strips the provider prefix and any route selector', () => {
    expect(bedrockModelId('bedrock/eu.anthropic.claude-sonnet-5-5')).toBe(
      'eu.anthropic.claude-sonnet-5-5',
    );
    expect(bedrockModelId('bedrock/converse/eu.amazon.nova-pro-v1:0')).toBe(
      'eu.amazon.nova-pro-v1:0',
    );
    expect(bedrockModelId('bedrock/invoke/anthropic.claude-v2')).toBe('anthropic.claude-v2');
    expect(bedrockModelId('bedrock/chat_completions/openai.gpt-oss-20b-1:0')).toBe(
      'openai.gpt-oss-20b-1:0',
    );
  });

  test('rejects non-Bedrock models, wildcards, and region paths', () => {
    expect(() => bedrockModelId('openai/gpt-4o')).toThrow(/not an Amazon Bedrock model/);
    expect(() => bedrockModelId('bedrock/*')).toThrow(/unsupported/);
    expect(() => bedrockModelId('bedrock/converse/eu.anthropic.claude-*')).toThrow(/unsupported/);
    expect(() => bedrockModelId('bedrock/converse/')).toThrow(/unsupported/);
    expect(() =>
      bedrockModelId('bedrock/chat_completions/us-gov-west-1/openai.gpt-oss-20b-1:0'),
    ).toThrow(/unsupported/);
  });
});

describe('isInferenceProfile', () => {
  test.each(['global.anthropic.x', 'us.anthropic.x', 'eu.amazon.nova', 'apac.x.y', 'us-gov.x.y'])(
    'recognizes %s',
    (id) => expect(isInferenceProfile(id)).toBe(true),
  );
  test.each(['anthropic.claude-v2', 'amazon.nova-pro-v1:0', 'qwen.qwen3-coder-next'])(
    'treats %s as a bare model',
    (id) => expect(isInferenceProfile(id)).toBe(false),
  );
});

describe('bedrockInvokeGrant', () => {
  test('invokes with and without a response stream, and nothing else', () => {
    expect(BEDROCK_INVOKE_ACTIONS).toEqual([
      'bedrock:InvokeModel',
      'bedrock:InvokeModelWithResponseStream',
    ]);
  });

  test('an EU profile grants the profile in-Region and the exact model in the EU Regions', () => {
    expect(
      bedrockInvokeGrant(['bedrock/converse/eu.anthropic.claude-sonnet-5-5'], region, account),
    ).toEqual({
      profileArns: [
        'arn:aws:bedrock:eu-west-1:123456789012:inference-profile/eu.anthropic.claude-sonnet-5-5',
      ],
      profileModelArns: ['arn:aws:bedrock:eu-*::foundation-model/anthropic.claude-sonnet-5-5'],
      directModelArns: [],
    });
  });

  test('keeps a version suffix in both resources, with no trailing wildcard', () => {
    expect(
      bedrockInvokeGrant(['bedrock/converse/eu.amazon.nova-lite-v1:0'], region, account),
    ).toEqual({
      profileArns: [
        'arn:aws:bedrock:eu-west-1:123456789012:inference-profile/eu.amazon.nova-lite-v1:0',
      ],
      profileModelArns: ['arn:aws:bedrock:eu-*::foundation-model/amazon.nova-lite-v1:0'],
      directModelArns: [],
    });
  });

  test('the profile follows the stack Region; the model stays within the EU', () => {
    const grant = bedrockInvokeGrant(
      ['bedrock/converse/eu.amazon.nova-pro-v1:0'],
      'eu-central-1',
      account,
    );
    expect(grant.profileArns).toEqual([
      'arn:aws:bedrock:eu-central-1:123456789012:inference-profile/eu.amazon.nova-pro-v1:0',
    ]);
    expect(grant.profileModelArns).toEqual([
      'arn:aws:bedrock:eu-*::foundation-model/amazon.nova-pro-v1:0',
    ]);
  });

  test.each([
    ['us', 'us-*'],
    ['apac', 'ap-*'],
    ['global', '*'],
  ])('a %s profile maps to the %s Regions', (geography, regions) => {
    const grant = bedrockInvokeGrant(
      [`bedrock/converse/${geography}.vendor.model`],
      region,
      account,
    );
    expect(grant.profileArns).toEqual([
      `arn:aws:bedrock:eu-west-1:123456789012:inference-profile/${geography}.vendor.model`,
    ]);
    expect(grant.profileModelArns).toEqual([
      `arn:aws:bedrock:${regions}::foundation-model/vendor.model`,
    ]);
  });

  test('a bare model is granted in-Region only, apart from the profiles', () => {
    expect(bedrockInvokeGrant(['bedrock/converse/amazon.nova-pro-v1:0'], region, account)).toEqual({
      profileArns: [],
      profileModelArns: [],
      directModelArns: ['arn:aws:bedrock:eu-west-1::foundation-model/amazon.nova-pro-v1:0'],
    });
  });

  test('deduplicates, sorts, and honors the partition', () => {
    const grant = bedrockInvokeGrant(
      [
        'bedrock/converse/eu.b.model',
        'bedrock/eu.b.model',
        'bedrock/converse/eu.a.model',
        'bedrock/converse/eu.b.model',
        'bedrock/c.d',
      ],
      'eu-isoe-west-1',
      account,
      'aws-iso-e',
    );
    expect(grant).toEqual({
      profileArns: [
        'arn:aws-iso-e:bedrock:eu-isoe-west-1:123456789012:inference-profile/eu.a.model',
        'arn:aws-iso-e:bedrock:eu-isoe-west-1:123456789012:inference-profile/eu.b.model',
      ],
      profileModelArns: [
        'arn:aws-iso-e:bedrock:eu-*::foundation-model/a.model',
        'arn:aws-iso-e:bedrock:eu-*::foundation-model/b.model',
      ],
      directModelArns: ['arn:aws-iso-e:bedrock:eu-isoe-west-1::foundation-model/c.d'],
    });
  });

  test('refuses a model it cannot name exactly', () => {
    expect(() => bedrockInvokeGrant(['bedrock/converse/eu.anthropic.*'], region, account)).toThrow(
      /unsupported/,
    );
    expect(() => bedrockInvokeGrant(['openai/gpt-4o'], region, account)).toThrow(
      /not an Amazon Bedrock model/,
    );
  });
});

describe('the grant for the checked-in catalog', () => {
  const litellm = loadLiteLLMConfig(CATALOG_PATH, {});
  const models = litellm.models.map((m) => m.model);
  const grant = bedrockInvokeGrant(models, region, account);

  test('names one profile and one foundation model per catalog entry, by exact ID', () => {
    const ids = catalogEntries(litellm)
      .map((e) => e.bedrockId)
      .sort();
    expect(ids).toHaveLength(5);
    expect(grant.profileArns).toEqual(
      ids.map((id) => `arn:aws:bedrock:eu-west-1:123456789012:inference-profile/${id}`),
    );
    expect(grant.profileModelArns).toEqual(
      ids.map((id) => `arn:aws:bedrock:eu-*::foundation-model/${id.replace(/^eu\./, '')}`).sort(),
    );
    // Every catalog model is an inference profile: nothing is called directly.
    expect(grant.directModelArns).toEqual([]);
  });

  test('stays inside the EU and never uses a wildcard for a model or a profile', () => {
    const resources = bedrockInvokeResources(models, region, account);
    expect(resources).toEqual(
      [...grant.profileArns, ...grant.profileModelArns, ...grant.directModelArns].sort(),
    );
    expect(resources).toHaveLength(10);
    for (const arn of resources) {
      expect(arn).toMatch(/^arn:aws:bedrock:eu-(west-1:123456789012|\*:):/);
      const resource = arn.split(':').slice(5).join(':');
      expect(resource).toMatch(/^(inference-profile|foundation-model)\/[a-z0-9][a-z0-9.:-]*$/);
      expect(resource).not.toContain('*');
    }
  });

  test('follows a GATEWAY_MODEL_<CATALOG_ID> override', () => {
    const overridden = loadLiteLLMConfig(CATALOG_PATH, {
      GATEWAY_MODEL_CLAUDE_SONNET: 'eu.anthropic.claude-sonnet-5',
    });
    const after = bedrockInvokeGrant(
      overridden.models.map((m) => m.model),
      region,
      account,
    );
    const profile = 'arn:aws:bedrock:eu-west-1:123456789012:inference-profile/eu.anthropic.claude-';
    const model = 'arn:aws:bedrock:eu-*::foundation-model/anthropic.claude-';
    expect(after.profileArns).toContain(`${profile}sonnet-5`);
    expect(after.profileArns).not.toContain(`${profile}sonnet-5-5`);
    expect(after.profileModelArns).toContain(`${model}sonnet-5`);
    expect(after.profileModelArns).not.toContain(`${model}sonnet-5-5`);
    expect(after.profileArns).toHaveLength(5);
  });
});

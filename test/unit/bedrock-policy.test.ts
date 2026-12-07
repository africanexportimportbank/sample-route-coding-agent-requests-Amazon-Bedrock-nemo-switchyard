import {
  BEDROCK_INVOKE_ACTIONS,
  bedrockInvokeGrant,
  bedrockInvokeResources,
  bedrockModelId,
  isInferenceProfile,
} from '../../lib/bedrock-policy';
import {
  BEDROCK_WILDCARDS,
  CATALOG_PATH,
  catalogEntries,
  loadLiteLLMConfig,
  type LiteLLMConfig,
} from '../../lib/routing-config';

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

  test('keeps the trailing * of a family wildcard', () => {
    expect(bedrockModelId('bedrock/converse/eu.anthropic.claude-*')).toBe('eu.anthropic.claude-*');
    expect(bedrockModelId('bedrock/converse/eu.amazon.nova-*')).toBe('eu.amazon.nova-*');
  });

  test.each([
    'bedrock/*',
    'bedrock/converse/*',
    'bedrock/converse/eu.*',
    'bedrock/converse/eu.anthropic.*',
    'bedrock/converse/eu.*.claude-sonnet',
    'bedrock/converse/eu.anthropic.claude-**',
    'bedrock/converse/*.anthropic.claude-sonnet-5-5',
  ])('rejects %s: a wildcard is one trailing * after a family name', (model) => {
    expect(() => bedrockModelId(model)).toThrow(/unsupported/);
  });

  test('rejects non-Bedrock models, empty IDs, and region paths', () => {
    expect(() => bedrockModelId('openai/gpt-4o')).toThrow(/not an Amazon Bedrock model/);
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
  // What GatewayStack grants: the Bedrock models. Gemini runs on Vertex AI.
  const bedrockModels = (config: LiteLLMConfig): string[] =>
    config.models.map((m) => m.model).filter((model) => model.startsWith('bedrock/'));
  const models = bedrockModels(litellm);
  const grant = bedrockInvokeGrant(models, region, account);

  test('a family wildcard grants the family profiles in the calling Region and their models in eu-*', () => {
    expect(
      bedrockInvokeGrant(
        ['bedrock/converse/eu.anthropic.claude-*', 'bedrock/converse/eu.amazon.nova-*'],
        region,
        account,
      ),
    ).toEqual({
      profileArns: [
        'arn:aws:bedrock:eu-west-1:123456789012:inference-profile/eu.amazon.nova-*',
        'arn:aws:bedrock:eu-west-1:123456789012:inference-profile/eu.anthropic.claude-*',
      ],
      profileModelArns: [
        'arn:aws:bedrock:eu-*::foundation-model/amazon.nova-*',
        'arn:aws:bedrock:eu-*::foundation-model/anthropic.claude-*',
      ],
      directModelArns: [],
    });
  });

  test('names one profile and one foundation model per catalog entry, by exact ID, plus the two family wildcards', () => {
    const ids = [
      ...catalogEntries(litellm).map((e) => e.bedrockId),
      ...Object.values(BEDROCK_WILDCARDS).map((w) => w.model.replace('bedrock/converse/', '')),
    ].sort();
    expect(ids).toHaveLength(7);
    expect(ids.filter((id) => id.endsWith('*'))).toEqual([
      'eu.amazon.nova-*',
      'eu.anthropic.claude-*',
    ]);
    expect(grant.profileArns).toEqual(
      ids.map((id) => `arn:aws:bedrock:eu-west-1:123456789012:inference-profile/${id}`),
    );
    expect(grant.profileModelArns).toEqual(
      ids.map((id) => `arn:aws:bedrock:eu-*::foundation-model/${id.replace(/^eu\./, '')}`).sort(),
    );
    // Every catalog model is an inference profile: nothing is called directly.
    expect(grant.directModelArns).toEqual([]);
  });

  test('stays inside the EU; the only wildcards are the two family groups', () => {
    const resources = bedrockInvokeResources(models, region, account);
    expect(resources).toEqual(
      [...grant.profileArns, ...grant.profileModelArns, ...grant.directModelArns].sort(),
    );
    expect(resources).toHaveLength(14);
    for (const arn of resources) {
      expect(arn).toMatch(/^arn:aws:bedrock:eu-(west-1:123456789012|\*:):/);
      const resource = arn.split(':').slice(5).join(':');
      expect(resource).toMatch(/^(inference-profile|foundation-model)\/[a-z0-9][a-z0-9.:-]*\*?$/);
    }
    expect(
      resources.map((arn) => arn.split('/')[1]).filter((resource) => resource.includes('*')),
    ).toEqual(['amazon.nova-*', 'anthropic.claude-*', 'eu.amazon.nova-*', 'eu.anthropic.claude-*']);
  });

  test('follows a GATEWAY_MODEL_<CATALOG_ID> override', () => {
    const overridden = loadLiteLLMConfig(CATALOG_PATH, {
      GATEWAY_MODEL_CLAUDE_SONNET: 'eu.anthropic.claude-sonnet-5',
    });
    const after = bedrockInvokeGrant(bedrockModels(overridden), region, account);
    const profile = 'arn:aws:bedrock:eu-west-1:123456789012:inference-profile/eu.anthropic.claude-';
    const model = 'arn:aws:bedrock:eu-*::foundation-model/anthropic.claude-';
    expect(after.profileArns).toContain(`${profile}sonnet-5`);
    expect(after.profileArns).not.toContain(`${profile}sonnet-5-5`);
    expect(after.profileModelArns).toContain(`${model}sonnet-5`);
    expect(after.profileModelArns).not.toContain(`${model}sonnet-5-5`);
    expect(after.profileArns).toHaveLength(7);
  });

  test('leaves out the Vertex AI entries (Gemini, OCR), the models outside Amazon Bedrock', () => {
    const outside = litellm.models.map((m) => m.model).filter((model) => !models.includes(model));
    expect(outside).toEqual(['vertex_ai/gemini-*', 'vertex_ai/mistral-ocr-2505']);
    // The grant never turns a non-Bedrock model into a resource; it refuses it.
    for (const model of outside) {
      expect(() => bedrockInvokeGrant([model], region, account)).toThrow(
        `not an Amazon Bedrock model: ${model}`,
      );
    }
    expect(JSON.stringify(grant)).not.toMatch(/gemini|vertex|ocr|mistral/i);
  });

  test('region policy: a global profile reaches its model in every Region, only through the profile', () => {
    const global = bedrockInvokeGrant(
      ['bedrock/converse/global.anthropic.claude-sonnet-5-5'],
      region,
      account,
    );
    expect(global.profileArns).toEqual([
      `arn:aws:bedrock:${region}:${account}:inference-profile/global.anthropic.claude-sonnet-5-5`,
    ]);
    expect(global.profileModelArns).toEqual([
      'arn:aws:bedrock:*::foundation-model/anthropic.claude-sonnet-5-5',
    ]);
    expect(global.directModelArns).toEqual([]);
    // The shipped catalog needs no global profile: every grant stays in eu-*.
    for (const arn of grant.profileModelArns) expect(arn).toMatch(/^arn:aws:bedrock:eu-\*::/);
  });
});

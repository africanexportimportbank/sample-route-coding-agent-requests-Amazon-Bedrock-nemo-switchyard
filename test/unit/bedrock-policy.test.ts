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
  EMBEDDING_MODELS,
  openModels,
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

  test('a global profile needs the model in the calling Region and the model ARN with no Region', () => {
    // Amazon Bedrock User Guide, "Global cross-Region inference": three resources.
    expect(bedrockInvokeGrant(['bedrock/converse/global.vendor.model'], region, account)).toEqual({
      profileArns: ['arn:aws:bedrock:eu-west-1:123456789012:inference-profile/global.vendor.model'],
      profileModelArns: [
        'arn:aws:bedrock:::foundation-model/vendor.model',
        'arn:aws:bedrock:eu-west-1::foundation-model/vendor.model',
      ],
      directModelArns: [],
    });
    // Never a Region pattern: the role reaches no other Region's model directly.
    expect(
      JSON.stringify(
        bedrockInvokeGrant(['bedrock/converse/global.vendor.model'], 'eu-central-1', account),
      ),
    ).not.toMatch(/bedrock:\*|bedrock:us-/);
  });

  test('a pattern replaces the exact ARNs it covers, in each list', () => {
    const grant = bedrockInvokeGrant(
      [
        'bedrock/converse/eu.a.model-1',
        'bedrock/converse/eu.a.model-*',
        'bedrock/converse/eu.a.other',
        'bedrock/converse/global.b.model-2',
        'bedrock/converse/global.b.model-*',
        'bedrock/converse/c.model-3',
        'bedrock/converse/c.model-*',
        'bedrock/converse/c.mode',
      ],
      region,
      account,
    );
    expect(grant).toEqual({
      profileArns: [
        'arn:aws:bedrock:eu-west-1:123456789012:inference-profile/eu.a.model-*',
        'arn:aws:bedrock:eu-west-1:123456789012:inference-profile/eu.a.other',
        'arn:aws:bedrock:eu-west-1:123456789012:inference-profile/global.b.model-*',
      ],
      profileModelArns: [
        'arn:aws:bedrock:::foundation-model/b.model-*',
        'arn:aws:bedrock:eu-*::foundation-model/a.model-*',
        'arn:aws:bedrock:eu-*::foundation-model/a.other',
        'arn:aws:bedrock:eu-west-1::foundation-model/b.model-*',
      ],
      directModelArns: [
        'arn:aws:bedrock:eu-west-1::foundation-model/c.mode',
        'arn:aws:bedrock:eu-west-1::foundation-model/c.model-*',
      ],
    });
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

  test('names one pattern per wildcard group; every catalog model falls under one', () => {
    const prefixes = Object.values(BEDROCK_WILDCARDS).map((w) =>
      w.model.replace('bedrock/converse/', ''),
    );
    const profiles = prefixes.filter((id) => /^(eu|global)\./.test(id)).sort();
    const direct = prefixes.filter((id) => !/^(eu|global)\./.test(id)).sort();
    expect(profiles).toHaveLength(9);
    expect(direct).toHaveLength(10);
    // The embedding models have no wildcard group: each is granted by its exact ID.
    const embeddingProfiles = EMBEDDING_MODELS.filter((id) => /^(eu|global)\./.test(id));
    const embeddingDirect = EMBEDDING_MODELS.filter((id) => !/^(eu|global)\./.test(id));
    profiles.push(...embeddingProfiles);
    direct.push(...embeddingDirect);
    expect(grant.profileArns).toEqual(
      profiles.map((id) => `arn:aws:bedrock:eu-west-1:123456789012:inference-profile/${id}`).sort(),
    );
    expect(grant.profileModelArns).toEqual(
      profiles
        .flatMap((id) =>
          id.startsWith('eu.')
            ? [`arn:aws:bedrock:eu-*::foundation-model/${id.slice(3)}`]
            : [
                `arn:aws:bedrock:::foundation-model/${id.slice(7)}`,
                `arn:aws:bedrock:eu-west-1::foundation-model/${id.slice(7)}`,
              ],
        )
        .sort(),
    );
    expect(grant.directModelArns).toEqual(
      direct.map((id) => `arn:aws:bedrock:eu-west-1::foundation-model/${id}`).sort(),
    );
    // The priced entries and the bedrock/<ID> models are covered by those patterns.
    const matches = (pattern: string, arn: string) => arn.startsWith(pattern.slice(0, -1));
    for (const id of [
      ...catalogEntries(litellm).map((e) => e.bedrockId),
      ...openModels(litellm).map((m) => m.bedrockId),
    ]) {
      const exact = bedrockInvokeGrant(['bedrock/converse/' + id], region, account);
      for (const key of ['profileArns', 'profileModelArns', 'directModelArns'] as const)
        for (const arn of exact[key])
          expect(grant[key].some((pattern) => matches(pattern, arn))).toBe(true);
    }
  });

  test('without the wildcard groups, each model is granted by exact ID', () => {
    const exact = bedrockInvokeGrant(
      models.filter((model) => !model.includes('*')),
      region,
      account,
    );
    expect(JSON.stringify(exact)).not.toMatch(/-\*"/);
    expect(exact.profileArns).toHaveLength(
      new Set(
        [
          ...catalogEntries(litellm).map((e) => e.bedrockId),
          ...openModels(litellm).map((m) => m.bedrockId),
          ...EMBEDDING_MODELS,
        ].filter((id) => /^(eu|global)\./.test(id)),
      ).size,
    );
    expect(exact.profileArns).toContain(
      'arn:aws:bedrock:eu-west-1:123456789012:inference-profile/global.amazon.ergo-1.0',
    );
    expect(exact.profileModelArns).toEqual(
      expect.arrayContaining([
        'arn:aws:bedrock:::foundation-model/amazon.ergo-1.0',
        'arn:aws:bedrock:eu-west-1::foundation-model/amazon.ergo-1.0',
        'arn:aws:bedrock:eu-*::foundation-model/mistral.pixtral-large-2502-v1:0',
      ]),
    );
    expect(exact.directModelArns).toContain(
      'arn:aws:bedrock:eu-west-1::foundation-model/openai.gpt-oss-120b-1:0',
    );
  });

  test('names no US Region, no Region pattern but eu-*, and nothing broader than a model family', () => {
    const resources = bedrockInvokeResources(models, region, account);
    expect(resources).toEqual(
      [...grant.profileArns, ...grant.profileModelArns, ...grant.directModelArns].sort(),
    );
    // One profile, its model, and two in-Region models for the embeddings.
    expect(resources).toHaveLength(9 + 4 + 5 * 2 + 10 + 4);
    for (const arn of resources) {
      // The calling Region with the account (profiles), eu-* or the calling Region (models), or
      // no Region at all (the model behind a global profile).
      expect(arn).toMatch(/^arn:aws:bedrock:(eu-west-1:123456789012|eu-\*:|eu-west-1:|:):/);
      const resource = arn.split(':').slice(5).join(':');
      expect(resource).toMatch(
        /^(inference-profile|foundation-model)\/[a-z0-9][a-z0-9.:-]*[a-z0-9-]\*?$/,
      );
      // An embedding model is granted by its exact ID only: no pattern covers the family.
      const embedding = EMBEDDING_MODELS.some(
        (id) =>
          resource.endsWith('/' + id.replace(/^(eu|global)\./, '')) || resource.endsWith('/' + id),
      );
      if (embedding) expect(resource).not.toContain('*');
      else expect(resource).not.toMatch(/embed|cohere|twelvelabs|titan|\/us\./);
    }
    // A model with no Region in its ARN is reached only through a global.* profile.
    for (const arn of resources.filter((r) => r.startsWith('arn:aws:bedrock:::')))
      expect(grant.profileArns.join(' ')).toContain(
        'inference-profile/global.' + arn.split('/')[1],
      );
  });

  test('follows a GATEWAY_MODEL_<CATALOG_ID> override', () => {
    const overridden = loadLiteLLMConfig(CATALOG_PATH, {
      GATEWAY_MODEL_CLAUDE_SONNET: 'eu.anthropic.claude-sonnet-5',
    });
    const after = bedrockInvokeGrant(bedrockModels(overridden), region, account);
    const profile = 'arn:aws:bedrock:eu-west-1:123456789012:inference-profile/eu.anthropic.claude-';
    const model = 'arn:aws:bedrock:eu-*::foundation-model/anthropic.claude-';
    // The wildcard group of the family covers the old and the new ID alike.
    expect(after).toEqual(grant);
    expect(after.profileArns).toContain(`${profile}*`);
    expect(after.profileModelArns).toContain(`${model}*`);
    // An override to a global-only Claude model adds that profile, by exact ID.
    const moved = bedrockInvokeGrant(
      bedrockModels(
        loadLiteLLMConfig(CATALOG_PATH, {
          GATEWAY_MODEL_CLAUDE_SONNET: 'global.anthropic.claude-fable-5-2',
        }),
      ),
      region,
      account,
    );
    expect(moved.profileArns.filter((arn) => !grant.profileArns.includes(arn))).toEqual([
      'arn:aws:bedrock:eu-west-1:123456789012:inference-profile/global.anthropic.claude-fable-5-2',
    ]);
    expect(moved.profileModelArns.filter((arn) => !grant.profileModelArns.includes(arn))).toEqual([
      'arn:aws:bedrock:::foundation-model/anthropic.claude-fable-5-2',
      'arn:aws:bedrock:eu-west-1::foundation-model/anthropic.claude-fable-5-2',
    ]);
  });

  test('leaves out the Vertex AI entries (Gemini, OCR), the models outside Amazon Bedrock', () => {
    const outside = litellm.models.map((m) => m.model).filter((model) => !models.includes(model));
    // The pinned Gemini models and the Gemini wildcard, each under two names, and OCR.
    expect(outside.filter((model) => !model.startsWith('vertex_ai/gemini-'))).toEqual([
      'vertex_ai/mistral-ocr-2505',
    ]);
    expect(outside.filter((model) => model === 'vertex_ai/gemini-*')).toHaveLength(2);
    expect(outside.length).toBeGreaterThan(3);
    // The grant never turns a non-Bedrock model into a resource; it refuses it.
    for (const model of outside) {
      expect(() => bedrockInvokeGrant([model], region, account)).toThrow(
        `not an Amazon Bedrock model: ${model}`,
      );
    }
    expect(JSON.stringify(grant)).not.toMatch(/gemini|vertex|ocr/i);
  });

  test('region policy: a global profile reaches its model through the profile only', () => {
    const global = bedrockInvokeGrant(
      ['bedrock/converse/global.anthropic.claude-sonnet-5-5'],
      region,
      account,
    );
    expect(global.profileArns).toEqual([
      `arn:aws:bedrock:${region}:${account}:inference-profile/global.anthropic.claude-sonnet-5-5`,
    ]);
    expect(global.profileModelArns).toEqual([
      'arn:aws:bedrock:::foundation-model/anthropic.claude-sonnet-5-5',
      `arn:aws:bedrock:${region}::foundation-model/anthropic.claude-sonnet-5-5`,
    ]);
    expect(global.directModelArns).toEqual([]);
    // The shipped catalog has no global Claude or Nova profile: those two families stay in eu-*.
    for (const arn of grant.profileModelArns.filter((a) => /claude|nova/.test(a)))
      expect(arn).toMatch(/^arn:aws:bedrock:eu-\*::/);
  });
});

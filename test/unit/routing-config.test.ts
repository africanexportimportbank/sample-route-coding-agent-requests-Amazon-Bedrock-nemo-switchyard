import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  CATALOG_PATH,
  catalogEntries,
  CONVERSE_PREFIX,
  FAMILIES,
  groupModels,
  groupNames,
  loadLiteLLMConfig,
  loadSwitchyardConfig,
  MAX_REQUEST_TIMEOUT_SECONDS,
  METRICS_CALLBACK,
  OVERRIDE_PREFIX,
  overrideVariable,
  PLUGIN,
  PROFILES_DIR,
  profileDirectory,
  ROUTED_GROUP,
  routedGroups,
  TIERS,
  validateRoutingConfig,
  type LiteLLMConfig,
  type LiteLLMModel,
  type SwitchyardConfig,
} from '../../lib/routing-config';

const UPSTREAM_PLUGIN = 'switchyard_litellm.configuration.configured_plugin.ROUTING_PLUGIN';

const SONNET = 'bedrock/converse/eu.anthropic.claude-sonnet-5-5';
const HAIKU = 'bedrock/converse/eu.anthropic.claude-haiku-5-5';
const NOVA_PRO = 'bedrock/converse/eu.amazon.nova-pro-v1:0';
const NOVA_LITE = 'bedrock/converse/eu.amazon.nova-lite-v1:0';
const NOVA_MICRO = 'bedrock/converse/eu.amazon.nova-micro-v1:0';

const PROFILE_NAMES = fs
  .readdirSync(PROFILES_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

/** The checked-in catalog, read with no GATEWAY_MODEL_* variable set. */
const catalog = loadLiteLLMConfig(CATALOG_PATH, {});

function switchyard(name: string): SwitchyardConfig {
  return loadSwitchyardConfig(path.join(profileDirectory(name), 'switchyard.toml'));
}
const stage = switchyard('stage');
const random = switchyard('random');
const randomWith = (settings: Record<string, unknown>): SwitchyardConfig => ({
  algorithm: 'random',
  settings: { algorithm: 'random', ...settings },
  text: '',
});
const stageWith = (settings: Record<string, unknown>): SwitchyardConfig => ({
  ...stage,
  settings: { ...stage.settings, ...settings },
});

/** Rebuild the model list: return a model, several, or nothing to drop it. */
function withModels(
  change: (model: LiteLLMModel) => LiteLLMModel | LiteLLMModel[] | undefined,
): LiteLLMConfig {
  return { ...catalog, models: catalog.models.flatMap((m) => change(m) ?? []) };
}
/** Change every deployment of one catalog entry. */
function withEntry(catalogId: string, patch: Partial<LiteLLMModel>): LiteLLMConfig {
  return withModels((m) => (m.catalogId === catalogId ? { ...m, ...patch } : m));
}
/** Change one deployment: the entry as it appears in one group. */
function withDeployment(
  group: string,
  catalogId: string,
  patch: Partial<LiteLLMModel>,
): LiteLLMConfig {
  return withModels((m) =>
    m.modelName === group && m.catalogId === catalogId ? { ...m, ...patch } : m,
  );
}
const withRouter = (patch: Record<string, unknown>): LiteLLMConfig => ({
  ...catalog,
  routerSettings: { ...catalog.routerSettings, ...patch },
});
const withLitellm = (patch: Record<string, unknown>): LiteLLMConfig => ({
  ...catalog,
  litellmSettings: { ...catalog.litellmSettings, ...patch },
});
const withGeneral = (patch: Record<string, unknown>): LiteLLMConfig => ({
  ...catalog,
  generalSettings: { ...catalog.generalSettings, ...patch },
});
const deployment = (group: string, catalogId: string): LiteLLMModel => {
  const found = catalog.models.find((m) => m.modelName === group && m.catalogId === catalogId);
  if (!found) throw new Error(`no ${catalogId} in ${group}`);
  return found;
};
const check = (litellm: LiteLLMConfig, routing: SwitchyardConfig = stage): string[] =>
  validateRoutingConfig(litellm, routing);

describe('the checked-in catalog', () => {
  test('is the one catalog: profiles/litellm.yaml, with no per-profile copy', () => {
    expect(path.relative(PROFILES_DIR, CATALOG_PATH)).toBe('litellm.yaml');
    expect(PROFILE_NAMES.sort()).toEqual(['random', 'stage']);
    for (const name of PROFILE_NAMES) {
      expect(fs.readdirSync(profileDirectory(name))).toEqual(['switchyard.toml']);
    }
    // The default path is the catalog.
    expect(loadLiteLLMConfig(undefined, {})).toEqual(catalog);
  });

  test.each(PROFILE_NAMES)('is consistent with the %s routing profile', (name) => {
    expect(check(catalog, switchyard(name))).toEqual([]);
    expect(switchyard(name).algorithm).toBe(name);
  });

  test('defines the tier groups, the routed group, and one pinned group per entry', () => {
    expect(TIERS).toEqual(['simple', 'standard', 'complex']);
    expect(ROUTED_GROUP).toBe('switchyard');
    expect(groupNames(catalog)).toEqual([
      'simple',
      'standard',
      'complex',
      'switchyard',
      'nova-micro',
      'nova-lite',
      'nova-pro',
      'claude-haiku',
      'claude-sonnet',
    ]);
    expect(groupModels(catalog, 'simple')).toEqual([NOVA_LITE, NOVA_MICRO]);
    expect(groupModels(catalog, 'standard')).toEqual([HAIKU, NOVA_PRO]);
    expect(groupModels(catalog, 'complex')).toEqual([SONNET]);
    // Stage assigns roles by declaration order: capable first, efficient second.
    expect(groupModels(catalog, ROUTED_GROUP)).toEqual([SONNET, HAIKU]);
    expect(routedGroups(catalog)).toEqual(['simple', 'standard', 'switchyard']);
    for (const entry of catalogEntries(catalog)) {
      expect(groupModels(catalog, entry.catalogId)).toEqual([entry.model]);
    }
  });

  test('lists five entries across both families with EU prices', () => {
    const entries = catalogEntries(catalog);
    expect(entries.map((e) => [e.catalogId, e.family, e.tier, e.bedrockId])).toEqual([
      ['nova-lite', 'nova', 'simple', 'eu.amazon.nova-lite-v1:0'],
      ['nova-micro', 'nova', 'simple', 'eu.amazon.nova-micro-v1:0'],
      ['claude-haiku', 'claude', 'standard', 'eu.anthropic.claude-haiku-5-5'],
      ['nova-pro', 'nova', 'standard', 'eu.amazon.nova-pro-v1:0'],
      ['claude-sonnet', 'claude', 'complex', 'eu.anthropic.claude-sonnet-5-5'],
    ]);
    for (const entry of entries) {
      expect(entry.model).toBe(CONVERSE_PREFIX + entry.bedrockId);
      expect(entry.inputCostPerToken).toBeGreaterThan(0);
      // USD per token, not per thousand or per million tokens.
      expect(entry.inputCostPerToken).toBeLessThan(0.001);
      expect(entry.outputCostPerToken).toBeGreaterThan(entry.inputCostPerToken);
    }
    expect(new Set(entries.map((e) => e.family))).toEqual(new Set(Object.keys(FAMILIES)));
  });

  test('calls EU inference profiles only, through the Bedrock Converse API', () => {
    expect(FAMILIES).toEqual({ claude: 'eu.anthropic.claude-', nova: 'eu.amazon.nova-' });
    expect(catalog.models).toHaveLength(12);
    for (const model of catalog.models) {
      expect(model.model).toMatch(/^bedrock\/converse\/eu\.(anthropic\.claude-|amazon\.nova-)/);
      expect(model.awsRegionName).toBe('os.environ/AWS_REGION');
    }
  });

  test('registers the gateway wrapper in both plugin roles, and the metrics callback', () => {
    expect(PLUGIN).toBe('switchyard_gateway.configured.ROUTING_PLUGIN');
    expect(METRICS_CALLBACK).toBe('switchyard_gateway.metrics.METRICS');
    expect(catalog.routerSettings.plugins).toEqual([PLUGIN]);
    expect(catalog.litellmSettings.callbacks).toEqual([PLUGIN, METRICS_CALLBACK]);
  });

  test('keeps authentication on, prompts out of logs, and requests bounded', () => {
    expect(catalog.generalSettings.master_key).toBe('os.environ/LITELLM_MASTER_KEY');
    expect(catalog.generalSettings.store_model_in_db).toBe(false);
    expect(catalog.generalSettings.store_prompts_in_spend_logs).toBe(false);
    expect(catalog.litellmSettings).toEqual(
      expect.objectContaining({
        drop_params: true,
        json_logs: true,
        turn_off_message_logging: true,
        request_timeout: MAX_REQUEST_TIMEOUT_SECONDS,
      }),
    );
    expect(MAX_REQUEST_TIMEOUT_SECONDS).toBe(600);
  });

  test('gives each tier group and the routed group a fallback, and pinned groups none', () => {
    expect(catalog.routerSettings.fallbacks).toEqual([
      { simple: ['standard'] },
      { standard: ['complex'] },
      { complex: ['standard'] },
      { switchyard: ['complex', 'standard'] },
    ]);
    expect(catalog.routerSettings.num_retries).toBe(2);
  });

  test('holds no credential: its text lands in the CloudFormation template', () => {
    expect(catalog.text).toBe(fs.readFileSync(CATALOG_PATH, 'utf8'));
    expect(catalog.text).not.toMatch(/sk-[A-Za-z0-9]{8,}|AKIA[A-Z0-9]{16}|aws_secret_access_key/);
    expect(catalog.text).not.toMatch(/api_key|client_secret/);
    expect(catalog.overrides).toEqual({});
  });
});

describe('catalog validation: models', () => {
  test.each([
    'us.anthropic.claude-sonnet-5-5',
    'global.anthropic.claude-sonnet-5-5',
    'apac.anthropic.claude-sonnet-5-5',
    'anthropic.claude-sonnet-5-5',
    'eu.amazon.nova-pro-v1:0',
    'eu.meta.llama4-maverick-v1:0',
  ])('rejects %s as a claude model: not an EU Claude inference profile', (id) => {
    const model = CONVERSE_PREFIX + id;
    // One problem for each deployment of the entry, and nothing else.
    expect(check(withEntry('claude-sonnet', { model }))).toEqual(
      ['complex', 'switchyard', 'claude-sonnet'].map(
        (group) =>
          `${group}: ${model}: a claude model must be an EU inference profile (eu.anthropic.claude-*)`,
      ),
    );
  });

  test.each(['us.amazon.nova-pro-v1:0', 'amazon.nova-pro-v1:0', 'eu.anthropic.claude-haiku-5-5'])(
    'rejects %s as a nova model: not an EU Nova inference profile',
    (id) => {
      const model = CONVERSE_PREFIX + id;
      expect(check(withEntry('nova-pro', { model }))).toEqual(
        ['standard', 'nova-pro'].map(
          (group) =>
            `${group}: ${model}: a nova model must be an EU inference profile (eu.amazon.nova-*)`,
        ),
      );
    },
  );

  test.each(['titan', 'Claude', '', undefined, 7])('rejects the model family %j', (family) => {
    expect(check(withEntry('nova-micro', { family }))).toEqual(
      ['simple', 'nova-micro'].map(
        (group) => `${group}: ${NOVA_MICRO}: model_info.catalog_family must be one of claude, nova`,
      ),
    );
  });

  test.each([
    'bedrock/eu.anthropic.claude-sonnet-5-5',
    'bedrock/invoke/eu.anthropic.claude-sonnet-5-5',
    'bedrock/chat_completions/eu.anthropic.claude-sonnet-5-5',
    'openrouter/anthropic/claude-sonnet',
    'bedrock/converse/eu.anthropic.claude-*',
    'bedrock/converse/eu-west-1/eu.anthropic.claude-sonnet-5-5',
    'bedrock/converse/',
  ])('rejects %s, which is not a Converse model ID', (model) => {
    const problems = check(withEntry('claude-sonnet', { model }));
    expect(problems).toContain(
      `Model ${model} must use the Bedrock Converse API (bedrock/converse/<EU inference profile ID>)`,
    );
  });

  test.each(['eu-west-1', 'os.environ/AWS_DEFAULT_REGION', undefined])(
    'rejects aws_region_name %j',
    (awsRegionName) => {
      expect(check(withDeployment('complex', 'claude-sonnet', { awsRegionName }))).toEqual([
        `complex: ${SONNET}: aws_region_name must be os.environ/AWS_REGION`,
      ]);
    },
  );

  test.each([[['api_key']], [[]], [[{ api_base: '.*' }]]])(
    'rejects a deployment with configurable_clientside_auth_params %j',
    (params) => {
      expect(
        check(
          withDeployment('complex', 'claude-sonnet', { configurableClientsideAuthParams: params }),
        ),
      ).toEqual([
        `Model ${SONNET} must not set litellm_params.configurable_clientside_auth_params; it lets a request body override credentials`,
      ]);
    },
  );
});

describe('catalog validation: entries, tiers, and groups', () => {
  test.each(['premium', 'Simple', '', undefined])('rejects the tier %j', (tier) => {
    expect(check(withEntry('nova-pro', { tier }))).toEqual(
      expect.arrayContaining([
        `nova-pro: ${NOVA_PRO}: model_info.catalog_tier must be one of simple, standard, complex`,
      ]),
    );
  });

  test('a tier group holds only models of that tier', () => {
    // Claude Sonnet (complex) placed in the simple group.
    const misplaced = { ...deployment('complex', 'claude-sonnet'), modelName: 'simple' };
    expect(
      check(
        { ...catalog, models: [...catalog.models, misplaced] },
        // Random: three candidates in "simple" would also trip Stage.
        randomWith({}),
      ),
    ).toEqual(['Group simple holds claude-sonnet, which is not a simple-tier model']);
  });

  test.each(['Claude-Sonnet', 'claude_sonnet', '1-sonnet', '', undefined, 3])(
    'rejects the catalog_id %j',
    (catalogId) => {
      expect(check(withDeployment('complex', 'claude-sonnet', { catalogId }))).toEqual(
        expect.arrayContaining([
          `complex: ${SONNET}: model_info.catalog_id must be a lowercase name such as claude-sonnet`,
        ]),
      );
    },
  );

  test.each([
    { inputCostPerToken: undefined },
    { outputCostPerToken: undefined },
    { inputCostPerToken: 0 },
    { outputCostPerToken: -0.000011 },
    { inputCostPerToken: '0.0000022' },
    { outputCostPerToken: Number.NaN },
    { inputCostPerToken: Number.POSITIVE_INFINITY },
  ])('rejects the price fields %j', (prices) => {
    expect(check(withEntry('claude-haiku', prices))).toEqual(
      ['standard', 'switchyard', 'claude-haiku'].map(
        (group) =>
          `${group}: ${HAIKU}: litellm_params.input_cost_per_token and output_cost_per_token must be positive USD prices per token`,
      ),
    );
  });

  test.each([
    ['price', { inputCostPerToken: 0.0000033 }],
    ['output price', { outputCostPerToken: 0.0000165 }],
    ['model', { model: 'bedrock/converse/eu.anthropic.claude-sonnet-5' }],
    ['tier', { tier: 'standard' }],
  ] as const)(
    'rejects a catalog_id whose deployments disagree on the %s',
    (_what, patch: Partial<LiteLLMModel>) => {
      // The switchyard deployment of claude-sonnet differs from the complex one.
      const problems = check(withDeployment(ROUTED_GROUP, 'claude-sonnet', patch));
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(
        /^switchyard: .+: catalog entry claude-sonnet differs from its other deployments$/,
      );
    },
  );

  test('rejects two catalog entries that share one catalog_id', () => {
    // nova-pro relabelled as claude-haiku: same ID, another model and family.
    const problems = check(
      withDeployment('nova-pro', 'nova-pro', { catalogId: 'claude-haiku' }),
    ).join('\n');
    expect(problems).toContain('catalog entry claude-haiku differs from its other deployments');
    expect(problems).toContain('Catalog entry nova-pro needs a group named nova-pro');
  });

  test('a group lists a catalog entry once', () => {
    const repeated = deployment(ROUTED_GROUP, 'claude-sonnet');
    expect(check({ ...catalog, models: [...catalog.models, repeated] })).toEqual([
      'Group switchyard lists the same catalog entry twice',
    ]);
  });

  test.each(['nova-micro', 'nova-lite', 'nova-pro', 'claude-haiku', 'claude-sonnet'])(
    'requires a pinned group for %s',
    (catalogId) => {
      expect(check(withModels((m) => (m.modelName === catalogId ? undefined : m)))).toEqual([
        `Catalog entry ${catalogId} needs a group named ${catalogId} with that one model`,
      ]);
    },
  );

  test('a pinned group holds exactly its own entry', () => {
    // The claude-sonnet group answers with Claude Haiku.
    const swapped = withModels((m) =>
      m.modelName === 'claude-sonnet'
        ? { ...deployment('claude-haiku', 'claude-haiku'), modelName: 'claude-sonnet' }
        : m,
    );
    expect(check(swapped)).toEqual([
      'Catalog entry claude-sonnet needs a group named claude-sonnet with that one model',
    ]);
    // A second model in a pinned group makes it a routed group.
    const extra = { ...deployment('claude-haiku', 'claude-haiku'), modelName: 'claude-sonnet' };
    expect(check({ ...catalog, models: [...catalog.models, extra] })).toEqual([
      'Catalog entry claude-sonnet needs a group named claude-sonnet with that one model',
    ]);
  });

  test.each([...TIERS, ROUTED_GROUP])('requires the "%s" group', (group) => {
    expect(check(withModels((m) => (m.modelName === group ? undefined : m)))).toEqual(
      expect.arrayContaining([`There is no "${group}" model group`]),
    );
  });

  test('rejects aliases that would split the routed candidate pool', () => {
    const problems = check(
      withModels((m) => (m.modelName === ROUTED_GROUP ? { ...m, modelName: 'agents' } : m)),
    );
    expect(problems).toContain('There is no "switchyard" model group');
  });

  test('an empty or malformed catalog file does not load', () => {
    const load = (name: string) =>
      loadLiteLLMConfig(path.join(profileDirectory('stage'), name), {});
    // A TOML routing profile is not a model list.
    expect(() => load('switchyard.toml')).toThrow();
    expect(() => load('missing.yaml')).toThrow(/ENOENT/);
  });
});

describe('model overrides (GATEWAY_MODEL_<CATALOG_ID>)', () => {
  const NEW_SONNET = 'eu.anthropic.claude-sonnet-5';

  test('names the variable after the catalog entry', () => {
    expect(OVERRIDE_PREFIX).toBe('GATEWAY_MODEL_');
    expect(overrideVariable('claude-sonnet')).toBe('GATEWAY_MODEL_CLAUDE_SONNET');
    expect(overrideVariable('nova-lite')).toBe('GATEWAY_MODEL_NOVA_LITE');
    // Every catalog entry has its own variable.
    const variables = catalogEntries(catalog).map((e) => overrideVariable(e.catalogId));
    expect(new Set(variables).size).toBe(5);
    for (const variable of variables) expect(variable).toMatch(/^GATEWAY_MODEL_[A-Z0-9_]+$/);
  });

  test('replaces the Bedrock ID in every deployment of the entry, and in no other', () => {
    const overridden = loadLiteLLMConfig(CATALOG_PATH, { GATEWAY_MODEL_CLAUDE_SONNET: NEW_SONNET });
    expect(overridden.overrides).toEqual({ GATEWAY_MODEL_CLAUDE_SONNET: NEW_SONNET });
    const sonnet = overridden.models.filter((m) => m.catalogId === 'claude-sonnet');
    expect(sonnet.map((m) => m.modelName)).toEqual(['complex', 'switchyard', 'claude-sonnet']);
    for (const model of sonnet) expect(model.model).toBe(CONVERSE_PREFIX + NEW_SONNET);
    expect(overridden.models.filter((m) => m.catalogId !== 'claude-sonnet')).toEqual(
      catalog.models.filter((m) => m.catalogId !== 'claude-sonnet'),
    );
    expect(JSON.stringify(overridden.models)).not.toContain('claude-sonnet-5-5');
    // Prices, tier, and family stay with the entry.
    expect(catalogEntries(overridden).find((e) => e.catalogId === 'claude-sonnet')).toEqual({
      ...catalogEntries(catalog).find((e) => e.catalogId === 'claude-sonnet'),
      model: CONVERSE_PREFIX + NEW_SONNET,
      bedrockId: NEW_SONNET,
    });
    expect(groupModels(overridden, ROUTED_GROUP)).toEqual([CONVERSE_PREFIX + NEW_SONNET, HAIKU]);
    for (const name of PROFILE_NAMES) expect(check(overridden, switchyard(name))).toEqual([]);
  });

  test('leaves the catalog text as written: the container applies the same override', () => {
    const overridden = loadLiteLLMConfig(CATALOG_PATH, { GATEWAY_MODEL_CLAUDE_SONNET: NEW_SONNET });
    expect(overridden.text).toBe(catalog.text);
  });

  test('applies several overrides, trims them, and ignores empty and unrelated variables', () => {
    const overridden = loadLiteLLMConfig(CATALOG_PATH, {
      GATEWAY_MODEL_CLAUDE_SONNET: `  ${NEW_SONNET}\n`,
      GATEWAY_MODEL_NOVA_PRO: 'eu.amazon.nova-pro-v2:0',
      GATEWAY_MODEL_CLAUDE_HAIKU: '   ',
      GATEWAY_MODEL_NOVA_LITE: '',
      GATEWAY_MODEL_NOVA_MICRO: undefined,
      GATEWAY_MODEL_UNKNOWN_ENTRY: 'eu.amazon.nova-premier-v1:0',
      AWS_REGION: 'eu-central-1',
    });
    expect(overridden.overrides).toEqual({
      GATEWAY_MODEL_CLAUDE_SONNET: NEW_SONNET,
      GATEWAY_MODEL_NOVA_PRO: 'eu.amazon.nova-pro-v2:0',
    });
    expect(groupModels(overridden, 'standard')).toEqual([
      HAIKU,
      'bedrock/converse/eu.amazon.nova-pro-v2:0',
    ]);
    expect(check(overridden)).toEqual([]);
  });

  test.each([
    ['us.anthropic.claude-sonnet-5', /a claude model must be an EU inference profile/],
    ['global.anthropic.claude-sonnet-5', /a claude model must be an EU inference profile/],
    ['anthropic.claude-sonnet-5', /a claude model must be an EU inference profile/],
    ['eu.amazon.nova-premier-v1:0', /a claude model must be an EU inference profile/],
    ['eu.anthropic.claude-*', /must use the Bedrock Converse API/],
    ['*', /must use the Bedrock Converse API/],
    ['bedrock/converse/eu.anthropic.claude-sonnet-5', /must use the Bedrock Converse API/],
    ['arn:aws:bedrock:eu-west-1:123456789012:inference-profile/x', /must use the Bedrock Converse/],
  ])('rejects the override %s', (value, problem) => {
    const overridden = loadLiteLLMConfig(CATALOG_PATH, { GATEWAY_MODEL_CLAUDE_SONNET: value });
    const problems = check(overridden);
    // Each of the entry's three deployments is reported.
    expect(problems.filter((p) => problem.test(p))).toHaveLength(3);
  });
});

describe('fallback validation', () => {
  test.each([undefined, null, 'standard', { simple: ['standard'] }])(
    'requires router_settings.fallbacks to be a list (%j)',
    (fallbacks) => {
      expect(check(withRouter({ fallbacks }))).toEqual([
        'router_settings.fallbacks must list a fallback for each tier group',
      ]);
    },
  );

  test.each([...TIERS, ROUTED_GROUP])('requires a fallback for the %s group', (group) => {
    const fallbacks = (catalog.routerSettings.fallbacks as Record<string, string[]>[]).filter(
      (item) => !(group in item),
    );
    expect(fallbacks).toHaveLength(3);
    expect(check(withRouter({ fallbacks }))).toEqual([
      `Group ${group} has no fallback in router_settings.fallbacks`,
    ]);
  });

  const others = [
    { standard: ['complex'] },
    { complex: ['standard'] },
    { switchyard: ['complex'] },
  ];

  test('a fallback target must be a model group', () => {
    expect(
      check(withRouter({ fallbacks: [{ simple: ['standard', 'premium'] }, ...others] })),
    ).toEqual(['Fallback target premium (for simple) is not a model group']);
    expect(check(withRouter({ fallbacks: [{ simple: [7] }, ...others] }))).toEqual([
      'Fallback target 7 (for simple) is not a model group',
    ]);
  });

  test('a fallback source must be a model group', () => {
    expect(
      check(
        withRouter({
          fallbacks: [{ simple: ['standard'] }, ...others, { premium: ['complex'] }],
        }),
      ),
    ).toEqual(['Fallback source premium is not a model group']);
  });

  test('a group cannot fall back to itself', () => {
    expect(check(withRouter({ fallbacks: [{ simple: ['simple'] }, ...others] }))).toEqual([
      'Group simple cannot fall back to itself',
    ]);
  });

  test.each([[[]], ['standard'], [null]])('a fallback lists at least one group (%j)', (targets) => {
    expect(check(withRouter({ fallbacks: [{ simple: targets }, ...others] }))).toEqual([
      'Fallback for simple must list at least one group',
    ]);
  });

  test.each([
    [{ simple: ['standard'], standard: ['complex'] }],
    [{}],
    ['simple'],
    [['simple', 'standard']],
  ])('each entry is one `group: [groups]` mapping (%j)', (item) => {
    expect(check(withRouter({ fallbacks: [item, { simple: ['standard'] }, ...others] }))).toEqual(
      expect.arrayContaining([
        'Each router_settings.fallbacks entry must be one `group: [groups]` mapping',
      ]),
    );
  });

  test('a pinned group may have a fallback, and needs none', () => {
    expect(
      check(
        withRouter({
          fallbacks: [{ simple: ['standard'] }, ...others, { 'claude-sonnet': ['claude-haiku'] }],
        }),
      ),
    ).toEqual([]);
  });
});

describe('gateway settings validation', () => {
  test('both plugin roles, the metrics callback, and gateway authentication are required', () => {
    const problems = check({
      ...catalog,
      routerSettings: { fallbacks: catalog.routerSettings.fallbacks },
      litellmSettings: {},
      generalSettings: {},
    });
    expect(problems).toEqual([
      'general_settings.master_key must be os.environ/LITELLM_MASTER_KEY',
      'drop_params must be true',
      `router_settings.plugins must be exactly [${PLUGIN}]`,
      `litellm_settings.callbacks must register ${PLUGIN}`,
      `litellm_settings.callbacks must register ${METRICS_CALLBACK}`,
      'litellm_settings.json_logs must be true',
      'litellm_settings.turn_off_message_logging must be true; prompts and responses stay out of logs',
      'litellm_settings.request_timeout must be between 1 and 600 seconds',
    ]);
  });

  test.each(['sk-1234', 'os.environ/OTHER_KEY', undefined])(
    'rejects the master key setting %j',
    (master_key) => {
      expect(check(withGeneral({ master_key }))).toEqual([
        'general_settings.master_key must be os.environ/LITELLM_MASTER_KEY',
      ]);
    },
  );

  test('rejects the upstream plugin path, which fails on single-model groups', () => {
    const problems = check({
      ...withRouter({ plugins: [UPSTREAM_PLUGIN] }),
      litellmSettings: { ...catalog.litellmSettings, callbacks: [UPSTREAM_PLUGIN] },
    }).join('\n');
    expect(problems).toMatch(/router_settings\.plugins must be exactly \[switchyard_gateway/);
    expect(problems).toMatch(/litellm_settings\.callbacks must register switchyard_gateway\.conf/);
    expect(problems).toMatch(/litellm_settings\.callbacks must not register switchyard_litellm/);
  });

  test.each([[[PLUGIN, 'other.module.PLUGIN']], [[]], [PLUGIN], [undefined]])(
    'router_settings.plugins must be exactly the wrapper (%j)',
    (plugins) => {
      expect(check(withRouter({ plugins }))).toEqual([
        `router_settings.plugins must be exactly [${PLUGIN}]`,
      ]);
    },
  );

  test('callbacks must not also register the upstream plugin', () => {
    expect(check(withLitellm({ callbacks: [PLUGIN, METRICS_CALLBACK, UPSTREAM_PLUGIN] }))).toEqual([
      `litellm_settings.callbacks must not register ${UPSTREAM_PLUGIN}; the gateway wrapper replaces it`,
    ]);
  });

  test('callbacks must register the metrics callback beside the wrapper', () => {
    expect(check(withLitellm({ callbacks: [PLUGIN] }))).toEqual([
      `litellm_settings.callbacks must register ${METRICS_CALLBACK}`,
    ]);
    expect(check(withLitellm({ callbacks: [METRICS_CALLBACK] }))).toEqual([
      `litellm_settings.callbacks must register ${PLUGIN}`,
    ]);
  });

  test('callbacks may include other loggers alongside the wrapper', () => {
    expect(check(withLitellm({ callbacks: [PLUGIN, METRICS_CALLBACK, 'otel'] }))).toEqual([]);
  });

  test.each([
    ['general_settings', true],
    ['general_settings', 'true'],
    ['litellm_settings', true],
    ['litellm_settings', 1],
  ] as const)('rejects %s.allow_client_side_credentials = %j', (section, value) => {
    const patch = { allow_client_side_credentials: value };
    const config = section === 'general_settings' ? withGeneral(patch) : withLitellm(patch);
    expect(check(config)).toEqual([
      `${section}.allow_client_side_credentials must be absent or false; it turns off LiteLLM's request-body guard`,
    ]);
  });

  test('accepts allow_client_side_credentials: false, the LiteLLM default', () => {
    expect(check(withGeneral({ allow_client_side_credentials: false }))).toEqual([]);
  });

  test.each([false, 'true', undefined])('rejects drop_params %j', (drop_params) => {
    expect(check(withLitellm({ drop_params }))).toEqual(['drop_params must be true']);
  });

  test.each([false, 'true', undefined])('rejects json_logs %j', (json_logs) => {
    expect(check(withLitellm({ json_logs }))).toEqual(['litellm_settings.json_logs must be true']);
  });

  test.each([false, 'true', undefined])(
    'rejects turn_off_message_logging %j: prompts would reach the logs',
    (turn_off_message_logging) => {
      expect(check(withLitellm({ turn_off_message_logging }))).toEqual([
        'litellm_settings.turn_off_message_logging must be true; prompts and responses stay out of logs',
      ]);
    },
  );

  test('prompts stay out of the spend table, and models out of the database', () => {
    expect(check(withGeneral({ store_prompts_in_spend_logs: true }))).toEqual([
      'general_settings.store_prompts_in_spend_logs must not be true',
    ]);
    expect(check(withGeneral({ store_model_in_db: true }))).toEqual([
      'general_settings.store_model_in_db must not be true; models come from the catalog only',
    ]);
  });

  test.each([0, -1, 601, 3600, '600', undefined])(
    'rejects request_timeout %j: the load balancer idle timeout is 600 seconds',
    (request_timeout) => {
      expect(check(withLitellm({ request_timeout }))).toEqual([
        'litellm_settings.request_timeout must be between 1 and 600 seconds',
      ]);
    },
  );

  test.each([1, 120, 600])('accepts request_timeout %j', (request_timeout) => {
    expect(check(withLitellm({ request_timeout }))).toEqual([]);
  });
});

describe('routing profile validation', () => {
  /** The routed group with Nova Pro as a third candidate. */
  const trio: LiteLLMConfig = {
    ...catalog,
    models: [...catalog.models, { ...deployment('nova-pro', 'nova-pro'), modelName: ROUTED_GROUP }],
  };
  /** The routed group with Claude Sonnet only. */
  const solo = withModels((m) =>
    m.modelName === ROUTED_GROUP && m.catalogId === 'claude-haiku' ? undefined : m,
  );

  test('Stage needs exactly two unique candidates in each routed group', () => {
    expect(check(trio, stage)).toEqual([
      'Stage requires exactly two unique candidates in "switchyard", capable first and efficient second',
    ]);
  });

  test.each([
    ['stage', stage],
    ['random', random],
  ] as const)('%s needs at least two candidates in the routed group', (_name, routing) => {
    expect(check(solo, routing)).toEqual([
      '"switchyard" needs at least two unique candidates to route between',
    ]);
  });

  test('Random accepts more than two candidates when no weights are set', () => {
    expect(check(trio, randomWith({}))).toEqual([]);
    expect(check(trio, randomWith({ seed: 7 }))).toEqual([]);
  });

  test('one Random weights list must fit every routed group', () => {
    expect(check(catalog, randomWith({ weights: [1, 3] }))).toEqual([]);
    expect(check(catalog, randomWith({ weights: [1, 2, 3] }))).toEqual(
      ['simple', 'standard', 'switchyard'].map(
        (group) => `Random weights must match the 2 unique candidates in "${group}"`,
      ),
    );
    // Three candidates in "switchyard", two in "simple" and "standard".
    expect(check(trio, randomWith({ weights: [1, 1, 2] }))).toEqual([
      'Random weights must match the 2 unique candidates in "simple"',
      'Random weights must match the 2 unique candidates in "standard"',
    ]);
    expect(check(trio, random)).toEqual([
      'Random weights must match the 3 unique candidates in "switchyard"',
    ]);
  });

  test.each([[], [0, 0], [1], [-1, 2], [Infinity, 1], ['1', '1']].map((weights) => [weights]))(
    'rejects invalid Random weights %j',
    (weights) => {
      expect(check(catalog, randomWith({ weights })).join('\n')).toContain('Random weights');
    },
  );

  test.each([-1, 1.5, '7', 2 ** 53])('rejects the Random seed %j', (seed) => {
    expect(check(catalog, randomWith({ seed }))).toEqual([
      'seed must be a nonnegative safe integer',
    ]);
  });

  test('rejects standalone-server settings and unsupported algorithms', () => {
    expect(check(catalog, stageWith({ routes: {} }))).toEqual(['Unknown stage setting: routes']);
    expect(check(catalog, randomWith({ picker: 'efficient_first' }))).toEqual([
      'Unknown random setting: picker',
    ]);
    expect(check(catalog, { ...stage, algorithm: 'llm_classifier' })).toEqual([
      'algorithm must be stage or random',
    ]);
  });

  test.each(['cheapest', undefined, ''])('rejects the Stage picker %j', (picker) => {
    expect(check(catalog, stageWith({ picker }))).toEqual([
      'Stage picker must be efficient_first or capable_first',
    ]);
  });

  test.each([-0.1, 1.1, '0.5', undefined, Number.NaN])(
    'rejects the Stage confidence_threshold %j',
    (confidence_threshold) => {
      expect(check(catalog, stageWith({ confidence_threshold }))).toEqual([
        'confidence_threshold must be between 0 and 1',
      ]);
    },
  );

  test('checks the optional Stage settings', () => {
    expect(check(catalog, stageWith({ recent_window: -1 }))).toEqual([
      'recent_window must be a nonnegative integer',
    ]);
    expect(check(catalog, stageWith({ recent_window: 2.5 }))).toEqual([
      'recent_window must be a nonnegative integer',
    ]);
    expect(check(catalog, stageWith({ only_on_wrong_signal_escalation: 'yes' }))).toEqual([
      'only_on_wrong_signal_escalation must be Boolean',
    ]);
    expect(check(catalog, stageWith({ escalation_note: '  ' }))).toEqual([
      'escalation_note must be nonempty text',
    ]);
    expect(
      check(catalog, stageWith({ deescalation_note: 'Back to the efficient model.' })),
    ).toEqual(['deescalation_note requires escalation_note']);
    expect(
      check(
        catalog,
        stageWith({
          picker: 'capable_first',
          escalation_note: 'Escalated.',
          deescalation_note: 'De-escalated.',
          capable_system_prompt: 'Think it through.',
          efficient_system_prompt: 'Be brief.',
        }),
      ),
    ).toEqual([]);
  });

  test.each(['../stage', '/tmp', '', 'stage/other', 'Stage', '.'])(
    'rejects profile path traversal %j',
    (name) => {
      expect(() => profileDirectory(name)).toThrow(/directory name/);
    },
  );

  test('a routing profile without an algorithm does not load', () => {
    expect(() => loadSwitchyardConfig(CATALOG_PATH)).toThrow();
    expect(profileDirectory()).toBe(path.join(PROFILES_DIR, 'stage'));
  });
});

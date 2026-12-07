import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BEDROCK_WILDCARDS,
  CATALOG_PATH,
  catalogEntries,
  CONVERSE_PREFIX,
  FAMILIES,
  GEMINI_CREDENTIALS_REFERENCE,
  GEMINI_FAMILY,
  GEMINI_GROUP,
  GEMINI_MODEL,
  GEOGRAPHIES,
  groupModels,
  groupNames,
  isWildcard,
  loadLiteLLMConfig,
  loadSwitchyardConfig,
  MAX_REQUEST_TIMEOUT_SECONDS,
  isVertexFamily,
  METRICS_CALLBACK,
  OCR_FAMILY,
  OCR_GROUP,
  OCR_MODELS,
  OVERRIDE_PREFIX,
  overrideVariable,
  PLUGIN,
  PROFILES_DIR,
  profileDirectory,
  regionOf,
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
/** The two family wildcard groups: every EU Claude, and every EU Nova, inference profile. */
const CLAUDE_ANY = 'bedrock/eu.anthropic.claude-*';
const NOVA_ANY = 'bedrock/eu.amazon.nova-*';
const WILDCARD_RULE =
  'a wildcard entry must be one of bedrock/eu.anthropic.claude-* on bedrock/converse/eu.anthropic.claude-* (claude), ' +
  'bedrock/eu.amazon.nova-* on bedrock/converse/eu.amazon.nova-* (nova)';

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
      CLAUDE_ANY,
      NOVA_ANY,
      GEMINI_GROUP,
      OCR_GROUP,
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
    expect(FAMILIES).toEqual({ claude: 'anthropic.claude-', nova: 'amazon.nova-' });
    expect(GEOGRAPHIES).toEqual(['eu', 'global']);
    expect(catalog.models).toHaveLength(16);
    const bedrock = catalog.models.filter((m) => !isVertexFamily(m.family));
    expect(bedrock).toHaveLength(14);
    for (const model of bedrock) {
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
    expect(catalog.generalSettings.disable_env_credential_login).toBe(true);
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
    'apac.anthropic.claude-sonnet-5-5',
    'anthropic.claude-sonnet-5-5',
    'eu.amazon.nova-pro-v1:0',
    'global.amazon.nova-2-lite-v1:0',
    'eu.meta.llama4-maverick-v1:0',
    'globalx.anthropic.claude-sonnet-5-5',
    'eu-global.anthropic.claude-sonnet-5-5',
  ])('rejects %s as a claude model: not an EU or global Claude inference profile', (id) => {
    const model = CONVERSE_PREFIX + id;
    // One problem for each deployment of the entry, and nothing else.
    expect(check(withEntry('claude-sonnet', { model }))).toEqual(
      ['complex', 'switchyard', 'claude-sonnet'].map(
        (group) =>
          `${group}: ${model}: a claude model must be an EU inference profile (eu.anthropic.claude-*), or a global one (global.anthropic.claude-*) when the model has no EU profile`,
      ),
    );
  });

  test.each(['us.amazon.nova-pro-v1:0', 'amazon.nova-pro-v1:0', 'eu.anthropic.claude-haiku-5-5'])(
    'rejects %s as a nova model: not an EU or global Nova inference profile',
    (id) => {
      const model = CONVERSE_PREFIX + id;
      expect(check(withEntry('nova-pro', { model }))).toEqual(
        ['standard', 'nova-pro'].map(
          (group) =>
            `${group}: ${model}: a nova model must be an EU inference profile (eu.amazon.nova-*), or a global one (global.amazon.nova-*) when the model has no EU profile`,
        ),
      );
    },
  );

  test.each([
    ['claude-sonnet', 'global.anthropic.claude-sonnet-5-5'],
    ['claude-haiku', 'global.anthropic.claude-haiku-5-5'],
    ['nova-lite', 'global.amazon.nova-2-lite-v1:0'],
  ])('region policy: accepts %s on the global profile %s', (catalogId, id) => {
    // The fallback for a model with no EU profile. The ID is the record of
    // where the model runs: regionOf reads it.
    const moved = withEntry(catalogId, { model: CONVERSE_PREFIX + id });
    expect(check(moved)).toEqual([]);
    expect(regionOf(id)).toBe('global');
  });

  test('regionOf reads eu or global from a profile ID or a Vertex AI location', () => {
    expect(regionOf('eu.anthropic.claude-sonnet-5-5')).toBe('eu');
    expect(regionOf('global.anthropic.claude-sonnet-5-5')).toBe('global');
    expect(regionOf('global')).toBe('global');
    expect(regionOf('europe-west4')).toBe('eu');
    expect(regionOf('eu')).toBe('eu');
    for (const entry of catalogEntries(catalog)) expect(regionOf(entry.bedrockId)).toBe('eu');
  });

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
    'bedrock/converse/eu-west-1/eu.anthropic.claude-sonnet-5-5',
    'bedrock/converse/',
  ])('rejects %s, which is not a Converse model ID', (model) => {
    const problems = check(withEntry('claude-sonnet', { model }));
    expect(problems).toContain(
      `Model ${model} must use the Bedrock Converse API (bedrock/converse/<inference profile ID>)`,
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

  test('accepts an override to a global profile: the region policy fallback', () => {
    const overridden = loadLiteLLMConfig(CATALOG_PATH, {
      GATEWAY_MODEL_CLAUDE_SONNET: 'global.anthropic.claude-sonnet-5',
    });
    expect(check(overridden)).toEqual([]);
    expect(groupModels(overridden, 'complex')).toEqual([
      'bedrock/converse/global.anthropic.claude-sonnet-5',
    ]);
  });

  test.each([
    ['us.anthropic.claude-sonnet-5', /a claude model must be an EU inference profile/],
    ['anthropic.claude-sonnet-5', /a claude model must be an EU inference profile/],
    ['eu.amazon.nova-premier-v1:0', /a claude model must be an EU inference profile/],
    // A pinned entry never becomes a wildcard: only the two family groups are.
    ['eu.anthropic.claude-*', /a wildcard entry must be one of bedrock\/eu\.anthropic\.claude-\*/],
    ['*', /a wildcard entry must be one of bedrock\/eu\.anthropic\.claude-\*/],
    ['bedrock/converse/eu.anthropic.claude-sonnet-5', /must use the Bedrock Converse API/],
    ['arn:aws:bedrock:eu-west-1:123456789012:inference-profile/x', /must use the Bedrock Converse/],
  ])('rejects the override %s', (value, problem) => {
    const overridden = loadLiteLLMConfig(CATALOG_PATH, { GATEWAY_MODEL_CLAUDE_SONNET: value });
    const problems = check(overridden);
    // Each of the entry's three deployments is reported.
    expect(problems.filter((p) => problem.test(p))).toHaveLength(3);
  });
});

describe('the optional Gemini entry (Vertex AI)', () => {
  const gemini = (): LiteLLMModel => {
    const found = catalog.models.filter((m) => m.family === GEMINI_FAMILY);
    if (found.length !== 1) throw new Error('expected one Gemini entry');
    return found[0];
  };
  const withGemini = (patch: Partial<LiteLLMModel>): LiteLLMConfig =>
    withModels((m) => (m.family === GEMINI_FAMILY ? { ...m, ...patch } : m));
  const WHERE = 'gemini/gemini-*: vertex_ai/gemini-*';

  test('is one wildcard group on Vertex AI with credentials from the environment', () => {
    expect([GEMINI_FAMILY, GEMINI_GROUP, GEMINI_MODEL, GEMINI_CREDENTIALS_REFERENCE]).toEqual([
      'gemini',
      'gemini/gemini-*',
      'vertex_ai/gemini-*',
      'os.environ/GOOGLE_CREDENTIALS_JSON',
    ]);
    expect(gemini()).toEqual({
      modelName: GEMINI_GROUP,
      model: GEMINI_MODEL,
      catalogId: 'gemini',
      family: 'gemini',
      vertexCredentials: GEMINI_CREDENTIALS_REFERENCE,
      // No project, location, key, endpoint, Region, tier, or price in the file.
      paramNames: ['model', 'vertex_credentials'],
    });
    expect(groupModels(catalog, GEMINI_GROUP)).toEqual([GEMINI_MODEL]);
    // One deployment, so Switchyard passes the group through.
    expect(routedGroups(catalog)).not.toContain(GEMINI_GROUP);
    for (const name of PROFILE_NAMES) expect(check(catalog, switchyard(name))).toEqual([]);
  });

  test('is optional: a catalog without it is valid', () => {
    const without = withModels((m) => (m.family === GEMINI_FAMILY ? undefined : m));
    expect(without.models).toHaveLength(15);
    expect(check(without)).toEqual([]);
  });

  test.each([
    [{ modelName: 'gemini' }, 'gemini: vertex_ai/gemini-*'],
    [{ modelName: 'gemini/*' }, 'gemini/*: vertex_ai/gemini-*'],
    [{ model: 'vertex_ai/gemini-2.5-flash' }, 'gemini/gemini-*: vertex_ai/gemini-2.5-flash'],
    [{ model: 'gemini/gemini-*' }, 'gemini/gemini-*: gemini/gemini-*'],
    [{ model: 'vertex_ai/*' }, 'gemini/gemini-*: vertex_ai/*'],
  ])('must be exactly the wildcard group on the wildcard model (%j)', (patch, where) => {
    expect(check(withGemini(patch))).toEqual([
      `${where}: the Gemini entry must be group gemini/gemini-* on model vertex_ai/gemini-*`,
    ]);
  });

  test.each([
    undefined,
    'os.environ/OTHER_CREDENTIALS',
    '/app/key.json',
    '{"type": "service_account"}',
    { type: 'service_account' },
  ])('reads its credentials from GOOGLE_CREDENTIALS_JSON only (%j)', (vertexCredentials) => {
    expect(check(withGemini({ vertexCredentials }))).toEqual([
      `${WHERE}: vertex_credentials must be os.environ/GOOGLE_CREDENTIALS_JSON`,
    ]);
  });

  test.each(['api_key', 'api_base', 'vertex_project', 'vertex_location'])(
    'must not set litellm_params.%s',
    (name) => {
      expect(check(withGemini({ paramNames: [...gemini().paramNames, name] }))).toEqual([
        `${WHERE}: litellm_params.${name} must not be set; the container fills in project and location`,
      ]);
    },
  );

  test.each(['gemini-flash', 'claude-sonnet', undefined])(
    'must be the catalog entry "gemini" (catalog_id %j)',
    (catalogId) => {
      expect(check(withGemini({ catalogId }))).toEqual([
        `${WHERE}: model_info.catalog_id must be gemini`,
      ]);
    },
  );

  test('must not let a request body override its credentials', () => {
    expect(check(withGemini({ configurableClientsideAuthParams: ['vertex_credentials'] }))).toEqual(
      [
        `Model ${GEMINI_MODEL} must not set litellm_params.configurable_clientside_auth_params; it lets a request body override credentials`,
      ],
    );
  });

  test('reports every problem of a miswritten entry', () => {
    expect(
      check(
        withGemini({
          model: 'gemini/gemini-2.5-pro',
          vertexCredentials: undefined,
          catalogId: 'gemini-pro',
          paramNames: ['model', 'api_key'],
        }),
      ),
    ).toEqual([
      'gemini/gemini-*: gemini/gemini-2.5-pro: the Gemini entry must be group gemini/gemini-* on model vertex_ai/gemini-*',
      'gemini/gemini-*: gemini/gemini-2.5-pro: vertex_credentials must be os.environ/GOOGLE_CREDENTIALS_JSON',
      'gemini/gemini-*: gemini/gemini-2.5-pro: litellm_params.api_key must not be set; the container fills in project and location',
      'gemini/gemini-*: gemini/gemini-2.5-pro: model_info.catalog_id must be gemini',
    ]);
  });

  test('is exempt from the Bedrock rules: no Region, tier, price, or pinned group', () => {
    const entry = gemini();
    expect(entry.awsRegionName).toBeUndefined();
    expect(entry.tier).toBeUndefined();
    expect(entry.inputCostPerToken).toBeUndefined();
    expect(entry.outputCostPerToken).toBeUndefined();
    expect(groupNames(catalog)).not.toContain('gemini');
  });

  test('a second deployment in the group is reported as a repeat', () => {
    expect(check({ ...catalog, models: [...catalog.models, gemini()] })).toEqual(
      expect.arrayContaining(['Group gemini/gemini-* lists the same catalog entry twice']),
    );
  });

  test('is not a catalog entry: no row for the dashboard, the bench prices, or the docs', () => {
    const entries = catalogEntries(catalog);
    expect(entries).toHaveLength(5);
    expect(entries.map((e) => e.family)).not.toContain(GEMINI_FAMILY);
    expect(JSON.stringify(entries)).not.toMatch(/gemini|vertex/i);
  });

  test('ignores GATEWAY_MODEL_GEMINI: the override is for Bedrock IDs', () => {
    expect(overrideVariable('gemini')).toBe('GATEWAY_MODEL_GEMINI');
    const overridden = loadLiteLLMConfig(CATALOG_PATH, {
      GATEWAY_MODEL_GEMINI: 'eu.anthropic.claude-sonnet-5',
    });
    expect(overridden.overrides).toEqual({});
    expect(overridden).toEqual(catalog);
    expect(groupModels(overridden, GEMINI_GROUP)).toEqual([GEMINI_MODEL]);
  });

  test('the Bedrock rules still apply to every other entry', () => {
    // A Vertex AI model outside the Gemini family is not accepted.
    const vertexClaude = 'vertex_ai/claude-sonnet-4-5';
    expect(check(withEntry('claude-sonnet', { model: vertexClaude }))).toEqual(
      expect.arrayContaining([
        `Model ${vertexClaude} must use the Bedrock Converse API (bedrock/converse/<inference profile ID>)`,
      ]),
    );
    // Calling an entry "gemini" does not exempt a Bedrock model from anything.
    expect(check(withEntry('nova-pro', { family: GEMINI_FAMILY }))).toEqual(
      expect.arrayContaining([
        `nova-pro: ${NOVA_PRO}: the Gemini entry must be group gemini/gemini-* on model vertex_ai/gemini-*`,
        `nova-pro: ${NOVA_PRO}: vertex_credentials must be os.environ/GOOGLE_CREDENTIALS_JSON`,
      ]),
    );
    // A Gemini model under a Bedrock family is held to the Bedrock rules.
    expect(check(withGemini({ family: 'claude' }))).toEqual(
      expect.arrayContaining([
        `${WHERE}: ${WILDCARD_RULE}`,
        `${WHERE}: aws_region_name must be os.environ/AWS_REGION`,
      ]),
    );
  });
});

describe('the Bedrock family wildcard groups', () => {
  const wildcard = (group: string): LiteLLMModel => {
    const found = catalog.models.filter((m) => m.modelName === group);
    expect(found).toHaveLength(1);
    return found[0];
  };
  const withWildcard = (group: string, change: Partial<LiteLLMModel>): LiteLLMConfig =>
    withModels((m) => (m.modelName === group ? { ...m, ...change } : m));

  test('ships one group per family: every EU profile of the family, in the calling Region', () => {
    expect(BEDROCK_WILDCARDS).toEqual({
      [CLAUDE_ANY]: { model: 'bedrock/converse/eu.anthropic.claude-*', family: 'claude' },
      [NOVA_ANY]: { model: 'bedrock/converse/eu.amazon.nova-*', family: 'nova' },
    });
    expect(wildcard(CLAUDE_ANY)).toMatchObject({
      model: 'bedrock/converse/eu.anthropic.claude-*',
      catalogId: 'claude-any',
      family: 'claude',
      awsRegionName: 'os.environ/AWS_REGION',
      // No tier and no price: one of either cannot fit every model.
      paramNames: ['model', 'aws_region_name'],
    });
    expect(wildcard(NOVA_ANY)).toMatchObject({
      model: 'bedrock/converse/eu.amazon.nova-*',
      catalogId: 'nova-any',
      family: 'nova',
      awsRegionName: 'os.environ/AWS_REGION',
      paramNames: ['model', 'aws_region_name'],
    });
    for (const group of [CLAUDE_ANY, NOVA_ANY]) {
      expect(wildcard(group).tier).toBeUndefined();
      expect(wildcard(group).inputCostPerToken).toBeUndefined();
      expect(wildcard(group).outputCostPerToken).toBeUndefined();
    }
    expect(isWildcard('bedrock/converse/eu.anthropic.claude-*')).toBe(true);
    expect(isWildcard(GEMINI_MODEL)).toBe(true);
    expect(isWildcard(SONNET)).toBe(false);
  });

  test('is not a catalog entry, a tier member, or a routed group', () => {
    expect(catalogEntries(catalog).map((e) => e.catalogId)).not.toEqual(
      expect.arrayContaining(['claude-any']),
    );
    expect(catalogEntries(catalog).map((e) => e.catalogId)).not.toContain('nova-any');
    expect(routedGroups(catalog)).not.toContain(CLAUDE_ANY);
    expect(routedGroups(catalog)).not.toContain(NOVA_ANY);
    for (const tier of [...TIERS, ROUTED_GROUP])
      for (const model of groupModels(catalog, tier)) expect(isWildcard(model)).toBe(false);
  });

  test('is optional: a catalog without the wildcard groups is valid', () => {
    const without = withModels((m) => (m.modelName in BEDROCK_WILDCARDS ? undefined : m));
    expect(without.models).toHaveLength(14);
    expect(check(without)).toEqual([]);
  });

  test('ignores GATEWAY_MODEL_CLAUDE_ANY and GATEWAY_MODEL_NOVA_ANY: a wildcard is never overridden', () => {
    const overridden = loadLiteLLMConfig(CATALOG_PATH, {
      GATEWAY_MODEL_CLAUDE_ANY: 'global.anthropic.claude-opus-5-5',
      GATEWAY_MODEL_NOVA_ANY: 'eu.amazon.nova-pro-v1:0',
    });
    expect(overridden.models).toEqual(catalog.models);
    expect(overridden.overrides).toEqual({});
  });

  test.each([
    [CLAUDE_ANY, { model: 'bedrock/converse/global.anthropic.claude-*' }],
    [CLAUDE_ANY, { model: 'bedrock/converse/us.anthropic.claude-*' }],
    [CLAUDE_ANY, { model: 'bedrock/converse/eu.anthropic.*' }],
    [CLAUDE_ANY, { model: 'bedrock/converse/*' }],
    [CLAUDE_ANY, { model: 'bedrock/*' }],
    [CLAUDE_ANY, { model: 'bedrock/eu.anthropic.claude-*' }],
    [CLAUDE_ANY, { model: 'bedrock/invoke/eu.anthropic.claude-*' }],
    [CLAUDE_ANY, { model: 'bedrock/converse/eu.amazon.nova-*' }],
    [CLAUDE_ANY, { family: 'nova' }],
    [NOVA_ANY, { model: 'bedrock/converse/eu.meta.llama-*' }],
    [NOVA_ANY, { family: 'claude' }],
    [CLAUDE_ANY, { modelName: 'bedrock/*' }],
    [CLAUDE_ANY, { modelName: 'bedrock/global.anthropic.claude-*' }],
    [CLAUDE_ANY, { modelName: 'claude-any' }],
    [NOVA_ANY, { modelName: 'bedrock/eu.anthropic.claude-*' }],
  ])('rejects %s changed to %j: only the two shipped pairs are allowed', (group, change) => {
    const changed = withWildcard(group, change);
    const entry = changed.models.find(
      (m) => m.catalogId === wildcard(group).catalogId && m.model.includes('*'),
    );
    expect(entry).toBeDefined();
    expect(check(changed)).toContain(`${entry!.modelName}: ${entry!.model}: ${WILDCARD_RULE}`);
  });

  test('rejects a pinned or tier entry that points at a wildcard model', () => {
    for (const model of ['bedrock/converse/eu.anthropic.claude-*', 'bedrock/converse/*']) {
      const problems = check(withEntry('claude-sonnet', { model }));
      for (const group of ['complex', 'switchyard', 'claude-sonnet'])
        expect(problems).toContain(`${group}: ${model}: ${WILDCARD_RULE}`);
    }
  });

  test('rejects an exact model under a wildcard group name', () => {
    expect(check(withWildcard(CLAUDE_ANY, { model: SONNET }))).toContain(
      `${CLAUDE_ANY}: ${SONNET}: ${WILDCARD_RULE}`,
    );
  });

  test('has no tier and no price', () => {
    const where = `${CLAUDE_ANY}: bedrock/converse/eu.anthropic.claude-*`;
    expect(check(withWildcard(CLAUDE_ANY, { tier: 'complex' }))).toContain(
      `${where}: a wildcard entry has no catalog_tier and joins no tier group`,
    );
    const priced = `${where}: a wildcard entry must not set prices; one price cannot fit every model`;
    expect(check(withWildcard(CLAUDE_ANY, { inputCostPerToken: 0.000003 }))).toEqual([priced]);
    expect(check(withWildcard(CLAUDE_ANY, { outputCostPerToken: 0.000015 }))).toEqual([priced]);
  });

  test.each(['eu-west-1', 'os.environ/AWS_DEFAULT_REGION', 'us-east-1', undefined])(
    'calls from the gateway Region: rejects aws_region_name %p',
    (awsRegionName) => {
      expect(check(withWildcard(NOVA_ANY, { awsRegionName }))).toEqual([
        `${NOVA_ANY}: bedrock/converse/eu.amazon.nova-*: aws_region_name must be os.environ/AWS_REGION`,
      ]);
    },
  );

  test.each([undefined, 'Claude-Any', 'claude any', 7])(
    'needs a catalog_id: rejects %p',
    (catalogId) => {
      expect(check(withWildcard(CLAUDE_ANY, { catalogId }))).toContain(
        `${CLAUDE_ANY}: bedrock/converse/eu.anthropic.claude-*: model_info.catalog_id must be a lowercase name such as claude-any`,
      );
    },
  );

  test.each(['api_key', 'api_base', 'aws_access_key_id', 'aws_secret_access_key'])(
    'rejects litellm_params.%s: credentials and endpoints come from the task role',
    (name) => {
      const paramNames = [...wildcard(CLAUDE_ANY).paramNames, name];
      expect(check(withWildcard(CLAUDE_ANY, { paramNames }))).toEqual([
        `${CLAUDE_ANY}: bedrock/converse/eu.anthropic.claude-*: litellm_params.${name} must not be set`,
      ]);
    },
  );

  test('rejects configurable_clientside_auth_params on a wildcard', () => {
    expect(
      check(withWildcard(CLAUDE_ANY, { configurableClientsideAuthParams: ['api_base'] })),
    ).toEqual([
      'Model bedrock/converse/eu.anthropic.claude-* must not set litellm_params.configurable_clientside_auth_params; it lets a request body override credentials',
    ]);
  });

  test.each([CLAUDE_ANY, NOVA_ANY])('%s never takes part in a fallback', (group) => {
    const refused = `Group ${group} must not take part in a fallback: it never answers for, or hands over to, another group`;
    const fallbacks = catalog.routerSettings.fallbacks as unknown[];
    const asSource: LiteLLMConfig = {
      ...catalog,
      routerSettings: {
        ...catalog.routerSettings,
        fallbacks: [...fallbacks, { [group]: ['complex'] }],
      },
    };
    expect(check(asSource)).toContain(refused);
    const asTarget: LiteLLMConfig = {
      ...catalog,
      routerSettings: {
        ...catalog.routerSettings,
        fallbacks: [...fallbacks, { 'claude-sonnet': [group] }],
      },
    };
    expect(check(asTarget)).toContain(refused);
  });

  test('the shipped fallbacks name no wildcard group', () => {
    expect(JSON.stringify(catalog.routerSettings.fallbacks)).not.toContain('*');
  });
});

describe('the optional OCR entry (Mistral OCR on Vertex AI)', () => {
  const ocr = (): LiteLLMModel => {
    const found = catalog.models.filter((m) => m.family === OCR_FAMILY);
    if (found.length !== 1) throw new Error('expected one OCR entry');
    return found[0];
  };
  const withOcr = (patch: Partial<LiteLLMModel>): LiteLLMConfig =>
    withModels((m) => (m.family === OCR_FAMILY ? { ...m, ...patch } : m));
  const WHERE = 'afxm-ocr: vertex_ai/mistral-ocr-2505';

  test('is one group on one Vertex AI model, priced per page, with a timeout', () => {
    expect([OCR_FAMILY, OCR_GROUP, OCR_MODELS]).toEqual([
      'ocr',
      'afxm-ocr',
      ['vertex_ai/mistral-ocr-2505'],
    ]);
    expect(ocr()).toEqual({
      modelName: 'afxm-ocr',
      model: 'vertex_ai/mistral-ocr-2505',
      catalogId: 'afxm-ocr',
      family: 'ocr',
      mode: 'ocr',
      ocrCostPerPage: 0.0005,
      ocrCostPerPageInfo: 0.0005,
      timeout: 120,
      vertexCredentials: GEMINI_CREDENTIALS_REFERENCE,
      // No project, location, key, or endpoint in the file.
      paramNames: ['model', 'vertex_credentials', 'timeout', 'ocr_cost_per_page'],
    });
    expect(isVertexFamily(OCR_FAMILY)).toBe(true);
    expect(isVertexFamily(GEMINI_FAMILY)).toBe(true);
    expect(isVertexFamily('claude')).toBe(false);
    expect(routedGroups(catalog)).not.toContain(OCR_GROUP);
  });

  test('is optional, and is not a Bedrock catalog entry', () => {
    const without = withModels((m) => (m.family === OCR_FAMILY ? undefined : m));
    expect(check(without)).toEqual([]);
    expect(JSON.stringify(catalogEntries(catalog))).not.toMatch(/ocr/i);
  });

  test('ignores GATEWAY_MODEL_AFXM_OCR: the override is for Bedrock IDs', () => {
    const overridden = loadLiteLLMConfig(CATALOG_PATH, {
      GATEWAY_MODEL_AFXM_OCR: 'eu.anthropic.claude-sonnet-5',
    });
    expect(overridden.overrides).toEqual({});
    expect(overridden).toEqual(catalog);
  });

  test.each([
    'mistral/mistral-ocr-latest',
    'azure_ai/mistral-document-ai-2505',
    'cohere/parse-v5.0',
    'reducto/parse-v3',
    'vertex_ai/deepseek-ai/deepseek-ocr-maas',
    'vertex_ai/mistral-ocr-latest',
    'bedrock/converse/eu.mistral.pixtral-large-2502-v1:0',
  ])('provider allowlist: rejects the OCR model %s', (model) => {
    expect(check(withOcr({ model }))).toEqual([
      `afxm-ocr: ${model}: the OCR model must be one of vertex_ai/mistral-ocr-2505 (Vertex AI only)`,
    ]);
  });

  test.each([
    [{ modelName: 'ocr' }, 'ocr: vertex_ai/mistral-ocr-2505'],
    [{ catalogId: 'ocr' }, WHERE],
  ] as [Partial<LiteLLMModel>, string][])('must be the group afxm-ocr (%j)', (patch, where) => {
    expect(check(withOcr(patch))).toEqual([
      `${where}: the OCR entry must be group afxm-ocr with model_info.catalog_id afxm-ocr`,
    ]);
  });

  test.each([undefined, 'os.environ/OTHER', '{"type":"service_account"}'])(
    'takes its credentials only from GOOGLE_CREDENTIALS_JSON (%j)',
    (vertexCredentials) => {
      expect(check(withOcr({ vertexCredentials }))).toEqual([
        `${WHERE}: vertex_credentials must be os.environ/GOOGLE_CREDENTIALS_JSON`,
      ]);
    },
  );

  test.each(['api_key', 'api_base', 'vertex_project', 'vertex_location'])(
    'must not set litellm_params.%s',
    (name) => {
      expect(check(withOcr({ paramNames: [...ocr().paramNames, name] }))).toEqual([
        `${WHERE}: litellm_params.${name} must not be set; the container fills in project and location`,
      ]);
    },
  );

  test('needs mode ocr, one positive per-page price in both places, and a bounded timeout', () => {
    expect(check(withOcr({ mode: 'chat' }))).toEqual([`${WHERE}: model_info.mode must be ocr`]);
    const price = `${WHERE}: ocr_cost_per_page must be a positive USD price per page in litellm_params and in model_info`;
    expect(check(withOcr({ ocrCostPerPage: undefined }))).toEqual([price]);
    expect(check(withOcr({ ocrCostPerPageInfo: 0 }))).toEqual([price]);
    expect(check(withOcr({ ocrCostPerPage: -1 }))).toEqual([price]);
    expect(check(withOcr({ ocrCostPerPage: '0.0005' }))).toEqual([price]);
    expect(check(withOcr({ ocrCostPerPageInfo: 0.001 }))).toEqual([
      `${WHERE}: ocr_cost_per_page must be the same in litellm_params and model_info`,
    ]);
    for (const timeout of [undefined, 0, 601, '120']) {
      expect(check(withOcr({ timeout }))).toEqual([
        `${WHERE}: litellm_params.timeout must be between 1 and 600 seconds`,
      ]);
    }
    expect(check(withOcr({ timeout: 600 }))).toEqual([]);
  });

  test('never takes part in a fallback, as a source or as a target', () => {
    const fallbacks = catalog.routerSettings.fallbacks as Record<string, string[]>[];
    const never = (group: string) =>
      `Group ${group} must not take part in a fallback: it never answers for, or hands over to, another group`;
    // OCR never falls back to a chat model.
    expect(check(withRouter({ fallbacks: [...fallbacks, { [OCR_GROUP]: ['complex'] }] }))).toEqual([
      never(OCR_GROUP),
    ]);
    // A chat group never falls back to OCR or to Gemini.
    expect(
      check(
        withRouter({ fallbacks: [{ simple: ['standard', OCR_GROUP] }, ...fallbacks.slice(1)] }),
      ),
    ).toEqual([never(OCR_GROUP)]);
    expect(
      check(withRouter({ fallbacks: [...fallbacks, { [GEMINI_GROUP]: ['complex'] }] })),
    ).toEqual([never(GEMINI_GROUP)]);
  });

  test.each(['default_fallbacks', 'context_window_fallbacks', 'content_policy_fallbacks'])(
    'router_settings.%s must not be set: it applies to every group',
    (name) => {
      expect(check(withRouter({ [name]: ['complex'] }))).toEqual([
        `router_settings.${name} must not be set: it would send OCR and Gemini requests to other groups`,
      ]);
      expect(check(withRouter({ [name]: [] }))).toEqual([]);
    },
  );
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
      'general_settings.disable_env_credential_login must be true; admins sign in through SSO ' +
        '(the container turns it off when no SSO client is configured)',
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
    expect(check(withGeneral({ disable_env_credential_login: false }))).toEqual([
      expect.stringContaining(
        'general_settings.disable_env_credential_login must be true',
      ) as string,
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

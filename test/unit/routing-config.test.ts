import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BEDROCK_FAMILIES,
  BEDROCK_PREFIXES,
  BEDROCK_WILDCARDS,
  bedrockPrefix,
  CATALOG_PATH,
  catalogEntries,
  CONVERSE_PREFIX,
  EMBEDDING_FAMILY,
  EMBEDDING_MODE,
  EMBEDDING_MODELS,
  isSpecialFamily,
  isGeminiGroup,
  GEMINI_CREDENTIALS_REFERENCE,
  GEMINI_FAMILY,
  GEMINI_BARE_GROUP,
  GEMINI_GROUP,
  GEMINI_GROUPS,
  GEMINI_MODEL,
  groupModels,
  groupNames,
  isOpen,
  isWildcard,
  loadLiteLLMConfig,
  loadSwitchyardConfig,
  MAX_REQUEST_TIMEOUT_SECONDS,
  isVertexFamily,
  METRICS_CALLBACK,
  OCR_FAMILY,
  OCR_GROUP,
  OCR_MODELS,
  OPEN_PREFIX,
  KEY_LIMITS,
  OPTIONAL_FALLBACK_LISTS,
  openModels,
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
/** Two of the wildcard groups: every EU Claude, and every EU Nova, inference profile. */
const CLAUDE_ANY = 'bedrock/eu.anthropic.claude-*';
const NOVA_ANY = 'bedrock/eu.amazon.nova-*';
const WILDCARD_RULE =
  'a wildcard entry must be one of ' +
  Object.entries(BEDROCK_WILDCARDS)
    .map(([group, entry]) => `${group} (${entry.family})`)
    .join(', ');
const OPEN_RULE =
  'an entry without a tier and prices must be group bedrock/<Bedrock ID> on model bedrock/converse/<the same ID>';
const claudeRule = (where: string) =>
  `${where}: a claude model must have an ID that starts with eu.anthropic.claude- or global.anthropic.claude-: an EU inference profile or an in-Region model, and a global profile only when the model has no EU profile`;
const novaRule = (where: string) =>
  `${where}: a nova model must have an ID that starts with eu.amazon.nova- or global.amazon.nova-: an EU inference profile or an in-Region model, and a global profile only when the model has no EU profile`;
/** The priced entries and their groups: what the catalog held before the bedrock/<ID> groups. */
const PRICED_DEPLOYMENTS = 12;
const OPEN_MODELS = 59;
const WILDCARDS = Object.keys(BEDROCK_WILDCARDS).length;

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
    expect(PROFILE_NAMES.sort()).toEqual(['capable-first', 'random', 'stage']);
    for (const name of PROFILE_NAMES) {
      expect(fs.readdirSync(profileDirectory(name))).toEqual(['switchyard.toml']);
    }
    // The default path is the catalog.
    expect(loadLiteLLMConfig(undefined, {})).toEqual(catalog);
  });

  test.each(PROFILE_NAMES)('is consistent with the %s routing profile', (name) => {
    expect(check(catalog, switchyard(name))).toEqual([]);
    // capable-first is an example of the Stage algorithm with another picker.
    expect(switchyard(name).algorithm).toBe(name === 'capable-first' ? 'stage' : name);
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
      ...openModels(catalog).map((m) => m.group),
      ...Object.keys(BEDROCK_WILDCARDS),
      ...EMBEDDING_MODELS.map((id) => OPEN_PREFIX + id),
      ...Object.keys(GEMINI_PINNED).flatMap((name) => [name, `gemini/${name}`]),
      GEMINI_GROUP,
      GEMINI_BARE_GROUP,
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
    expect(new Set(entries.map((e) => e.family))).toEqual(new Set(['claude', 'nova']));
  });

  test('calls allowed Bedrock IDs only, through the Converse API; the priced entries are EU profiles', () => {
    expect(catalog.models).toHaveLength(
      PRICED_DEPLOYMENTS + OPEN_MODELS + WILDCARDS + EMBEDDING_MODELS.length + GEMINI_ENTRIES + 1,
    );
    const bedrock = catalog.models.filter((m) => !isSpecialFamily(m.family));
    expect(bedrock).toHaveLength(PRICED_DEPLOYMENTS + OPEN_MODELS + WILDCARDS);
    for (const model of bedrock) {
      expect(model.model.startsWith(CONVERSE_PREFIX)).toBe(true);
      const prefix = bedrockPrefix(model.model.slice(CONVERSE_PREFIX.length));
      expect(prefix).toBeDefined();
      expect(BEDROCK_PREFIXES[prefix!]).toBe(model.family);
      expect(model.awsRegionName).toBe('os.environ/AWS_REGION');
    }
    for (const model of bedrock.filter((m) => !isOpen(m)))
      expect(model.model).toMatch(/^bedrock\/converse\/eu\.(anthropic\.claude-|amazon\.nova-)/);
  });

  test('allows one table of ID prefixes: EU profiles, in-Region models, and global-only families', () => {
    expect(BEDROCK_PREFIXES).toEqual({
      'eu.anthropic.claude-': 'claude',
      'global.anthropic.claude-': 'claude',
      'eu.amazon.nova-': 'nova',
      'global.amazon.nova-': 'nova',
      'global.amazon.ergo-': 'ergo',
      'global.openai.gpt-': 'openai',
      'openai.gpt-oss-': 'openai',
      'eu.meta.llama': 'meta',
      'eu.mistral.pixtral-': 'mistral',
      'mistral.devstral-': 'mistral',
      'mistral.magistral-': 'mistral',
      'mistral.ministral-': 'mistral',
      'mistral.mistral-large-': 'mistral',
      'global.xai.grok-': 'xai',
      'global.zai.glm-': 'zai',
      'zai.glm-': 'zai',
      'global.moonshotai.kimi-': 'moonshot',
      'qwen.qwen3-': 'qwen',
      'nvidia.nemotron-': 'nvidia',
      'minimax.minimax-': 'minimax',
      'google.gemma-': 'gemma',
    });
    expect(BEDROCK_FAMILIES).toEqual([
      'claude',
      'nova',
      'ergo',
      'openai',
      'meta',
      'mistral',
      'xai',
      'zai',
      'moonshot',
      'qwen',
      'nvidia',
      'minimax',
      'gemma',
    ]);
    // No US geography, no embedding model, and no prefix that is a whole vendor or geography.
    for (const prefix of Object.keys(BEDROCK_PREFIXES)) {
      expect(prefix).not.toMatch(/^(us|apac|jp|au)\./);
      expect(prefix).not.toMatch(/embed|cohere|twelvelabs|titan/);
      expect(prefix.split('.').length).toBeGreaterThanOrEqual(
        prefix.match(/^(eu|global)\./) ? 3 : 2,
      );
      expect(prefix.endsWith('.')).toBe(false);
    }
    for (const id of [
      'us.amazon.ergo-1.0',
      'us.anthropic.claude-sonnet-5-5',
      'eu.cohere.embed-v4:0',
      'global.cohere.embed-v4:0',
      'eu.twelvelabs.pegasus-1-2-v1:0',
      'amazon.titan-embed-text-v2:0',
      'amazon.nova-pro-v1:0',
      'anthropic.claude-sonnet-5-5',
      'mistral.voxtral-mini-3b-2507',
      'openai.gpt-5.4',
      'eu.openai.gpt-5.4',
    ])
      expect(bedrockPrefix(id)).toBeUndefined();
    expect(bedrockPrefix('global.amazon.ergo-1.0')).toBe('global.amazon.ergo-');
    expect(bedrockPrefix('qwen.qwen3-32b-v1:0')).toBe('qwen.qwen3-');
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
    'global.amazon.nova-premier-v1:0',
    'eu.meta.llama4-maverick-v1:0',
    'globalx.anthropic.claude-sonnet-5-5',
    'eu-global.anthropic.claude-sonnet-5-5',
  ])('rejects %s as a claude model: not an EU or global Claude inference profile', (id) => {
    const model = CONVERSE_PREFIX + id;
    // One problem for each deployment of the entry, and nothing else.
    expect(check(withEntry('claude-sonnet', { model }))).toEqual(
      ['complex', 'switchyard', 'claude-sonnet'].map((group) => claudeRule(`${group}: ${model}`)),
    );
  });

  test.each(['us.amazon.nova-pro-v1:0', 'amazon.nova-pro-v1:0', 'eu.anthropic.claude-haiku-5-5'])(
    'rejects %s as a nova model: not an EU or global Nova inference profile',
    (id) => {
      const model = CONVERSE_PREFIX + id;
      expect(check(withEntry('nova-pro', { model }))).toEqual(
        ['standard', 'nova-pro'].map((group) => novaRule(`${group}: ${model}`)),
      );
    },
  );

  test.each([
    ['claude-sonnet', 'global.anthropic.claude-fable-5-2'],
    ['claude-haiku', 'global.anthropic.claude-sonnet-4-20250514-v1:0'],
    ['nova-lite', 'global.amazon.nova-premier-v1:0'],
  ])('region policy: accepts %s on the global profile %s', (catalogId, id) => {
    // The fallback for a model with no EU profile. The ID is the record of
    // where the model runs: regionOf reads it.
    const moved = withEntry(catalogId, { model: CONVERSE_PREFIX + id });
    expect(check(moved)).toEqual([]);
    expect(regionOf(id)).toBe('global');
  });

  test.each([
    ['claude-sonnet', 'global.anthropic.claude-sonnet-5-5'],
    ['claude-haiku', 'global.anthropic.claude-opus-5'],
    ['nova-lite', 'global.amazon.nova-2-lite-v1:0'],
  ])('region policy: refuses %s on %s while the catalog holds the EU profile', (catalogId, id) => {
    const moved = withEntry(catalogId, { model: CONVERSE_PREFIX + id });
    expect(check(moved)).toEqual([
      `${id}: the catalog also holds eu.${id.slice('global.'.length)}; use the EU profile and remove the global one`,
    ]);
  });

  test('a priced entry may be an in-Region model of an allowed vendor', () => {
    const moved = withEntry('nova-micro', {
      model: CONVERSE_PREFIX + 'qwen.qwen3-coder-next',
      family: 'qwen',
    });
    expect(check(moved)).toEqual([]);
    expect(regionOf('qwen.qwen3-coder-next')).toBe('eu');
  });

  test('regionOf reads eu or global from a profile ID or a Vertex AI location', () => {
    expect(regionOf('eu.anthropic.claude-sonnet-5-5')).toBe('eu');
    expect(regionOf('global.anthropic.claude-sonnet-5-5')).toBe('global');
    expect(regionOf('global')).toBe('global');
    expect(regionOf('europe-west4')).toBe('eu');
    expect(regionOf('eu')).toBe('eu');
    for (const entry of catalogEntries(catalog)) expect(regionOf(entry.bedrockId)).toBe('eu');
    // An in-Region model has no geography prefix and runs in the calling EU Region.
    expect(regionOf('openai.gpt-oss-120b-1:0')).toBe('eu');
    expect(regionOf('global.openai.gpt-5.4')).toBe('global');
  });

  test.each(['titan', 'Claude', '', undefined, 7])('rejects the model family %j', (family) => {
    expect(check(withEntry('nova-micro', { family }))).toEqual(
      ['simple', 'nova-micro'].map(
        (group) =>
          `${group}: ${NOVA_MICRO}: model_info.catalog_family must be one of ${BEDROCK_FAMILIES.join(', ')}`,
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

  test.each(['api_key', 'api_base', 'aws_access_key_id', 'aws_secret_access_key'])(
    'rejects litellm_params.%s on a priced entry: the task role is the only credential',
    (name) => {
      const paramNames = ['model', name];
      expect(check(withDeployment('complex', 'claude-sonnet', { paramNames }))).toEqual([
        `complex: ${SONNET}: litellm_params.${name} must not be set`,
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
    // The bedrock/<ID> group of the old model is its own entry and keeps calling it.
    expect(JSON.stringify(overridden.models.filter((m) => !isOpen(m)))).not.toContain(
      'claude-sonnet-5-5',
    );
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
      GATEWAY_MODEL_CLAUDE_SONNET: 'global.anthropic.claude-fable-5-2',
    });
    expect(check(overridden)).toEqual([]);
    expect(groupModels(overridden, 'complex')).toEqual([
      'bedrock/converse/global.anthropic.claude-fable-5-2',
    ]);
  });

  test('refuses an override to the global profile of a model the catalog has in the EU', () => {
    const overridden = loadLiteLLMConfig(CATALOG_PATH, {
      GATEWAY_MODEL_CLAUDE_SONNET: 'global.anthropic.claude-sonnet-5',
    });
    expect(check(overridden)).toEqual([
      'global.anthropic.claude-sonnet-5: the catalog also holds eu.anthropic.claude-sonnet-5; use the EU profile and remove the global one',
    ]);
  });

  test.each([
    ['us.anthropic.claude-sonnet-5', /a claude model must have an ID that starts with eu\./],
    ['anthropic.claude-sonnet-5', /a claude model must have an ID that starts with eu\./],
    ['eu.amazon.nova-premier-v1:0', /a claude model must have an ID that starts with eu\./],
    ['global.openai.gpt-5.4', /a claude model must have an ID that starts with eu\./],
    // A pinned entry never becomes a wildcard: only the bedrock/<prefix>* groups are.
    ['eu.anthropic.claude-*', /an entry without a tier and prices must be group bedrock\//],
    ['*', /an entry without a tier and prices must be group bedrock\//],
    ['bedrock/converse/eu.anthropic.claude-sonnet-5', /must use the Bedrock Converse API/],
    ['arn:aws:bedrock:eu-west-1:123456789012:inference-profile/x', /must use the Bedrock Converse/],
  ])('rejects the override %s', (value, problem) => {
    const overridden = loadLiteLLMConfig(CATALOG_PATH, { GATEWAY_MODEL_CLAUDE_SONNET: value });
    const problems = check(overridden);
    // Each of the entry's three deployments is reported.
    expect(problems.filter((p) => problem.test(p))).toHaveLength(3);
  });
});

/**
 * The pinned Gemini models and where each runs: undefined is VERTEXAI_LOCATION
 * (europe-west1). One call per model and location on 2026-12-10 (docs/MODELS.md).
 */
const GEMINI_PINNED: Record<string, string | undefined> = {
  'gemini-2.5-flash': undefined,
  'gemini-2.5-flash-lite': undefined,
  'gemini-2.5-pro': undefined,
  'gemini-3.1-flash-lite': 'eu',
  'gemini-3.5-flash': 'eu',
  'gemini-3.5-flash-lite': 'eu',
  'gemini-3.7-flash': 'eu',
  'gemini-3.8-flash': 'eu',
  'gemini-3-flash-preview': 'global',
  'gemini-3.1-pro-preview': 'global',
  'gemini-3.6-flash': 'global',
};
/** Two names per pinned model, and the two wildcard groups. */
const GEMINI_ENTRIES = 2 * Object.keys(GEMINI_PINNED).length + 2;

describe('the pinned Gemini models (Vertex AI)', () => {
  const pinned = (group: string): LiteLLMModel => {
    const found = catalog.models.filter((m) => m.modelName === group);
    if (found.length !== 1) throw new Error('expected one entry in ' + group);
    return found[0];
  };
  const withPinned = (group: string, patch: Partial<LiteLLMModel>): LiteLLMConfig =>
    withModels((m) => (m.modelName === group ? { ...m, ...patch } : m));

  test('each verified model has two names, one model, and the location that serves it', () => {
    const entries = catalog.models.filter(
      (m) => m.family === GEMINI_FAMILY && !isWildcard(m.model),
    );
    expect(entries.map((m) => m.modelName)).toEqual(
      Object.keys(GEMINI_PINNED).flatMap((name) => [name, `gemini/${name}`]),
    );
    for (const [name, location] of Object.entries(GEMINI_PINNED)) {
      for (const group of [name, `gemini/${name}`]) {
        expect(pinned(group)).toEqual({
          modelName: group,
          model: `vertex_ai/${name}`,
          catalogId: 'gemini',
          family: 'gemini',
          vertexCredentials: GEMINI_CREDENTIALS_REFERENCE,
          ...(location !== undefined ? { vertexLocation: location } : {}),
          paramNames: [
            'model',
            'vertex_credentials',
            ...(location !== undefined ? ['vertex_location'] : []),
          ],
        });
        expect(isGeminiGroup(group)).toBe(true);
        expect(routedGroups(catalog)).not.toContain(group);
      }
    }
  });

  test('EU first: global only where named, and never a location outside the EU', () => {
    const locations = Object.values(GEMINI_PINNED);
    expect(new Set(locations)).toEqual(new Set([undefined, 'eu', 'global']));
    expect(
      Object.entries(GEMINI_PINNED)
        .filter(([, location]) => location === 'global')
        .map(([name]) => name),
    ).toEqual(['gemini-3-flash-preview', 'gemini-3.1-pro-preview', 'gemini-3.6-flash']);
  });

  test.each(['us-central1', 'us', 'asia-southeast1', 'europe', '', 7, null])(
    'refuses vertex_location %p',
    (vertexLocation) => {
      const config = withModels((m) =>
        m.model === 'vertex_ai/gemini-3.6-flash' ? { ...m, vertexLocation } : m,
      );
      expect(check(config)).toEqual(
        ['gemini-3.6-flash', 'gemini/gemini-3.6-flash'].map(
          (group) =>
            `${group}: vertex_ai/gemini-3.6-flash: litellm_params.vertex_location must be an EU Vertex AI location (eu, europe-west1, ...) or global`,
        ),
      );
    },
  );

  test.each(['eu', 'europe-west1', 'europe-west4', 'global'])(
    'accepts vertex_location %s',
    (vertexLocation) => {
      expect(
        check(
          withModels((m) =>
            m.model === 'vertex_ai/gemini-3.6-flash' ? { ...m, vertexLocation } : m,
          ),
        ),
      ).toEqual([]);
    },
  );

  test('a pinned model needs both names, one location, and a group that matches its model', () => {
    expect(check(withModels((m) => (m.modelName === 'gemini-3.6-flash' ? undefined : m)))).toEqual([
      'Gemini model gemini-3.6-flash must have exactly two entries, groups gemini-3.6-flash and gemini/gemini-3.6-flash; found gemini/gemini-3.6-flash',
    ]);
    expect(check(withPinned('gemini-3.6-flash', { vertexLocation: 'eu' }))).toEqual([
      'Gemini model gemini-3.6-flash must run in one location under both of its names',
    ]);
    expect(check(withPinned('gemini-3.6-flash', { modelName: 'gemini-flash' }))).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^Gemini model gemini-3\.6-flash must have exactly two entries/),
        expect.stringMatching(
          /^gemini-flash: vertex_ai\/gemini-3\.6-flash: a Gemini entry must be/,
        ),
      ]),
    );
    expect(
      check(
        withModels((m) =>
          m.model === 'vertex_ai/gemini-3.6-flash' ? { ...m, model: 'vertex_ai/claude-3' } : m,
        ),
      ),
    ).toEqual(
      ['gemini-3.6-flash', 'gemini/gemini-3.6-flash'].map((group): unknown =>
        expect.stringContaining(`${group}: vertex_ai/claude-3: a Gemini entry must be`),
      ),
    );
  });

  test.each(['gemini-3.6-flash', 'gemini/gemini-2.5-pro'])(
    '%s never takes part in a fallback',
    (group) => {
      const fallbacks = catalog.routerSettings.fallbacks as unknown[];
      expect(
        check(withRouter({ fallbacks: [...fallbacks, { 'claude-sonnet': [group] }] })),
      ).toContain(
        `Group ${group} must not take part in a fallback: it never answers for, or hands over to, another group`,
      );
    },
  );
});

describe('the optional Gemini entry (Vertex AI)', () => {
  /** The entry of one of the two Gemini groups; `gemini/gemini-*` unless named. */
  const gemini = (group = GEMINI_GROUP): LiteLLMModel => {
    const found = catalog.models.filter((m) => m.modelName === group);
    if (found.length !== 1) throw new Error('expected one entry in ' + group);
    return found[0];
  };
  const withGemini = (patch: Partial<LiteLLMModel>, group = GEMINI_GROUP): LiteLLMConfig =>
    withModels((m) => (m.modelName === group ? { ...m, ...patch } : m));
  const WHERE = 'gemini/gemini-*: vertex_ai/gemini-*';

  test('has a second group for the bare names LiteLLM lists: gemini-<model>', () => {
    expect(GEMINI_GROUPS).toEqual(['gemini/gemini-*', 'gemini-*']);
    expect(GEMINI_BARE_GROUP).toBe('gemini-*');
    expect(
      catalog.models
        .filter((m) => m.family === GEMINI_FAMILY && isWildcard(m.model))
        .map((m) => m.modelName),
    ).toEqual([GEMINI_GROUP, GEMINI_BARE_GROUP]);
    // The same deployment under the other name: one model, one credential reference.
    expect(gemini(GEMINI_BARE_GROUP)).toEqual({ ...gemini(), modelName: GEMINI_BARE_GROUP });
    expect(routedGroups(catalog)).not.toContain(GEMINI_BARE_GROUP);
    // It is held to the same rules as the first group.
    expect(check(withGemini({ model: 'vertex_ai/*' }, GEMINI_BARE_GROUP))).toEqual([
      'gemini-*: vertex_ai/*: a Gemini entry must be group gemini/gemini-* or gemini-* on model vertex_ai/gemini-*, or group gemini-<model> or gemini/gemini-<model> on model vertex_ai/gemini-<model>',
    ]);
    expect(check(withGemini({ vertexCredentials: undefined }, GEMINI_BARE_GROUP))).toEqual([
      'gemini-*: vertex_ai/gemini-*: vertex_credentials must be os.environ/GOOGLE_CREDENTIALS_JSON',
    ]);
    // Either group alone is valid.
    for (const group of GEMINI_GROUPS)
      expect(check(withModels((m) => (m.modelName === group ? undefined : m)))).toEqual([]);
  });

  test.each(GEMINI_GROUPS)('%s never takes part in a fallback', (group) => {
    const fallbacks = catalog.routerSettings.fallbacks as unknown[];
    expect(
      check(withRouter({ fallbacks: [...fallbacks, { 'claude-sonnet': [group] }] })),
    ).toContain(
      `Group ${group} must not take part in a fallback: it never answers for, or hands over to, another group`,
    );
  });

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
    expect(without.models).toHaveLength(catalog.models.length - GEMINI_ENTRIES);
    expect(check(without)).toEqual([]);
  });

  test.each([
    [{ modelName: 'gemini' }, 'gemini: vertex_ai/gemini-*'],
    [{ modelName: 'gemini/*' }, 'gemini/*: vertex_ai/gemini-*'],
    [{ model: 'vertex_ai/gemini-9-unknown' }, 'gemini/gemini-*: vertex_ai/gemini-9-unknown'],
    [{ model: 'gemini/gemini-*' }, 'gemini/gemini-*: gemini/gemini-*'],
    [{ model: 'vertex_ai/*' }, 'gemini/gemini-*: vertex_ai/*'],
  ])('must be exactly the wildcard group on the wildcard model (%j)', (patch, where) => {
    expect(check(withGemini(patch)).filter((problem) => problem.startsWith(where))).toEqual([
      `${where}: a Gemini entry must be group gemini/gemini-* or gemini-* on model vertex_ai/gemini-*, or group gemini-<model> or gemini/gemini-<model> on model vertex_ai/gemini-<model>`,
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
        name === 'vertex_location'
          ? `${WHERE}: litellm_params.vertex_location must not be set on a wildcard group; it runs in VERTEXAI_LOCATION`
          : `${WHERE}: litellm_params.${name} must not be set; the container fills in the project`,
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
      'gemini/gemini-*: gemini/gemini-2.5-pro: a Gemini entry must be group gemini/gemini-* or gemini-* on model vertex_ai/gemini-*, or group gemini-<model> or gemini/gemini-<model> on model vertex_ai/gemini-<model>',
      'gemini/gemini-*: gemini/gemini-2.5-pro: vertex_credentials must be os.environ/GOOGLE_CREDENTIALS_JSON',
      'gemini/gemini-*: gemini/gemini-2.5-pro: litellm_params.api_key must not be set; the container fills in the project',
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
        expect.stringContaining(
          `nova-pro: ${NOVA_PRO}: a Gemini entry must be group gemini/gemini-*`,
        ),
        `nova-pro: ${NOVA_PRO}: vertex_credentials must be os.environ/GOOGLE_CREDENTIALS_JSON`,
      ]),
    );
    // A Gemini model under a Bedrock family is held to the Bedrock rules.
    expect(check(withGemini({ family: 'claude' }))).toEqual(
      expect.arrayContaining([
        `${WHERE}: ${OPEN_RULE}`,
        `${WHERE}: aws_region_name must be os.environ/AWS_REGION`,
      ]),
    );
  });
});

describe('the Bedrock wildcard groups', () => {
  const wildcard = (group: string): LiteLLMModel => {
    const found = catalog.models.filter((m) => m.modelName === group);
    expect(found).toHaveLength(1);
    return found[0];
  };
  const withWildcard = (group: string, change: Partial<LiteLLMModel>): LiteLLMConfig =>
    withModels((m) => (m.modelName === group ? { ...m, ...change } : m));

  test('are one per allowed ID prefix, except a global prefix whose family has an EU one', () => {
    const prefixes = Object.keys(BEDROCK_PREFIXES).filter(
      (prefix) => !['global.anthropic.claude-', 'global.amazon.nova-'].includes(prefix),
    );
    expect(BEDROCK_WILDCARDS).toEqual(
      Object.fromEntries(
        prefixes.map((prefix) => [
          `bedrock/${prefix}*`,
          { model: `bedrock/converse/${prefix}*`, family: BEDROCK_PREFIXES[prefix] },
        ]),
      ),
    );
    expect(WILDCARDS).toBe(19);
    expect(BEDROCK_WILDCARDS[CLAUDE_ANY]).toEqual({
      model: 'bedrock/converse/eu.anthropic.claude-*',
      family: 'claude',
    });
    // Nothing broader than a model family: never a whole vendor, geography, or provider.
    for (const group of Object.keys(BEDROCK_WILDCARDS)) {
      expect(group).toMatch(/^bedrock\/[a-z0-9.-]*[a-z0-9-]\*$/);
      expect(group).not.toMatch(/^bedrock\/(us|apac)\./);
    }
    expect(isWildcard('bedrock/converse/eu.anthropic.claude-*')).toBe(true);
    expect(isWildcard(GEMINI_MODEL)).toBe(true);
    expect(isWildcard(SONNET)).toBe(false);
  });

  test('the catalog ships every one of them, with catalog_id and catalog_family only', () => {
    expect(
      catalog.models.filter((m) => m.modelName.startsWith(OPEN_PREFIX) && isWildcard(m.model)),
    ).toHaveLength(WILDCARDS);
    for (const [group, expected] of Object.entries(BEDROCK_WILDCARDS)) {
      expect(wildcard(group)).toMatchObject({
        model: expected.model,
        family: expected.family,
        awsRegionName: 'os.environ/AWS_REGION',
        // No tier and no price: one of either cannot fit every model.
        paramNames: ['model', 'aws_region_name'],
      });
      expect(wildcard(group).tier).toBeUndefined();
      expect(wildcard(group).inputCostPerToken).toBeUndefined();
      expect(wildcard(group).outputCostPerToken).toBeUndefined();
    }
    expect(wildcard(CLAUDE_ANY).catalogId).toBe('claude-any');
    expect(wildcard(NOVA_ANY).catalogId).toBe('nova-any');
  });

  test('is not a catalog entry, a tier member, or a routed group', () => {
    expect(catalogEntries(catalog).map((e) => e.catalogId)).not.toEqual(
      expect.arrayContaining(['claude-any']),
    );
    expect(catalogEntries(catalog).map((e) => e.catalogId)).not.toContain('nova-any');
    for (const group of Object.keys(BEDROCK_WILDCARDS))
      expect(routedGroups(catalog)).not.toContain(group);
    for (const tier of [...TIERS, ROUTED_GROUP])
      for (const model of groupModels(catalog, tier)) expect(isWildcard(model)).toBe(false);
  });

  test('is optional: a catalog without the wildcard groups is valid', () => {
    const without = withModels((m) => (m.modelName in BEDROCK_WILDCARDS ? undefined : m));
    expect(without.models).toHaveLength(catalog.models.length - WILDCARDS);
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
    [NOVA_ANY, { model: 'bedrock/converse/eu.meta.llama-*' }],
    [CLAUDE_ANY, { modelName: 'bedrock/*' }],
    [CLAUDE_ANY, { modelName: 'bedrock/global.anthropic.claude-*' }],
    [CLAUDE_ANY, { modelName: 'claude-any' }],
    [NOVA_ANY, { modelName: 'bedrock/eu.anthropic.claude-*' }],
  ])('rejects %s changed to %j: the group names the model it calls', (group, change) => {
    const changed = withWildcard(group, change);
    const entry = changed.models.find(
      (m) => m.catalogId === wildcard(group).catalogId && m.model.includes('*'),
    );
    expect(entry).toBeDefined();
    expect(check(changed)).toContain(`${entry!.modelName}: ${entry!.model}: ${OPEN_RULE}`);
  });

  test.each([
    ['*', 'claude'],
    ['global.*', 'claude'],
    ['eu.*', 'claude'],
    ['eu.anthropic.*', 'claude'],
    ['us.anthropic.claude-*', 'claude'],
    ['us.amazon.ergo-*', 'ergo'],
    // The family has EU profiles, so a global model needs its own entry.
    ['global.anthropic.claude-*', 'claude'],
    ['global.amazon.nova-*', 'nova'],
    ['eu.cohere.embed-*', 'cohere'],
    ['amazon.titan-embed-*', 'nova'],
    ['mistral.*', 'mistral'],
    ['openai.*', 'openai'],
    // The right pattern under the wrong family.
    ['eu.anthropic.claude-*', 'nova'],
    ['global.openai.gpt-*', 'claude'],
  ])('rejects the wildcard bedrock/%s (%s): only the listed ones are allowed', (id, family) => {
    const changed = withWildcard(CLAUDE_ANY, {
      modelName: 'bedrock/' + id,
      model: 'bedrock/converse/' + id,
      family,
    });
    const problems = check(changed).filter((p) => p.startsWith(`bedrock/${id}: `));
    expect(problems).toEqual([`bedrock/${id}: bedrock/converse/${id}: ${WILDCARD_RULE}`]);
  });

  test('rejects a pinned or tier entry that points at a wildcard model', () => {
    for (const model of ['bedrock/converse/eu.anthropic.claude-*', 'bedrock/converse/*']) {
      const problems = check(withEntry('claude-sonnet', { model }));
      for (const group of ['complex', 'switchyard', 'claude-sonnet'])
        expect(problems).toContain(`${group}: ${model}: ${OPEN_RULE}`);
    }
  });

  test('rejects an exact model under a wildcard group name', () => {
    expect(check(withWildcard(CLAUDE_ANY, { model: SONNET }))).toContain(
      `${CLAUDE_ANY}: ${SONNET}: ${OPEN_RULE}`,
    );
  });

  test('has no tier and no price', () => {
    const where = `${CLAUDE_ANY}: bedrock/converse/eu.anthropic.claude-*`;
    expect(check(withWildcard(CLAUDE_ANY, { tier: 'complex' }))).toContain(
      `${where}: a bedrock/* entry has no catalog_tier and joins no tier group`,
    );
    const priced = `${where}: a bedrock/* entry must not set prices; a priced model is a catalog entry with a tier and a pinned group`;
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

  test.each([CLAUDE_ANY, NOVA_ANY, 'bedrock/global.openai.gpt-*', 'bedrock/global.openai.gpt-5.4'])(
    '%s never takes part in a fallback',
    (group) => {
      const refused = `Group ${group} must not take part in a fallback: it never answers for, or hands over to, another group`;
      const fallbacks = catalog.routerSettings.fallbacks as unknown[];
      expect(check(withRouter({ fallbacks: [...fallbacks, { [group]: ['complex'] }] }))).toContain(
        refused,
      );
      expect(
        check(withRouter({ fallbacks: [...fallbacks, { 'claude-sonnet': [group] }] })),
      ).toContain(refused);
    },
  );

  test('the shipped fallbacks name no wildcard group and no bedrock/<ID> group', () => {
    expect(JSON.stringify(catalog.routerSettings.fallbacks)).not.toContain('*');
    expect(JSON.stringify(catalog.routerSettings.fallbacks)).not.toContain(OPEN_PREFIX);
  });
});

describe('the open entries: one bedrock/<ID> group per listed model', () => {
  const GPT = 'bedrock/global.openai.gpt-5.4';
  const QWEN = 'bedrock/qwen.qwen3-32b-v1:0';
  const open = (group: string): LiteLLMModel => {
    const found = catalog.models.filter((m) => m.modelName === group);
    expect(found).toHaveLength(1);
    return found[0];
  };
  const withOpen = (group: string, change: Partial<LiteLLMModel>): LiteLLMConfig =>
    withModels((m) => (m.modelName === group ? { ...m, ...change } : m));
  /** The catalog with one more open entry. */
  const plus = (id: string, family: string, more: Partial<LiteLLMModel> = {}): LiteLLMConfig => ({
    ...catalog,
    models: [
      ...catalog.models,
      {
        ...open(GPT),
        modelName: 'bedrock/' + id,
        model: 'bedrock/converse/' + id,
        catalogId: 'added',
        family,
        ...more,
      },
    ],
  });

  test('each calls exactly the ID in its name, unpriced, with no tier', () => {
    const models = openModels(catalog);
    expect(models).toHaveLength(OPEN_MODELS);
    expect(new Set(models.map((m) => m.group)).size).toBe(OPEN_MODELS);
    for (const m of models) {
      expect(m.group).toBe(OPEN_PREFIX + m.bedrockId);
      expect(groupModels(catalog, m.group)).toEqual([CONVERSE_PREFIX + m.bedrockId]);
      expect(BEDROCK_PREFIXES[bedrockPrefix(m.bedrockId)!]).toBe(m.family);
      expect(m.region).toBe(m.bedrockId.startsWith('global.') ? 'global' : 'eu');
      const entry = open(m.group);
      expect(entry.paramNames).toEqual(['model', 'aws_region_name']);
      expect(entry.tier).toBeUndefined();
      expect(entry.inputCostPerToken).toBeUndefined();
      expect(isOpen(entry)).toBe(true);
    }
    expect(routedGroups(catalog)).toEqual(['simple', 'standard', 'switchyard']);
    // Not catalog entries: no dashboard price row, no bench price, no override variable.
    expect(catalogEntries(catalog)).toHaveLength(5);
  });

  test('cover every Bedrock family, and name the models that run outside the EU', () => {
    const models = openModels(catalog);
    // Every family but meta: its two Llama 3.2 models reached end of life and left the list. The
    // prefix and its wildcard group stay, so a later Llama EU profile is callable.
    expect([...new Set(models.map((m) => m.family))].sort()).toEqual(
      BEDROCK_FAMILIES.filter((family) => family !== 'meta').sort(),
    );
    expect(BEDROCK_FAMILIES).toContain('meta');
    expect(BEDROCK_WILDCARDS['bedrock/eu.meta.llama*']).toEqual({
      model: 'bedrock/converse/eu.meta.llama*',
      family: 'meta',
    });
    expect(groupModels(catalog, 'bedrock/eu.meta.llama*')).toEqual([
      'bedrock/converse/eu.meta.llama*',
    ]);
    // No model that Bedrock has retired is listed.
    for (const retired of [
      'eu.anthropic.claude-3-haiku-20240307-v1:0',
      'eu.anthropic.claude-3-sonnet-20240229-v1:0',
      'eu.meta.llama3-2-1b-instruct-v1:0',
      'eu.meta.llama3-2-3b-instruct-v1:0',
    ])
      expect(models.map((m) => m.bedrockId)).not.toContain(retired);
    expect(models.filter((m) => m.region === 'global').map((m) => m.bedrockId)).toEqual([
      'global.amazon.ergo-1.0',
      'global.openai.gpt-5.4',
      'global.openai.gpt-5.5',
      'global.openai.gpt-5.6-luna',
      'global.openai.gpt-5.6-sol',
      'global.openai.gpt-5.6-terra',
      'global.openai.gpt-6-astra',
      'global.openai.gpt-6-luna',
      'global.openai.gpt-6-sol',
      'global.openai.gpt-6.1-sol',
      'global.openai.gpt-6.1-terra',
      'global.openai.gpt-6.2-astra',
      'global.openai.gpt-6.2-sol',
      'global.xai.grok-4.6',
      'global.xai.grok-4.7',
      'global.zai.glm-5.3',
      'global.zai.glm-5.4',
      'global.moonshotai.kimi-k3',
      'global.moonshotai.kimi-k3.1',
    ]);
    // Every EU profile of a priced entry is also callable by its ID.
    for (const entry of catalogEntries(catalog))
      expect(models.map((m) => m.bedrockId)).toContain(entry.bedrockId);
    // No Claude or Nova model runs outside the EU.
    for (const m of models.filter((x) => ['claude', 'nova'].includes(x.family)))
      expect(m.region).toBe('eu');
  });

  test('is optional: the catalog is valid without them', () => {
    const without = withModels((m) => (m.modelName.startsWith(OPEN_PREFIX) ? undefined : m));
    expect(without.models).toHaveLength(PRICED_DEPLOYMENTS + GEMINI_ENTRIES + 1);
    expect(check(without)).toEqual([]);
  });

  test.each([
    ['us.amazon.ergo-1.0', 'ergo'],
    ['us.anthropic.claude-opus-5-5', 'claude'],
    ['apac.anthropic.claude-opus-5-5', 'claude'],
    ['eu.cohere.embed-v4:0', 'cohere'],
    ['global.cohere.embed-v4:0', 'cohere'],
    ['amazon.titan-embed-text-v2:0', 'nova'],
    ['eu.twelvelabs.pegasus-1-2-v1:0', 'twelvelabs'],
    ['mistral.voxtral-mini-3b-2507', 'mistral'],
    ['anthropic.claude-opus-5-5', 'claude'],
    ['amazon.nova-pro-v1:0', 'nova'],
    ['eu.openai.gpt-7', 'openai'],
    ['ai21.jamba-1-5-large-v1:0', 'ai21'],
    ['Global.OpenAI.GPT-5.4', 'openai'],
  ])('rejects bedrock/%s: not an allowed geography, vendor, or model kind', (id, family) => {
    expect(check(plus(id, family))).toEqual([
      `bedrock/${id}: bedrock/converse/${id}: ${id} is not a Bedrock model the gateway may call; the allowed ID prefixes are ${Object.keys(BEDROCK_PREFIXES).join(', ')}`,
    ]);
  });

  test('accepts a new model under an allowed prefix', () => {
    expect(check(plus('global.openai.gpt-7', 'openai'))).toEqual([]);
    expect(check(plus('nvidia.nemotron-ultra-4', 'nvidia'))).toEqual([]);
    expect(check(plus('global.anthropic.claude-fable-5-2', 'claude'))).toEqual([]);
  });

  test('refuses a global profile while the catalog holds the EU profile of the same model', () => {
    expect(check(plus('global.anthropic.claude-opus-5-5', 'claude'))).toEqual([
      'global.anthropic.claude-opus-5-5: the catalog also holds eu.anthropic.claude-opus-5-5; use the EU profile and remove the global one',
    ]);
    expect(check(plus('global.amazon.nova-2-lite-v1:0', 'nova'))).toEqual([
      'global.amazon.nova-2-lite-v1:0: the catalog also holds eu.amazon.nova-2-lite-v1:0; use the EU profile and remove the global one',
    ]);
  });

  test('the family is the one of the ID prefix', () => {
    expect(check(withOpen(GPT, { family: 'claude' }))).toEqual([
      `${GPT}: bedrock/converse/global.openai.gpt-5.4: model_info.catalog_family must be openai`,
    ]);
    expect(check(withOpen(QWEN, { family: undefined }))).toEqual([
      `${QWEN}: bedrock/converse/qwen.qwen3-32b-v1:0: model_info.catalog_family must be qwen`,
    ]);
  });

  test.each([
    { model: 'bedrock/converse/global.openai.gpt-5.5' },
    { model: 'bedrock/global.openai.gpt-5.4' },
    { model: 'bedrock/invoke/global.openai.gpt-5.4' },
    { model: 'openai/gpt-5.4' },
    { model: 'bedrock/converse/us.openai.gpt-5.4' },
  ])('the group name is the model it calls: rejects %j', (change) => {
    expect(check(withOpen(GPT, change))).toContain(`${GPT}: ${change.model}: ${OPEN_RULE}`);
  });

  test('carries no tier, price, credential, or endpoint', () => {
    const where = `${GPT}: bedrock/converse/global.openai.gpt-5.4`;
    expect(check(withOpen(GPT, { tier: 'complex' }))).toEqual([
      `${where}: a bedrock/* entry has no catalog_tier and joins no tier group`,
    ]);
    const priced = `${where}: a bedrock/* entry must not set prices; a priced model is a catalog entry with a tier and a pinned group`;
    expect(check(withOpen(GPT, { inputCostPerToken: 0.000001 }))).toEqual([priced]);
    expect(check(withOpen(GPT, { outputCostPerToken: 0.000001 }))).toEqual([priced]);
    expect(check(withOpen(GPT, { awsRegionName: 'us-east-1' }))).toEqual([
      `${where}: aws_region_name must be os.environ/AWS_REGION`,
    ]);
    for (const name of ['api_key', 'api_base', 'aws_access_key_id', 'aws_secret_access_key'])
      expect(check(withOpen(GPT, { paramNames: [...open(GPT).paramNames, name] }))).toEqual([
        `${where}: litellm_params.${name} must not be set`,
      ]);
    expect(check(withOpen(GPT, { configurableClientsideAuthParams: ['api_base'] }))).toEqual([
      'Model bedrock/converse/global.openai.gpt-5.4 must not set litellm_params.configurable_clientside_auth_params; it lets a request body override credentials',
    ]);
  });

  test('never joins a tier group, the routed group, or a pinned group', () => {
    for (const group of ['complex', 'switchyard', 'claude-sonnet']) {
      const moved = withOpen(GPT, { modelName: group });
      // Outside a bedrock/<ID> group an entry is a priced one, and is held to those rules.
      expect(check(moved)).toEqual(
        expect.arrayContaining([
          `${group}: bedrock/converse/global.openai.gpt-5.4: model_info.catalog_tier must be one of simple, standard, complex`,
          `${group}: bedrock/converse/global.openai.gpt-5.4: litellm_params.input_cost_per_token and output_cost_per_token must be positive USD prices per token`,
        ]),
      );
    }
  });

  test("has its own catalog_id: one per model, and never a priced entry's", () => {
    expect(check(withOpen(GPT, { catalogId: open(QWEN).catalogId }))).toEqual([
      `${GPT}: bedrock/converse/global.openai.gpt-5.4: catalog_id qwen-qwen3-32b-v1-0 already names bedrock/converse/qwen.qwen3-32b-v1:0`,
    ]);
    expect(check(withOpen(GPT, { catalogId: 'claude-sonnet' }))).toEqual([
      'catalog_id claude-sonnet names both a priced entry and a bedrock/* entry; give the bedrock/* entry its own',
    ]);
    expect(check(withOpen(GPT, { catalogId: undefined }))).toEqual([
      `${GPT}: bedrock/converse/global.openai.gpt-5.4: model_info.catalog_id must be a lowercase name such as claude-any`,
    ]);
    const ids = catalog.models.filter((m) => isOpen(m) && !isVertexFamily(m.family));
    expect(new Set(ids.map((m) => m.catalogId)).size).toBe(ids.length);
  });

  test('ignores a GATEWAY_MODEL_ variable: the group name says which model it calls', () => {
    const overridden = loadLiteLLMConfig(CATALOG_PATH, {
      [overrideVariable(String(open(GPT).catalogId))]: 'global.openai.gpt-5.5',
    });
    expect(overridden.models).toEqual(catalog.models);
    expect(overridden.overrides).toEqual({});
  });

  test('a repeat of a group is reported', () => {
    expect(check({ ...catalog, models: [...catalog.models, open(GPT)] })).toEqual([
      `Group ${GPT} lists the same catalog entry twice`,
    ]);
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

  test('router_settings.default_fallbacks must not be set: it applies to every group', () => {
    expect(check(withRouter({ default_fallbacks: ['complex'] }))).toEqual([
      'router_settings.default_fallbacks must not be set: it would send OCR and Gemini requests to other groups',
    ]);
    expect(check(withRouter({ default_fallbacks: [] }))).toEqual([]);
  });

  describe.each(OPTIONAL_FALLBACK_LISTS)('router_settings.%s', (name) => {
    const never = (group: string) =>
      `Group ${group} must not take part in a fallback: it never answers for, or hands over to, another group`;
    test('is optional, and the shipped catalog sets it', () => {
      expect(check(withRouter({ [name]: undefined }))).toEqual([]);
      expect(Array.isArray(catalog.routerSettings[name])).toBe(true);
      expect(JSON.stringify(catalog.routerSettings[name])).not.toContain('*');
    });

    test('follows the rules of fallbacks', () => {
      expect(check(withRouter({ [name]: ['complex'] }))).toEqual([
        `Each router_settings.${name} entry must be one \`group: [groups]\` mapping`,
      ]);
      expect(check(withRouter({ [name]: 'complex' }))).toEqual([
        `router_settings.${name} must be a list of \`group: [groups]\` mappings`,
      ]);
      expect(check(withRouter({ [name]: [{ simple: ['premium'] }] }))).toEqual([
        'Fallback target premium (for simple) is not a model group',
      ]);
      expect(check(withRouter({ [name]: [{ premium: ['complex'] }] }))).toEqual([
        'Fallback source premium is not a model group',
      ]);
      expect(check(withRouter({ [name]: [{ simple: ['simple'] }] }))).toEqual([
        'Group simple cannot fall back to itself',
      ]);
      expect(check(withRouter({ [name]: [{ simple: [] }] }))).toEqual([
        'Fallback for simple must list at least one group',
      ]);
      expect(
        check(withRouter({ [name]: [{ simple: ['standard'] }, { simple: ['complex'] }] })),
      ).toEqual([`router_settings.${name} lists simple twice`]);
      expect(check(withRouter({ [name]: [{ simple: [OCR_GROUP] }] }))).toContain(never(OCR_GROUP));
      expect(check(withRouter({ [name]: [{ [GEMINI_GROUP]: ['complex'] }] }))).toContain(
        never(GEMINI_GROUP),
      );
      // Unlike fallbacks, the list does not have to cover the tier groups.
      expect(check(withRouter({ [name]: [] }))).toEqual([]);
    });
  });
});

describe('the embedding entries (POST /v1/embeddings)', () => {
  const TITAN = 'amazon.titan-embed-text-v2:0';
  const WHERE = `bedrock/${TITAN}: bedrock/${TITAN}`;
  const withTitan = (patch: Partial<LiteLLMModel>): LiteLLMConfig =>
    withModels((m) => (m.modelName === OPEN_PREFIX + TITAN ? { ...m, ...patch } : m));

  test('are the three models verified in eu-west-1, each called by its Bedrock ID', () => {
    expect([EMBEDDING_FAMILY, EMBEDDING_MODE]).toEqual(['embedding', 'embedding']);
    expect(EMBEDDING_MODELS).toEqual([
      'amazon.titan-embed-text-v2:0',
      'cohere.embed-multilingual-v3',
      'eu.cohere.embed-v4:0',
    ]);
    const entries = catalog.models.filter((m) => m.family === EMBEDDING_FAMILY);
    expect(entries.map((m) => m.modelName)).toEqual(EMBEDDING_MODELS.map((id) => OPEN_PREFIX + id));
    expect(entries.find((m) => m.modelName === OPEN_PREFIX + TITAN)).toEqual({
      modelName: 'bedrock/' + TITAN,
      model: 'bedrock/' + TITAN,
      awsRegionName: 'os.environ/AWS_REGION',
      catalogId: 'titan-embed-text-v2',
      family: 'embedding',
      mode: 'embedding',
      paramNames: ['model', 'aws_region_name'],
    });
    expect(isSpecialFamily(EMBEDDING_FAMILY)).toBe(true);
    expect(isSpecialFamily('claude')).toBe(false);
  });

  test('are optional, unpriced, in no routed group, and not catalog entries', () => {
    expect(check(withModels((m) => (m.family === EMBEDDING_FAMILY ? undefined : m)))).toEqual([]);
    expect(JSON.stringify(catalogEntries(catalog))).not.toMatch(/embed/);
    expect(JSON.stringify(openModels(catalog))).not.toMatch(/embed/);
    for (const id of EMBEDDING_MODELS)
      expect(routedGroups(catalog)).not.toContain(OPEN_PREFIX + id);
  });

  test('rejects a model that is not on the list, and the Converse form', () => {
    const rule =
      'an embedding entry must be group bedrock/<ID> on model bedrock/<the same ID>, for one of ' +
      EMBEDDING_MODELS.join(', ');
    for (const id of [
      'cohere.embed-english-v3',
      'us.cohere.embed-v4:0',
      'global.cohere.embed-v4:0',
      'amazon.titan-embed-image-v1',
    ]) {
      const model = OPEN_PREFIX + id;
      expect(check(withTitan({ modelName: model, model }))).toEqual([
        `${model}: ${model}: ${rule}`,
      ]);
    }
    expect(check(withTitan({ model: CONVERSE_PREFIX + TITAN }))).toEqual([
      `bedrock/${TITAN}: ${CONVERSE_PREFIX}${TITAN}: ${rule}`,
    ]);
    expect(check(withTitan({ model: 'openai/text-embedding-3-small' }))).toEqual([
      `bedrock/${TITAN}: openai/text-embedding-3-small: ${rule}`,
    ]);
  });

  test('rejects a wrong mode, Region, tier, price, or credential', () => {
    expect(check(withTitan({ mode: 'chat' }))).toEqual([
      `${WHERE}: model_info.mode must be embedding`,
    ]);
    expect(check(withTitan({ awsRegionName: 'us-east-1' }))).toEqual([
      `${WHERE}: aws_region_name must be os.environ/AWS_REGION`,
    ]);
    expect(check(withTitan({ tier: 'simple' }))).toEqual([
      `${WHERE}: an embedding entry has no catalog_tier and joins no tier group`,
    ]);
    expect(check(withTitan({ inputCostPerToken: 0.00000002 }))).toEqual([
      `${WHERE}: an embedding entry must not set prices`,
    ]);
    expect(check(withTitan({ catalogId: undefined }))).toEqual([
      `${WHERE}: model_info.catalog_id must be a lowercase name such as titan-embed`,
    ]);
    expect(
      check(withTitan({ paramNames: ['model', 'aws_region_name', 'aws_access_key_id'] })),
    ).toEqual([`${WHERE}: litellm_params.aws_access_key_id must not be set`]);
  });

  test('never takes part in a fallback', () => {
    const group = OPEN_PREFIX + TITAN;
    const fallbacks = [...(catalog.routerSettings.fallbacks as unknown[]), { [group]: ['simple'] }];
    expect(check({ ...catalog, routerSettings: { ...catalog.routerSettings, fallbacks } })).toEqual(
      [
        `Group ${group} must not take part in a fallback: it never answers for, or hands over to, another group`,
      ],
    );
  });
});

describe('the capable-first example profile', () => {
  test('is Stage with the optional keys set, and leaves the default profile as it was', () => {
    expect(switchyard('capable-first').settings).toEqual({
      algorithm: 'stage',
      picker: 'capable_first',
      confidence_threshold: 0.5,
      recent_window: 3,
      only_on_wrong_signal_escalation: true,
      escalation_note: expect.stringMatching(/more capable model/) as unknown,
      deescalation_note: expect.stringMatching(/faster model/) as unknown,
    });
    expect(stage.settings).toEqual({
      algorithm: 'stage',
      picker: 'efficient_first',
      confidence_threshold: 0.5,
      recent_window: 3,
      only_on_wrong_signal_escalation: true,
    });
    expect(random.settings).toEqual({ algorithm: 'random', weights: [0.5, 0.5] });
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
      'general_settings.disable_env_credential_login must be true; admins sign in through SSO ' +
        '(the container turns it off when no SSO client is configured)',
      'litellm_settings.default_key_generate_params must set max_budget, rpm_limit, tpm_limit, max_parallel_requests, and budget_duration',
      'litellm_settings.upperbound_key_generate_params must set max_budget, rpm_limit, tpm_limit, max_parallel_requests, and budget_duration',
      'general_settings.global_max_parallel_requests must be a whole number above 0',
      'litellm_settings.request_timeout must be between 1 and 600 seconds',
    ]);
  });

  describe('no new key is unlimited', () => {
    const limits = (name: string) => catalog.litellmSettings[name] as Record<string, unknown>;
    const sections = ['default_key_generate_params', 'upperbound_key_generate_params'];

    test('the shipped defaults are at or below the shipped upper bounds', () => {
      for (const key of KEY_LIMITS)
        expect(limits(sections[0])[key] as number).toBeLessThanOrEqual(
          limits(sections[1])[key] as number,
        );
      expect(catalog.generalSettings.global_max_parallel_requests).toBe(200);
    });

    test.each(sections)('%s must set every limit', (name) => {
      for (const value of [undefined, null, [], '25'])
        expect(check(withLitellm({ [name]: value }))).toEqual([
          `litellm_settings.${name} must set ${KEY_LIMITS.join(', ')}, and budget_duration`,
        ]);
      for (const key of KEY_LIMITS)
        for (const value of [undefined, null, 0, -1, true, '60', Infinity])
          expect(check(withLitellm({ [name]: { ...limits(name), [key]: value } }))).toEqual([
            `litellm_settings.${name}.${key} must be a number above 0`,
          ]);
      for (const value of [undefined, 30, '', '30', '30 days', '0d', '1w'])
        expect(check(withLitellm({ [name]: { ...limits(name), budget_duration: value } }))).toEqual(
          [`litellm_settings.${name}.budget_duration must be a duration such as 30d`],
        );
    });

    test.each([...KEY_LIMITS])('the default %s may not pass its upper bound', (key) => {
      const above = (limits(sections[1])[key] as number) + 1;
      expect(
        check(withLitellm({ [sections[0]]: { ...limits(sections[0]), [key]: above } })),
      ).toEqual([
        `litellm_settings.default_key_generate_params.${key} must not be above the upper bound`,
      ]);
    });

    test.each([undefined, null, 0, -5, 1.5, true, '200'])(
      'global_max_parallel_requests %j is refused',
      (value) => {
        expect(check(withGeneral({ global_max_parallel_requests: value }))).toEqual([
          'general_settings.global_max_parallel_requests must be a whole number above 0',
        ]);
      },
    );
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

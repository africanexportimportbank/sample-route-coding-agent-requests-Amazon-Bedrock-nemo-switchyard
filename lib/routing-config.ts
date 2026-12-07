import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { parse as parseYaml } from 'yaml';
import { bedrockModelId } from './bedrock-policy';

/**
 * The model catalog (profiles/litellm.yaml) and the routing profiles
 * (profiles/<name>/switchyard.toml), loaded and validated together.
 *
 * The same catalog rules run again in the container at start
 * (docker/gateway/switchyard_gateway/catalog.py). Keep the two in step.
 */

export const PROFILES_DIR = path.resolve(__dirname, '..', 'profiles');
/** The one catalog: models, tiers, prices, fallbacks, and gateway settings. */
export const CATALOG_PATH = path.join(PROFILES_DIR, 'litellm.yaml');
// The gateway wrapper applies Switchyard to groups with two or more models and
// passes single-model groups through (docker/gateway/switchyard_gateway).
export const PLUGIN = 'switchyard_gateway.configured.ROUTING_PLUGIN';
/** The callback that writes one metrics log line per model call. */
export const METRICS_CALLBACK = 'switchyard_gateway.metrics.METRICS';
// Upstream's configured plugin. Registering it beside the wrapper loads a
// second, unwrapped plugin instance from the same TOML.
const UPSTREAM_PLUGIN = 'switchyard_litellm.configuration.configured_plugin.ROUTING_PLUGIN';
/** The group coding agents call; Switchyard picks its model per request. */
export const ROUTED_GROUP = 'switchyard';
export const TIERS = ['simple', 'standard', 'complex'] as const;
export const CONVERSE_PREFIX = 'bedrock/converse/';
/** Bedrock ID prefix of each model family the gateway may call: EU inference profiles only. */
export const FAMILIES: Readonly<Record<string, string>> = {
  claude: 'eu.anthropic.claude-',
  nova: 'eu.amazon.nova-',
};
/** `GATEWAY_MODEL_<CATALOG_ID>` replaces a catalog entry's Bedrock ID at synth and at start. */
export const OVERRIDE_PREFIX = 'GATEWAY_MODEL_';
const REGION_REFERENCE = 'os.environ/AWS_REGION';
const BEDROCK_ID = /^[a-z0-9][a-z0-9.:-]*$/;
const CATALOG_ID = /^[a-z][a-z0-9-]*$/;
/** Longest a request may run. The load balancer idle timeout is the same 600 s. */
export const MAX_REQUEST_TIMEOUT_SECONDS = 600;

export function profileDirectory(name = 'stage'): string {
  if (!/^[a-z][a-z0-9-]*$/.test(name))
    throw new Error('routingProfile must be a profile directory name');
  return path.join(PROFILES_DIR, name);
}
// LiteLLM reads these keys only here: the proxy-wide opt-in from
// general_settings, the per-deployment one from litellm_params. Each turns
// off LiteLLM's request-body guard, so the catalog may set neither.
const CLIENT_SIDE_CREDENTIALS = 'allow_client_side_credentials';
const CLIENT_SIDE_AUTH_PARAMS = 'configurable_clientside_auth_params';

export interface LiteLLMModel {
  readonly modelName: string;
  /** LiteLLM model string after any GATEWAY_MODEL_<CATALOG_ID> override. */
  readonly model: string;
  readonly awsRegionName: unknown;
  readonly catalogId?: unknown;
  readonly family?: unknown;
  readonly tier?: unknown;
  readonly inputCostPerToken?: unknown;
  readonly outputCostPerToken?: unknown;
  readonly configurableClientsideAuthParams?: unknown;
}
export interface LiteLLMConfig {
  readonly models: readonly LiteLLMModel[];
  readonly routerSettings: Readonly<Record<string, unknown>>;
  readonly litellmSettings: Readonly<Record<string, unknown>>;
  readonly generalSettings: Readonly<Record<string, unknown>>;
  /** The file as written. The container applies the same overrides at start. */
  readonly text: string;
  /** Override variables that were set, for the container environment. */
  readonly overrides: Readonly<Record<string, string>>;
}
export interface SwitchyardConfig {
  readonly algorithm: string;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly text: string;
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function string(value: unknown, where: string): string {
  if (typeof value !== 'string' || !value.trim())
    throw new Error(where + ' must be a nonempty string');
  return value;
}
/** Environment variable that overrides a catalog entry's Bedrock ID. */
export function overrideVariable(catalogId: string): string {
  return OVERRIDE_PREFIX + catalogId.replace(/[^A-Za-z0-9]/g, '_').toUpperCase();
}

export function loadLiteLLMConfig(
  filePath = CATALOG_PATH,
  env: Readonly<Record<string, string | undefined>> = process.env,
): LiteLLMConfig {
  const text = fs.readFileSync(filePath, 'utf8');
  const doc: unknown = parseYaml(text);
  if (!record(doc) || !Array.isArray(doc.model_list) || !doc.model_list.length)
    throw new Error(filePath + ': expected a nonempty model_list');
  const overrides: Record<string, string> = {};
  const models = doc.model_list.map((entry: unknown) => {
    if (!record(entry) || !record(entry.litellm_params))
      throw new Error(filePath + ': each model needs litellm_params');
    const info = record(entry.model_info) ? entry.model_info : {};
    let model = string(entry.litellm_params.model, 'litellm_params.model');
    if (typeof info.catalog_id === 'string') {
      const variable = overrideVariable(info.catalog_id);
      const value = env[variable]?.trim();
      if (value) {
        model = CONVERSE_PREFIX + value;
        overrides[variable] = value;
      }
    }
    return {
      modelName: string(entry.model_name, 'model_name'),
      model,
      awsRegionName: entry.litellm_params.aws_region_name,
      catalogId: info.catalog_id,
      family: info.catalog_family,
      tier: info.catalog_tier,
      inputCostPerToken: entry.litellm_params.input_cost_per_token,
      outputCostPerToken: entry.litellm_params.output_cost_per_token,
      configurableClientsideAuthParams: entry.litellm_params[CLIENT_SIDE_AUTH_PARAMS],
    };
  });
  return {
    models,
    routerSettings: record(doc.router_settings) ? doc.router_settings : {},
    litellmSettings: record(doc.litellm_settings) ? doc.litellm_settings : {},
    generalSettings: record(doc.general_settings) ? doc.general_settings : {},
    text,
    overrides,
  };
}
export function loadSwitchyardConfig(
  filePath = path.join(profileDirectory(), 'switchyard.toml'),
): SwitchyardConfig {
  const text = fs.readFileSync(filePath, 'utf8');
  const doc: unknown = parseToml(text);
  if (!record(doc)) throw new Error(filePath + ': expected TOML settings');
  return { algorithm: string(doc.algorithm, 'algorithm'), settings: doc, text };
}
/** Model strings in a group, in declaration order, without repeats. */
export function groupModels(litellm: LiteLLMConfig, group: string): string[] {
  return [...new Set(litellm.models.filter((m) => m.modelName === group).map((m) => m.model))];
}
/** Group names in declaration order, without repeats. */
export function groupNames(litellm: LiteLLMConfig): string[] {
  return [...new Set(litellm.models.map((m) => m.modelName))];
}
/** Groups with two or more unique models: the ones Switchyard routes. */
export function routedGroups(litellm: LiteLLMConfig): string[] {
  return groupNames(litellm).filter((group) => groupModels(litellm, group).length > 1);
}
/** One row per catalog entry, for documentation, the dashboard, and the bench prices. */
export interface CatalogEntry {
  readonly catalogId: string;
  readonly model: string;
  readonly bedrockId: string;
  readonly family: string;
  readonly tier: string;
  readonly inputCostPerToken: number;
  readonly outputCostPerToken: number;
}
export function catalogEntries(litellm: LiteLLMConfig): CatalogEntry[] {
  const entries = new Map<string, CatalogEntry>();
  for (const m of litellm.models) {
    if (typeof m.catalogId !== 'string' || entries.has(m.catalogId)) continue;
    entries.set(m.catalogId, {
      catalogId: m.catalogId,
      model: m.model,
      bedrockId: m.model.slice(CONVERSE_PREFIX.length),
      family: String(m.family),
      tier: String(m.tier),
      inputCostPerToken: Number(m.inputCostPerToken),
      outputCostPerToken: Number(m.outputCostPerToken),
    });
  }
  return [...entries.values()];
}

function price(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** The catalog rules: EU Converse models, complete entries, tier groups, pinned groups. */
function validateCatalog(litellm: LiteLLMConfig): string[] {
  const problems: string[] = [];
  const seen = new Map<string, string>();
  const groups = new Map<string, string[]>();
  for (const m of litellm.models) {
    const where = `${m.modelName}: ${m.model}`;
    groups.set(m.modelName, [...(groups.get(m.modelName) ?? []), String(m.catalogId)]);
    const id = m.model.slice(CONVERSE_PREFIX.length);
    if (!m.model.startsWith(CONVERSE_PREFIX) || !BEDROCK_ID.test(id))
      problems.push(
        `Model ${m.model} must use the Bedrock Converse API (${CONVERSE_PREFIX}<EU inference profile ID>)`,
      );
    else {
      try {
        bedrockModelId(m.model);
      } catch {
        problems.push('Unsupported Bedrock model: ' + m.model);
      }
    }
    const family = typeof m.family === 'string' ? FAMILIES[m.family] : undefined;
    if (family === undefined)
      problems.push(
        `${where}: model_info.catalog_family must be one of ${Object.keys(FAMILIES).join(', ')}`,
      );
    else if (!id.startsWith(family))
      problems.push(
        `${where}: a ${String(m.family)} model must be an EU inference profile (${family}*)`,
      );
    if (!(TIERS as readonly unknown[]).includes(m.tier))
      problems.push(`${where}: model_info.catalog_tier must be one of ${TIERS.join(', ')}`);
    if (typeof m.catalogId !== 'string' || !CATALOG_ID.test(m.catalogId))
      problems.push(
        `${where}: model_info.catalog_id must be a lowercase name such as claude-sonnet`,
      );
    if (m.awsRegionName !== REGION_REFERENCE)
      problems.push(`${where}: aws_region_name must be ${REGION_REFERENCE}`);
    if (!price(m.inputCostPerToken) || !price(m.outputCostPerToken))
      problems.push(
        `${where}: litellm_params.input_cost_per_token and output_cost_per_token must be positive USD prices per token`,
      );
    if (m.configurableClientsideAuthParams != null)
      problems.push(
        `Model ${m.model} must not set litellm_params.${CLIENT_SIDE_AUTH_PARAMS}; it lets a request body override credentials`,
      );
    if (typeof m.catalogId === 'string') {
      const signature = JSON.stringify([
        m.model,
        m.family,
        m.tier,
        m.inputCostPerToken,
        m.outputCostPerToken,
      ]);
      if ((seen.get(m.catalogId) ?? signature) !== signature)
        problems.push(`${where}: catalog entry ${m.catalogId} differs from its other deployments`);
      seen.set(m.catalogId, seen.get(m.catalogId) ?? signature);
    }
  }
  for (const required of [...TIERS, ROUTED_GROUP]) {
    if (!groups.has(required)) problems.push(`There is no "${required}" model group`);
  }
  for (const m of litellm.models) {
    if ((TIERS as readonly string[]).includes(m.modelName) && m.tier !== m.modelName)
      problems.push(
        `Group ${m.modelName} holds ${String(m.catalogId)}, which is not a ${m.modelName}-tier model`,
      );
  }
  for (const [group, members] of groups) {
    if (members.length !== new Set(members).size)
      problems.push(`Group ${group} lists the same catalog entry twice`);
  }
  for (const catalogId of seen.keys()) {
    const pinned = groups.get(catalogId);
    if (!pinned || pinned.length !== 1 || pinned[0] !== catalogId)
      problems.push(
        `Catalog entry ${catalogId} needs a group named ${catalogId} with that one model`,
      );
  }
  return problems;
}

function validateFallbacks(litellm: LiteLLMConfig): string[] {
  const problems: string[] = [];
  const groups = new Set(groupNames(litellm));
  const fallbacks = litellm.routerSettings.fallbacks;
  if (!Array.isArray(fallbacks))
    return ['router_settings.fallbacks must list a fallback for each tier group'];
  const covered = new Set<string>();
  for (const item of fallbacks as unknown[]) {
    const pairs = record(item) ? Object.entries(item) : [];
    if (pairs.length !== 1) {
      problems.push('Each router_settings.fallbacks entry must be one `group: [groups]` mapping');
      continue;
    }
    const [source, targets] = pairs[0];
    covered.add(source);
    if (!groups.has(source)) problems.push(`Fallback source ${source} is not a model group`);
    if (!Array.isArray(targets) || !targets.length) {
      problems.push(`Fallback for ${source} must list at least one group`);
      continue;
    }
    for (const target of targets as unknown[]) {
      if (typeof target !== 'string' || !groups.has(target))
        problems.push(`Fallback target ${String(target)} (for ${source}) is not a model group`);
      if (target === source) problems.push(`Group ${source} cannot fall back to itself`);
    }
  }
  for (const required of [...TIERS, ROUTED_GROUP]) {
    if (groups.has(required) && !covered.has(required))
      problems.push(`Group ${required} has no fallback in router_settings.fallbacks`);
  }
  return problems;
}

/** Gateway settings that keep authentication on, prompts out of logs, and requests bounded. */
function validateSettings(litellm: LiteLLMConfig): string[] {
  const problems: string[] = [];
  if (litellm.generalSettings.master_key !== 'os.environ/LITELLM_MASTER_KEY')
    problems.push('general_settings.master_key must be os.environ/LITELLM_MASTER_KEY');
  for (const [section, settings] of [
    ['general_settings', litellm.generalSettings],
    ['litellm_settings', litellm.litellmSettings],
  ] as const) {
    const value = settings[CLIENT_SIDE_CREDENTIALS];
    if (value !== undefined && value !== false)
      problems.push(
        `${section}.${CLIENT_SIDE_CREDENTIALS} must be absent or false; it turns off LiteLLM's request-body guard`,
      );
  }
  if (litellm.litellmSettings.drop_params !== true) problems.push('drop_params must be true');
  const plugins = litellm.routerSettings.plugins;
  if (!Array.isArray(plugins) || plugins.length !== 1 || plugins[0] !== PLUGIN)
    problems.push('router_settings.plugins must be exactly [' + PLUGIN + ']');
  const callbacks = litellm.litellmSettings.callbacks;
  if (!Array.isArray(callbacks) || !callbacks.includes(PLUGIN))
    problems.push('litellm_settings.callbacks must register ' + PLUGIN);
  if (!Array.isArray(callbacks) || !callbacks.includes(METRICS_CALLBACK))
    problems.push('litellm_settings.callbacks must register ' + METRICS_CALLBACK);
  if (Array.isArray(callbacks) && callbacks.includes(UPSTREAM_PLUGIN))
    problems.push(
      'litellm_settings.callbacks must not register ' +
        UPSTREAM_PLUGIN +
        '; the gateway wrapper replaces it',
    );
  if (litellm.litellmSettings.json_logs !== true)
    problems.push('litellm_settings.json_logs must be true');
  if (litellm.litellmSettings.turn_off_message_logging !== true)
    problems.push(
      'litellm_settings.turn_off_message_logging must be true; prompts and responses stay out of logs',
    );
  if (litellm.generalSettings.store_prompts_in_spend_logs === true)
    problems.push('general_settings.store_prompts_in_spend_logs must not be true');
  if (litellm.generalSettings.store_model_in_db === true)
    problems.push(
      'general_settings.store_model_in_db must not be true; models come from the catalog only',
    );
  const timeout = litellm.litellmSettings.request_timeout;
  if (typeof timeout !== 'number' || timeout <= 0 || timeout > MAX_REQUEST_TIMEOUT_SECONDS)
    problems.push(
      `litellm_settings.request_timeout must be between 1 and ${MAX_REQUEST_TIMEOUT_SECONDS} seconds`,
    );
  return problems;
}

function validateSwitchyard(litellm: LiteLLMConfig, switchyard: SwitchyardConfig): string[] {
  const problems: string[] = [];
  const settings = switchyard.settings;
  const routed = routedGroups(litellm);
  const algorithm = switchyard.algorithm;
  const stageKeys = [
    'algorithm',
    'picker',
    'confidence_threshold',
    'recent_window',
    'only_on_wrong_signal_escalation',
    'escalation_note',
    'deescalation_note',
    'capable_system_prompt',
    'efficient_system_prompt',
  ];
  const randomKeys = ['algorithm', 'weights', 'seed'];
  if (algorithm !== 'stage' && algorithm !== 'random') {
    problems.push('algorithm must be stage or random');
    return problems;
  }
  for (const key of Object.keys(settings)) {
    if (!(algorithm === 'stage' ? stageKeys : randomKeys).includes(key))
      problems.push('Unknown ' + algorithm + ' setting: ' + key);
  }
  if (groupModels(litellm, ROUTED_GROUP).length === 1)
    problems.push(`"${ROUTED_GROUP}" needs at least two unique candidates to route between`);
  if (algorithm === 'stage') {
    for (const group of routed) {
      if (groupModels(litellm, group).length !== 2)
        problems.push(
          `Stage requires exactly two unique candidates in "${group}", capable first and efficient second`,
        );
    }
    if (!['efficient_first', 'capable_first'].includes(String(settings.picker)))
      problems.push('Stage picker must be efficient_first or capable_first');
    const threshold = settings.confidence_threshold;
    if (
      typeof threshold !== 'number' ||
      !Number.isFinite(threshold) ||
      threshold < 0 ||
      threshold > 1
    )
      problems.push('confidence_threshold must be between 0 and 1');
    if (
      settings.recent_window !== undefined &&
      (typeof settings.recent_window !== 'number' ||
        !Number.isInteger(settings.recent_window) ||
        settings.recent_window < 0)
    )
      problems.push('recent_window must be a nonnegative integer');
    if (
      settings.only_on_wrong_signal_escalation !== undefined &&
      typeof settings.only_on_wrong_signal_escalation !== 'boolean'
    )
      problems.push('only_on_wrong_signal_escalation must be Boolean');
    for (const key of [
      'escalation_note',
      'deescalation_note',
      'capable_system_prompt',
      'efficient_system_prompt',
    ]) {
      if (
        settings[key] !== undefined &&
        (typeof settings[key] !== 'string' || !settings[key].trim())
      )
        problems.push(key + ' must be nonempty text');
    }
    if (settings.deescalation_note !== undefined && settings.escalation_note === undefined)
      problems.push('deescalation_note requires escalation_note');
  } else {
    const weights = settings.weights;
    const weightsValid =
      weights === undefined ||
      (Array.isArray(weights) &&
        !weights.some((w) => typeof w !== 'number' || !Number.isFinite(w) || w < 0) &&
        weights.some((w) => typeof w === 'number' && w > 0));
    if (!weightsValid)
      problems.push('Random weights must be finite, nonnegative, with at least one positive value');
    // One weights list applies to every routed group, so each must be that long.
    for (const group of routed) {
      const candidates = groupModels(litellm, group).length;
      if (Array.isArray(weights) && weights.length !== candidates)
        problems.push(
          `Random weights must match the ${candidates} unique candidates in "${group}"`,
        );
    }
    if (
      settings.seed !== undefined &&
      (typeof settings.seed !== 'number' ||
        !Number.isSafeInteger(settings.seed) ||
        settings.seed < 0)
    )
      problems.push('seed must be a nonnegative safe integer');
  }
  return problems;
}

export function validateRoutingConfig(
  litellm: LiteLLMConfig,
  switchyard: SwitchyardConfig,
): string[] {
  return [
    ...validateCatalog(litellm),
    ...validateFallbacks(litellm),
    ...validateSettings(litellm),
    ...validateSwitchyard(litellm, switchyard),
  ];
}

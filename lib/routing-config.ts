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
/**
 * The Bedrock IDs the gateway may call: ID prefix to family. A prefix starts
 * with the geography of an inference profile (`eu.`, `global.`), or with the
 * vendor for a model called in the Region itself, which is EU processing.
 * `us.` profiles and other vendors have no row, so they are refused; so is an
 * embedding model, except the ones named in EMBEDDING_MODELS below. Use a `global.` row only for a model with no EU profile (README,
 * "Where each model runs"). Keep in step with BEDROCK_PREFIXES in catalog.py.
 */
export const BEDROCK_PREFIXES: Readonly<Record<string, string>> = {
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
};
/** Every Bedrock family name, once. */
export const BEDROCK_FAMILIES: readonly string[] = [...new Set(Object.values(BEDROCK_PREFIXES))];
/** The row of BEDROCK_PREFIXES a Bedrock ID falls under, if any. */
export function bedrockPrefix(id: string): string | undefined {
  return Object.keys(BEDROCK_PREFIXES).find((prefix) => id.startsWith(prefix));
}
const GLOBAL = 'global.';
/**
 * Group name prefix of an open entry: `bedrock/<Bedrock ID>` calls exactly
 * `bedrock/converse/<Bedrock ID>`, with no tier, price, override, or fallback.
 */
export const OPEN_PREFIX = 'bedrock/';
/**
 * The wildcard groups: one per row of BEDROCK_PREFIXES, so a new model of a
 * family works before the catalog lists it. A request for
 * `bedrock/eu.anthropic.claude-<model>` calls that inference profile. A
 * `global.` row has no wildcard when the family has an `eu.` row: each global
 * model of such a family needs its own entry.
 */
export const BEDROCK_WILDCARDS: Readonly<Record<string, { model: string; family: string }>> =
  Object.fromEntries(
    Object.entries(BEDROCK_PREFIXES)
      .filter(
        ([prefix]) =>
          !(prefix.startsWith(GLOBAL) && 'eu.' + prefix.slice(GLOBAL.length) in BEDROCK_PREFIXES),
      )
      .map(([prefix, family]) => [
        `${OPEN_PREFIX}${prefix}*`,
        { model: `${CONVERSE_PREFIX}${prefix}*`, family },
      ]),
  );
/** True for a wildcard deployment (Bedrock family wildcards and the Gemini wildcards). */
export function isWildcard(model: string): boolean {
  return model.includes('*');
}
/** True for an open entry: a group named `bedrock/...`, or a wildcard model in any group. */
export function isOpen(m: { modelName: string; model: string }): boolean {
  return m.modelName.startsWith(OPEN_PREFIX) || isWildcard(m.model);
}
/**
 * `eu` or `global`, from a Bedrock ID or a Vertex AI location. A model called
 * in the Region itself (no geography prefix) is `eu`.
 */
export function regionOf(idOrLocation: string): 'eu' | 'global' {
  return idOrLocation === 'global' || idOrLocation.startsWith('global.') ? 'global' : 'eu';
}

/**
 * The one family served outside Amazon Bedrock: Gemini on Vertex AI.
 *
 * A verified model has a pinned entry under both of its names,
 * `gemini-<model>` and `gemini/gemini-<model>`, on `vertex_ai/gemini-<model>`.
 * Google serves each model from some locations only, so a pinned entry may
 * name its own `vertex_location`: an EU location, or `global` for a model no
 * EU location serves. Without one it runs in VERTEXAI_LOCATION, like the two
 * wildcard groups (`gemini/gemini-*`, `gemini-*`), which answer a model the
 * catalog does not name and are not listed by `GET /v1/models`. The container
 * serves all of them only when GOOGLE_CREDENTIALS_JSON holds a service-account key.
 */
export const GEMINI_FAMILY = 'gemini';
export const GEMINI_GROUP = 'gemini/gemini-*';
export const GEMINI_BARE_GROUP = 'gemini-*';
export const GEMINI_GROUPS: readonly string[] = [GEMINI_GROUP, GEMINI_BARE_GROUP];
export const GEMINI_MODEL = 'vertex_ai/gemini-*';
export const GEMINI_CREDENTIALS_REFERENCE = 'os.environ/GOOGLE_CREDENTIALS_JSON';
export const GEMINI_PREFIXED = 'gemini/';
/** A pinned Gemini model: `vertex_ai/gemini-<model>`, no wildcard. */
const GEMINI_PINNED_MODEL = /^vertex_ai\/(gemini-[a-z0-9][a-z0-9.-]*)$/;
/** An EU Vertex AI location, or `global`. The same pattern as VERTEX_LOCATION in lib/config.ts. */
const GEMINI_LOCATION = /^(eu|europe-[a-z]+\d+|global)$/;
/** True for a group of the Gemini family, wildcard or pinned: it never takes part in a fallback. */
export function isGeminiGroup(group: string): boolean {
  return group.startsWith('gemini-') || group.startsWith(GEMINI_PREFIXED);
}
/**
 * OCR on `POST /v1/ocr`: Mistral OCR on Vertex AI. The pinned LiteLLM has no OCR
 * route for Amazon Bedrock. The container serves the entry only when
 * OCR_ENABLED is true and GOOGLE_CREDENTIALS_JSON holds a key.
 */
export const OCR_FAMILY = 'ocr';
export const OCR_GROUP = 'afxm-ocr';
export const OCR_MODELS: readonly string[] = ['vertex_ai/mistral-ocr-2505'];
/** Families served by Vertex AI: no Bedrock rules, no override, no IAM grant. */
export function isVertexFamily(family: unknown): boolean {
  return family === GEMINI_FAMILY || family === OCR_FAMILY;
}
/**
 * Embedding models on `POST /v1/embeddings`: Amazon Bedrock models that return
 * vectors, called by ID from the Region (or through an EU inference profile).
 * The IDs were read from `aws bedrock list-foundation-models
 * --by-output-modality EMBEDDING` and `list-inference-profiles` in eu-west-1 on
 * 2026-12-09. An entry is group `bedrock/<ID>` on model `bedrock/<ID>`: the
 * Converse API has no embeddings, so there is no `converse/` route.
 */
export const EMBEDDING_FAMILY = 'embedding';
export const EMBEDDING_MODE = 'embedding';
export const EMBEDDING_MODELS: readonly string[] = [
  'amazon.titan-embed-text-v2:0',
  'cohere.embed-multilingual-v3',
  'eu.cohere.embed-v4:0',
];
/** True for an entry with its own exact shape: Gemini, OCR, or an embedding model. */
export function isSpecialFamily(family: unknown): boolean {
  return isVertexFamily(family) || family === EMBEDDING_FAMILY;
}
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
/**
 * Never in a Bedrock entry: the task role is the only credential, and the
 * catalog text lands in the CloudFormation template. The same list as
 * CREDENTIAL_PARAMS in catalog.py.
 */
const CREDENTIAL_PARAMS = ['api_key', 'api_base', 'aws_access_key_id', 'aws_secret_access_key'];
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
  /** Set on the Vertex AI entries (Gemini, OCR) only. */
  readonly vertexCredentials?: unknown;
  /** Set on a pinned Gemini entry that does not run in VERTEXAI_LOCATION. */
  readonly vertexLocation?: unknown;
  /** Set on the OCR entry only: model_info.mode, the per-page price in both places, the timeout. */
  readonly mode?: unknown;
  readonly ocrCostPerPage?: unknown;
  readonly ocrCostPerPageInfo?: unknown;
  readonly timeout?: unknown;
  /** litellm_params keys, to reject settings an entry must not carry. */
  readonly paramNames: readonly string[];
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
    if (
      typeof info.catalog_id === 'string' &&
      !isSpecialFamily(info.catalog_family) &&
      !isOpen({ modelName: String(entry.model_name), model })
    ) {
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
      mode: info.mode,
      ocrCostPerPage: entry.litellm_params.ocr_cost_per_page,
      ocrCostPerPageInfo: info.ocr_cost_per_page,
      timeout: entry.litellm_params.timeout,
      vertexLocation: entry.litellm_params.vertex_location,
      family: info.catalog_family,
      tier: info.catalog_tier,
      inputCostPerToken: entry.litellm_params.input_cost_per_token,
      outputCostPerToken: entry.litellm_params.output_cost_per_token,
      configurableClientsideAuthParams: entry.litellm_params[CLIENT_SIDE_AUTH_PARAMS],
      vertexCredentials: entry.litellm_params.vertex_credentials,
      paramNames: Object.keys(entry.litellm_params),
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
    if (isSpecialFamily(m.family) || isOpen(m)) continue;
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

/** One open entry that names a model: what a caller types, and where it runs. */
export interface OpenModel {
  readonly group: string;
  readonly bedrockId: string;
  readonly family: string;
  readonly region: 'eu' | 'global';
}
/** The open entries that name one model (not the wildcards), in declaration order. */
export function openModels(litellm: LiteLLMConfig): OpenModel[] {
  return litellm.models
    .filter((m) => !isSpecialFamily(m.family) && isOpen(m) && !isWildcard(m.model))
    .map((m) => {
      const bedrockId = m.model.slice(CONVERSE_PREFIX.length);
      return {
        group: m.modelName,
        bedrockId,
        family: String(m.family),
        region: regionOf(bedrockId),
      };
    });
}

function price(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * An optional Gemini entry, credentials from the environment: one of the two
 * wildcard groups, or a pinned model under one of its two names, which alone
 * may name its location.
 */
function validateGemini(m: LiteLLMModel): string[] {
  const where = `${m.modelName}: ${m.model}`;
  const problems: string[] = [];
  const wildcard = GEMINI_GROUPS.includes(m.modelName) && m.model === GEMINI_MODEL;
  const pinned = GEMINI_PINNED_MODEL.exec(m.model)?.[1];
  const pinnedGroup =
    pinned !== undefined && [pinned, GEMINI_PREFIXED + pinned].includes(m.modelName);
  if (!wildcard && !pinnedGroup)
    problems.push(
      `${where}: a Gemini entry must be group ${GEMINI_GROUPS.join(' or ')} on model ${GEMINI_MODEL}, ` +
        'or group gemini-<model> or gemini/gemini-<model> on model vertex_ai/gemini-<model>',
    );
  if (m.vertexCredentials !== GEMINI_CREDENTIALS_REFERENCE)
    problems.push(`${where}: vertex_credentials must be ${GEMINI_CREDENTIALS_REFERENCE}`);
  for (const name of ['api_key', 'api_base', 'vertex_project']) {
    if (m.paramNames.includes(name))
      problems.push(
        `${where}: litellm_params.${name} must not be set; the container fills in the project`,
      );
  }
  if (m.paramNames.includes('vertex_location')) {
    if (wildcard)
      problems.push(
        `${where}: litellm_params.vertex_location must not be set on a wildcard group; it runs in VERTEXAI_LOCATION`,
      );
    else if (
      pinnedGroup &&
      (typeof m.vertexLocation !== 'string' || !GEMINI_LOCATION.test(m.vertexLocation))
    )
      problems.push(
        `${where}: litellm_params.vertex_location must be an EU Vertex AI location (eu, europe-west1, ...) or global`,
      );
  }
  if (m.catalogId !== GEMINI_FAMILY)
    problems.push(`${where}: model_info.catalog_id must be ${GEMINI_FAMILY}`);
  if (m.configurableClientsideAuthParams != null)
    problems.push(
      `Model ${m.model} must not set litellm_params.${CLIENT_SIDE_AUTH_PARAMS}; it lets a request body override credentials`,
    );
  return problems;
}

/** A pinned Gemini model answers under both of its names, from one location. */
function validateGeminiPairs(models: readonly LiteLLMModel[]): string[] {
  const problems: string[] = [];
  const pinned = new Map<string, LiteLLMModel[]>();
  for (const m of models) {
    const name = m.family === GEMINI_FAMILY ? GEMINI_PINNED_MODEL.exec(m.model)?.[1] : undefined;
    if (name !== undefined) pinned.set(name, [...(pinned.get(name) ?? []), m]);
  }
  for (const [name, entries] of pinned) {
    const groups = entries.map((m) => m.modelName).sort();
    if (groups.join() !== [name, GEMINI_PREFIXED + name].sort().join())
      problems.push(
        `Gemini model ${name} must have exactly two entries, groups ${name} and ${GEMINI_PREFIXED}${name}; found ${groups.join(', ')}`,
      );
    if (new Set(entries.map((m) => String(m.vertexLocation))).size > 1)
      problems.push(`Gemini model ${name} must run in one location under both of its names`);
  }
  return problems;
}

/**
 * An open entry: group `bedrock/<ID>` on `bedrock/converse/<ID>`, where the ID
 * is one of BEDROCK_WILDCARDS or a model under a row of BEDROCK_PREFIXES. It
 * carries catalog_id and catalog_family only.
 */
function validateOpen(m: LiteLLMModel): string[] {
  const where = `${m.modelName}: ${m.model}`;
  const problems: string[] = [];
  const id = m.modelName.slice(OPEN_PREFIX.length);
  if (!m.modelName.startsWith(OPEN_PREFIX) || m.model !== CONVERSE_PREFIX + id)
    problems.push(
      `${where}: an entry without a tier and prices must be group ${OPEN_PREFIX}<Bedrock ID> on model ${CONVERSE_PREFIX}<the same ID>`,
    );
  else if (isWildcard(id)) {
    if (BEDROCK_WILDCARDS[m.modelName]?.family !== m.family)
      problems.push(
        `${where}: a wildcard entry must be one of ${Object.entries(BEDROCK_WILDCARDS)
          .map(([group, e]) => `${group} (${e.family})`)
          .join(', ')}`,
      );
  } else {
    const prefix = BEDROCK_ID.test(id) ? bedrockPrefix(id) : undefined;
    if (prefix === undefined)
      problems.push(
        `${where}: ${id} is not a Bedrock model the gateway may call; the allowed ID prefixes are ${Object.keys(BEDROCK_PREFIXES).join(', ')}`,
      );
    else if (BEDROCK_PREFIXES[prefix] !== m.family)
      problems.push(`${where}: model_info.catalog_family must be ${BEDROCK_PREFIXES[prefix]}`);
  }
  if (m.awsRegionName !== REGION_REFERENCE)
    problems.push(`${where}: aws_region_name must be ${REGION_REFERENCE}`);
  if (typeof m.catalogId !== 'string' || !CATALOG_ID.test(m.catalogId))
    problems.push(`${where}: model_info.catalog_id must be a lowercase name such as claude-any`);
  if (m.tier !== undefined)
    problems.push(`${where}: a ${OPEN_PREFIX}* entry has no catalog_tier and joins no tier group`);
  if (m.inputCostPerToken !== undefined || m.outputCostPerToken !== undefined)
    problems.push(
      `${where}: a ${OPEN_PREFIX}* entry must not set prices; a priced model is a catalog entry with a tier and a pinned group`,
    );
  for (const name of CREDENTIAL_PARAMS) {
    if (m.paramNames.includes(name))
      problems.push(`${where}: litellm_params.${name} must not be set`);
  }
  if (m.configurableClientsideAuthParams != null)
    problems.push(
      `Model ${m.model} must not set litellm_params.${CLIENT_SIDE_AUTH_PARAMS}; it lets a request body override credentials`,
    );
  return problems;
}

/** An embedding entry: one of EMBEDDING_MODELS, called by ID, unpriced, never in a tier or a fallback. */
function validateEmbedding(m: LiteLLMModel): string[] {
  const where = `${m.modelName}: ${m.model}`;
  const problems: string[] = [];
  const id = m.modelName.slice(OPEN_PREFIX.length);
  if (
    !m.modelName.startsWith(OPEN_PREFIX) ||
    m.model !== OPEN_PREFIX + id ||
    !EMBEDDING_MODELS.includes(id)
  )
    problems.push(
      `${where}: an embedding entry must be group ${OPEN_PREFIX}<ID> on model ${OPEN_PREFIX}<the same ID>, for one of ${EMBEDDING_MODELS.join(', ')}`,
    );
  if (m.mode !== EMBEDDING_MODE)
    problems.push(`${where}: model_info.mode must be ${EMBEDDING_MODE}`);
  if (m.awsRegionName !== REGION_REFERENCE)
    problems.push(`${where}: aws_region_name must be ${REGION_REFERENCE}`);
  if (typeof m.catalogId !== 'string' || !CATALOG_ID.test(m.catalogId))
    problems.push(`${where}: model_info.catalog_id must be a lowercase name such as titan-embed`);
  if (m.tier !== undefined)
    problems.push(`${where}: an embedding entry has no catalog_tier and joins no tier group`);
  if (m.inputCostPerToken !== undefined || m.outputCostPerToken !== undefined)
    problems.push(`${where}: an embedding entry must not set prices`);
  for (const name of CREDENTIAL_PARAMS) {
    if (m.paramNames.includes(name))
      problems.push(`${where}: litellm_params.${name} must not be set`);
  }
  if (m.configurableClientsideAuthParams != null)
    problems.push(
      `Model ${m.model} must not set litellm_params.${CLIENT_SIDE_AUTH_PARAMS}; it lets a request body override credentials`,
    );
  return problems;
}

/** The optional OCR entry: one allowed Vertex AI model, priced per page, never routed elsewhere. */
function validateOcr(m: LiteLLMModel): string[] {
  const where = `${m.modelName}: ${m.model}`;
  const problems: string[] = [];
  if (m.modelName !== OCR_GROUP || m.catalogId !== OCR_GROUP)
    problems.push(
      `${where}: the OCR entry must be group ${OCR_GROUP} with model_info.catalog_id ${OCR_GROUP}`,
    );
  if (!OCR_MODELS.includes(m.model))
    problems.push(
      `${where}: the OCR model must be one of ${OCR_MODELS.join(', ')} (Vertex AI only)`,
    );
  if (m.vertexCredentials !== GEMINI_CREDENTIALS_REFERENCE)
    problems.push(`${where}: vertex_credentials must be ${GEMINI_CREDENTIALS_REFERENCE}`);
  for (const name of ['api_key', 'api_base', 'vertex_project', 'vertex_location']) {
    if (m.paramNames.includes(name))
      problems.push(
        `${where}: litellm_params.${name} must not be set; the container fills in project and location`,
      );
  }
  if (m.mode !== 'ocr') problems.push(`${where}: model_info.mode must be ocr`);
  if (!price(m.ocrCostPerPage) || !price(m.ocrCostPerPageInfo))
    problems.push(
      `${where}: ocr_cost_per_page must be a positive USD price per page in litellm_params and in model_info`,
    );
  else if (m.ocrCostPerPage !== m.ocrCostPerPageInfo)
    problems.push(`${where}: ocr_cost_per_page must be the same in litellm_params and model_info`);
  if (
    typeof m.timeout !== 'number' ||
    !(m.timeout >= 1 && m.timeout <= MAX_REQUEST_TIMEOUT_SECONDS)
  )
    problems.push(
      `${where}: litellm_params.timeout must be between 1 and ${MAX_REQUEST_TIMEOUT_SECONDS} seconds`,
    );
  if (m.configurableClientsideAuthParams != null)
    problems.push(
      `Model ${m.model} must not set litellm_params.${CLIENT_SIDE_AUTH_PARAMS}; it lets a request body override credentials`,
    );
  return problems;
}

/** The catalog rules: allowed Converse models, complete entries, tier groups, pinned groups. */
function validateCatalog(litellm: LiteLLMConfig): string[] {
  const problems: string[] = [];
  const seen = new Map<string, string>();
  const open = new Map<string, string>();
  const groups = new Map<string, string[]>();
  problems.push(...validateGeminiPairs(litellm.models));
  for (const m of litellm.models) {
    const where = `${m.modelName}: ${m.model}`;
    groups.set(m.modelName, [...(groups.get(m.modelName) ?? []), String(m.catalogId)]);
    if (m.family === GEMINI_FAMILY) {
      problems.push(...validateGemini(m));
      continue;
    }
    if (m.family === OCR_FAMILY) {
      problems.push(...validateOcr(m));
      continue;
    }
    if (m.family === EMBEDDING_FAMILY) {
      problems.push(...validateEmbedding(m));
      continue;
    }
    if (isOpen(m)) {
      problems.push(...validateOpen(m));
      if (typeof m.catalogId === 'string') {
        if ((open.get(m.catalogId) ?? m.model) !== m.model)
          problems.push(
            `${where}: catalog_id ${m.catalogId} already names ${open.get(m.catalogId)}`,
          );
        open.set(m.catalogId, open.get(m.catalogId) ?? m.model);
      }
      continue;
    }
    const id = m.model.slice(CONVERSE_PREFIX.length);
    if (!m.model.startsWith(CONVERSE_PREFIX) || !BEDROCK_ID.test(id))
      problems.push(
        `Model ${m.model} must use the Bedrock Converse API (${CONVERSE_PREFIX}<inference profile ID>)`,
      );
    else {
      try {
        bedrockModelId(m.model);
      } catch {
        problems.push('Unsupported Bedrock model: ' + m.model);
      }
    }
    const prefix = bedrockPrefix(id);
    if (typeof m.family !== 'string' || !BEDROCK_FAMILIES.includes(m.family))
      problems.push(
        `${where}: model_info.catalog_family must be one of ${BEDROCK_FAMILIES.join(', ')}`,
      );
    else if (prefix === undefined || BEDROCK_PREFIXES[prefix] !== m.family)
      problems.push(
        `${where}: a ${m.family} model must have an ID that starts with ${Object.keys(
          BEDROCK_PREFIXES,
        )
          .filter((p) => BEDROCK_PREFIXES[p] === m.family)
          .join(
            ' or ',
          )}: an EU inference profile or an in-Region model, and a global profile only when the model has no EU profile`,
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
    for (const name of CREDENTIAL_PARAMS) {
      if (m.paramNames.includes(name))
        problems.push(`${where}: litellm_params.${name} must not be set`);
    }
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
  for (const catalogId of open.keys()) {
    if (seen.has(catalogId))
      problems.push(
        `catalog_id ${catalogId} names both a priced entry and a ${OPEN_PREFIX}* entry; give the ${OPEN_PREFIX}* entry its own`,
      );
  }
  // EU first: a global profile is refused while the catalog holds the model's EU profile.
  const ids = new Set(
    litellm.models
      .filter((m) => !isSpecialFamily(m.family) && m.model.startsWith(CONVERSE_PREFIX))
      .map((m) => m.model.slice(CONVERSE_PREFIX.length)),
  );
  for (const id of ids) {
    if (id.startsWith(GLOBAL) && ids.has('eu.' + id.slice(GLOBAL.length)))
      problems.push(
        `${id}: the catalog also holds eu.${id.slice(GLOBAL.length)}; use the EU profile and remove the global one`,
      );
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

/**
 * The fallback lists of router_settings. `fallbacks` answers any error and must
 * cover the tier groups and the routed group. `context_window_fallbacks` (the
 * prompt is too long for the model) and `content_policy_fallbacks` (the
 * provider refused the content) are optional and follow the same rules.
 */
export const OPTIONAL_FALLBACK_LISTS = ['context_window_fallbacks', 'content_policy_fallbacks'];
function validateFallbackList(
  name: string,
  fallbacks: unknown,
  groups: ReadonlySet<string>,
): { problems: string[]; covered: Set<string> } {
  const problems: string[] = [];
  const covered = new Set<string>();
  if (!Array.isArray(fallbacks))
    return {
      problems: [`router_settings.${name} must be a list of \`group: [groups]\` mappings`],
      covered,
    };
  for (const item of fallbacks as unknown[]) {
    const pairs = record(item) ? Object.entries(item) : [];
    if (pairs.length !== 1) {
      problems.push(`Each router_settings.${name} entry must be one \`group: [groups]\` mapping`);
      continue;
    }
    const [source, targets] = pairs[0];
    if (covered.has(source)) problems.push(`router_settings.${name} lists ${source} twice`);
    covered.add(source);
    for (const group of [source, ...(Array.isArray(targets) ? (targets as unknown[]) : [])]) {
      if (
        group === OCR_GROUP ||
        isGeminiGroup(String(group)) ||
        String(group).startsWith(OPEN_PREFIX)
      )
        problems.push(
          `Group ${String(group)} must not take part in a fallback: it never answers for, or hands over to, another group`,
        );
    }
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
  return { problems, covered };
}
function validateFallbacks(litellm: LiteLLMConfig): string[] {
  const groups = new Set(groupNames(litellm));
  const fallbacks = litellm.routerSettings.fallbacks;
  if (!Array.isArray(fallbacks))
    return ['router_settings.fallbacks must list a fallback for each tier group'];
  const problems: string[] = [];
  const defaults = litellm.routerSettings.default_fallbacks;
  if (Array.isArray(defaults) ? defaults.length > 0 : defaults != null)
    problems.push(
      'router_settings.default_fallbacks must not be set: it would send OCR and Gemini requests to other groups',
    );
  const { problems: found, covered } = validateFallbackList('fallbacks', fallbacks, groups);
  problems.push(...found);
  for (const required of [...TIERS, ROUTED_GROUP]) {
    if (groups.has(required) && !covered.has(required))
      problems.push(`Group ${required} has no fallback in router_settings.fallbacks`);
  }
  for (const name of OPTIONAL_FALLBACK_LISTS) {
    const value = litellm.routerSettings[name];
    if (value != null) problems.push(...validateFallbackList(name, value, groups).problems);
  }
  return problems;
}

/** The numeric limits every new virtual key gets, and may not pass. */
export const KEY_LIMITS = [
  'max_budget',
  'rpm_limit',
  'tpm_limit',
  'max_parallel_requests',
] as const;
const DURATION = /^[1-9]\d*(s|m|h|d|mo)$/;
function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}
/**
 * No virtual key is unlimited: `default_key_generate_params` gives a key
 * created without limits its limits, `upperbound_key_generate_params` caps
 * what anyone may ask for, and `global_max_parallel_requests` bounds one task.
 */
function validateKeyLimits(litellm: LiteLLMConfig): string[] {
  const problems: string[] = [];
  const sections = ['default_key_generate_params', 'upperbound_key_generate_params'].map(
    (name) => [name, litellm.litellmSettings[name]] as const,
  );
  for (const [name, value] of sections) {
    if (!record(value)) {
      problems.push(
        `litellm_settings.${name} must set ${KEY_LIMITS.join(', ')}, and budget_duration`,
      );
      continue;
    }
    for (const key of KEY_LIMITS)
      if (!positive(value[key]))
        problems.push(`litellm_settings.${name}.${key} must be a number above 0`);
    if (typeof value.budget_duration !== 'string' || !DURATION.test(value.budget_duration))
      problems.push(`litellm_settings.${name}.budget_duration must be a duration such as 30d`);
  }
  const [defaults, upper] = sections.map(([, value]) => value);
  if (record(defaults) && record(upper))
    for (const key of KEY_LIMITS) {
      const [low, high] = [defaults[key], upper[key]];
      if (positive(low) && positive(high) && low > high)
        problems.push(
          `litellm_settings.default_key_generate_params.${key} must not be above the upper bound`,
        );
    }
  const parallel = litellm.generalSettings.global_max_parallel_requests;
  if (!positive(parallel) || !Number.isInteger(parallel))
    problems.push('general_settings.global_max_parallel_requests must be a whole number above 0');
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
  if (litellm.generalSettings.disable_env_credential_login !== true)
    problems.push(
      'general_settings.disable_env_credential_login must be true; admins sign in through SSO ' +
        '(the container turns it off when no SSO client is configured)',
    );
  if (litellm.generalSettings.store_model_in_db === true)
    problems.push(
      'general_settings.store_model_in_db must not be true; models come from the catalog only',
    );
  problems.push(...validateKeyLimits(litellm));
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

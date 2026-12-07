/**
 * Derive the Amazon Bedrock IAM grant for the task role from the model catalog.
 *
 * A cross-Region inference profile needs two resources: the profile in the
 * calling Region, and the foundation model in every Region the profile may
 * route to. The foundation-model grant is conditioned on
 * `bedrock:InferenceProfileArn`, so the role can reach a model only through a
 * catalog profile and never by calling the model directly.
 */

/** Region pattern each geographic inference profile prefix routes within. */
const PROFILE_REGIONS: Readonly<Record<string, string>> = {
  global: '*',
  us: 'us-*',
  eu: 'eu-*',
  apac: 'ap-*',
  jp: 'ap-northeast-*',
  au: 'ap-southeast-*',
  'us-gov': 'us-gov-*',
};

/** LiteLLM route selectors that may precede the model ID. */
const ROUTE_PREFIXES = ['converse/', 'invoke/', 'chat_completions/'];

export const BEDROCK_INVOKE_ACTIONS = [
  'bedrock:InvokeModel',
  'bedrock:InvokeModelWithResponseStream',
];

/**
 * Strip LiteLLM's `bedrock/` provider prefix and any route selector, returning
 * the identifier Amazon Bedrock receives.
 */
export function bedrockModelId(litellmModel: string): string {
  if (!litellmModel.startsWith('bedrock/')) {
    throw new Error(`not an Amazon Bedrock model: ${litellmModel}`);
  }
  let id = litellmModel.slice('bedrock/'.length);
  for (const prefix of ROUTE_PREFIXES) {
    if (id.startsWith(prefix)) {
      id = id.slice(prefix.length);
      break;
    }
  }
  // A family wildcard ends in `*`: every model of that family in the profile's geography.
  // The stem before it must name a family (`eu.anthropic.claude-*`), never a whole
  // provider or geography (`*`, `eu.*`, `eu.anthropic.*`).
  const stem = id.endsWith('*') ? id.slice(0, -1) : id;
  if (stem.length === 0 || stem.includes('*') || stem.endsWith('.') || id.includes('/')) {
    throw new Error(`unsupported Amazon Bedrock model identifier: ${litellmModel}`);
  }
  return id;
}

/** True when the identifier is a system-defined cross-Region inference profile. */
export function isInferenceProfile(modelId: string): boolean {
  return modelId.split('.')[0] in PROFILE_REGIONS;
}

export interface BedrockInvokeGrant {
  /** Inference profiles in the calling Region, by exact ID. */
  readonly profileArns: string[];
  /**
   * Foundation models behind those profiles, by exact ID, in the Regions the
   * profile's geography covers. Grant these only with `profileArns` as the
   * `bedrock:InferenceProfileArn` condition.
   */
  readonly profileModelArns: string[];
  /** Models called directly, without a profile, in the calling Region. */
  readonly directModelArns: string[];
}

/** IAM resources that allow invoking exactly the given LiteLLM models. */
export function bedrockInvokeGrant(
  litellmModels: readonly string[],
  region: string,
  account: string,
  partition = 'aws',
): BedrockInvokeGrant {
  const profiles = new Set<string>();
  const profileModels = new Set<string>();
  const direct = new Set<string>();
  for (const litellmModel of litellmModels) {
    const id = bedrockModelId(litellmModel);
    if (isInferenceProfile(id)) {
      const geography = id.split('.')[0];
      const base = id.slice(geography.length + 1);
      profiles.add(`arn:${partition}:bedrock:${region}:${account}:inference-profile/${id}`);
      profileModels.add(
        `arn:${partition}:bedrock:${PROFILE_REGIONS[geography]}::foundation-model/${base}`,
      );
    } else {
      direct.add(`arn:${partition}:bedrock:${region}::foundation-model/${id}`);
    }
  }
  return {
    profileArns: [...profiles].sort(),
    profileModelArns: [...profileModels].sort(),
    directModelArns: [...direct].sort(),
  };
}

/** Every resource ARN in a grant, for checks that scan for wildcards. */
export function bedrockInvokeResources(
  litellmModels: readonly string[],
  region: string,
  account: string,
  partition = 'aws',
): string[] {
  const grant = bedrockInvokeGrant(litellmModels, region, account, partition);
  return [...grant.profileArns, ...grant.profileModelArns, ...grant.directModelArns].sort();
}

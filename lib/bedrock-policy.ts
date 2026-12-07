/**
 * Derive the Amazon Bedrock IAM grant for the task role from the model catalog.
 *
 * A cross-Region inference profile needs two resources: the profile in the
 * calling Region, and the foundation model in every Region the profile may
 * route to. The foundation-model grant is conditioned on
 * `bedrock:InferenceProfileArn`, so the role can reach a model only through a
 * catalog profile and never by calling the model directly.
 */

/**
 * Region pattern each geographic inference profile prefix routes within. A
 * global profile is not here: it needs the model in the calling Region and the
 * Region-less model ARN (see `profileModelArns`).
 */
const PROFILE_REGIONS: Readonly<Record<string, string>> = {
  us: 'us-*',
  eu: 'eu-*',
  apac: 'ap-*',
  jp: 'ap-northeast-*',
  au: 'ap-southeast-*',
  'us-gov': 'us-gov-*',
};

const GLOBAL = 'global';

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
  const geography = modelId.split('.')[0];
  return geography === GLOBAL || geography in PROFILE_REGIONS;
}

/**
 * Foundation-model ARNs behind one inference profile. A geographic profile
 * routes within its Regions. A global profile is authorized against the model
 * in the calling Region and against the model ARN with no Region (Amazon
 * Bedrock User Guide, "Global cross-Region inference", IAM policy requirements).
 */
function profileModelArns(
  geography: string,
  base: string,
  region: string,
  partition: string,
): string[] {
  const regions = geography === GLOBAL ? [region, ''] : [PROFILE_REGIONS[geography]];
  return regions.map((r) => `arn:${partition}:bedrock:${r}::foundation-model/${base}`);
}

/** Drop each exact ARN that a pattern ARN of the same list (ending in `*`) already covers. */
function withoutCovered(arns: ReadonlySet<string>): string[] {
  const stems = [...arns].filter((arn) => arn.endsWith('*')).map((arn) => arn.slice(0, -1));
  return [...arns]
    .filter((arn) => arn.endsWith('*') || !stems.some((stem) => arn.startsWith(stem)))
    .sort();
}

export interface BedrockInvokeGrant {
  /**
   * Inference profiles in the calling Region, by exact ID, or by family
   * pattern for a wildcard group. A pattern replaces the exact IDs it covers.
   */
  readonly profileArns: string[];
  /**
   * Foundation models behind those profiles, in the Regions the profile's
   * geography covers (`eu-*` for an EU profile; the calling Region and the
   * Region-less ARN for a global one). Grant these only with `profileArns` as the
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
      for (const arn of profileModelArns(geography, base, region, partition))
        profileModels.add(arn);
    } else {
      direct.add(`arn:${partition}:bedrock:${region}::foundation-model/${id}`);
    }
  }
  return {
    profileArns: withoutCovered(profiles),
    profileModelArns: withoutCovered(profileModels),
    directModelArns: withoutCovered(direct),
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

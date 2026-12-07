import * as path from 'node:path';
import {
  catalogEntries,
  GEMINI_GROUPS,
  OCR_GROUP,
  OPEN_PREFIX,
  isWildcard,
  openModels,
  groupModels,
  groupNames,
  loadLiteLLMConfig,
  loadSwitchyardConfig,
  profileDirectory,
  ROUTED_GROUP,
  validateRoutingConfig,
} from '../lib/routing-config';
const profile = process.argv[2] ?? 'stage';
try {
  const directory = profileDirectory(profile);
  const litellm = loadLiteLLMConfig();
  const switchyard = loadSwitchyardConfig(path.join(directory, 'switchyard.toml'));
  const problems = validateRoutingConfig(litellm, switchyard);
  if (problems.length) throw new Error(problems.join('\n'));
  const manifest = {
    profile,
    algorithm: switchyard.algorithm,
    modelGroup: ROUTED_GROUP,
    models: groupModels(litellm, ROUTED_GROUP),
    groups: Object.fromEntries(
      // The priced Bedrock groups only: the smoke test calls each of them.
      groupNames(litellm)
        .filter(
          (group) =>
            !GEMINI_GROUPS.includes(group) && group !== OCR_GROUP && !group.startsWith(OPEN_PREFIX),
        )
        .map((group) => [group, groupModels(litellm, group)]),
    ),
    catalog: catalogEntries(litellm),
    // Vertex AI groups, served only when GOOGLE_CREDENTIALS_JSON holds a
    // service-account key (and, for OCR, when OCR_ENABLED is true).
    optionalGroups: groupNames(litellm).filter(
      (group) => GEMINI_GROUPS.includes(group) || group === OCR_GROUP,
    ),
    // The unpriced Bedrock models, one group each: request bedrock/<Bedrock ID>.
    openModels: openModels(litellm),
    // One unlisted group per allowed ID prefix: request bedrock/<prefix><model>.
    wildcardGroups: groupNames(litellm).filter(
      (group) => group.startsWith(OPEN_PREFIX) && isWildcard(group),
    ),
    overrides: litellm.overrides,
    fallbacks: litellm.routerSettings.fallbacks,
  };
  console.log(JSON.stringify(manifest));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

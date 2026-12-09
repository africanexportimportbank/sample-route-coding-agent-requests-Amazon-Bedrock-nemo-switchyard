import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BEDROCK_PREFIXES,
  BEDROCK_WILDCARDS,
  loadLiteLLMConfig,
  loadSwitchyardConfig,
  profileDirectory,
  validateRoutingConfig,
} from '../../lib/routing-config';

interface ChatMessage {
  role: string;
  content?: string | null;
  tool_call_id?: string;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
}

interface Fixture {
  model: string;
  messages: ChatMessage[];
}

const FIXTURE = path.resolve(__dirname, '..', '..', 'scripts', 'fixtures', 'stage-escalation.json');

describe('scripts/fixtures/stage-escalation.json', () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as Fixture;

  test('targets the public model group and is a well-formed OpenAI tool conversation', () => {
    expect(fixture.model).toBe('switchyard');
    const callIds = new Set<string>();
    for (const m of fixture.messages) {
      if (m.tool_calls) {
        for (const c of m.tool_calls) {
          callIds.add(c.id);
          expect(() => JSON.parse(c.function.arguments) as unknown).not.toThrow();
        }
      }
      if (m.role === 'tool') expect(callIds).toContain(m.tool_call_id);
    }
  });

  test('ends with the same hard failure twice inside the stage router recent window', () => {
    // The stage router's `repeated_failure` override needs an identical failure
    // fingerprint at least twice in the last three tool results.
    const toolResults = fixture.messages.filter((m) => m.role === 'tool').slice(-3);
    const failures = toolResults.filter((m) => /AssertionError/.test(m.content ?? ''));
    expect(failures.length).toBeGreaterThanOrEqual(2);
    expect(new Set(failures.map((m) => m.content)).size).toBe(1);
  });

  test('uses tool names from the built-in coding vocabulary (bash, edit)', () => {
    const names = new Set(
      fixture.messages.flatMap((m) => m.tool_calls?.map((c) => c.function.name) ?? []),
    );
    expect(names).toEqual(new Set(['bash', 'edit']));
  });
});

/**
 * test/stack/fixtures holds copies of the catalog with one change each. A
 * fixture that picks up a second problem (because the catalog rules moved on)
 * would no longer prove that its own rule stops synth.
 */
describe('test/stack/fixtures: catalog variants', () => {
  const FIXTURES = path.resolve(__dirname, '..', 'stack', 'fixtures');
  const ALLOWED = Object.keys(BEDROCK_PREFIXES).join(', ');
  const expected: Record<string, string[]> = {
    'litellm-allow-client-side-credentials.yaml': [
      "general_settings.allow_client_side_credentials must be absent or false; it turns off LiteLLM's request-body guard",
    ],
    'litellm-clientside-auth-params.yaml': ['standard', 'nova-pro'].map(
      () =>
        'Model bedrock/converse/eu.amazon.nova-pro-v1:0 must not set litellm_params.configurable_clientside_auth_params; it lets a request body override credentials',
    ),
    'litellm-missing-fallback.yaml': ['Group complex has no fallback in router_settings.fallbacks'],
    'litellm-missing-pinned-group.yaml': [
      'Catalog entry nova-pro needs a group named nova-pro with that one model',
    ],
    'litellm-non-eu-model.yaml': ['complex', 'switchyard', 'claude-sonnet'].map(
      (group) =>
        `${group}: bedrock/converse/us.anthropic.claude-sonnet-5-5: a claude model must have an ID that starts with eu.anthropic.claude- or global.anthropic.claude-: an EU inference profile or an in-Region model, and a global profile only when the model has no EU profile`,
    ),
    'litellm-open-broad-wildcard.yaml': [
      `bedrock/global.*: bedrock/converse/global.*: a wildcard entry must be one of ${Object.entries(
        BEDROCK_WILDCARDS,
      )
        .map(([group, entry]) => `${group} (${entry.family})`)
        .join(', ')}`,
    ],
    'litellm-open-embedding-model.yaml': [
      `bedrock/eu.cohere.embed-v4:0: bedrock/converse/eu.cohere.embed-v4:0: eu.cohere.embed-v4:0 is not a Bedrock model the gateway may call; the allowed ID prefixes are ${ALLOWED}`,
    ],
    'litellm-open-global-with-eu-profile.yaml': [
      'global.anthropic.claude-sonnet-5-5: the catalog also holds eu.anthropic.claude-sonnet-5-5; use the EU profile and remove the global one',
    ],
    'litellm-open-in-fallback.yaml': [
      'Group bedrock/global.openai.gpt-5.4 must not take part in a fallback: it never answers for, or hands over to, another group',
    ],
    'litellm-open-priced.yaml': [
      'bedrock/global.openai.gpt-5.4: bedrock/converse/global.openai.gpt-5.4: a bedrock/* entry must not set prices; a priced model is a catalog entry with a tier and a pinned group',
    ],
    'litellm-open-us-profile.yaml': [
      `bedrock/us.amazon.ergo-1.0: bedrock/converse/us.amazon.ergo-1.0: us.amazon.ergo-1.0 is not a Bedrock model the gateway may call; the allowed ID prefixes are ${ALLOWED}`,
    ],
    'litellm-prompt-logging.yaml': [
      'litellm_settings.turn_off_message_logging must be true; prompts and responses stay out of logs',
    ],
    'litellm-unknown-fallback-target.yaml': [
      'Fallback target premium (for switchyard) is not a model group',
    ],
  };

  test('every fixture is listed here', () => {
    expect(fs.readdirSync(FIXTURES).sort()).toEqual(Object.keys(expected).sort());
  });

  test.each(Object.entries(expected))('%s has exactly its own problem', (name, problems) => {
    const litellm = loadLiteLLMConfig(path.join(FIXTURES, name), {});
    for (const profile of ['stage', 'random', 'capable-first']) {
      const switchyard = loadSwitchyardConfig(
        path.join(profileDirectory(profile), 'switchyard.toml'),
      );
      expect(validateRoutingConfig(litellm, switchyard)).toEqual(problems);
    }
  });
});

import * as bedrock from 'aws-cdk-lib/aws-bedrock';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { resourceName } from './naming';

/** Harmful-content categories the guardrail filters in prompts and in answers. */
export const CONTENT_FILTERS = ['SEXUAL', 'VIOLENCE', 'HATE', 'INSULTS', 'MISCONDUCT'] as const;
/** Strength of the content filters and of the prompt-attack filter. */
export const FILTER_STRENGTH = 'MEDIUM';
/**
 * Sensitive information the guardrail replaces with a placeholder such as
 * `{EMAIL}`, in prompts and in answers: contact details, payment and bank
 * account data, and credentials. Names and addresses are left alone: source
 * code and documents are full of them.
 */
export const MASKED_ENTITIES = [
  'EMAIL',
  'PHONE',
  'CREDIT_DEBIT_CARD_NUMBER',
  'CREDIT_DEBIT_CARD_CVV',
  'CREDIT_DEBIT_CARD_EXPIRY',
  'PIN',
  'INTERNATIONAL_BANK_ACCOUNT_NUMBER',
  'SWIFT_CODE',
  'PASSWORD',
  'AWS_ACCESS_KEY',
  'AWS_SECRET_KEY',
] as const;
export const BLOCKED_MESSAGE =
  'The LLM gateway blocked this request: it breaks the content rules of the gateway.';

export interface GatewayGuardrailProps {
  readonly envName: string;
  /** Role that applies the guardrail: the task role. */
  readonly taskRole: iam.IRole;
}

/**
 * One Amazon Bedrock guardrail, and a numbered version of it, that the gateway
 * applies to every prompt and every answer (`enableGuardrail=true`).
 *
 * The container reads its ID and version from GUARDRAIL_ID and
 * GUARDRAIL_VERSION and adds two LiteLLM guardrails that no key can skip
 * (switchyard_gateway/features.py). The call is `bedrock:ApplyGuardrail` in the
 * stack's Region; it does not depend on the model, so Gemini requests pass
 * through it too.
 */
export class GatewayGuardrail extends Construct {
  public readonly guardrail: bedrock.CfnGuardrail;
  public readonly version: bedrock.CfnGuardrailVersion;

  constructor(scope: Construct, id: string, props: GatewayGuardrailProps) {
    super(scope, id);
    this.guardrail = new bedrock.CfnGuardrail(this, 'Guardrail', {
      name: resourceName(props.envName),
      description: 'LLM gateway: content filters, prompt-attack filter, masking of sensitive data',
      blockedInputMessaging: BLOCKED_MESSAGE,
      blockedOutputsMessaging: BLOCKED_MESSAGE,
      contentPolicyConfig: {
        filtersConfig: [
          ...CONTENT_FILTERS.map((type) => ({
            type,
            inputStrength: FILTER_STRENGTH,
            outputStrength: FILTER_STRENGTH,
          })),
          // A prompt attack is looked for in prompts only: the filter has no output side.
          { type: 'PROMPT_ATTACK', inputStrength: FILTER_STRENGTH, outputStrength: 'NONE' },
        ],
      },
      sensitiveInformationPolicyConfig: {
        piiEntitiesConfig: MASKED_ENTITIES.map((type) => ({ type, action: 'ANONYMIZE' })),
      },
    });
    // A numbered version is immutable: the tasks keep the rules they started
    // with until the stack publishes a new version and deploys the tasks again.
    this.version = new bedrock.CfnGuardrailVersion(this, 'Version', {
      guardrailIdentifier: this.guardrail.attrGuardrailId,
      description: 'Version the gateway tasks apply',
    });
    props.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'ApplyTheGatewayGuardrail',
        actions: ['bedrock:ApplyGuardrail'],
        resources: [this.guardrail.attrGuardrailArn],
      }),
    );
  }

  public get guardrailId(): string {
    return this.guardrail.attrGuardrailId;
  }

  public get guardrailVersion(): string {
    return this.version.attrVersion;
  }
}

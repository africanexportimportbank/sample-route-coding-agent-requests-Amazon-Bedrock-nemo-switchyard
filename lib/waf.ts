import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import { Construct } from 'constructs';

/** Largest request body the gateway accepts, by its Content-Length. */
export const MAX_REQUEST_BYTES = 20_000_000;
/**
 * Content-Length values of MAX_REQUEST_BYTES (20,000,000) or more: any number
 * of nine or more digits, or an eight-digit number that starts with 2 to 9.
 */
export const OVERSIZE_CONTENT_LENGTH = '^(\\d{9,}|[2-9]\\d{7})$';

export interface GatewayWafProps {
  readonly loadBalancer: elbv2.IApplicationLoadBalancer;
  /** Requests per 5 minutes per source IP before the rate rule blocks. */
  readonly rateLimitPer5Minutes?: number;
}

/**
 * AWS WAF web ACL for the gateway's load balancer.
 *
 * Agent requests carry source code and long prompts, which trip the generic
 * managed body rules (cross-site scripting, SQL injection, 8 KB body size).
 * This ACL uses the Amazon IP reputation list, the known-bad-inputs rule
 * group, a per-IP rate limit, and a request size limit instead, so normal
 * agent traffic passes.
 *
 * The size limit reads the Content-Length header, because AWS WAF inspects
 * only the first 8 KB of a body behind an Application Load Balancer. A chunked
 * upload carries no Content-Length and is not limited here (see AUDIT.md).
 */
export class GatewayWaf extends Construct {
  public readonly webAcl: wafv2.CfnWebACL;

  constructor(scope: Construct, id: string, props: GatewayWafProps) {
    super(scope, id);
    const rateLimit = props.rateLimitPer5Minutes ?? 2000;

    // Sampled requests keep every request header for three hours, including the
    // master key in Authorization, for anyone allowed wafv2:GetSampledRequests.
    // CloudWatch metrics stay on.
    const visibility = (metricName: string): wafv2.CfnWebACL.VisibilityConfigProperty => ({
      cloudWatchMetricsEnabled: true,
      metricName,
      sampledRequestsEnabled: false,
    });

    const managed = (name: string, priority: number): wafv2.CfnWebACL.RuleProperty => ({
      name,
      priority,
      statement: {
        managedRuleGroupStatement: { vendorName: 'AWS', name },
      },
      overrideAction: { none: {} },
      visibilityConfig: visibility(name),
    });

    this.webAcl = new wafv2.CfnWebACL(this, 'WebAcl', {
      scope: 'REGIONAL',
      defaultAction: { allow: {} },
      description:
        'Afreximbank LLM gateway: reputation, known bad inputs, per-IP rate limit, request size',
      visibilityConfig: visibility('AfxmLlmGateway'),
      rules: [
        managed('AWSManagedRulesAmazonIpReputationList', 0),
        managed('AWSManagedRulesKnownBadInputsRuleSet', 1),
        {
          name: 'RateLimitPerIp',
          priority: 2,
          statement: {
            rateBasedStatement: { limit: rateLimit, aggregateKeyType: 'IP' },
          },
          action: { block: {} },
          visibilityConfig: visibility('RateLimitPerIp'),
        },
        {
          name: 'RequestSizeLimit',
          priority: 3,
          statement: {
            regexMatchStatement: {
              regexString: OVERSIZE_CONTENT_LENGTH,
              fieldToMatch: { singleHeader: { Name: 'content-length' } },
              textTransformations: [{ priority: 0, type: 'NONE' }],
            },
          },
          action: { block: { customResponse: { responseCode: 413 } } },
          visibilityConfig: visibility('RequestSizeLimit'),
        },
      ],
    });

    new wafv2.CfnWebACLAssociation(this, 'Association', {
      resourceArn: props.loadBalancer.loadBalancerArn,
      webAclArn: this.webAcl.attrArn,
    });
  }
}

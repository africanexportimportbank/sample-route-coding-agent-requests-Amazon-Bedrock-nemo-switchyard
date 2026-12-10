import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import { resourceName } from './naming';
import { Construct } from 'constructs';
import type { GatewayConfig } from './config';
import { BEDROCK_FAMILIES, GEMINI_FAMILY, type CatalogEntry } from './routing-config';

/**
 * Namespace and names of the metrics the gateway emits in embedded metric
 * format, one log line per model call. Keep in step with
 * docker/gateway/switchyard_gateway/metrics.py.
 */
export const METRIC_NAMESPACE = 'AfxmLlmGateway';
/** Values of the Family dimension, as FAMILY_NAMES in metrics.py: the Bedrock families, then Gemini. */
export const FAMILY_NAMES: readonly string[] = [...BEDROCK_FAMILIES, GEMINI_FAMILY];
/** Values of the Region dimension on the OCR metrics: where the call was served. */
export const OCR_REGIONS = ['eu', 'global'] as const;

export interface GatewayObservabilityProps {
  readonly config: GatewayConfig;
  readonly loadBalancer: elbv2.ApplicationLoadBalancer;
  readonly targetGroup: elbv2.ApplicationTargetGroup;
  readonly service: ecs.FargateService;
  readonly database: rds.IDatabaseInstance;
  readonly encryptionKey: kms.IKey;
  /** The gateway's log group: its llm_request lines carry the region served. */
  readonly logGroup: logs.ILogGroup;
  /** Catalog entries, for the per-model price table on the dashboard. */
  readonly catalog: readonly CatalogEntry[];
}

/**
 * Alarms, the SNS topic they notify, and the CloudWatch dashboard.
 *
 * Request, latency, token, cost, error, throttle, routing, and fallback
 * figures come from the gateway's own metrics; load balancer, task, and
 * database health come from the AWS namespaces.
 */
/** `Http5xx` to `http-5xx`, `HighLatency` to `high-latency`. */
const kebab = (id: string) =>
  id
    .replace(/([a-z])([A-Z0-9])/g, '$1-$2')
    .replace(/([0-9])([A-Z])/g, '$1-$2')
    .toLowerCase();

export class GatewayObservability extends Construct {
  public readonly alarmTopic: sns.Topic;
  public readonly alarms: cloudwatch.Alarm[] = [];
  public readonly dashboard: cloudwatch.Dashboard;

  constructor(scope: Construct, id: string, props: GatewayObservabilityProps) {
    super(scope, id);
    const { config } = props;
    const stack = cdk.Stack.of(this);
    const five = cdk.Duration.minutes(5);

    const gateway = (
      metricName: string,
      statistic: string,
      dimensionsMap?: Record<string, string>,
      period = five,
      label?: string,
    ) =>
      new cloudwatch.Metric({
        namespace: METRIC_NAMESPACE,
        metricName,
        statistic,
        period,
        ...(dimensionsMap ? { dimensionsMap } : {}),
        ...(label ? { label } : {}),
      });
    /** Every series of one metric for a dimension set, found at view time. */
    const search = (dimensions: string, metricName: string, statistic: string, label: string) =>
      new cloudwatch.MathExpression({
        expression: `SEARCH('{${METRIC_NAMESPACE},${dimensions}} MetricName="${metricName}"', '${statistic}', 300)`,
        usingMetrics: {},
        label,
        period: five,
      });

    // --- alarm topic --------------------------------------------------------------
    this.alarmTopic = new sns.Topic(this, 'Alarms', {
      topicName: resourceName(config.envName, 'alarms'),
      displayName: `afxm-llm-gateway ${config.envName} alarms`,
      masterKey: props.encryptionKey,
      enforceSSL: true,
    });
    // CloudWatch needs the key to publish to an encrypted topic.
    props.encryptionKey.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowCloudWatchAlarmsToUseTheKey',
        actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
        principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
        resources: ['*'],
        conditions: { StringEquals: { 'aws:SourceAccount': stack.account } },
      }),
      true,
    );
    if (config.alarmEmail) {
      this.alarmTopic.addSubscription(new subscriptions.EmailSubscription(config.alarmEmail));
    }

    const alarm = (
      name: string,
      description: string,
      metric: cloudwatch.IMetric,
      threshold: number,
      evaluationPeriods: number,
      operator = cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData = cloudwatch.TreatMissingData.NOT_BREACHING,
    ) => {
      const created = new cloudwatch.Alarm(this, name, {
        alarmName: resourceName(config.envName, kebab(name)),
        alarmDescription: description,
        metric,
        threshold,
        evaluationPeriods,
        comparisonOperator: operator,
        treatMissingData,
      });
      created.addAlarmAction(new cwActions.SnsAction(this.alarmTopic));
      created.addOkAction(new cwActions.SnsAction(this.alarmTopic));
      this.alarms.push(created);
      return created;
    };

    const target5xx = props.targetGroup.metrics.httpCodeTarget(
      elbv2.HttpCodeTarget.TARGET_5XX_COUNT,
      { period: five, statistic: 'Sum' },
    );
    const elb5xx = props.loadBalancer.metrics.httpCodeElb(elbv2.HttpCodeElb.ELB_5XX_COUNT, {
      period: five,
      statistic: 'Sum',
    });
    const albRequests = props.loadBalancer.metrics.requestCount({ period: five, statistic: 'Sum' });
    const albP95 = props.targetGroup.metrics.targetResponseTime({ period: five, statistic: 'p95' });

    alarm(
      'Http5xx',
      'The gateway returned 10 or more 5xx responses in 5 minutes (LiteLLM or the load balancer). ' +
        'See RUNBOOK.md, "Alarms".',
      new cloudwatch.MathExpression({
        expression: 'target + elb',
        usingMetrics: { target: target5xx, elb: elb5xx },
        label: '5xx responses',
        period: five,
      }),
      10,
      1,
    );
    alarm(
      'Latency',
      `p95 response time stayed above ${config.latencyAlarmSeconds} s for 15 minutes.`,
      albP95,
      config.latencyAlarmSeconds,
      3,
    );
    alarm(
      'Throttles',
      'Amazon Bedrock throttled 5 or more model calls in 5 minutes. Fallbacks absorb some of ' +
        'them; check the service quotas for the EU inference profiles.',
      gateway('Throttles', 'Sum'),
      5,
      1,
    );
    alarm(
      'FallbackFailures',
      'A request failed on its model group and on every fallback group.',
      gateway('FallbackFailures', 'Sum'),
      1,
      1,
    );
    alarm(
      'DailyCost',
      `Estimated model spend passed ${config.dailyCostAlarmUsd} USD in a day. The estimate uses ` +
        'the EU prices in profiles/litellm.yaml.',
      gateway('CostUSD', 'Sum', undefined, cdk.Duration.days(1)),
      config.dailyCostAlarmUsd,
      1,
    );
    alarm(
      'UnhealthyTasks',
      'Fewer healthy tasks than the configured minimum for 5 minutes.',
      props.targetGroup.metrics.healthyHostCount({
        period: cdk.Duration.minutes(1),
        statistic: 'Minimum',
      }),
      config.desiredCount,
      5,
      cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      cloudwatch.TreatMissingData.BREACHING,
    );
    alarm(
      'DatabaseCpu',
      'Database CPU stayed above 80% for 15 minutes.',
      props.database.metricCPUUtilization({ period: five }),
      80,
      3,
    );
    alarm(
      'DatabaseStorage',
      'Less than 2 GiB of free database storage.',
      props.database.metricFreeStorageSpace({ period: five, statistic: 'Minimum' }),
      2 * 1024 ** 3,
      1,
      cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
    );

    // --- dashboard ------------------------------------------------------------------
    const families = (metricName: string, statistic: string) =>
      FAMILY_NAMES.map((family) =>
        gateway(metricName, statistic, { Family: family }, five, family),
      );
    const graph = (
      title: string,
      left: cloudwatch.IMetric[],
      options: Partial<cloudwatch.GraphWidgetProps> = {},
    ) => new cloudwatch.GraphWidget({ title, left, width: 8, height: 6, ...options });
    const stacked = { stacked: true };

    const prices = [
      '| Catalog entry | Tier | Bedrock ID | Input USD / 1M tokens | Output USD / 1M tokens |',
      '|---|---|---|---|---|',
      ...props.catalog.map(
        (e) =>
          `| ${e.catalogId} | ${e.tier} | ${e.bedrockId} | ${(e.inputCostPerToken * 1e6).toFixed(3)} | ${(e.outputCostPerToken * 1e6).toFixed(3)} |`,
      ),
    ].join('\n');

    this.dashboard = new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: `afxm-llm-gateway-${config.envName}`,
      defaultInterval: cdk.Duration.hours(3),
    });
    this.dashboard.addWidgets(
      new cloudwatch.SingleValueWidget({
        title: 'Last 24 hours',
        width: 24,
        height: 3,
        setPeriodToTimeRange: false,
        metrics: [
          gateway('Requests', 'Sum', undefined, cdk.Duration.days(1), 'Requests'),
          gateway('Errors', 'Sum', undefined, cdk.Duration.days(1), 'Errors'),
          gateway('Throttles', 'Sum', undefined, cdk.Duration.days(1), 'Throttles'),
          gateway('Fallbacks', 'Sum', undefined, cdk.Duration.days(1), 'Fallbacks'),
          gateway('InputTokens', 'Sum', undefined, cdk.Duration.days(1), 'Input tokens'),
          gateway('OutputTokens', 'Sum', undefined, cdk.Duration.days(1), 'Output tokens'),
          gateway('CostUSD', 'Sum', undefined, cdk.Duration.days(1), 'Cost (USD)'),
        ],
      }),
    );
    this.dashboard.addWidgets(
      graph('Requests by model family', families('Requests', 'Sum'), stacked),
      graph(
        'Requests by model (routing: group and the model that answered)',
        [search('ModelGroup,Model', 'Requests', 'Sum', '')],
        stacked,
      ),
      graph('Latency per model call: p50, p95, p99 (ms)', [
        gateway('LatencyMs', 'p50', undefined, five, 'p50'),
        gateway('LatencyMs', 'p95', undefined, five, 'p95'),
        gateway('LatencyMs', 'p99', undefined, five, 'p99'),
      ]),
    );
    this.dashboard.addWidgets(
      graph('Latency p95 by model family (ms)', families('LatencyMs', 'p95')),
      graph('Latency p95 by model (ms)', [search('ModelGroup,Model', 'LatencyMs', 'p95', '')]),
      graph(
        'Tokens by model family',
        [
          ...FAMILY_NAMES.map((f) =>
            gateway('InputTokens', 'Sum', { Family: f }, five, `${f} input`),
          ),
          ...FAMILY_NAMES.map((f) =>
            gateway('OutputTokens', 'Sum', { Family: f }, five, `${f} output`),
          ),
        ],
        stacked,
      ),
    );
    this.dashboard.addWidgets(
      graph('Cost by model (USD)', [search('ModelGroup,Model', 'CostUSD', 'Sum', '')], stacked),
      graph('Cost by key (USD)', [search('KeyAlias', 'CostUSD', 'Sum', '')], stacked),
      graph('Cost by team (USD)', [search('Team', 'CostUSD', 'Sum', '')], stacked),
    );
    this.dashboard.addWidgets(
      graph('Model errors and throttles', [
        gateway('Errors', 'Sum', undefined, five, 'Errors'),
        gateway('Throttles', 'Sum', undefined, five, 'Throttles'),
      ]),
      graph('Errors by model', [search('ModelGroup,Model', 'Errors', 'Sum', '')], stacked),
      graph('Fallbacks by requested group', [
        search('ModelGroup', 'Fallbacks', 'Sum', ''),
        gateway('FallbackFailures', 'Sum', undefined, five, 'Fallbacks that also failed'),
      ]),
    );
    this.dashboard.addWidgets(
      graph('Load balancer: requests and 5xx', [albRequests, target5xx, elb5xx]),
      graph('Load balancer: response time (s)', [
        props.targetGroup.metrics.targetResponseTime({ period: five, statistic: 'p50' }),
        albP95,
        props.targetGroup.metrics.targetResponseTime({ period: five, statistic: 'p99' }),
      ]),
      graph(
        'Tasks: CPU and memory (%), healthy count',
        [
          props.service.metricCpuUtilization({ period: five }),
          props.service.metricMemoryUtilization({ period: five }),
        ],
        {
          right: [
            props.targetGroup.metrics.healthyHostCount({ period: five, statistic: 'Minimum' }),
          ],
        },
      ),
    );
    // Region served by model calls. `Region` is a field of the llm_request
    // lines and not a metric dimension (a dimension would bill every model
    // metric twice more), so this widget is a query over the log group.
    this.dashboard.addWidgets(
      new cloudwatch.LogQueryWidget({
        title: 'Model calls by region served (EU or global)',
        width: 24,
        height: 4,
        logGroupNames: [props.logGroup.logGroupName],
        view: cloudwatch.LogQueryVisualizationType.TABLE,
        queryLines: [
          'filter event = "llm_request"',
          'stats sum(Requests) as requests, sum(Errors) as errors, sum(InputTokens) as input_tokens, sum(OutputTokens) as output_tokens, sum(CostUSD) as cost_usd by Region',
          'sort Region asc',
        ],
      }),
    );
    // OCR (POST /v1/ocr): the ocr_request lines of switchyard_gateway.metrics.
    // The lines carry the request ID, size and page count, never the document.
    const regions = (metricName: string) =>
      OCR_REGIONS.map((region) => gateway(metricName, 'Sum', { Region: region }, five, region));
    this.dashboard.addWidgets(
      graph('OCR: requests and errors', [
        gateway('OcrRequests', 'Sum', undefined, five, 'Requests'),
        gateway('OcrErrors', 'Sum', undefined, five, 'Errors'),
      ]),
      graph('OCR: pages processed, by region served', regions('OcrPages'), stacked),
      graph('OCR: latency (ms)', [
        gateway('OcrLatencyMs', 'p50', undefined, five, 'p50'),
        gateway('OcrLatencyMs', 'p95', undefined, five, 'p95'),
      ]),
    );
    this.dashboard.addWidgets(
      graph('OCR: cost (USD) by team', [search('Team', 'OcrCostUSD', 'Sum', '')], stacked),
      graph('OCR: cost (USD) by key', [search('KeyAlias', 'OcrCostUSD', 'Sum', '')], stacked),
      graph('OCR: requests by region served (EU or global)', regions('OcrRequests'), stacked),
    );
    this.dashboard.addWidgets(
      graph(
        'Database: CPU (%) and connections',
        [props.database.metricCPUUtilization({ period: five })],
        {
          right: [props.database.metricDatabaseConnections({ period: five })],
        },
      ),
      graph('Database: free storage (bytes)', [
        props.database.metricFreeStorageSpace({ period: five, statistic: 'Minimum' }),
      ]),
      graph('Database: read and write latency (s)', [
        props.database.metric('ReadLatency', { period: five, statistic: 'Average' }),
        props.database.metric('WriteLatency', { period: five, statistic: 'Average' }),
      ]),
    );
    this.dashboard.addWidgets(
      new cloudwatch.TextWidget({
        markdown: `### Prices used for the cost figures\n\nEU prices from \`profiles/litellm.yaml\`. Cost is an estimate from token counts, not the bill. A \`bedrock/<ID>\` model has no price here: LiteLLM's list price applies, or 0 when LiteLLM does not know the model.\n\n${prices}`,
        width: 16,
        height: 6,
      }),
      new cloudwatch.AlarmStatusWidget({
        title: 'Alarms',
        alarms: this.alarms,
        width: 8,
        height: 6,
      }),
    );

    const output = (outputId: string, value: string, description: string) =>
      new cdk.CfnOutput(this, outputId, { value, description }).overrideLogicalId(outputId);
    output('AlarmTopicArn', this.alarmTopic.topicArn, 'SNS topic the alarms notify');
    output(
      'DashboardUrl',
      `https://${stack.region}.console.aws.amazon.com/cloudwatch/home?region=${stack.region}#dashboards/dashboard/${this.dashboard.dashboardName}`,
      'CloudWatch dashboard: requests, latency, tokens, cost, errors, throttles, routing, fallbacks',
    );
  }
}

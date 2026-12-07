#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ConfigValidationError, loadGatewayConfig } from '../lib/config';
import { GatewayStack } from '../lib/gateway-stack';

const app = new cdk.App();

let config;
try {
  config = loadGatewayConfig(app.node);
} catch (error) {
  if (error instanceof ConfigValidationError) {
    console.error(`\nConfiguration error: ${error.message}\n`);
    process.exit(1);
  }
  throw error;
}

const stack = new GatewayStack(app, process.env.STACK_NAME ?? `AfxmLlmGateway-${config.envName}`, {
  config,
  // The Region comes from the configuration (eu-west-1 unless -c region=...),
  // never from the caller's profile: the gateway calls Amazon Bedrock from the EU.
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: config.region },
  description: 'Afreximbank LLM gateway: LiteLLM with Switchyard routing on Amazon Bedrock (EU)',
});

cdk.Tags.of(stack).add('Project', 'afxm-llm-gateway');
cdk.Tags.of(stack).add('Environment', config.envName);

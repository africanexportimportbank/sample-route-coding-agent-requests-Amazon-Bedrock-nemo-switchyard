#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ConfigValidationError, loadGatewayConfig } from '../lib/config';
import { GatewayStack } from '../lib/gateway-stack';
import { RegistryStack } from '../lib/registry-stack';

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

// The Amazon ECR repository of the gateway image, deployed on its own before
// the gateway stack when the image comes from the registry (-c imageTag=...).
const registry = new RegistryStack(app, `AfxmLlmGatewayRegistry-${config.envName}`, {
  envName: config.envName,
  ...(config.image ? { repositoryName: config.image.repository } : {}),
  lens: config.lens !== undefined,
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: config.region },
  description: 'Afreximbank LLM gateway: Amazon ECR repository of the gateway image',
});

for (const tagged of [stack, registry]) {
  cdk.Tags.of(tagged).add('Project', 'afxm-llm-gateway');
  cdk.Tags.of(tagged).add('Environment', config.envName);
  cdk.Tags.of(tagged).add('Env', config.envName);
}

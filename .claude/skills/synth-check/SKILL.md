---
name: synth-check
description: Synthesize the afxm-llm-gateway CDK stack offline (plain HTTP and HTTPS, both routing profiles), lint the templates with cfn-lint, and run the cdk-nag and template assertions. Use after any change under lib/, bin/, cdk.json, or profiles/.
---

# Synth and template checks

Synth needs no AWS credentials: the Region comes from the configuration and the stack names its Availability Zones. It fails by design without `allowedCidr` and a listener choice.

```bash
export CDK_DEFAULT_ACCOUNT=123456789012
yarn cdk synth --quiet -o cdk.out-stage-http \
  -c allowedCidr=203.0.113.0/24 -c allowPlainHttp=true -c routingProfile=stage
yarn cdk synth --quiet -o cdk.out-stage-https \
  -c allowedCidr=203.0.113.0/24 -c adminCidr=203.0.113.16/28 -c domainName=llm-gateway.example.com \
  -c certificateArn=arn:aws:acm:eu-west-1:123456789012:certificate/11111111-2222-3333-4444-555555555555
yarn test                                  # template assertions and cdk-nag
scripts/sanity-check.sh --quick            # all of the above plus cfn-lint
```

- `-c hostedZone=...` needs a Route 53 lookup, so credentials: use `certificateArn` offline.
- cfn-lint: `--regions eu-west-1 --ignore-checks W3005 --template <files>`. Without `--template` the `--regions` flag swallows the file names.
- A new cdk-nag finding is fixed in the construct. Only a finding that cannot be fixed is acknowledged, with its reason, in `lib/nag-suppressions.ts`.
- Stack outputs have pinned logical IDs because scripts read them by `OutputKey`; do not rename one without the scripts.
- Per-environment settings are SSM parameters and secrets injected through the task definition's `secrets`. A new setting goes in `lib/config.ts` (validated, fails closed), `lib/gateway-service.ts`, the tests in `test/unit/config.test.ts` and `test/stack`, and the README configuration table. If the value can be `unset`, add its name to the list in `docker/gateway/start.sh`.
- An ALB listener rule holds at most five path values, so `/v1/ocr` has a rule of its own (`OCR_PATHS`); `scripts/smoke-test.py` keeps its own copy of `API_PATHS`.

## Hard rule

Never run `cdk deploy`, `cdk destroy`, `cdk bootstrap`, or any AWS or Google Cloud create, update, or delete call (Secrets Manager and SSM writes included). Never read `.env.local` or `.env.example`. Deploy and setup commands go in the docs for the owner to run.

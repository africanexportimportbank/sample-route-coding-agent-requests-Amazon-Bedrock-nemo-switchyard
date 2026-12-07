# Short names for the commands of this repository. `make` or `make help` lists them.
#
# The targets under "Checks" and "Image" run on this machine and call nothing
# outside it. The targets under "POC" read from AWS; the three that write to AWS
# (poc-push, poc-deploy, poc-release) stop unless CONFIRM=deploy is given:
#
#   make poc-release CONFIRM=deploy
#
# Variables: AWS_PROFILE (default mayoub-poc), AWS_REGION (default eu-west-1),
# CONTAINER_CLI (docker or podman; default: docker when present), PROFILE
# (routing profile for `validate`, default stage), TAG (image tag, default the
# short git SHA).

SHELL := /usr/bin/env bash
.SHELLFLAGS := -euo pipefail -c
.DEFAULT_GOAL := help

BIN := node_modules/.bin
CONTAINER_CLI ?= $(shell command -v docker >/dev/null 2>&1 && echo docker || echo podman)
PROFILE ?= stage
TAG ?= $(shell git rev-parse --short HEAD)
LOCAL_IMAGE := afxm-llm-gateway:local
COMPOSE := $(CONTAINER_CLI) compose --env-file .env.local

export AWS_PROFILE ?= mayoub-poc
export AWS_REGION ?= eu-west-1
export CONTAINER_CLI

ENV_NAME := poc
STACK := AfxmLlmGateway-$(ENV_NAME)
REGISTRY_STACK := AfxmLlmGatewayRegistry-$(ENV_NAME)
API_URL := https://llm-gateway.poc.afreximbank.net
UI_URL := https://llm-dashboard.poc.afreximbank.net
LOG_GROUP := /afxm-llm-gateway/$(ENV_NAME)/litellm
# The context of the private POC; scripts/poc-context.sh holds the values.
POC_CDK = source scripts/poc-context.sh && $(BIN)/cdk

.PHONY: help
help: ## List the targets
	@awk 'BEGIN { FS = ":.*## " } \
	  /^##@/ { printf "\n%s\n", substr($$0, 5); next } \
	  /^[a-zA-Z0-9_-]+:.*## / { printf "  %-16s %s\n", $$1, $$2 }' $(MAKEFILE_LIST)

##@ Setup

.PHONY: install
install: ## Install the Node.js packages (Yarn 4, lockfile unchanged)
	yarn install --immutable

##@ Checks (this machine only)

.PHONY: lint
lint: ## eslint and prettier --check
	$(BIN)/eslint .
	$(BIN)/prettier --check .

.PHONY: format
format: ## Fix formatting with prettier
	$(BIN)/prettier --write .

.PHONY: build
build: ## Type-check (tsc --noEmit)
	$(BIN)/tsc --noEmit

.PHONY: test
test: ## Jest: validators, synthesized template, cdk-nag
	$(BIN)/jest

.PHONY: coverage
coverage: ## Jest with the coverage thresholds
	$(BIN)/jest --coverage

.PHONY: test-python
test-python: ## Host-side Python tests
	python3 -m unittest discover -s test/python

.PHONY: validate
validate: ## Validate the catalog and one routing profile (PROFILE=stage|random)
	yarn validate:profile $(PROFILE)

.PHONY: synth
synth: ## Synthesize the POC shape offline into cdk.out-poc
	export CDK_DEFAULT_ACCOUNT=897729139167; $(POC_CDK) synth --quiet -o cdk.out-poc "$${POC_CONTEXT[@]}" -c imageTag=$(TAG)

.PHONY: check
check: ## Every check CI runs except the image steps (scripts/sanity-check.sh --quick)
	scripts/sanity-check.sh --quick

.PHONY: check-full
check-full: ## Every check CI runs, image build and scans included
	scripts/sanity-check.sh

.PHONY: bump-check
bump-check: ## Report what a dependency and image bump would move
	scripts/bump-deps.sh --check

##@ Image (this machine only)

.PHONY: image
image: ## Build the gateway image as afxm-llm-gateway:local
	$(CONTAINER_CLI) build --build-context brand=assets/brand -t $(LOCAL_IMAGE) docker/gateway

.PHONY: image-test
image-test: ## Run the in-image tests against afxm-llm-gateway:local
	$(CONTAINER_CLI) run --rm --network none --entrypoint python \
	  -e REPO_ROOT=/repo -e AWS_REGION=eu-west-1 -e PYTHONDONTWRITEBYTECODE=1 \
	  -v "$$PWD:/repo:ro" $(LOCAL_IMAGE) -m unittest discover -s /repo/docker/gateway/tests

.PHONY: proxy-test
proxy-test: ## Run the image against a local mock provider (test/plugin_e2e.py)
	E2E_CONTAINER_CLI=$(CONTAINER_CLI) yarn test:proxy

.PHONY: image-scan
image-scan: ## Build for the task platform and scan with Trivy; nothing is pushed
	ALLOW_DIRTY=1 scripts/build-push.sh --dry-run

.PHONY: brand
brand: ## Render assets/brand/afrxm.svg to afrxm.png
	scripts/render-brand.sh

##@ Local gateway (calls Amazon Bedrock with your credentials)

.PHONY: local-up
local-up: image ## Start LiteLLM and PostgreSQL with compose (needs .env.local)
	$(COMPOSE) up --wait

.PHONY: local-down
local-down: ## Stop the local gateway
	$(COMPOSE) down

.PHONY: local-logs
local-logs: ## Follow the local gateway's log
	$(COMPOSE) logs -f litellm

##@ POC in AWS: read-only

.PHONY: whoami
whoami: ## Show the AWS account and caller of AWS_PROFILE
	aws sts get-caller-identity --query '[Account,Arn]' --output text

.PHONY: poc-diff
poc-diff: ## cdk diff of both stacks against the account (template compare, no change set)
	$(POC_CDK) diff --no-change-set -o cdk.out-poc "$${POC_CONTEXT[@]}" -c imageTag=$(TAG)

.PHONY: poc-status
poc-status: ## Stack status, running tasks, and the image they run
	@aws cloudformation describe-stacks --stack-name $(STACK) --query 'Stacks[0].[StackName,StackStatus]' --output text
	@aws ecs describe-services --cluster afxm-llm-gateway-$(ENV_NAME) --services afxm-llm-gateway-$(ENV_NAME) \
	  --query 'services[0].[status,runningCount,desiredCount,deployments[0].rolloutState]' --output text
	@aws ecs describe-task-definition \
	  --task-definition "$$(aws ecs describe-services --cluster afxm-llm-gateway-$(ENV_NAME) --services afxm-llm-gateway-$(ENV_NAME) --query 'services[0].taskDefinition' --output text)" \
	  --query 'taskDefinition.containerDefinitions[0].image' --output text

.PHONY: poc-outputs
poc-outputs: ## Stack outputs (URLs, names, secret ARNs; no secret value)
	@aws cloudformation describe-stacks --stack-name $(STACK) \
	  --query 'Stacks[0].Outputs[?!contains(OutputKey, `Command`)].[OutputKey,OutputValue]' --output text

.PHONY: poc-health
poc-health: ## Health of both names; needs the VPN
	@for url in $(API_URL) $(UI_URL); do \
	  curl -s -m 10 -o /dev/null -w "$$url/health/liveliness %{http_code}\n" "$$url/health/liveliness" || true; \
	done

.PHONY: poc-logs
poc-logs: ## Follow the gateway's CloudWatch log
	aws logs tail $(LOG_GROUP) --follow --since 10m

.PHONY: poc-errors
poc-errors: ## Errors and warnings of the last hour in the gateway's log
	aws logs tail $(LOG_GROUP) --since 1h --filter-pattern '?ERROR ?WARNING' --format short

##@ POC in AWS: writes (need CONFIRM=deploy)

.PHONY: confirm
confirm:
	@if [ "$(CONFIRM)" != "deploy" ]; then \
	  echo "This target writes to AWS account 897729139167. Run it again with CONFIRM=deploy." >&2; exit 1; fi
	@if [ -n "$$(git status --porcelain)" ]; then \
	  echo "Commit your changes first: the image tag is the git SHA." >&2; exit 1; fi

.PHONY: poc-push
poc-push: confirm ## Build, scan, and push the image tagged with the git SHA
	scripts/build-push.sh

.PHONY: poc-deploy
poc-deploy: confirm ## Deploy both stacks with the image TAG (default: the git SHA)
	$(POC_CDK) deploy $(REGISTRY_STACK) $(STACK) --require-approval never -o cdk.out-poc "$${POC_CONTEXT[@]}" -c imageTag=$(TAG)

.PHONY: poc-release
poc-release: poc-push poc-deploy poc-health ## Push the image, deploy, and check health

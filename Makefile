# Short names for the commands of this repository. `make` or `make help` lists them.
#
# The targets under "Checks", "Image", and "Local gateway" do not depend on an
# environment. The targets under "Environment" act on the one named by ENV
# (default poc), whose settings are in envs/<ENV>.sh:
#
#   make status ENV=poc
#   make diff ENV=uat
#   make release ENV=poc CONFIRM=deploy
#
# The four that write to AWS (push, deploy-registry, deploy, release) stop
# unless CONFIRM=deploy is given, the working tree is clean, and the AWS
# credentials belong to the account the environment file names. An environment
# file can also set ENV_FROZEN (a reason): those four then refuse it. And
# ENV_SHARED_REGISTRY (another environment's name): the image repositories are
# that environment's, so no registry stack is deployed or compared for this one.
#
# Variables: ENV (environment, default poc), TAG (image tag, default the short
# git SHA), AWS_PROFILE (default: the environment's), CONTAINER_CLI (docker or
# podman; default: docker when present), PROFILE (routing profile for
# `validate`, default stage), OWN_EGRESS=1 (envs/poc.sh: the stack's own NAT),
# QUICK=1 and LITELLM=<tag> (`bump`: sanity check without the image; also move
# the LiteLLM base image).

SHELL := /usr/bin/env bash
.SHELLFLAGS := -euo pipefail -c
.DEFAULT_GOAL := help

BIN := node_modules/.bin
CONTAINER_CLI ?= $(shell command -v docker >/dev/null 2>&1 && echo docker || echo podman)
PROFILE ?= stage
TAG ?= $(shell git rev-parse --short HEAD)
LOCAL_IMAGE := afxm-llm-gateway:local
COMPOSE := $(CONTAINER_CLI) compose --env-file .env.local
export CONTAINER_CLI
export OWN_EGRESS

# --- environment ---------------------------------------------------------------
ENV ?= poc
ENV_FILE := envs/$(ENV).sh
# Names follow lib/naming.ts.
NAME := afxm-llm-gateway-$(ENV)
STACK := AfxmLlmGateway-$(ENV)
REGISTRY_STACK := AfxmLlmGatewayRegistry-$(ENV)
# The gateway's ECS service and log group, as shell text for the recipes. An
# environment deployed before the services were named llm-gateway sets
# ENV_SERVICE and ENV_LOG_GROUP.
SERVICE = $${ENV_SERVICE:-llm-gateway}
LOG_GROUP = $${ENV_LOG_GROUP:-/afxm-llm-gateway/$(ENV)/llm-gateway}
# The stacks to compare and deploy: without the registry stack when the
# repositories belong to another environment.
STACKS = $$stacks
CDK_OUT := cdk.out-$(ENV)
# Start of every environment recipe: load the file, check it, and set the AWS
# profile and Region (AWS_PROFILE from the shell wins over the file's).
WITH_ENV = test -f $(ENV_FILE) || { echo "No $(ENV_FILE): copy envs/example.sh to it, or pass ENV=<name> (have: $(ENVS))." >&2; exit 1; }; \
  source $(ENV_FILE); \
  : "$${ENV_AWS_ACCOUNT:?$(ENV_FILE) must set ENV_AWS_ACCOUNT}" "$${ENV_AWS_REGION:?$(ENV_FILE) must set ENV_AWS_REGION}"; \
  [[ " $${CDK_CONTEXT[*]} " == *" envName=$(ENV) "* ]] || { echo "$(ENV_FILE) must set -c envName=$(ENV)." >&2; exit 1; }; \
  stacks="$(STACK)"; [ -n "$${ENV_SHARED_REGISTRY:-}" ] || stacks="$(REGISTRY_STACK) $(STACK)"; \
  export AWS_PROFILE="$${AWS_PROFILE:-$${ENV_AWS_PROFILE:-default}}" AWS_REGION="$$ENV_AWS_REGION" CDK_DEFAULT_ACCOUNT="$$ENV_AWS_ACCOUNT";
ENVS := $(patsubst envs/%.sh,%,$(filter-out envs/example.sh,$(wildcard envs/*.sh)))

.PHONY: help
help: ## List the targets
	@awk 'BEGIN { FS = ":.*## " } \
	  /^##@/ { printf "\n%s\n", substr($$0, 5); next } \
	  /^[a-zA-Z0-9_-]+:.*## / { printf "  %-14s %s\n", $$1, $$2 }' $(MAKEFILE_LIST)
	@printf '\nEnvironments (ENV=): %s. Current: %s\n' "$(ENVS)" "$(ENV)"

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

.PHONY: check
check: ## Every check CI runs except the image steps (scripts/sanity-check.sh --quick)
	scripts/sanity-check.sh --quick

.PHONY: check-full
check-full: ## Every check CI runs, image build and scans included
	scripts/sanity-check.sh

.PHONY: bump-dry
bump-dry: ## Report what a dependency and image bump would move; changes nothing
	scripts/bump-deps.sh --check

.PHONY: bump
bump: ## Bump dependencies and pins in the working tree, then run the sanity check (QUICK=1, LITELLM=<tag>)
	scripts/bump-deps.sh $(if $(QUICK),--quick) $(if $(LITELLM),--litellm $(LITELLM))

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

##@ Environment ENV=<name>: read-only

.PHONY: envs
envs: ## List the environments that have a file in envs/
	@for name in $(ENVS); do echo "$$name"; done

.PHONY: context
context: ## Print the CDK context of the environment
	@$(WITH_ENV) printf '%s\n' "$${CDK_CONTEXT[@]}" | paste -d' ' - -

.PHONY: synth
synth: ## Synthesize the environment offline into cdk.out-<ENV> (no AWS call)
	@$(WITH_ENV) $(BIN)/cdk synth --quiet -o $(CDK_OUT) "$${CDK_CONTEXT[@]}" -c imageTag=$(TAG)

.PHONY: whoami
whoami: ## Show the AWS account and caller, and the account the environment expects
	@$(WITH_ENV) echo "expected account: $$ENV_AWS_ACCOUNT ($$AWS_REGION, profile $$AWS_PROFILE)"; \
	  aws sts get-caller-identity --query '[Account,Arn]' --output text

.PHONY: diff
diff: ## cdk diff of the environment's stacks against the account (template compare, no change set)
	@$(WITH_ENV) $(BIN)/cdk diff $(STACKS) --no-change-set -o $(CDK_OUT) "$${CDK_CONTEXT[@]}" -c imageTag=$(TAG)

.PHONY: status
status: ## Stack status, running tasks, and the image they run
	@$(WITH_ENV) aws cloudformation describe-stacks --stack-name $(STACK) --query 'Stacks[0].[StackName,StackStatus]' --output text; \
	  aws ecs describe-services --cluster $(NAME) --services "$(SERVICE)" \
	    --query 'services[0].[status,runningCount,desiredCount,deployments[0].rolloutState]' --output text; \
	  aws ecs describe-task-definition \
	    --task-definition "$$(aws ecs describe-services --cluster $(NAME) --services "$(SERVICE)" --query 'services[0].taskDefinition' --output text)" \
	    --query 'taskDefinition.containerDefinitions[0].image' --output text

.PHONY: outputs
outputs: ## Stack outputs (URLs, names, secret ARNs; no secret value)
	@$(WITH_ENV) aws cloudformation describe-stacks --stack-name $(STACK) \
	  --query 'Stacks[0].Outputs[?!contains(OutputKey, `Command`)].[OutputKey,OutputValue]' --output text

.PHONY: health
health: ## Health of the API and UI names (a private environment needs its VPN)
	@$(WITH_ENV) for url in "$${ENV_API_URL:-}" "$${ENV_UI_URL:-}"; do \
	  [ -n "$$url" ] || continue; \
	  curl -s -m 10 -o /dev/null -w "$$url/health/liveliness %{http_code}\n" "$$url/health/liveliness" || true; \
	done

.PHONY: logs
logs: ## Follow the gateway's CloudWatch log
	@$(WITH_ENV) aws logs tail "$(LOG_GROUP)" --follow --since 10m

.PHONY: errors
errors: ## Errors and warnings of the last hour in the gateway's log
	@$(WITH_ENV) aws logs tail "$(LOG_GROUP)" --since 1h --filter-pattern '?ERROR ?WARNING' --format short

##@ Environment ENV=<name>: writes to AWS (need CONFIRM=deploy)

.PHONY: confirm
confirm:
	@$(WITH_ENV) if [ -n "$${ENV_FROZEN:-}" ]; then \
	    echo "Environment $(ENV) is frozen: $$ENV_FROZEN" >&2; exit 1; fi; \
	  if [ "$(CONFIRM)" != "deploy" ]; then \
	    echo "This target writes to AWS account $$ENV_AWS_ACCOUNT (environment $(ENV)). Run it again with CONFIRM=deploy." >&2; exit 1; fi; \
	  if [ -n "$$(git status --porcelain)" ]; then \
	    echo "Commit your changes first: the image tag is the git SHA." >&2; exit 1; fi; \
	  account="$$(aws sts get-caller-identity --query Account --output text)"; \
	  if [ "$$account" != "$$ENV_AWS_ACCOUNT" ]; then \
	    echo "The credentials are for account $$account, but environment $(ENV) is account $$ENV_AWS_ACCOUNT." >&2; exit 1; fi

.PHONY: push
push: confirm ## Build, scan, and push the image tagged with the git SHA (and the Lens images with enableLens=true)
	@$(WITH_ENV) scripts/build-push.sh; \
	  case " $${CDK_CONTEXT[*]} " in *" enableLens=true "*) \
	    scripts/build-push.sh --image lens && scripts/build-push.sh --image clickhouse ;; esac

.PHONY: deploy-registry
deploy-registry: confirm ## Deploy the registry stack alone (new image repositories, before the first push to them)
	@$(WITH_ENV) if [ -n "$${ENV_SHARED_REGISTRY:-}" ]; then \
	    echo "Environment $(ENV) uses the image repositories of $$ENV_SHARED_REGISTRY; it has no registry stack." >&2; exit 1; fi; \
	  $(BIN)/cdk deploy $(REGISTRY_STACK) --require-approval never -o $(CDK_OUT) "$${CDK_CONTEXT[@]}" -c imageTag=$(TAG)

.PHONY: deploy
deploy: confirm ## Deploy the environment's stacks with the image TAG (default: the git SHA)
	@$(WITH_ENV) $(BIN)/cdk deploy $(STACKS) --require-approval never -o $(CDK_OUT) "$${CDK_CONTEXT[@]}" -c imageTag=$(TAG)

# push, deploy, health in this order, also under `make -j`.
.NOTPARALLEL:

.PHONY: release
release: push deploy health ## Push the image, deploy, and check health

.PHONY: image-state-service test-state-service publish-state-service image-backend image-tests start-backend start-backend-openfeature start-backend-qa test-server test-server-tags test-server-qa test-server-qa-tags

image-e2e:
	@echo "Building full image for e2e tests"
	docker build -f Dockerfile.e2e -t featurehub/js-sdk-e2e:latest .

image-backend:
	@echo "Building Docker image for backend with integrated frontend..."
	docker build -f Dockerfile.backend -t featurehub/js-sdk-backend:latest .

image-tests:
	@echo "Building Docker image for integration tests..."
	docker build -f Dockerfile.tests -t featurehub/js-sdk-tests:latest .

STATE_SERVICE_IMAGE = featurehub/state-service
STATE_SERVICE_VERSION = $(shell node -p "require('./state-service/package.json').version")

image-state-service:
	docker build -f state-service/Dockerfile -t $(STATE_SERVICE_IMAGE):test .

test-state-service: image-state-service
	pnpm --filter featurehub-state-service run test

# after a release: see HOWTORELEASE.md
publish-state-service:
	@test -z "$$(git status --porcelain)" || { echo "there are uncommitted changes"; exit 1; }
	@if found=$$(docker manifest inspect $(STATE_SERVICE_IMAGE):$(STATE_SERVICE_VERSION) 2>&1); then \
		echo "$(STATE_SERVICE_IMAGE):$(STATE_SERVICE_VERSION) is already published"; exit 1; \
	fi; \
	case "$$found" in \
		*"no such manifest"*|*"manifest unknown"*) ;; \
		*) echo "cannot tell whether $(STATE_SERVICE_IMAGE):$(STATE_SERVICE_VERSION) is published: $$found"; exit 1 ;; \
	esac
	docker buildx build --platform linux/amd64,linux/arm64 -f state-service/Dockerfile \
		-t $(STATE_SERVICE_IMAGE):$(STATE_SERVICE_VERSION) --push .

start-backend:
	@echo "Starting TypeScript backend example..."
	@export FEATUREHUB_ACCEPT_BAGGAGE=true && \
	export FEATUREHUB_EDGE_URL=http://localhost:8903/ && \
	export FEATUREHUB_CLIENT_API_KEY=5c57c0b8-9f60-4efa-aef7-d3203792e8a8/H1M3z7UpT0X0lZEfVZ6QHt5khxKRz6*9EwfXCw0Yx4UEiCAea5G && \
	pnpm --filter './examples/todo-backend-typescript' run start

start-backend-openfeature:
	@echo "Starting the OpenFeature TypeScript backend example..."
	@export FEATUREHUB_EDGE_URL=http://localhost:8903/ && \
	export FEATUREHUB_CLIENT_API_KEY=5c57c0b8-9f60-4efa-aef7-d3203792e8a8/H1M3z7UpT0X0lZEfVZ6QHt5khxKRz6*9EwfXCw0Yx4UEiCAea5G && \
	pnpm --filter './examples/todo-backend-openfeature' run start

start-backend-qa:
	@echo "Starting TypeScript backend example (QA mode)..."
	@export FEATUREHUB_ACCEPT_BAGGAGE=true && \
	pnpm --filter './examples/todo-backend-typescript' run start

# Test environment variables
TEST_BASE_ENV = export APP_SERVER_URL=http://localhost:8099 && export DEBUG=true
TEST_FULL_ENV = $(TEST_BASE_ENV) && \
	export FEATUREHUB_CLIENT_API_KEY=0d348e65-677a-4fe6-85f1-a1ab1581faa1/CGWXaO3Cey6yjSobQMxgjdKdzLdli5*ZqH81DhIYuKyuY1TIsYX && \
	export FEATUREHUB_EDGE_URL=http://localhost:8064 && \
	export FEATUREHUB_BASE_URL=http://localhost:8903

# Internal helper to run tests
_run-test:
	@$(TEST_ENV) && pnpm run build:js && pnpm run build:node && pnpm --filter './examples/todo-server-tests' run test $(if $(TAGS),-- --tags $(TAGS))

test-server:
	@echo "Running todo-server-tests (full integration)..."
	@$(MAKE) _run-test TEST_ENV="$(TEST_FULL_ENV)"

test-server-qa:
	@echo "Running todo-server-tests (QA mode - API only)..."
	@$(MAKE) _run-test TEST_ENV="$(TEST_BASE_ENV)"

# Usage: make test-server-tags TAGS=@smoke
test-server-tags:
	@echo "Running todo-server-tests (full integration) with tags: $(TAGS)"
	@$(MAKE) _run-test TEST_ENV="$(TEST_FULL_ENV)" TAGS="$(TAGS)"

# Usage: make test-server-qa-tags TAGS=@smoke
test-server-qa-tags:
	@echo "Running todo-server-tests (QA mode) with tags: $(TAGS)"
	@$(MAKE) _run-test TEST_ENV="$(TEST_BASE_ENV)" TAGS="$(TAGS)"

fmt:
	pnpm run format:fix
	pnpm run lint:fix

ci:
	pnpm run build:packages
	pnpm run typecheck
	pnpm run format:fix
	pnpm run lint:fix
	pnpm run test:packages
	pnpm run test:interceptors
	pnpm run test:usage
	pnpm run test:stores

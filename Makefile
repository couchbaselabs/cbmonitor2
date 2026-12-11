.PHONY: build clean test test-cm test-gateway test-plugin lint help go-version

# Default target: Build all services
build: build-cm build-gateway

# Version and commit stamped into the config-manager and datasource-gateway
# binaries. VERSION is the release version kept in cbmonitor/package.json. The
# Docker builds pass GIT_COMMIT, since their context has no .git.
VERSION ?= $(shell sed -n 's/^  "version": *"\([^"]*\)".*/\1/p' cbmonitor/package.json)
GIT_COMMIT ?= $(shell git rev-parse --short HEAD 2>/dev/null || echo unknown)

# Build the config-manager service
# CGO_ENABLED=0 matches the release workflow and the Docker images, so a local
# binary is the same artifact and the build needs no working C toolchain.
build-cm:
	@echo "Building config-manager service $(VERSION) ($(GIT_COMMIT))..."
	@cd config-manager && CGO_ENABLED=0 go build \
		-ldflags "-X main.version=$(VERSION) -X main.revision=$(GIT_COMMIT)" \
		-o ../bin/config-manager .

# Build the datasource-gateway service
build-gateway:
	@echo "Building datasource-gateway service $(VERSION) ($(GIT_COMMIT))..."
	@cd datasource-gateway && CGO_ENABLED=0 go build \
		-ldflags "-X main.version=$(VERSION) -X main.revision=$(GIT_COMMIT)" \
		-o ../bin/datasource-gateway .

# Build the datasource-gateway service docker image (standalone compose project)
build-gateway-docker: build-gateway
	@echo "Building datasource-gateway service docker image..."
	@GIT_COMMIT=$(GIT_COMMIT) docker compose -f deployments/docker/compose.datasource-gateway.yml up --build -d

# Build the config-manager service docker image
build-cm-docker: build-cm
	@echo "Building config-manager service docker image..."
	@cd deployments/docker && GIT_COMMIT=$(GIT_COMMIT) docker compose up --build -d

# Build the grafana-app plugin
build-plugin:
	@echo "Building cbmonitor grafana-app plugin..."
	@cd cbmonitor && \
	export VERSION=$$(node -p "require('./package.json').version") && \
	export GIT_COMMIT=$$(git rev-parse --short HEAD 2>/dev/null || echo "unknown") && \
	export BUILD_DATE=$$(date -u +"%Y-%m-%d") && \
	echo "Version: $$VERSION" && \
	echo "Git Commit: $$GIT_COMMIT" && \
	npm install && \
	npm run build && \
	mage

# Build the grafana-app plugin docker image
build-plugin-docker: build-plugin
	@echo "Building cbmonitor grafana-app plugin docker image..."
	@cd cbmonitor && npm run server

# Rebuild plugin locally and restart container to pick up changes
reload-plugin: build-plugin
	@echo "Restarting cbmonitor container to load plugin changes..."
	@docker restart cbmonitor

# The go directive in these modules sets the Go toolchain for every build: the
# release workflow reads it, and the Docker builds switch to it.
GO_MODULES := cbmonitor config-manager datasource-gateway

# Move every Go module to one Go release, e.g. make go-version GO=1.27.5
go-version:
	@test -n "$(GO)" || { echo "usage: make go-version GO=<version>, e.g. GO=1.27.5"; exit 1; }
	@for m in $(GO_MODULES); do \
		echo "$$m: go $(GO)"; \
		(cd $$m && go get go@$(GO) toolchain@none) || exit 1; \
	done

# Clean build artifacts
clean-cm:
	@echo "Cleaning config-manager service build artifacts..."
	@rm -rf bin/
	@cd config-manager && go clean -cache

clean-plugin:
	@echo "Cleaning cbmonitor grafana-app plugin build artifacts..."
	@cd cbmonitor && mage clean

clean: clean-cm clean-plugin

# Run every test suite
test: test-cm test-gateway test-plugin

# Run config-manager tests
test-cm:
	@echo "Running config-manager tests..."
	@cd config-manager && CGO_ENABLED=0 go test ./...

# Run datasource-gateway tests
test-gateway:
	@echo "Running datasource-gateway tests..."
	@cd datasource-gateway && CGO_ENABLED=0 go test ./...

# Run the plugin's frontend and backend tests. The backend lives in pkg/;
# ./... would also pick up Go packages shipped inside node_modules.
test-plugin:
	@echo "Running cbmonitor plugin tests..."
	@cd cbmonitor && npm run test:ci && CGO_ENABLED=0 go test ./pkg/...

# Vet the Go modules, then typecheck and lint the plugin frontend
lint:
	@echo "Checking Go formatting..."
	@unformatted=$$(git ls-files '*.go' | xargs gofmt -l); \
	if [ -n "$$unformatted" ]; then echo "gofmt -w needed on:"; echo "$$unformatted"; exit 1; fi
	@echo "Vetting Go modules..."
	@cd config-manager && CGO_ENABLED=0 go vet ./...
	@cd datasource-gateway && CGO_ENABLED=0 go vet ./...
	@cd cbmonitor && CGO_ENABLED=0 go vet ./pkg/...
	@echo "Typechecking and linting the plugin frontend..."
	@cd cbmonitor && npm run typecheck && npm run lint

help:
	@echo "Available targets:"
	@echo "  build       		- Build all services"
	@echo "  build-cm    		- Build config-manager service"
	@echo "  build-cm-docker 	- Build config-manager service docker image"
	@echo "  build-gateway 		- Build datasource-gateway service"
	@echo "  build-gateway-docker 	- Build datasource-gateway service docker image"
	@echo "  build-plugin 		- Build cbmonitor grafana-app plugin"
	@echo "  build-plugin-docker 	- Build cbmonitor grafana-app plugin docker image"
	@echo "  reload-plugin      - Rebuild plugin and restart container"
	@echo "  test        		- Run every test suite"
	@echo "  test-cm     		- Run config-manager tests"
	@echo "  test-gateway 		- Run datasource-gateway tests"
	@echo "  test-plugin 		- Run cbmonitor plugin frontend and backend tests"
	@echo "  lint        		- Vet the Go modules, typecheck and lint the plugin"
	@echo "  go-version GO=x.y.z 	- Set the Go version of every Go module"
	@echo "  clean       		- Clean all build artifacts"
	@echo "  clean-cm    		- Clean config-manager service build artifacts"
	@echo "  clean-plugin  		- Clean cbmonitor grafana-app plugin build artifacts"
	@echo "  help        		- Show this help message"

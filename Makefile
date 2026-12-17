.PHONY: build web server release test test-go test-web e2e e2e-reviewer tree-id accept

build: web server

web:
	cd web && npm ci --no-fund --no-audit && npm run build

server:
	go build -o bin/vaultd ./cmd/vaultd

# The frontend as the tests need it: packages installed when the lock file
# changed, built when a source is newer than the last build (or there is no
# build, as in a fresh clone). `make web` always does both.
WEB_SOURCES := $(shell find web/src web/public web/tools web/index.html web/sw.template.js web/vite.config.ts web/tsconfig.json -type f)

web/node_modules/.package-lock.json: web/package-lock.json
	cd web && npm ci --no-fund --no-audit
	@touch $@

web/dist/index.html: $(WEB_SOURCES) web/package.json web/node_modules/.package-lock.json
	cd web && npm run build

# Static binaries for deployment (no libc dependency), frontend embedded.
release: web
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o bin/vaultd-linux-amd64 ./cmd/vaultd
	CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags="-s -w" -o bin/vaultd-linux-arm64 ./cmd/vaultd

test: test-go test-web

test-go:
	go vet ./...
	go test ./... -race

test-web: web/node_modules/.package-lock.json
	cd web && npm run typecheck && npm test

# Browser tests against the real binary on generated vaults, in parallel
# workers (E2E_WORKERS, see README). E2E_WEBKIT=1 adds an iPhone (WebKit)
# run. On success it prints the tree id the full suite passed on. The
# frontend is built first when it is missing or older than its sources:
# the binary embeds it, so it comes before `server`.
e2e: web/dist/index.html server
	@before=$$($(MAKE) -s --no-print-directory tree-id) && \
	  (cd web && npx playwright test) && \
	  after=$$($(MAKE) -s --no-print-directory tree-id) && \
	  if [ "$$before" = "$$after" ]; then echo "e2e passed on tree $$after"; \
	  else echo "e2e passed, but the tree changed during the run ($$before -> $$after): no tree id"; fi

# The same tests on ports, directories and a results folder of their own,
# so that they can run beside `make e2e`. SPECS limits them to some spec
# files, e.g. SPECS="e2e/edit.spec.ts e2e/stale.spec.ts".
e2e-reviewer: web/dist/index.html server
	cd web && E2E_PORT=3310 E2E_DIR=$$HOME/.cache/svitok-e2e-reviewer E2E_RESULTS=e2e/.results-reviewer npx playwright test $(SPECS)

# An id of the working tree as it is: HEAD, uncommitted changes and
# untracked files (not ignored ones). Equal ids mean the same sources.
tree-id:
	@{ git rev-parse HEAD; git diff HEAD --binary; git ls-files --others --exclude-standard -z | xargs -0 -r sha256sum; } | sha256sum | cut -c1-16

# Acceptance test 0 at full scale; ACCEPT_DIR must be on ext4.
accept:
	ACCEPT_DIR=$${ACCEPT_DIR:?set ACCEPT_DIR} ACCEPT_OPS=1500 go test ./internal/vault -run TestAcceptance0 -v -timeout 30m

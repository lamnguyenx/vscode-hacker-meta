# vscode-hacker-meta — umbrella build/install across every extension submodule.
#
#   make build              -> `make build`   in each _submodules/*/ that has a Makefile
#   make install            -> `make install` in each _submodules/*/ that has a Makefile
#   make install-code-server -> install the built VSIXs into the compose code-server
#   make sync-code-server-src -> checkout _refs/code-server at the compose tag
#   make install-ssh        -> pick extensions + SSH hosts, build, install remotely
#   make info               -> print the dev stack at a glance (read-only)
#   make check-docs         -> README/docs index, link, and anchor check
#
# A failing submodule does not stop the others; the run exits non-zero and
# prints the list of failures at the end.
#
# Single submodule:
#   make -C _submodules/vscode-hacker-markdown build

SUBMODULES := $(sort $(dir $(wildcard _submodules/*/Makefile)))

.PHONY: build install list install-code-server sync-code-server-src install-ssh info check-docs

build install:
	@./local/make-all.sh $@ $(SUBMODULES)

# Install the built VSIXs into the docker-compose code-server (the shared dev
# harness). Distinct from `install`: that runs each submodule's `make install`
# (host `code` + host `code-server`). Run `make build` first.
install-code-server:
	@./local/install-code-server.sh

# Point the _refs/code-server reference checkout at the exact tag the compose
# code-server service builds from (BASE_IMAGE in docker-compose.yml), including
# its lib/vscode submodule. Refuses to discard local changes unless forced:
#   make sync-code-server-src ARGS=--force
sync-code-server-src:
	@bun scripts/sync-code-server-src.ts $(ARGS)

# Interactive: pick extensions (multi-select) and SSH hosts (multi-select, from
# ~/.ssh/config), build missing/stale VSIXs, and install into each host's
# code-server (or `code` CLI) over one tar-over-ssh stream per host.
# Nothing is preselected except extensions; `a` toggles all.
#   make install-ssh
#   make install-ssh ARGS="--all --dry-run"
#   make install-ssh ARGS="-e hacker-markdown -H wsk,mac"
install-ssh:
	@bun scripts/install-ssh.ts $(ARGS)

# Print the resolved submodule list (one per line).
list:
	@printf '%s\n' $(SUBMODULES)

# Print the dev stack at a glance: containers, live probes, ports, the
# package-vs-installed state of every extension, paths and URLs.
info:
	@bun scripts/info.ts

# Verify every docs/important doc is indexed from its repo's README, every
# relative link resolves, and every README/doc anchor exists.
check-docs:
	@bun scripts/check-docs.ts

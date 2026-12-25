# 0009. A release carries the command-line tool as a tarball

- **Status:** Accepted
- **Date:** 2026-12-25
- **Issue:** #104

## Context

A person who keeps Splunk configuration in git wants to run the engine in a
CI job (#104). The package ships its TypeScript source
([ADR 0006](0006-the-package-ships-its-source-owns-the-regex-engine-pin-and-keeps-propslabs-test-layout.md)).
Node cannot run that source: its imports have no extension, and Node does not
strip types in `node_modules`. Thus a `bin` entry in the package cannot work
without a build, and an install from git runs no build here, because the
package has no `prepare` script.

propslab had the same question for its MCP server, and chose a tarball on a
GitHub Release and no npm account
([propslab ADR 0024](https://github.com/Bimmiest/propslab/blob/main/docs/adr/0024-the-mcp-server-is-released-as-a-tarball-on-a-github-release.md)).

## Decision

1. **The command is in `cli/`, and not in `src/`.** The library stays free of
   Node APIs, and the package that consumers install does not change.
2. **`npm run build:cli` makes one file of JavaScript with Vite,** which is
   already a development dependency, and puts `pcre2.wasm` beside it.
3. **A `v*` tag makes a GitHub Release with the tarball,** its SHA-256 and a
   build provenance attestation. A user runs it by its URL. The command has
   the version of the engine that it holds.
4. **The command fails on a warning by default.** The engine gives a warning
   for a pattern of `EXTRACT` that does not compile and for a misspelled
   attribute, and those are the mistakes that a CI job must find.

## Consequences

- The release needs no new credential: the workflow uses the token of its run.
- ADR 0006 stays true for the library: it has no build output.
- A new warning in the engine can fail the CI job of a user who moves to a
  new version. The URL has the version in it, so that is the choice of the
  user, and `--allow` names the exception.
- The tarball must carry the licence of each package that the bundle holds.
  Today that is `pcre2-wasm-utf16`. When a runtime dependency is added,
  change `scripts/pack-cli.mjs`.

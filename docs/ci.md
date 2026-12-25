---
type: reference
---

# CI

Each CI job, what makes it fail, and where its rule is. CONTRIBUTING.md has the rules.

## The jobs

| Job | What makes it fail | Where the rule is |
|---|---|---|
| `verify` | A finding of the rule checks of `scripts/check.mjs` ([the hooks](development.md#the-hooks)), lint, format, types, the test suite and its coverage floor, a floor that is out of date, the build, the documentation checks of [documentation.md](documentation.md), the licences of production dependencies, and a file of the template that is missing | The scripts in `package.json`, `vitest.config.ts`, `.docs-check.json`, `.licence-allowlist.json`, `.baseline-exceptions.json` |
| `audit` | A high or critical advisory in a production dependency, with no exception | `.audit-exceptions.json` |
| `dependency-review` | A pull request that adds a dependency with a high advisory | The GitHub dependency graph |
| `workflow-lint` | actionlint and zizmor findings in `.github/` | The workflows |
| `PR hygiene` | A branch or an issue link that does not follow the convention | [CONTRIBUTING.md](../CONTRIBUTING.md#branches) |
| `Security` | A secret anywhere in the history, or a fixable CRITICAL or HIGH vulnerability or misconfiguration in the tree | `.gitleaks.toml`, `.trivyignore.yaml` |
| `Scorecard` (weekly and on `main`) | Nothing. It reports the OpenSSF Scorecard checks, to the README badge and to code scanning | The repository settings and the workflows |
| `Settings` (weekly) | A repository setting that differs from the checklist, or that the token cannot read. A failure opens an issue | `docs/repository-settings.md`, `.repo-settings.json` |

A red shared check tells you what to change. Each job can fail
independently, on purpose: a new advisory must not hide the result of the
test suite. If the repository gets a browser suite, it is a job of its own
for the same reason.

## A check that fails only in CI

Compare a full run with a full run:

1. Run the workflow on `main` to get a baseline: `gh workflow run ci.yml --ref main`.
2. Compare two runs on `main` with the runs on your branch. One run is not evidence.
3. Compare the duration of each test in the job logs. If only the failed test
   changed, the cause is a race, not a slow runner.
4. Make the failed assertion show the value that it has. Push this change as a
   temporary commit.

A test that runs alone proves nothing. It can pass alone and fail in the order
of the full suite. A push cancels the run of that branch that is in progress.
Thus, do not start a run again and push at the same time.

## In this repository

- **`mutation.yml`** runs Stryker. A pull request mutates the engine files
  that it changes, in one job. The weekly run mutates all of them across
  four jobs, and the `score` job holds the combined score to the floor. A
  canary runs first: one small file, mutated, to prove that Stryker still
  runs the tests of each mutant. A failed weekly run opens an issue with the
  `scheduled-mutation` label.
- **`mutation.yml` is not a call to the `mutation.yml` of shared-workflows**
  (#30). The shared workflow does not drop a file whose change is only
  formatting or comments. It does no smoke run when a pull request changes
  only the mutation setup. It has no input for the static mutants of the
  weekly run (`MUTATION_STATIC=1`).
- **`roster.yml`** runs each week. It checks that each `ignored` directive
  in `src/directiveSupport.ts` names an issue that is still open, and opens an
  issue with the `scheduled-roster` label when one is closed.
- **`release.yml`** runs on a `v*` tag. It builds the command-line tool, and
  makes the GitHub Release that carries it
  ([ADR 0009](adr/0009-a-release-carries-the-command-line-tool-as-a-tarball.md)).
  A manual run is a rehearsal: it does not sign or publish.
- **The `verify` job** builds the command-line tool, packs it and runs it from
  the tarball. It also checks the checksum of the regex engine's
  WebAssembly module, before the lint ([dependencies.md](dependencies.md#in-this-repository)).

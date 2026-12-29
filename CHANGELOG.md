# Changelog

This file records the notable changes to propslab-engine, newest first. Each entry says what changed for a user, in one or two sentences, with the issue link. The reasons for larger design choices are in [`docs/adr/`](docs/adr/README.md).

A release changes `Unreleased` to `x.y.z — YYYY-MM-DD`, and adds a new `Unreleased` above it ([CONTRIBUTING](CONTRIBUTING.md#releases)).

---

## Unreleased

## 0.10.0 — 2026-12-29

### Fixed

- `EXTRACT-<class> = <regex> in <field>` reads the name of the field as Splunk
  does: letters, digits and underscores only. With a name in quotes, or with a
  dot or a hyphen, the complete value is the regex. Before, the preview showed
  fields that Splunk does not make
  ([#115](https://github.com/Bimmiest/propslab-engine/issues/115),
  [ADR 0011](docs/adr/0011-only-letters-digits-and-underscores-name-a-field-after-in.md)).

## 0.9.0 — 2026-12-29

### Fixed

- `FIELDALIAS` reads quotes as Splunk does. A name with a dot or a hyphen needs
  no quotes and gives no warning, and double quotes work. Single quotes are part
  of the name, and a warning with the new code `field-alias-single-quotes` says
  so. Before, the engine told you to add single quotes, and Splunk makes no field
  from that line ([#112](https://github.com/Bimmiest/propslab-engine/issues/112),
  [ADR 0010](docs/adr/0010-a-single-quote-is-part-of-the-name-in-fieldalias.md)).

## 0.8.0 — 2026-12-25

### Added

- A command, `propslab check`, runs a sample log through a `props.conf` and
  fails on a problem or on a result that is not the expected one, for a CI job.
  Each release carries it as a tarball. [docs/cli.md](docs/cli.md) says how to
  use it ([#104](https://github.com/Bimmiest/propslab-engine/issues/104)).

## 0.7.0 — 2026-12-22

### Added

- `CLONE_SOURCETYPE` makes 50,000 copies at most in one run, and a warning with
  the new code `clone-limit-reached` says so. `limits.maxClones` changes the
  limit. Before, seven stanzas under `[default]` made 95,901 events from one
  ([#86](https://github.com/Bimmiest/propslab-engine/issues/86)).
- `parseSedCommands` and `sedPatterns` read each command of a `SEDCMD` value.
  `parseSedExpression` and `sedPattern` still give the first one
  ([#84](https://github.com/Bimmiest/propslab-engine/issues/84)).

### Fixed

- A long run of spaces inside a value does not make `KV_MODE` or `EXTRACT`
  slow. Before, 983 KB of such text took 10 s and ran past `maxRunMs`
  ([#88](https://github.com/Bimmiest/propslab-engine/issues/88)).
- A `TIME_FORMAT` that backtracks stops at a regex limit and at `maxRunMs`, and
  a warning with the code `regex-limit-reached` says so. Before, a row of
  directives such as `%H%H%H…` ran past the time budget of the run
  ([#85](https://github.com/Bimmiest/propslab-engine/issues/85)).
- An `EVAL` or `INGEST_EVAL` result has a size limit: 5,000,000 characters for
  one value and 200,000,000 for a run. Past it, the assignment writes nothing
  and gives an `eval-error`. The two directives also stop at `maxRunMs`.
  Before, `a=mvappend(a,a)` repeated 32 times used all the memory of the
  process ([#87](https://github.com/Bimmiest/propslab-engine/issues/87)).
- A `SEDCMD` with several commands, such as `s/a/b/g s/c/d/g`, runs all of them.
  Before, only the first ran, with no diagnostic, so the preview showed data
  that the config masks. Text after a command that is not a flag and not
  another command gives a warning with the new code `sed-text-ignored`
  ([#84](https://github.com/Bimmiest/propslab-engine/issues/84)).

## 0.6.0 — 2026-12-04

### Added

- A diagnostic carries its data in fields, so a caller does not read the
  message for it: `reason`, `count`, `value`, `field`, `stage`, `stanza` and
  `attributes`.
  [docs/api.md](docs/api.md#diagnostics) says which codes set each one
  ([#11](https://github.com/Bimmiest/propslab-engine/issues/11)).

## 0.5.1 — 2026-12-02

### Changed

- The source of the timestamp parser, the indexed extractions and the eval
  functions is in smaller files. The exports of `src/index.ts` and the
  behaviour do not change. A consumer that reads the source sees new file
  paths ([#3](https://github.com/Bimmiest/propslab-engine/issues/3)).

## 0.5.0 — 2026-11-16

### Added

- `validateOcsfCoverage` checks the names of the extracted fields against
  each OCSF 1.9.0 event class, and `OCSF_CLASSES` and `OCSF_OBJECTS` give the
  classes. The check is for presence only, one level into an object, with no
  profiles ([#31](https://github.com/Bimmiest/propslab-engine/issues/31),
  [ADR 0007](docs/adr/0007-the-ocsf-check-is-presence-only-one-level-deep-with-no-profiles.md)).
  A consumer that distributes the data must carry the OCSF section of
  `NOTICE` and `LICENSE-OCSF`.

## 0.4.0 — 2026-11-13

### Added

- The `exports` map names `./package.json`. Thus a consumer can resolve
  `propslab-engine/package.json`, for example to read the version of the
  engine ([#25](https://github.com/Bimmiest/propslab-engine/issues/25)).

### Removed

- **Breaking:** the engine does not export the types `OutputTabId` and
  `PreviewSubTabId`. They are the tab ids of the propslab UI, and the engine
  does not use them. A consumer that uses them must declare them in its own
  code ([#7](https://github.com/Bimmiest/propslab-engine/issues/7)).

## 0.3.0 — 2026-11-13

### Added

- `DIAGNOSTIC_CODES`, every `DiagnosticCode` as a list, so that a consumer
  can name them at run time, for example in a schema. `DiagnosticCode` is
  now derived from it ([#22](https://github.com/Bimmiest/propslab-engine/issues/22)).

### Fixed

- Seven patterns took quadratic time, or worse, on crafted input: a conf line
  or an `EXTRACT` value with a long run of whitespace, and a sample with many
  blank lines or unterminated XML constructs. Each one is now linear, with
  the same result. The XML tag scan of the Scaffold also stops an attribute
  value at `<`, which XML does not allow there
  ([#20](https://github.com/Bimmiest/propslab-engine/issues/20)).

## 0.2.0 — 2026-11-13

### Changed

- **Breaking:** each `ValidationDiagnostic` has a required `code`, of the
  new exported type `DiagnosticCode`. A caller can act on the kind of a
  diagnostic without a match on its message. A consumer that builds a
  `ValidationDiagnostic` must give it a code.
  [docs/api.md](docs/api.md#diagnostics) lists the codes
  ([#4](https://github.com/Bimmiest/propslab-engine/issues/4)).

## 0.1.0 — 2026-11-12

### Added

- The engine, with its tests and its history, from
  [propslab](https://github.com/Bimmiest/propslab). Its public API is
  `src/index.ts`, and a consumer installs a tag
  ([propslab ADR 0023](https://github.com/Bimmiest/propslab/blob/main/docs/adr/0023-the-engine-moves-to-a-repository-of-its-own.md)).
- The package ships `scripts/generate-cim-models.js`, so that a consumer can
  read its `INCLUDE` table, the datasets that `CIM_MODELS` presents.

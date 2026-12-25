---
type: how-to
---

# Check a props.conf in CI

The command `propslab check` runs a sample log through a `props.conf` and a
`transforms.conf`. It fails when the config has a problem, or when the events
are not the expected ones. It needs Node 22 or later, and no Splunk.

`splunk btool check` finds an attribute that does not exist. It does not find
a `TIME_FORMAT` that does not match the log, or a pattern that extracts
nothing. This command finds them, because it runs the config.

## Run it

Each [release](https://github.com/Bimmiest/propslab-engine/releases) carries
the command as a tarball. Put the version that you want in the URL:

```bash
npx -y https://github.com/Bimmiest/propslab-engine/releases/download/v0.8.0/propslab-0.8.0.tgz check --props default/props.conf --transforms default/transforms.conf --sourcetype app --expect samples/app.json samples/app.log
```

A problem gives one line, with the file, the line and the code:

```text
default/props.conf:3: warning: EXTRACT-user was skipped: its pattern does not compile (missing closing parenthesis at offset 16). No fields were extracted. [regex-invalid]
samples/app.log: failed, 2 events
```

`propslab --help` lists the options.

## The exit codes

| Code | What it means |
|---|---|
| 0 | No problem |
| 1 | A problem in the config, or a difference from the expected events |
| 2 | A wrong argument, or a file that the command cannot read |

The command also gives 1 when no stanza other than `[default]` matches the
sample. Without that, a wrong `--sourcetype` checks nothing and passes.

## Say what you expect

A config with no problem can still give a wrong result. `--expect` names a
JSON file with the result that you want:

```json
{
  "events": 2,
  "checks": [
    { "event": 1, "time": "2026-08-15T10:00:00Z", "fields": { "user": "alice" } }
  ]
}
```

- `events` is the number of events in the sample.
- `event` is the number of an event, from 1.
- `time` is the `_time` of the event, in ISO 8601.
- `fields` holds the fields to compare. A field with more than one value is a
  list of strings.

Each key is optional, apart from `event`.

## Let a problem pass

- `--fail-on error` lets each warning pass. Use it with care: a pattern of
  `EXTRACT` that does not compile and a misspelled attribute are warnings.
- `--allow <code>` lets one code pass, for example
  `--allow transform-unreferenced`. [api.md](api.md#diagnostics) lists the
  codes.

## Keep the result the same

A sample has absolute timestamps, and `MAX_DAYS_AGO` refuses an old one. Give
`--now` a time near the time of the sample, for example
`--now 2026-09-01T00:00:00Z`.

## What it does not do

- It reads one `props.conf` and one `transforms.conf`. It does not merge
  `default/` and `local/`.
- It does not replace a real indexer. [fidelity.md](fidelity.md) says where the
  simulation stops.

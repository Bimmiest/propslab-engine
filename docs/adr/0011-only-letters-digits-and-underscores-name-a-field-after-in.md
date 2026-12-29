# 0011. Only letters, digits and underscores name a field after `in`

- **Status:** Accepted
- **Date:** 2026-12-29
- **Issue:** #115

## Context

`EXTRACT-<class> = <regex> in <field>` runs the regex on a field. The engine
accepted a name in single or double quotes, and a name with a dot. ADR 0010
says that its test did not include this form.

`props.conf.spec` does not say which names are valid. A test on Splunk 10.4.0
used the names below. Each field had a value on each event.

| Name after `in` | Splunk 10.4.0 |
|---|---|
| `base`, `source` | The regex runs on the field |
| `'base'`, `"base"`, `'source'`, `"source"` | The complete value is the regex |
| `my.field`, `my-field`, `{base}` | The complete value is the regex |

An event that has the text ` in 'base'` shows the second result: the capture
gets the text before it.

## Decision

1. **A name after `in` is a field only when it has letters, digits and
   underscores.** With any other name, the complete value is the regex.
2. **There is no new diagnostic.** The value is a valid regex, and the trace of
   the event says that it did not match.

## Consequences

- A config that the engine showed as correct can now lose a field in the preview.
  Splunk does not make that field.
- `EXTRACT` cannot read a field of nested JSON such as `event.message`. A
  transform with `SOURCE_KEY` is a different form, and this record does not
  change it.

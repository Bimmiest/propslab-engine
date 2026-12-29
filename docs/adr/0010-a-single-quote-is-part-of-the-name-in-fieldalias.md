# 0010. A single quote is part of the name in FIELDALIAS

- **Status:** Accepted
- **Date:** 2026-12-29
- **Issue:** #112

## Context

The engine used one rule for quotes in each directive: a field name with a
character outside `[A-Za-z0-9_]` needs quotes, and single and double quotes do
the same. The rule is correct for an eval expression, where `.` is an operator.
`props.conf.spec` does not say what quotes do in `FIELDALIAS`.

A test on Splunk 10.4.0 showed that `FIELDALIAS` has a different rule
([#112](https://github.com/Bimmiest/propslab-engine/issues/112)). The engine told
a user to change a line that works into a line that makes no field, and the
preview showed the changed line as correct.

## Decision

1. **A name in `FIELDALIAS` needs no quotes** when it has a dot or a hyphen. The
   engine gives no warning for it.
2. **Double quotes around a name are removed.** A name with a space needs them.
3. **Single quotes are part of the name.** A source in single quotes finds no
   field. A target in single quotes makes a field whose name includes the quotes.
4. **A name in single quotes gives a warning,** with the code
   `field-alias-single-quotes` and the form that works.
5. **The rule for `EVAL-` does not change.**

## Consequences

- A config that the engine showed as correct can now lose a field in the preview.
  Splunk does not make that field.
- `field-name-needs-quotes` now comes from `EVAL-` only.
- The test did not include `ASNEW`. The engine uses the same rule for it, because
  the two forms have the same syntax for names.
- The test did not include `EXTRACT-<class> = <regex> in <field>`. The engine
  still removes the two kinds of quotes there.

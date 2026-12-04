# 0008. Mutation testing ignores the words of a diagnostic message

- **Status:** Accepted
- **Date:** 2026-12-04
- **Issue:** #11

## Context

A test asserts the code and the data of a diagnostic, never a part of its
message ([code-style.md](../code-style.md)). Lint refuses `.message` in an
`expect`. #11 removes the last message assertions, and gives their data
fields of their own.

The message assertions killed the mutants that change only the words of a
message: a template that Stryker makes empty, and the `n === 1` choice of
"event" or "events". When the assertions go, these mutants survive, and no
test can kill them by the rule. The first pull request for #11 (#64) lowered
the score of `pipeline.ts` from 92.83% to 89.08%, and three other files by
up to 3 points, with no change to the behaviour that the tests hold.

The hold on #64 gave three ways:

1. Accept the lower scores.
2. Put a `// Stryker disable` comment at each message.
3. Keep the message assertions.

The first lets the score fall with each new message, and a real loss looks
the same as a message. The second puts a comment at each of about 70
messages, and each new message needs one. The third breaks the rule. The
operator chose a fourth way on 2026-12-04, which has the effect of the second
in one place.

## Decision

A Stryker ignorer plugin, `scripts/stryker-ignore-messages.mjs`, ignores each
mutant in the value of a `message` property of an object literal that also
has a `code` property. `stryker.config.mjs` loads it. Stryker reports these
mutants as Ignored, with the reason, and they are not in the score.

## Consequences

- The score measures the behaviour that the tests can hold. A new message
  does not lower it, and needs no comment.
- A message that a helper builds outside the object literal, such as
  `MISCASED_MESSAGE` in `confParser.ts` or the text that `report(code,
  message)` gets in `directiveLint.ts`, is still mutated. Move the text into
  the literal, or accept the survivors.
- Logic inside a message is ignored too. Keep the data that a caller needs
  out of the message, in a field, where tests can assert it (#11).
- The config lists `@stryker-mutator/*` with the local plugin, because a
  `plugins` list replaces the default. If Stryker changes its plugin API,
  each mutation run that cannot load the plugin fails.

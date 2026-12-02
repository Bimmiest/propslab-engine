// What the eval function files share: the context of a call, the type of a
// builtin, regex compilation with its failure messages, and the wrappers for
// NULL propagation and for an unsimulated function.

import type { SplunkEvent } from '../../types';
import { safeRegex, validateRegex, type SplunkRegex } from '../../utils/splunkRegex';
import { type EvalValue, strArg } from './values';

export interface EvalCtx {
  event: SplunkEvent;
  /** Epoch ms standing in for the current time — injected, never read from the clock here. */
  now: number;
  onStubWarning?: ((fn: string) => void) | undefined;
  /** A regex argument would not compile; the caller turns it into a diagnostic. */
  onRegexError?: ((fn: string, pattern: string) => void) | undefined;
  /** A regex scan stopped at a PCRE2 limit; the caller turns it into a diagnostic. */
  onRegexLimit?: ((fn: string, pattern: string, error: string) => void) | undefined;
}

/**
 * What an eval function does with a pattern it cannot compile, per function.
 * Each still returns a value — that is what made the failure silent — so the
 * warning has to say which value, or it reads as if the EVAL did nothing.
 */
const REGEX_FAILURE_RESULT: Readonly<Record<string, string>> = {
  replace: 'returned its input unchanged',
  match: 'evaluated to false',
  like: 'evaluated to false',
  mvfind: 'evaluated to null',
};

/** PCRE2's reason that `pattern` does not compile. */
export function regexFailureReason(pattern: string): string {
  return validateRegex(pattern) ?? 'invalid regex';
}

/** The shared tail of an eval regex-failure warning, for EVAL- and INGEST_EVAL alike. */
export function regexFailureMessage(fn: string, pattern: string): string {
  return `${fn}() pattern "${pattern}" could not be compiled (${regexFailureReason(pattern)}), so it ${REGEX_FAILURE_RESULT[fn] ?? 'failed'}.`;
}

/** The shared tail of a warning for an eval regex scan that stopped at a limit. */
export function regexLimitMessage(fn: string, pattern: string, error: string): string {
  return (
    `${fn}() pattern "${pattern}" stopped at a regex limit (${error}), so the result is incomplete: ` +
    'only the matches before the limit were replaced.'
  );
}

/** Compile an eval regex argument, reporting a pattern that will not compile. */
export function evalRegex(ctx: EvalCtx, fn: string, pattern: string): SplunkRegex | null {
  const regex = safeRegex(pattern);
  if (regex === null) ctx.onRegexError?.(fn, pattern);
  return regex;
}

/** One eval function: its evaluated arguments and the context of the call in, a value out. */
export type Builtin = (args: EvalValue[], ctx: EvalCtx) => EvalValue;

/** A function of one string argument that propagates NULL. */
export const onString =
  (f: (s: string) => EvalValue): Builtin =>
  (args) => {
    const s = strArg(args[0]);
    return s === null ? null : f(s);
  };

/**
 * A multivalue result. No values is NULL, never an empty multivalue, so an
 * EVAL of mvappend(), mvdedup(), mvsort() or mvzip() over missing fields
 * writes no field and isnull() holds afterwards (propslab#446).
 */
export const mvResult = (values: string[]): EvalValue => (values.length > 0 ? values : null);

/** An unsimulated function: warn, then return `result(args)`. */
export const stub =
  (name: string, result: (args: EvalValue[]) => EvalValue): Builtin =>
  (args, ctx) => {
    ctx.onStubWarning?.(name);
    return result(args);
  };

// The eval math functions.

import { type Builtin, stub } from './builtinShared';
import { type EvalValue, minMax, numArg } from './values';

/**
 * A math function's result. A function that is undefined at its argument is
 * NULL rather than NaN: sqrt(-1) and round(1.5, 400) (propslab#446). An overflow is
 * not: exp(1000) is the number Infinity, as `1e308 * 10` is (propslab#446). pow() does
 * not go through this; see its own note.
 */
const defined = (n: number): EvalValue => (Number.isNaN(n) ? null : n);

/**
 * The natural logarithm, undefined (NaN) for zero as for a negative number:
 * ln(0) and log(0) are NULL, where JS answers -Infinity (propslab#446).
 */
const logOf = (n: number): number => (n > 0 ? Math.log(n) : NaN);

/** A function of one numeric argument; a non-numeric (or NULL) argument yields NULL. */
const onNumber =
  (f: (n: number) => number): Builtin =>
  (args) => {
    const n = numArg(args[0]);
    return n === null ? null : defined(f(n));
  };

// Math — a non-numeric (or NULL) argument yields NULL rather than 0.
/** The math functions, by name. */
export const MATH_BUILTINS: Record<string, Builtin> = {
  abs: onNumber(Math.abs),
  ceiling: onNumber(Math.ceil),
  ceil: onNumber(Math.ceil),
  floor: onNumber(Math.floor),
  round: (args) => {
    const val = numArg(args[0]);
    if (val === null) return null;
    const decimals = args[1] !== undefined ? (numArg(args[1]) ?? 0) : 0;
    const factor = Math.pow(10, decimals);
    // Splunk rounds halves away from zero; JS Math.round rounds toward +∞.
    const scaled = val * factor;
    return defined((Math.sign(scaled) * Math.round(Math.abs(scaled))) / factor);
  },
  sqrt: onNumber(Math.sqrt),
  pow: (args) => {
    const base = numArg(args[0]);
    const exp = numArg(args[1]);
    // Whatever floating point gives, as arithmetic does: pow(0, -1) is
    // Infinity and pow(-8, 0.5) is NaN, numbers rather than NULL (propslab#446).
    return base === null || exp === null ? null : Math.pow(base, exp);
  },
  log: (args) => {
    const val = numArg(args[0]);
    const base = args[1] !== undefined ? numArg(args[1]) : 10;
    // A value or a base of zero or below is NULL; base 1 divides by ln(1),
    // which is 0, so log(8, 1) is Infinity (propslab#446).
    return val === null || base === null ? null : defined(logOf(val) / logOf(base));
  },
  ln: onNumber(logOf),
  exp: onNumber(Math.exp),
  pi: () => Math.PI,
  min: (args) => minMax(args, 'min'),
  max: (args) => minMax(args, 'max'),
  random: () => Math.floor(Math.random() * 2147483648), // 0 .. 2^31-1, like Splunk
  // Precision control — not simulated. Both return the value unrounded, which
  // is the one stub shape that looks like a correct answer rather than an
  // obvious placeholder: `sigfig(3.14159)` showing `3.14159` reads as a
  // working computation. So they warn, like every other unsimulated function.
  exact: stub('exact', (args) => numArg(args[0])),
  sigfig: stub('sigfig', (args) => numArg(args[0])),
};

// The eval functions that convert a value or report its type.

import type { Builtin } from './builtinShared';
import { type EvalValue, isNumericValue, numArg, parseDecimal, toNum, toStr } from './values';

function tonumber(args: EvalValue[]): EvalValue {
  const val = toStr(args[0]).trim();
  const base = args[1] !== undefined ? Math.floor(toNum(args[1])) : 10;
  if (base === 10) return parseDecimal(val);
  const validChars = '0123456789abcdefghijklmnopqrstuvwxyz'.slice(0, base);
  if (!new RegExp(`^[${validChars}]+$`, 'i').test(val)) return null;
  const n = parseInt(val, base);
  return isNaN(n) ? null : n;
}

function formatDuration(val: number): string {
  // A non-finite value has no whole hours or minutes, and its seconds are the
  // value itself: tostring(exp(1000), "duration") is "00:00:Infinity" (propslab#446).
  if (!Number.isFinite(val)) return `00:00:${val}`;
  const pad = (n: number) => String(n).padStart(2, '0');
  const total = Math.floor(Math.abs(val));
  const days = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const sign = val < 0 ? '-' : '';
  const hms = `${pad(h)}:${pad(m)}:${pad(s)}`;
  return days > 0 ? `${sign}${days}+${hms}` : `${sign}${hms}`;
}

/**
 * "commas" for a number with no digits to group. Its text is grouped in threes
 * from the end as if it were digits: "In,fin,ity" and "-In,fin,ity" (propslab#446).
 * Those, and "NaN", are the only texts it is given.
 */
function groupTextInThrees(text: string): string {
  return text.replace(/(?!^)(?=(?:.{3})+$)/g, ',');
}

/**
 * tostring(X, "hex") and tostring(X, "binary"), for an integer only: a number
 * with a fraction is NULL (propslab#446). Hex is upper case after a 0x prefix, as the
 * Search Reference's tostring(15,"hex") → "0xF" shows, and a negative number
 * is written as its 64-bit two's complement (propslab#446). Binary has no prefix, as
 * its tostring(9,"binary") → "1001" shows, and is NULL for a negative (propslab#446).
 */
function integerString(val: number, format: 'hex' | 'binary'): EvalValue {
  if (!Number.isInteger(val)) return null;
  if (format === 'binary') return val < 0 ? null : val.toString(2);
  return '0x' + BigInt.asUintN(64, BigInt(val)).toString(16).toUpperCase();
}

function tostring(args: EvalValue[]): EvalValue {
  const value = args[0];
  if (value === null || value === undefined) return null;
  // "If the value is a Boolean value, it returns the corresponding string
  // value, "True" or "False"" (Search Reference, tostring).
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  const val = numArg(value);
  // The numeric formats only apply to numeric input; a non-numeric value is
  // passed through unchanged rather than coerced to 0 (tostring("abc","commas") → "abc").
  if (args[1] !== undefined && val !== null) {
    const format = toStr(args[1]);
    if (format === 'hex' || format === 'binary') return integerString(val, format);
    if (format === 'commas') {
      // Thousands separators, up to two decimals. Splunk shows no decimals
      // for integers (e.g. 12,345) but keeps fractional precision (rounded
      // to 2 places) when present.
      return Number.isFinite(val)
        ? val.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })
        : groupTextInThrees(String(val));
    }
    if (format === 'duration') return formatDuration(val);
  }
  return toStr(value);
}

/** The conversion functions and the type predicates, by name. */
export const TYPE_BUILTINS: Record<string, Builtin> = {
  tonumber,
  tostring,
  typeof: (args) => {
    // Splunk returns "Number" | "String" | "Bool" | "Invalid"
    // (a null / nonexistent field is "Invalid", not a separate null type).
    if (args[0] === null || args[0] === undefined) return 'Invalid';
    if (typeof args[0] === 'number') return 'Number';
    if (typeof args[0] === 'boolean') return 'Bool';
    if (Array.isArray(args[0])) return 'MultiValue';
    return 'String';
  },
  isnull: (args) => args[0] === null || args[0] === undefined,
  isnotnull: (args) => args[0] !== null && args[0] !== undefined,
  isint: (args) => isNumericValue(args[0]) && Number.isInteger(numArg(args[0])),
  isnum: (args) => isNumericValue(args[0]),
  // Informational functions mirror `typeof`'s type model: they report the
  // value's actual type rather than what it could be coerced to.
  isbool: (args) => typeof args[0] === 'boolean',
  isstr: (args) => typeof args[0] === 'string',
};

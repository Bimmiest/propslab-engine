// The eval functions that read and write text.

import { type RegexMatch } from '../../utils/splunkRegex';
import { type Builtin, evalRegex, mvResult, onString } from './builtinShared';
import { checkValueSize, type EvalValue, strArg, toMv, toNum, toStr, valueSize } from './values';

// The engine type-checks against ES2022 alone; the UTF-8 encoder is not ES but
// is a global in browsers, Web Workers and Node alike (see truncator.ts).
declare const TextEncoder: new () => { encode(input: string): Uint8Array };
const utf8 = new TextEncoder();

function substr(args: EvalValue[]): EvalValue {
  const s = strArg(args[0]);
  if (s === null) return null;
  // A NULL start or length is NULL, like a NULL string: a missing length must
  // not read as "no characters".
  if (args[1] === null || args[2] === null) return null;
  // Positions count characters (code points), as len() does, not UTF-16
  // units: substr("😀abc", 2) is "abc", not half of the emoji and "abc" (propslab#446).
  const chars = Array.from(s);
  const start = toNum(args[1]);
  // Checked against Splunk (propslab#397): a start of 0 reads as 1, and a negative
  // start that reaches back past the first character is NULL, not clamped.
  if (start < -chars.length) return null;
  const startIdx = start > 0 ? start - 1 : start < 0 ? chars.length + start : 0;
  const len = args[2] !== undefined ? toNum(args[2]) : undefined;
  // slice, not substring: substring swaps reversed bounds, so a negative
  // length read backwards from the start instead of giving nothing.
  if (len === undefined) return chars.slice(startIdx).join('');
  return len > 0 ? chars.slice(startIdx, startIdx + len).join('') : '';
}

/** What trim(), ltrim() and rtrim() strip when no character set is given. */
const DEFAULT_TRIM_CHARS = ' \t\n\r';

/**
 * trim(X, Y), ltrim(X, Y) and rtrim(X, Y): remove any of the characters in Y
 * from the given side(s) of X (Splunk eval functions reference). One
 * implementation and one default set, so the three cannot disagree on the same
 * input (JS String.prototype.trim also strips NBSP and BOM, which the others
 * never did).
 *
 * Both X and Y are read as characters (code points), so a character outside
 * the BMP in Y cannot strip half of a different one that shares its leading
 * surrogate (propslab#446).
 */
function trimFrom(sides: 'left' | 'right' | 'both'): Builtin {
  return (args) => {
    const s = strArg(args[0]);
    if (s === null) return null;
    const strip = new Set(args[1] !== undefined ? toStr(args[1]) : DEFAULT_TRIM_CHARS);
    const chars = Array.from(s);
    let start = 0;
    let end = chars.length;
    if (sides !== 'right') {
      while (start < end && strip.has(chars[start] ?? '')) start++;
    }
    if (sides !== 'left') {
      while (end > start && strip.has(chars[end - 1] ?? '')) end--;
    }
    return chars.slice(start, end).join('');
  };
}

/**
 * split(X, ""): X cut into its UTF-8 bytes, not its characters. An ASCII
 * character is one byte and stays itself; every byte of any other character
 * becomes a value of its own, shown as U+FFFD, so split("😀ab", "") has six
 * values (propslab#446).
 */
function splitBytes(s: string): EvalValue {
  return mvResult(Array.from(utf8.encode(s), (byte) => (byte < 0x80 ? String.fromCharCode(byte) : '\uFFFD')));
}

// String — an absent argument propagates NULL rather than being coerced to
// "". `len(nonexistent)` is null, not 0; a plausible-looking 0 is worse than
// no field at all, because nothing about it says the field was missing.
// The type predicates (isnull, isnotnull, typeof, isnum, ...) deliberately
// do not propagate: they answer a question about the value, including its
// absence. The matching predicates (like, match, cidrmatch) do, as the
// comparison operators do.
/** The text functions, by name. */
export const STRING_BUILTINS: Record<string, Builtin> = {
  nullif: (args) => (toStr(args[0]) === toStr(args[1]) ? null : (args[0] ?? null)),
  lower: onString((s) => s.toLowerCase()),
  upper: onString((s) => s.toUpperCase()),
  // "A count of the UTF-8 code points in a string" (Search Reference, len):
  // len("😀") is 1, not its two UTF-16 units.
  len: onString((s) => Array.from(s).length),
  substr,
  replace: (args, ctx) => {
    const s = strArg(args[0]);
    if (s === null) return null;
    const regex = evalRegex(ctx, 'replace', toStr(args[1]));
    if (!regex) return s;
    const expand = splunkReplacement(toStr(args[2]));
    // Counted as it grows: each match can add text as long as the event.
    let size = 0;
    const replaced = regex.replace(
      s,
      (match) => {
        const text = expand(match);
        checkValueSize((size += text.length));
        return text;
      },
      true,
    );
    // The scan ends at a limit with the matches it found, and replaces those.
    if (regex.lastError !== undefined) ctx.onRegexLimit?.('replace', regex.source, regex.lastError);
    return replaced;
  },
  trim: trimFrom('both'),
  ltrim: trimFrom('left'),
  rtrim: trimFrom('right'),
  urldecode: onString((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  }),
  split: (args) => {
    const s = strArg(args[0]);
    // A NULL delimiter is NULL, not "split into single characters".
    const delimiter = strArg(args[1]);
    if (s === null || delimiter === null) return null;
    return delimiter === '' ? splitBytes(s) : s.split(delimiter);
  },
  mvjoin: (args) => {
    // A NULL delimiter is NULL, not an empty join.
    if (args[0] === null || args[0] === undefined || args[1] === null) return null;
    const values = toMv(args[0]);
    const delimiter = toStr(args[1]);
    checkValueSize(valueSize(values) + values.length * delimiter.length);
    return values.join(delimiter);
  },
};

/**
 * Expand a Splunk `replace()` replacement string against one match.
 *
 * `\N` is capture group N and `\0` the whole match; `\\` is a backslash; any
 * other backslash, and every `$`, is literal. A digit run longer than the
 * pattern has groups takes the longest leading run that names one, the rest
 * being literal digits (`\10` with one group is group 1, then `0`).
 */
function splunkReplacement(replacement: string): (match: RegexMatch) => string {
  return (match) => {
    let out = '';
    for (let i = 0; i < replacement.length; i++) {
      const c = replacement.charAt(i);
      if (c !== '\\' || i + 1 >= replacement.length) {
        out += c;
        continue;
      }
      const next = replacement.charAt(i + 1);
      if (next >= '0' && next <= '9') {
        let digits = '';
        while (i + 1 < replacement.length && replacement.charAt(i + 1) >= '0' && replacement.charAt(i + 1) <= '9') {
          digits += replacement.charAt(i + 1);
          i++;
        }
        let len = digits.length;
        while (len > 0 && Number(digits.slice(0, len)) >= match.length) len--;
        out += len === 0 ? `\\${digits}` : (match[Number(digits.slice(0, len))] ?? '') + digits.slice(len);
        continue;
      }
      out += next === '\\' ? '\\' : `\\${next}`;
      i++;
    }
    return out;
  };
}

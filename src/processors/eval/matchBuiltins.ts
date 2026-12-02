// The eval functions that test a value against a pattern or a range, and the
// constants null(), true() and false().

import { escapeRegex } from '../../utils/splunkRegex';
import { type Builtin, type EvalCtx, evalRegex, stub } from './builtinShared';
import { type EvalValue, strArg } from './values';

function like(args: EvalValue[], ctx: EvalCtx): EvalValue {
  // NULL in, NULL out, the same as `=`: `x LIKE "%"` parses to this call, and
  // an absent field is not "", so `like(missing, "%")` is NULL, not true. NULL
  // is falsy in if()/case(), so a guard still takes its else.
  const value = strArg(args[0]);
  const likePattern = strArg(args[1]);
  if (value === null || likePattern === null) return null;
  // Escape regex metacharacters first, then translate SQL-style wildcards.
  // A run of `%` collapses to ONE `.*`: it means the same thing, and
  // `.*.*` backtracks for nothing.
  const pattern = escapeRegex(likePattern).replace(/%+/g, '.*').replace(/_/g, '.');
  // `%` and `_` match a newline too, so `%ERROR%` finds ERROR anywhere in a
  // multi-line event, and the match must run to the very end of the text: `\z`,
  // because `$` also matches before a final newline, and like("abc\n", "abc")
  // is false (propslab#447). Splunk's like() is case-sensitive. Compiled through
  // evalRegex so that a pattern that fails is reported like
  // replace()/match()/mvfind() are, rather than failing without a word; the
  // message quotes the regex like() built, since that is what failed to compile.
  const regex = evalRegex(ctx, 'like', `(?s)^${pattern}\\z`);
  return regex ? regex.test(value) : false;
}

/** The matching predicates and the constant functions, by name. */
export const OTHER_BUILTINS: Record<string, Builtin> = {
  null: () => null,
  // `true()`/`false()` parse as calls, not as the bare boolean literals the
  // parser already handles — and `true()` is the idiomatic way to write the
  // trailing default branch of a case(), which must fire for precisely the
  // inputs the author wrote a fallback for.
  true: () => true,
  false: () => false,
  like,
  match: (args, ctx) => {
    // NULL propagates, as for like() and the comparison operators: matching an
    // absent field against `^$` or `.*` is NULL, not true.
    const subject = strArg(args[0]);
    const regexText = strArg(args[1]);
    if (subject === null || regexText === null) return null;
    const regex = evalRegex(ctx, 'match', regexText);
    return regex ? regex.test(subject) : false;
  },
  cidrmatch: (args) => {
    // NULL propagates, as for match() and like(). That differs from false
    // only under NOT: `NOT cidrmatch(...)` on an event without the field is
    // NULL, not true.
    const range = strArg(args[0]);
    const ip = strArg(args[1]);
    return range === null || ip === null ? null : cidrMatch(range, ip);
  },
  searchmatch: stub('searchmatch', () => false),
};

/** Dotted-quad IPv4 as four bytes, or null. Each octet 0-255, no leading sign. */
function parseIPv4(text: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!m) return null;
  const bytes = m.slice(1).map(Number);
  return bytes.every((b) => b <= 255) ? bytes : null;
}

/**
 * IPv6 as sixteen bytes, or null. Accepts `::` compression and a trailing
 * dotted-quad (`::ffff:10.0.0.1`); rejects a zone suffix (`%eth0`), which
 * names an interface rather than an address.
 */
function parseIPv6(text: string): number[] | null {
  if (!text.includes(':') || text.includes('%')) return null;
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const groups = (part: string): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    const pieces = part.split(':');
    for (const [i, piece] of pieces.entries()) {
      if (i === pieces.length - 1 && piece.includes('.')) {
        const v4 = parseIPv4(piece);
        if (!v4) return null;
        out.push(((v4[0] ?? 0) << 8) | (v4[1] ?? 0), ((v4[2] ?? 0) << 8) | (v4[3] ?? 0));
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/i.test(piece)) return null;
      out.push(parseInt(piece, 16));
    }
    return out;
  };
  const head = groups(halves[0] ?? '');
  const tail = halves.length === 2 ? groups(halves[1] ?? '') : [];
  if (head === null || tail === null) return null;
  const missing = 8 - head.length - tail.length;
  // `::` must stand for at least one group; without it there must be exactly eight.
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const words = [...head, ...new Array<number>(missing).fill(0), ...tail];
  return words.flatMap((w) => [w >> 8, w & 0xff]);
}

/**
 * cidrmatch(): whether `ip` falls inside `cidr`. IPv4 and IPv6 are both
 * understood, and never match each other — an IPv4-mapped IPv6 address is an
 * IPv6 address here, as it is on the wire. A bare address with no `/prefix` is
 * a single-host range. Anything malformed on either side is false, not an
 * error, which is how Splunk's own predicate behaves on a bad argument.
 */
function cidrMatch(cidr: string, ip: string): boolean {
  const slash = cidr.indexOf('/');
  const netText = slash === -1 ? cidr : cidr.slice(0, slash);
  const net = parseIPv4(netText) ?? parseIPv6(netText);
  if (!net) return false;
  const width = net.length * 8;
  let prefix = width;
  if (slash !== -1) {
    const prefixText = cidr.slice(slash + 1);
    if (!/^\d{1,3}$/.test(prefixText)) return false;
    prefix = Number(prefixText);
    if (prefix > width) return false;
  }
  const addr = net.length === 4 ? parseIPv4(ip) : parseIPv6(ip);
  if (!addr) return false;
  for (let bit = 0; bit < prefix; bit += 8) {
    const remaining = Math.min(8, prefix - bit);
    const mask = (0xff << (8 - remaining)) & 0xff;
    const i = bit / 8;
    if (((net[i] ?? 0) & mask) !== ((addr[i] ?? 0) & mask)) return false;
  }
  return true;
}

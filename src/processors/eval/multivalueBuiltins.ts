// The eval multivalue functions.

import { type Builtin, evalRegex, mvResult, stub } from './builtinShared';
import { checkValueSize, type EvalValue, toMv, toNum, toStr, valueSize } from './values';

function mvindex(args: EvalValue[]): EvalValue {
  const mv = toMv(args[0]);
  const n = mv.length;
  // Splunk mvindex is 0-based; negative indices count from the end (-1 = last).
  const norm = (idx: number) => (idx < 0 ? n + idx : idx);
  const start = norm(toNum(args[1]));
  const end = args[2] !== undefined ? norm(toNum(args[2])) : start;
  // Out-of-range or inverted ranges yield NULL.
  if (start < 0 || start >= n || end < 0 || end >= n || end < start) return null;
  return start === end ? (mv[start] ?? null) : mv.slice(start, end + 1);
}

function mvzip(args: EvalValue[]): EvalValue {
  const a = toMv(args[0]);
  const b = toMv(args[1]);
  const delim = args[2] !== undefined ? toStr(args[2]) : ',';
  // Splunk mvzip behaves like a zip: it stops at the shorter field rather
  // than padding out to the longer one.
  const result: string[] = [];
  const rest = b.values();
  for (const left of a) {
    const right = rest.next();
    if (right.done) break;
    result.push(left + delim + right.value);
  }
  // A NULL field on either side leaves nothing to pair, so the zip is NULL.
  return mvResult(result);
}

/** The multivalue functions, by name. */
export const MULTIVALUE_BUILTINS: Record<string, Builtin> = {
  mvcount: (args) => {
    // Splunk: a single value → 1, multiple → count, no values → NULL (not 0).
    const m = toMv(args[0]);
    return m.length === 0 ? null : m.length;
  },
  mvindex,
  mvfilter: stub('mvfilter', (args) => mvResult(toMv(args[0]))),
  // A NULL argument adds no values: mvappend(missing, "a") is "a" (propslab#446).
  mvappend: (args) => {
    checkValueSize(args.reduce<number>((size, arg) => size + valueSize(arg), 0));
    return mvResult(args.flatMap(toMv));
  },
  mvdedup: (args) => mvResult([...new Set(toMv(args[0]))]),
  mvfind: (args, ctx) => {
    const mv = toMv(args[0]);
    const regex = evalRegex(ctx, 'mvfind', toStr(args[1]));
    if (!regex) return null;
    const idx = mv.findIndex((v) => regex.test(v));
    return idx >= 0 ? idx : null;
  },
  mvsort: (args) => mvResult([...toMv(args[0])].sort()),
  mvzip,
};

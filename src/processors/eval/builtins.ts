// The non-branching eval functions: every builtin whose arguments are all
// evaluated before it runs, by name, and the list of the functions that have
// no builtin. Each family is in a file of its own (stringBuiltins.ts,
// typeBuiltins.ts, mathBuiltins.ts, multivalueBuiltins.ts, matchBuiltins.ts),
// and builtinShared.ts holds what they share.
// The branching functions (if/case/validate/coalesce) live in the evaluator,
// because they decide which argument nodes to evaluate at all.
import { formatStrftime } from '../../utils/strftimeFormat';
import { type Builtin, type EvalCtx, stub } from './builtinShared';
import { MATH_BUILTINS } from './mathBuiltins';
import { OTHER_BUILTINS } from './matchBuiltins';
import { MULTIVALUE_BUILTINS } from './multivalueBuiltins';
import { STRING_BUILTINS } from './stringBuiltins';
import { TYPE_BUILTINS } from './typeBuiltins';
import { type EvalValue, type StaticType, numArg, strArg, toNum, toStr } from './values';

const CRYPTO_BUILTINS: Record<string, Builtin> = {
  // Crypto — not simulated (crypto.subtle is async; eval is sync).
  // Return a visible placeholder so the field is set and users see the stub rather than a silent deletion.
  md5: stub('md5', () => '[md5() not simulated]'),
  sha1: stub('sha1', () => '[sha1() not simulated]'),
  sha256: stub('sha256', () => '[sha256() not simulated]'),
  sha512: stub('sha512', () => '[sha512() not simulated]'),
};

const TIME_BUILTINS: Record<string, Builtin> = {
  now: (_args, ctx) => Math.floor(ctx.now / 1000),
  time: (_args, ctx) => Math.floor(ctx.now / 1000),
  strftime: (args) => {
    // A non-numeric or absent epoch is NULL rather than 1970 — coercing to 0
    // renders a confident, wrong timestamp for a field that isn't there.
    const epoch = numArg(args[0]);
    if (epoch === null) return null;
    return formatStrftime(new Date(epoch * 1000), toStr(args[1]), 'eval');
  },
  strptime: stub('strptime', (args) => strArg(args[0])),
  relative_time: stub('relative_time', (args) => toNum(args[0])),
};

/**
 * Every non-branching function by name. A Map rather than an object so a
 * function named after an Object.prototype member (`toString`) is unknown,
 * not inherited.
 */
const BUILTINS = new Map<string, Builtin>(
  Object.entries({
    ...STRING_BUILTINS,
    ...TYPE_BUILTINS,
    ...MATH_BUILTINS,
    ...MULTIVALUE_BUILTINS,
    ...CRYPTO_BUILTINS,
    ...TIME_BUILTINS,
    ...OTHER_BUILTINS,
  }),
);

/** Functions whose result is always text, whatever their arguments. */
const TEXT_RESULT = new Set([
  'tostring',
  'upper',
  'lower',
  'substr',
  'replace',
  'trim',
  'ltrim',
  'rtrim',
  'urldecode',
  'printf',
  'mvjoin',
  'strftime',
  'typeof',
  'md5',
  'sha1',
  'sha256',
  'sha512',
]);

/** Functions whose result is always a number (or NULL), whatever their arguments. */
const NUMBER_RESULT = new Set([
  'len',
  'abs',
  'ceiling',
  'ceil',
  'floor',
  'round',
  'sqrt',
  'pow',
  'log',
  'ln',
  'exp',
  'pi',
  'random',
  'exact',
  'sigfig',
  'tonumber',
  'mvcount',
  'mvfind',
  'now',
  'time',
  'relative_time',
]);

/**
 * The {@link StaticType} of a call to `fn`: text or a number for a function
 * that always produces one, and dynamic for the rest. The branching and
 * multivalue functions pass an operand through (if, case, coalesce, nullif,
 * validate, mvindex, mvappend, ...), so their result keeps whatever that
 * operand was, as does an unsimulated function, which is NULL anyway (propslab#522).
 */
export function resultType(fn: string): StaticType {
  if (TEXT_RESULT.has(fn)) return 'string';
  return NUMBER_RESULT.has(fn) ? 'number' : 'dynamic';
}

/** The name of every non-branching function, for the registry-level fidelity test. */
export function builtinNames(): string[] {
  return [...BUILTINS.keys()];
}

/**
 * The Splunk eval functions that have no builtin here, from the function list
 * in the Search Reference, "Evaluation functions". A call to one is NULL with
 * a warning. A name that is in neither this set nor the builtins is not an eval
 * function, and Splunk fails the expression (propslab#876).
 */
const UNSIMULATED_FUNCTIONS: ReadonlySet<string> = new Set([
  // Comparison, conversion and statistical
  'lookup',
  'printf',
  'ipmask',
  'sum',
  'avg',
  // Multivalue
  'commands',
  'mvmap',
  'mvrange',
  'mv_to_json_array',
  // Text
  'spath',
  // JSON
  'json_append',
  'json_array',
  'json_array_to_mv',
  'json_delete',
  'json_entries',
  'json_extend',
  'json_extract',
  'json_extract_exact',
  'json_has_key_exact',
  'json_keys',
  'json_object',
  'json_set',
  'json_set_exact',
  'json_valid',
  // Trigonometry and hyperbolic
  'acos',
  'acosh',
  'asin',
  'asinh',
  'atan',
  'atan2',
  'atanh',
  'cos',
  'cosh',
  'hypot',
  'sin',
  'sinh',
  'tan',
  'tanh',
  // Bitwise
  'bit_and',
  'bit_or',
  'bit_not',
  'bit_xor',
  'bit_shift_left',
  'bit_shift_right',
]);

/** The Splunk eval functions that have no builtin, for the test that keeps the two lists apart. */
export function unsimulatedNames(): string[] {
  return [...UNSIMULATED_FUNCTIONS];
}

/** Non-branching functions: all arguments are already evaluated. */
export function evalBuiltin(fn: string, args: EvalValue[], ctx: EvalCtx): EvalValue {
  const builtin = BUILTINS.get(fn);
  if (builtin !== undefined) return builtin(args, ctx);
  // A NULL with no warning would look like an expression that computed nothing.
  if (UNSIMULATED_FUNCTIONS.has(fn)) {
    ctx.onStubWarning?.(fn);
    return null;
  }
  // A misspelt name is a fault in the config, not a limit of the simulator.
  throw new Error(`${fn}() is not an eval function`);
}

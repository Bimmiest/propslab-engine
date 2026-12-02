// The strftime directive table: what each directive reads and how it renders,
// and the walk over a format that parsing (strftime.ts), formatting and the
// specifier lists (strftimeFormat.ts) share. It parses and formats nothing.

import { utcMs } from './epochTime';

// ---------------------------------------------------------------------------
// Lookup tables
// ---------------------------------------------------------------------------

/** The month names that `%B` writes, January first. */
const MONTH_NAMES_FULL = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

/** The month names that `%b` writes, and that a parsed month name is looked up in. */
export const MONTH_NAMES_ABBR = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

const WEEKDAY_NAMES_FULL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

const WEEKDAY_NAMES_ABBR = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

/** The name at `index` of a table indexed by a valid Date's month or weekday. */
function nameAt(names: readonly string[], index: number): string {
  return names.slice(index, index + 1).join('');
}

const MONTH_NAME_REGEX = `(${[...MONTH_NAMES_FULL, ...MONTH_NAMES_ABBR].join('|')})`;
const WEEKDAY_NAME_REGEX = `(${[...WEEKDAY_NAMES_FULL, ...WEEKDAY_NAMES_ABBR].join('|')})`;

// ---------------------------------------------------------------------------
// Directive metadata: maps a strftime token to its regex fragment and a
// symbolic capture-group name.
// ---------------------------------------------------------------------------

/** The symbolic names a directive's capture group can take (the `capture:` of each directive). */
export type CaptureName =
  | 'ampm'
  | 'day'
  | 'dayOfYear'
  | 'epoch'
  | 'hour12'
  | 'hour24'
  | 'microseconds'
  | 'microsecondsFull'
  | 'milliseconds'
  | 'minute'
  | 'month'
  | 'monthName'
  | 'nanoseconds'
  | 'second'
  | 'subseconds'
  | 'tzName'
  | 'tzOffset'
  | 'weekdayName'
  | 'year2'
  | 'year4';

/** The text each capture read from a timestamp; a capture the format lacks is absent. */
export type CaptureBag = Partial<Record<CaptureName, string>>;

/** One directive of the table: what it reads, what it captures and how it renders. */
export interface DirectiveMeta {
  /** Regex fragment (no surrounding parentheses -- they are added by the builder). */
  regex: string;
  /** Symbolic capture name used during timestamp assembly. */
  capture: CaptureName;
  /**
   * The directive rendered for a Date, in local time: what `regex` reads back.
   * Kept beside the regex so parsing and formatting cannot drift apart.
   * See https://github.com/Bimmiest/propslab/blob/main/docs/adr/0003-one-strftime-directive-table.md.
   */
  format: (date: Date) => string;
  /**
   * How eval's `strftime()` renders the directive, where that differs from what
   * TIME_FORMAT reads. See https://github.com/Bimmiest/propslab/blob/main/docs/adr/0018-time-format-reads-l-as-milliseconds.md.
   */
  evalFormat?: (date: Date) => string;
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');
const spacePad = (n: number) => String(n).padStart(2, ' ');
const hour12 = (date: Date) => (date.getHours() % 12 === 0 ? 12 : date.getHours() % 12);

/**
 * The first `width` digits of the fractional second. A Date holds milliseconds,
 * so the digits past the third are always zero.
 */
const fraction = (width: number) => (date: Date) => pad(date.getMilliseconds(), 3).padEnd(width, '0').slice(0, width);

function buildDirectiveMap(): Record<string, DirectiveMeta> {
  return {
    '%Y': { regex: '(\\d{4})', capture: 'year4', format: (d) => String(d.getFullYear()) },
    '%y': { regex: '(\\d{2})', capture: 'year2', format: (d) => pad(d.getFullYear() % 100) },
    // POSIX/glibc strptime (which Splunk uses) accepts 1-2 digits for these
    // numeric fields, so unpadded values like `1/5/2024 3:04:05` still parse.
    '%m': { regex: '(\\d{1,2})', capture: 'month', format: (d) => pad(d.getMonth() + 1) },
    '%d': { regex: '(\\d{1,2})', capture: 'day', format: (d) => pad(d.getDate()) },
    '%e': { regex: '(\\s?\\d{1,2})', capture: 'day', format: (d) => spacePad(d.getDate()) },
    '%H': { regex: '(\\d{1,2})', capture: 'hour24', format: (d) => pad(d.getHours()) },
    '%I': { regex: '(\\d{1,2})', capture: 'hour12', format: (d) => pad(hour12(d)) },
    '%M': { regex: '(\\d{1,2})', capture: 'minute', format: (d) => pad(d.getMinutes()) },
    '%S': { regex: '(\\d{1,2})', capture: 'second', format: (d) => pad(d.getSeconds()) },
    '%p': { regex: '([AaPp][Mm])', capture: 'ampm', format: (d) => (d.getHours() < 12 ? 'AM' : 'PM') },
    // POSIX strptime treats %b/%B (and %a/%A) as synonyms: each accepts the
    // full or the abbreviated name, so `%b` reads `September` and `%B` reads
    // `Sep`. Full names are listed first so the longer spelling is consumed.
    // getMonth() is 0-11 and getDay() 0-6 for any valid Date, and
    // formatStrftime rejects an invalid one up front, so `nameAt` always finds one.
    '%b': { regex: MONTH_NAME_REGEX, capture: 'monthName', format: (d) => nameAt(MONTH_NAMES_ABBR, d.getMonth()) },
    '%B': { regex: MONTH_NAME_REGEX, capture: 'monthName', format: (d) => nameAt(MONTH_NAMES_FULL, d.getMonth()) },
    '%a': { regex: WEEKDAY_NAME_REGEX, capture: 'weekdayName', format: (d) => nameAt(WEEKDAY_NAMES_ABBR, d.getDay()) },
    '%A': { regex: WEEKDAY_NAME_REGEX, capture: 'weekdayName', format: (d) => nameAt(WEEKDAY_NAMES_FULL, d.getDay()) },
    // A trailing `:MM` belongs to a GMT-relative name (`GMT+05:30`); a colon
    // alone does not, so `PST: msg` still reads PST.
    '%Z': { regex: '([A-Za-z][A-Za-z0-9_/+-]*(?::\\d{2})?)', capture: 'tzName', format: timeZoneAbbreviation },
    // ISO-8601 'Z' (Zulu/UTC), ±HH:MM / ±HHMM, and ±HH-only offsets.
    '%z': { regex: '(Z|[+-]\\d{2}:?\\d{2}|[+-]\\d{2})', capture: 'tzOffset', format: (d) => formatUtcOffset(d, '') },
    // Splunk "enhanced strptime" offsets with explicit colons.
    '%:z': { regex: '(Z|[+-]\\d{2}:\\d{2})', capture: 'tzOffset', format: (d) => formatUtcOffset(d, ':') },
    // getTimezoneOffset() is in whole minutes, so the seconds are always zero.
    '%::z': {
      regex: '(Z|[+-]\\d{2}:\\d{2}:\\d{2})',
      capture: 'tzOffset',
      format: (d) => `${formatUtcOffset(d, ':')}:00`,
    },
    '%s': { regex: '(\\d{10,13})', capture: 'epoch', format: (d) => String(Math.floor(d.getTime() / 1000)) },
    '%3N': { regex: '(\\d{3})', capture: 'milliseconds', format: fraction(3) },
    '%6N': { regex: '(\\d{6})', capture: 'microseconds', format: fraction(6) },
    '%9N': { regex: '(\\d{9})', capture: 'nanoseconds', format: fraction(9) },
    // The width is Splunk's digit count, so the other widths read the same
    // way: automatic recognition needs them for fractions such as .NET's
    // seven-digit ticks, whose zone would otherwise be lost.
    ...Object.fromEntries(
      [1, 2, 4, 5, 7, 8].map((w) => [`%${w}N`, { regex: `(\\d{${w}})`, capture: 'subseconds', format: fraction(w) }]),
    ),
    // Bare %N is Splunk shorthand for %9N (nanoseconds).
    '%N': { regex: '(\\d{9})', capture: 'nanoseconds', format: fraction(9) },
    // %Q family: subsecond digits, bare %Q == %3Q (milliseconds).
    '%Q': { regex: '(\\d{3})', capture: 'milliseconds', format: fraction(3) },
    '%3Q': { regex: '(\\d{3})', capture: 'milliseconds', format: fraction(3) },
    '%6Q': { regex: '(\\d{6})', capture: 'microseconds', format: fraction(6) },
    '%9Q': { regex: '(\\d{9})', capture: 'nanoseconds', format: fraction(9) },
    // Additional specifiers
    '%f': { regex: '(\\d{1,6})', capture: 'microsecondsFull', format: fraction(6) },
    '%j': { regex: '(\\d{3})', capture: 'dayOfYear', format: (d) => pad(dayOfYear(d), 3) },
    // Space-padded 24h, sharing %H's capture.
    '%k': { regex: '(\\s?\\d{1,2})', capture: 'hour24', format: (d) => spacePad(d.getHours()) },
    // TIME_FORMAT reads %l as milliseconds: Splunk's own [splunkd] stanza is
    // `%m-%d-%Y %H:%M:%S.%l %z`. eval's strftime() keeps C's space-padded
    // 12-hour clock. See https://github.com/Bimmiest/propslab/blob/main/docs/adr/0018-time-format-reads-l-as-milliseconds.md.
    '%l': {
      regex: '(\\d{3})',
      capture: 'milliseconds',
      format: fraction(3),
      evalFormat: (d) => spacePad(hour12(d)),
    },
    // %% and the composites %T and %F are handled before the table is consulted.
  };
}

/** Every atomic directive by its specifier. `%%`, `%T` and `%F` are not in it. */
export const DIRECTIVE_MAP = buildDirectiveMap();

/** Expand composite directives so the main loop only deals with atomic ones. */
export function expandComposites(format: string): string {
  // Walk the string so a `%%` escape consumes both percent signs before we
  // look for a composite: `%%T` must stay a literal `%T`, not expand the inner
  // `%T` into `%%H:%M:%S`.
  let result = '';
  let i = 0;
  while (i < format.length) {
    if (format[i] === '%') {
      const two = format.slice(i, i + 2);
      if (two === '%%') {
        result += '%%';
        i += 2;
        continue;
      }
      if (two === '%T') {
        result += '%H:%M:%S';
        i += 2;
        continue;
      }
      if (two === '%F') {
        result += '%Y-%m-%d';
        i += 2;
        continue;
      }
      result += format.charAt(i);
      i += 1;
      continue;
    }
    result += format.charAt(i);
    i += 1;
  }
  return result;
}

/**
 * The table directive starting at `format[i]`, trying the longest first so
 * `%::z` wins over `%:z` and `%3N`/`%3Q` over a bare `%`. Parsing, formatting
 * and the linter all walk a format with this, so they agree on its tokens.
 */
export function directiveAt(format: string, i: number): { spec: string; meta: DirectiveMeta } | null {
  for (const length of [4, 3, 2]) {
    const spec = format.slice(i, i + length);
    const meta = DIRECTIVE_MAP[spec];
    if (meta) return { spec, meta };
  }
  return null;
}

/**
 * `%j` — the local day of the year, 1-366. Counted between calendar dates
 * rather than local midnights, whose difference is not a whole number of days
 * when a DST change falls between them.
 */
function dayOfYear(date: Date): number {
  const year = date.getFullYear();
  const days = utcMs({ year, month: date.getMonth(), day: date.getDate() }) - utcMs({ year, month: 0, day: 1 });
  return days / 86_400_000 + 1;
}

/**
 * `%z` — the local UTC offset as `+hhmm` / `-hhmm`, or with `separator`
 * between the hours and minutes for `%:z`.
 */
function formatUtcOffset(date: Date, separator: string): string {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  return `${sign}${pad(Math.floor(abs / 60))}${separator}${pad(abs % 60)}`;
}

/** `%Z` — the local zone's short name, falling back to the numeric offset. */
function timeZoneAbbreviation(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(date);
  return parts.find((p) => p.type === 'timeZoneName')?.value ?? formatUtcOffset(date, '');
}

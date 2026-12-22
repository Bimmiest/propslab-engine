/**
 * Convert Splunk TIME_FORMAT (strftime) strings to parse timestamps from raw text.
 *
 * Supports the most common strftime directives used in Splunk props.conf
 * TIME_FORMAT definitions. The directive table is in strftimeDirectives.ts,
 * the time zones are in timeZones.ts, and strftimeFormat.ts renders a Date.
 */
import { BoundedLru } from './boundedLru';
import { utcMs, type WallClock } from './epochTime';
import { escapeRegex } from './splunkRegex';
import {
  MONTH_NAMES_ABBR,
  directiveAt,
  expandComposites,
  type CaptureBag,
  type CaptureName,
} from './strftimeDirectives';
import { TZDATA_ABBREVIATION_ZONES, ianaFormatter, ianaWallClockToEpoch, resolveTzOffsetMinutes } from './timeZones';

// ---------------------------------------------------------------------------
// Internal: tokenise a strftime format string into an ordered list of
// { directive, capture } pairs plus build the combined regex.
// ---------------------------------------------------------------------------

interface TokenisedFormat {
  regex: RegExp;
  captures: CaptureName[];
}

/**
 * Tokenised formats, keyed on the format string. Auto-recognition parses each
 * candidate format once per event, so the same few formats recur constantly.
 * Bounded, so formats typed in the editor or sent by an MCP client do not
 * accumulate.
 */
const TOKENISE_CACHE_LIMIT = 256;
const tokeniseCache = new BoundedLru<TokenisedFormat>(TOKENISE_CACHE_LIMIT);

function tokenise(format: string): TokenisedFormat {
  return tokeniseCache.getOrCompute(format, tokeniseUncached);
}

/** How many tokenised formats the cache holds; for the cache-bound test. */
export function cachedFormatCount(): number {
  return tokeniseCache.size;
}

/** The start of `%e` and `%k`, whose value may carry one pad space. */
const PAD_SPACE_PREFIX = '(\\s?';

function tokeniseUncached(format: string): TokenisedFormat {
  const expanded = expandComposites(format);
  const captures: CaptureName[] = [];
  let regexStr = '';
  let i = 0;
  let afterSpaces = false;

  while (i < expanded.length) {
    const spacesBefore = afterSpaces;
    afterSpaces = false;
    if (expanded[i] === '%') {
      const directive = directiveAt(expanded, i);
      if (directive) {
        const { regex } = directive.meta;
        // A run of spaces then `\s?` matches what the run alone matches, in
        // twice the ways: the pad space joins the run before it.
        regexStr +=
          spacesBefore && regex.startsWith(PAD_SPACE_PREFIX) ? `(${regex.slice(PAD_SPACE_PREFIX.length)}` : regex;
        captures.push(directive.meta.capture);
        i += directive.spec.length;
        continue;
      }

      // %% = literal percent sign (no capture group)
      if (expanded.slice(i, i + 2) === '%%') {
        regexStr += '%';
        i += 2;
        continue;
      }

      // Unknown directive -- treat the percent as literal
      regexStr += escapeRegex(expanded.charAt(i));
      i += 1;
    } else {
      // Literal character -- allow flexible whitespace matching when the
      // format contains a space (Splunk is lenient): each space reads one or
      // more. A run of n spaces is one `\s{n,}`, which matches what n
      // adjacent `\s+` match; those backtrack polynomially over a long run of
      // whitespace that fails the match, and a JS RegExp has no match limit
      // to stop it (propslab#872).
      if (expanded.charAt(i) === ' ') {
        const runStart = i;
        while (expanded.charAt(i) === ' ') i += 1;
        const run = i - runStart;
        regexStr += run === 1 ? '\\s+' : `\\s{${run},}`;
        afterSpaces = true;
        continue;
      }
      regexStr += escapeRegex(expanded.charAt(i));
      i += 1;
    }
  }

  return { regex: new RegExp(regexStr, 'i'), captures };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Convert a strftime format string to a regular expression that will match
 * timestamps produced by that format.
 *
 * The returned regex is **not** anchored so it can be used with
 * `String.prototype.match` to find timestamps embedded in larger strings.
 * It has no match limit, so do not run it for a format that a user wrote on
 * text that the format did not match: the engine searches with
 * `timeFormatRegex` (#85).
 */
export function strftimeToRegex(format: string): RegExp {
  return tokenise(format).regex;
}

/**
 * Convert captured subsecond digits into whole milliseconds.
 *
 * Handles %3N/%6N/%9N and the %Q family (which share the milliseconds/
 * microseconds/nanoseconds captures), the other %<n>N widths, and %f.
 * Returns 0 when none are present.
 */
function computeSubMilliseconds(bag: CaptureBag): number {
  if (bag.milliseconds) {
    return parseInt(bag.milliseconds, 10);
  }
  if (bag.subseconds) {
    // A decimal fraction of any width: its first three digits are the ms.
    return parseInt(bag.subseconds.padEnd(3, '0').slice(0, 3), 10);
  }
  if (bag.microseconds) {
    return Math.floor(parseInt(bag.microseconds, 10) / 1000);
  }
  if (bag.microsecondsFull) {
    // %f: 1-6 digit microseconds — pad to 6 digits then convert to ms.
    const padded = bag.microsecondsFull.padEnd(6, '0');
    return Math.floor(parseInt(padded, 10) / 1000);
  }
  if (bag.nanoseconds) {
    return Math.floor(parseInt(bag.nanoseconds, 10) / 1_000_000);
  }
  return 0;
}

/**
 * Parse a timestamp string using a Splunk strftime format.
 *
 * @param text   - The raw text (or substring) to search for the timestamp.
 * @param format - A strftime format string (e.g. `%Y-%m-%dT%H:%M:%S.%3N`).
 * @param tz     - Optional fallback timezone name or offset used when the
 *                 format itself does not contain %Z / %z.  Defaults to UTC.
 * @param onUnresolvedTz - Called with the offending value when a named zone
 *                 (%Z or the `tz` fallback) can't be resolved and is treated as
 *                 UTC, so callers can surface a diagnostic instead of silent drift.
 * @param tzAlias - `TZ_ALIAS` remapping table from {@link parseTzAlias}, applied
 *                 to a zone read out of the event (%Z) before it is resolved.
 * @param now    - The current moment, which supplies the year for a format
 *                 that has none (syslog's `%b %e %H:%M:%S`): its UTC year, or
 *                 the one before when that would put the stamp in the future.
 *                 Injectable so a yearless timestamp parses the same way next
 *                 year as today.
 * @returns A `Date` object if parsing succeeded, or `null` otherwise.
 */
export function parseTimestamp(
  text: string,
  format: string,
  tz?: string,
  onUnresolvedTz?: (tz: string) => void,
  tzAlias?: ReadonlyMap<string, string>,
  now: Date = new Date(),
): Date | null {
  return parseTimestampDetailed(text, format, { tz, onUnresolvedTz, tzAlias, now })?.date ?? null;
}

/** A calendar date, month 0-indexed as `Date` has it. */
export interface CalendarDate {
  year: number;
  month: number;
  day: number;
}

/**
 * What {@link parseTimestampDetailed} read, beyond the instant.
 *
 * The index-time `date_*` fields describe the timestamp as it was written -- the
 * wall clock in the event's own zone -- which cannot be recovered from a `Date`
 * once the zone has been folded into it. And a dateless timestamp needs its
 * date supplied from elsewhere, which the caller can only do if it is told the
 * date was missing rather than handed a silent 1 January.
 */
export interface ParsedTimestamp {
  date: Date;
  /** The components as written, expressed as a UTC epoch (`Date.UTC(...)`). */
  wallAsUtcMs: number;
  /**
   * Minutes east of UTC the wall clock was read in, or null when no zone was
   * known (neither in the event nor from `tz`) and it was read as UTC.
   */
  offsetMinutes: number | null;
  /** False when the format carried no date component at all, only a time. */
  hasDate: boolean;
}

export interface ParseTimestampOptions {
  tz?: string;
  onUnresolvedTz?: (tz: string) => void;
  tzAlias?: ReadonlyMap<string, string>;
  now?: Date;
  /**
   * The date to use when the format has none (see `hasDate`). Without it such a
   * timestamp lands on 1 January of `now`'s year.
   */
  dateForDateless?: CalendarDate;
}

/**
 * {@link parseTimestamp}, returning the wall clock and zone it read as well as
 * the instant. `parseTimestamp` is this with everything but `date` discarded.
 */
export function parseTimestampDetailed(
  text: string,
  format: string,
  options: ParseTimestampOptions = {},
): ParsedTimestamp | null {
  const { now = new Date() } = options;
  // The UTC year, not the host's: `now` is injected so a run is reproducible,
  // and the local year differs from it around New Year in every zone but UTC.
  const thisYear = now.getUTCFullYear();
  const { captures } = tokenise(format);
  const yearless = !captures.some((c) => YEAR_CAPTURES.has(c)) && captures.some((c) => DATE_CAPTURES.has(c));
  const current = assembleTimestamp(text, format, options, thisYear);
  if (!yearless) return current;

  // A date written without a year is the most recent one it can be (the syslog
  // convention). A stamp slightly ahead of the clock
  // (skew) stays in this year. See
  // https://github.com/Bimmiest/propslab/blob/main/docs/adr/0005-yearless-timestamps-take-the-most-recent-year.md.
  const latest = now.getTime() + YEARLESS_FUTURE_TOLERANCE_MS;
  const fits = (p: ParsedTimestamp | null): p is ParsedTimestamp => p !== null && p.date.getTime() <= latest;
  if (fits(current)) {
    // A zone east of UTC is already in next year's 1 January while UTC is
    // still in this year's 31 December: the stamp's own year is then ahead.
    if (now.getTime() - current.date.getTime() < YEARLESS_NEXT_YEAR_CHECK_MS) return current;
    const next = assembleTimestamp(text, format, options, thisYear + 1);
    return fits(next) ? next : current;
  }
  // Earlier years, as far back as a 29 February can be (2096 before 2104).
  for (let year = thisYear - 1; year >= thisYear - 8; year--) {
    const earlier = assembleTimestamp(text, format, options, year);
    if (fits(earlier)) return earlier;
  }
  return null;
}

/**
 * A yearless stamp read this far or more behind `now` might be next year's in
 * its own zone: UTC offsets reach 14 hours, so next year starts at most that
 * long before UTC's, and a stamp read a year back from there is ~364 days old.
 */
const YEARLESS_NEXT_YEAR_CHECK_MS = 360 * 86_400_000;

/** Captures that name a year, or an instant outright. */
const YEAR_CAPTURES: ReadonlySet<string> = new Set(['year4', 'year2', 'epoch']);
/** Captures that place a timestamp on a calendar day, year aside. */
const DATE_CAPTURES: ReadonlySet<string> = new Set(['month', 'monthName', 'day', 'dayOfYear']);

/**
 * How far into the future a yearless timestamp may fall and still be read in
 * the current year: the MAX_DAYS_HENCE default, beyond which the extractor
 * would reject it as too far ahead anyway.
 */
const YEARLESS_FUTURE_TOLERANCE_MS = 2 * 86_400_000;

/**
 * The components a format captured from `text`, by capture name, or null
 * when the format does not match.
 */
function captureBag(text: string, format: string): CaptureBag | null {
  // A JS RegExp on a user's format is safe here: `text` is what the bounded
  // search in timestampRecognizer.ts matched, so this repeats that match.
  const { regex, captures } = tokenise(format);
  const match = text.match(regex);
  if (!match) {
    return null;
  }
  const bag: CaptureBag = {};
  for (const [i, captureName] of captures.entries()) {
    const value = match[i + 1];
    if (value !== undefined) {
      bag[captureName] = value.trim();
    }
  }
  return bag;
}

function isLeap(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function monthLengths(year: number): number[] {
  return [31, isLeap(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
}

function resolveYear(bag: CaptureBag, supplied: CalendarDate | undefined, yearForYearless: number): number {
  if (supplied) return supplied.year;
  if (bag.year4) return parseInt(bag.year4, 10);
  if (bag.year2) {
    const y2 = parseInt(bag.year2, 10);
    // POSIX %y pivot: 69-99 → 1969-1999, 00-68 → 2000-2068.
    return y2 >= 69 ? 1900 + y2 : 2000 + y2;
  }
  // No year in the format: the caller decides which (see parseTimestampDetailed).
  return yearForYearless;
}

/** The 0-indexed month. */
function resolveMonth(bag: CaptureBag, supplied: CalendarDate | undefined): number {
  if (supplied) return supplied.month;
  if (bag.month) return parseInt(bag.month, 10) - 1;
  if (bag.monthName) {
    // Full or abbreviated: every full name starts with its abbreviation.
    const abbr = bag.monthName.slice(0, 3).toLowerCase();
    const month = MONTH_NAMES_ABBR.findIndex((m) => m.toLowerCase() === abbr);
    return month === -1 ? 0 : month;
  }
  return 0;
}

/** The month (0-indexed) and day of the month. */
function resolveMonthDay(
  bag: CaptureBag,
  year: number,
  supplied: CalendarDate | undefined,
): { month: number; day: number } {
  // %j: day-of-year (001-366) — convert to month+day when no month/day present.
  // A day the year does not have lands on day 0 or month 12, which
  // componentsInRange rejects, as it rejects any other out-of-range field.
  if (bag.dayOfYear && !bag.day && !bag.month) {
    let rem = parseInt(bag.dayOfYear, 10);
    let m = 0;
    for (const monthLength of monthLengths(year)) {
      if (rem <= monthLength) break;
      rem -= monthLength;
      m++;
    }
    return { month: m, day: rem };
  }
  return {
    month: resolveMonth(bag, supplied),
    day: supplied ? supplied.day : bag.day ? parseInt(bag.day, 10) : 1,
  };
}

function resolveHour(bag: CaptureBag): number {
  if (bag.hour24) return parseInt(bag.hour24, 10);
  if (!bag.hour12) return 0;
  const hour = parseInt(bag.hour12, 10);
  const isPM = bag.ampm && /pm/i.test(bag.ampm);
  const isAM = bag.ampm && /am/i.test(bag.ampm);
  if (isPM && hour !== 12) return hour + 12;
  if (isAM && hour === 12) return 0;
  return hour;
}

/**
 * Reject out-of-range components rather than letting Date.UTC silently roll
 * over (e.g. %m=13 → the next January, %d=32 → the next month, %H=25 → the
 * next day). Splunk treats an out-of-range field as a parse failure.
 */
function componentsInRange({ year, month, day, hour, minute, second }: Required<WallClock>): boolean {
  return !(
    month < 0 ||
    month > 11 ||
    day < 1 ||
    day > (monthLengths(year)[month] ?? 0) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 60 // allow a leap second
  );
}

/**
 * Place a wall-clock reading in its zone.
 *
 * The components read as though they were UTC; `wallAsUtcMs` is that reading.
 * Every branch below is a question about how far the real instant is from it.
 */
function resolveZone(
  bag: CaptureBag,
  wallAsUtcMs: number,
  hasDate: boolean,
  options: ParseTimestampOptions,
): ParsedTimestamp {
  const { tz, onUnresolvedTz, tzAlias } = options;
  // A zone written in the event (%Z) beats the stanza's TZ, and an explicit
  // numeric offset (%z) beats both — it needs no resolution at all.
  // TZ_ALIAS rewrites only the zone read out of the event, never the stanza's
  // TZ. See https://github.com/Bimmiest/propslab/blob/main/docs/adr/0006-time-zone-resolution.md.
  const aliased = bag.tzName === undefined ? undefined : tzAlias?.get(bag.tzName.toUpperCase());
  const zoneName = aliased ?? bag.tzName ?? tz;

  const zoned = (offsetMinutes: number): ParsedTimestamp => ({
    date: new Date(wallAsUtcMs - offsetMinutes * 60_000),
    wallAsUtcMs,
    offsetMinutes,
    hasDate,
  });

  if (bag.tzOffset) {
    // %z only ever matches Z or a numeric offset, so this always resolves.
    return zoned(resolveTzOffsetMinutes(bag.tzOffset) ?? 0);
  }

  if (zoneName) {
    // An IANA name's offset depends on the date -- which is exactly why the
    // abbreviation table cannot answer it. Take the instant as resolved rather
    // than rebuilding it from a rounded offset: a historical zone can sit a few
    // seconds off a whole minute.
    const inZone = (formatter: Intl.DateTimeFormat): ParsedTimestamp => {
      const epoch = ianaWallClockToEpoch(formatter, wallAsUtcMs);
      return { date: new Date(epoch), wallAsUtcMs, offsetMinutes: Math.round((wallAsUtcMs - epoch) / 60_000), hasDate };
    };

    // The stanza's TZ is a zoneinfo name first: `TZ = CET` is the zone, with
    // its summer time, not the abbreviation.
    const stanzaZone =
      bag.tzName === undefined && TZDATA_ABBREVIATION_ZONES.has(zoneName.toUpperCase())
        ? ianaFormatter(zoneName)
        : null;
    if (stanzaZone) return inZone(stanzaZone);

    // A fixed offset or a known abbreviation is a constant, so answer directly.
    const fixed = resolveTzOffsetMinutes(zoneName);
    if (fixed !== null) return zoned(fixed);

    const formatter = ianaFormatter(zoneName);
    if (formatter) return inZone(formatter);

    // Genuinely unresolvable: a typo, or a zone this runtime has no data for.
    // When an alias was applied, name both halves: the abbreviation the event
    // carried and the target that failed.
    onUnresolvedTz?.(aliased === undefined ? zoneName : `${bag.tzName} (TZ_ALIAS → ${aliased})`);
  }

  // No timezone info at all -- assume UTC.
  return { date: new Date(wallAsUtcMs), wallAsUtcMs, offsetMinutes: null, hasDate };
}

/**
 * The body of {@link parseTimestampDetailed}, with the year a yearless format
 * takes passed in.
 */
function assembleTimestamp(
  text: string,
  format: string,
  options: ParseTimestampOptions,
  yearForYearless: number,
): ParsedTimestamp | null {
  const bag = captureBag(text, format);
  if (!bag) {
    return null;
  }

  // Subsecond digits captured by %3N/%6N/%9N, the %Q family, or %f, converted
  // to whole milliseconds. Shared by the epoch and calendar paths.
  const subMilliseconds = computeSubMilliseconds(bag);

  if (bag.epoch) {
    const epochNum = parseInt(bag.epoch, 10);
    // If the value is 13 digits it is already milliseconds; a captured
    // subsecond field would be below ms resolution, so leave it as-is.
    // Seconds since epoch: fold in any subseconds from e.g. `%s%3N`/`%s%3Q`.
    const ms = bag.epoch.length >= 13 ? epochNum : epochNum * 1000 + subMilliseconds;
    // An epoch is an absolute instant, so its wall clock is UTC by definition.
    return { date: new Date(ms), wallAsUtcMs: ms, offsetMinutes: 0, hasDate: true };
  }

  // A weekday alone (%a) does not name a date, so it does not count.
  const hasDate = [bag.year4, bag.year2, bag.month, bag.monthName, bag.day, bag.dayOfYear].some((v) => v !== undefined);
  const suppliedDate = hasDate ? undefined : options.dateForDateless;

  const year = resolveYear(bag, suppliedDate, yearForYearless);
  const { month, day } = resolveMonthDay(bag, year, suppliedDate);
  const hour = resolveHour(bag);
  const minute = bag.minute ? parseInt(bag.minute, 10) : 0;
  const second = bag.second ? parseInt(bag.second, 10) : 0;
  const wall = { year, month, day, hour, minute, second, ms: subMilliseconds };
  if (!componentsInRange(wall)) {
    return null;
  }

  const wallAsUtcMs = utcMs(wall);
  return resolveZone(bag, wallAsUtcMs, hasDate, options);
}

// Time zones for timestamp parsing: the zone abbreviations that `%Z` reads,
// IANA zone names, numeric and GMT-relative offsets, and TZ_ALIAS. It reads
// no timestamp: src/utils/strftime.ts does that.

import { BoundedLru } from './boundedLru';
import { utcMs } from './epochTime';

/**
 * Well-known timezone offsets (in minutes from UTC).
 *
 * Only a small subset is included; extend as needed.
 */
const TZ_OFFSETS: Record<string, number> = {
  UTC: 0,
  GMT: 0,
  EST: -300,
  EDT: -240,
  CST: -360,
  CDT: -300,
  MST: -420,
  MDT: -360,
  PST: -480,
  PDT: -420,
  IST: 330,
  CET: 60,
  CEST: 120,
  JST: 540,
  AEST: 600,
  AEDT: 660,
  NZST: 720,
  NZDT: 780,
};

/**
 * tzdata zone names that read like abbreviations. As a stanza's `TZ` (a zoneinfo
 * name) they are zones, and CET, EET, WET and MET observe DST; only as an
 * event's `%Z` is CET the fixed standard-time abbreviation of the table above.
 * Kept to names tzdata itself defines: ICU also accepts legacy aliases such as
 * `PST`, which zoneinfo has no zone for.
 */
export const TZDATA_ABBREVIATION_ZONES: ReadonlySet<string> = new Set([
  'CET',
  'EET',
  'WET',
  'MET',
  'EST',
  'MST',
  'HST',
  'UTC',
  'GMT',
]);

/** The zone abbreviations `%Z` resolves without TZ_ALIAS, for recognition to look for. */
export const KNOWN_ZONE_ABBREVIATIONS: readonly string[] = Object.keys(TZ_OFFSETS);

/**
 * Formatters for IANA zone names, cached because constructing one is expensive
 * and a batch of events shares a single `TZ`. A name the runtime rejects caches
 * as `null` so it is not retried per event. Bounded, because the names come
 * from the data too (`%Z` captures, TZ_ALIAS targets).
 */
const ZONE_CACHE_LIMIT = 64;
const ianaFormatters = new BoundedLru<Intl.DateTimeFormat | null>(ZONE_CACHE_LIMIT);

/** How many zone names the formatter cache holds; for the cache-bound test. */
export function cachedZoneCount(): number {
  return ianaFormatters.size;
}

export function ianaFormatter(tz: string): Intl.DateTimeFormat | null {
  return ianaFormatters.getOrCompute(tz, buildIanaFormatter);
}

function buildIanaFormatter(tz: string): Intl.DateTimeFormat | null {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hour12: false,
      era: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    // RangeError for a name this runtime does not know.
    return null;
  }
}

/**
 * The offset, in minutes east of UTC, that a zone was actually at a given
 * instant — which is the whole reason a zone name cannot be reduced to a fixed
 * number. Read by formatting the instant *into* the zone and asking how far the
 * resulting wall clock is from the UTC one.
 */
function ianaOffsetAt(formatter: Intl.DateTimeFormat, atMs: number): number {
  // The wall clock is read to the second, so the instant is compared at one.
  const wholeSecond = Math.floor(atMs / 1000) * 1000;
  const parts = formatter.formatToParts(new Date(wholeSecond));
  const num = (type: string) => Number(parts.find((p) => p.type === type)?.value);

  let year = num('year');
  // `era` is requested so a BC year is not silently read as AD — Splunk data
  // will never contain one, but a wrong answer is worse than a rejected one.
  if (parts.find((p) => p.type === 'era')?.value.startsWith('B')) year = 1 - year;

  // Some ICU versions render midnight as hour 24 under hour12: false.
  const hour = num('hour') === 24 ? 0 : num('hour');

  const asUtc = utcMs({
    year,
    month: num('month') - 1,
    day: num('day'),
    hour,
    minute: num('minute'),
    second: num('second'),
  });
  return (asUtc - wholeSecond) / 60_000;
}

/**
 * Turn a wall-clock reading in a named zone into an epoch instant.
 *
 * `wallAsUtcMs` is the timestamp's components assembled as though they were
 * UTC. The zone's offsets a day either side bracket any transition near that
 * wall clock (no offset exceeds 14 hours), and each is a candidate: it holds
 * when the zone really is at that offset at the instant it gives.
 *
 * A wall clock inside a spring-forward gap does not exist, and one inside a
 * fall-back overlap happens twice; this resolves the former forward, by the
 * offset before the gap (02:30 in New York's gap is 03:30 EDT), and the latter
 * to the first occurrence, which is what most strptime implementations do and
 * what a user comparing against a real indexer will usually see. Both depend
 * only on the offsets, not on which side of UTC the zone is.
 * See https://github.com/Bimmiest/propslab/blob/main/docs/adr/0006-time-zone-resolution.md.
 */
export function ianaWallClockToEpoch(formatter: Intl.DateTimeFormat, wallAsUtcMs: number): number {
  const before = ianaOffsetAt(formatter, wallAsUtcMs - 86_400_000);
  const after = ianaOffsetAt(formatter, wallAsUtcMs + 86_400_000);
  const instantAt = (offset: number) => wallAsUtcMs - Math.round(offset * 60_000);
  // The larger offset gives the earlier instant, so it is tried first.
  for (const offset of before >= after ? [before, after] : [after, before]) {
    if (ianaOffsetAt(formatter, instantAt(offset)) === offset) return instantAt(offset);
  }
  return instantAt(before);
}

/**
 * Resolve a timezone specification to an offset in minutes from UTC.
 *
 * Accepts:
 *  - Named abbreviations recognised by the internal table (e.g. "PST").
 *  - Numeric offsets in the form "+HHMM" or "-HHMM" (with optional colon).
 *
 * Returns `null` when the value cannot be resolved. An IANA name such as
 * "Europe/London" resolves through `ianaWallClockToEpoch` instead, because its
 * offset depends on the instant and so cannot be answered here.
 */
export function resolveTzOffsetMinutes(tz: string): number | null {
  const upper = tz.toUpperCase();
  // ISO-8601 "Z" (Zulu) designates UTC.
  if (upper === 'Z') return 0;
  const known = TZ_OFFSETS[upper];
  if (known !== undefined) {
    return known;
  }

  // GMT-relative form, as props.conf.spec writes TZ_ALIAS targets
  // (`EST=GMT-5:00`). The hour may be one digit here, unlike the %z branch
  // below. The sign is plain arithmetic, not POSIX's inverted one, so `GMT-5`
  // is UTC-5. See https://github.com/Bimmiest/propslab/blob/main/docs/adr/0006-time-zone-resolution.md.
  const gmtRelative = /^(?:GMT|UTC)([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(upper);
  if (gmtRelative) {
    const sign = gmtRelative[1] === '+' ? 1 : -1;
    return sign * (parseInt(gmtRelative[2] ?? '0', 10) * 60 + (gmtRelative[3] ? parseInt(gmtRelative[3], 10) : 0));
  }

  // Try parsing as +HHMM / -HH:MM / +HH:MM:SS / +HH (minutes and seconds
  // optional, colons optional) — covers %z, %:z and %::z outputs.
  const m = /^([+-])(\d{2})(?::?(\d{2}))?(?::?(\d{2}))?$/.exec(tz);
  if (m) {
    const sign = m[1] === '+' ? 1 : -1;
    const minutes =
      parseInt(m[2] ?? '0', 10) * 60 + (m[3] ? parseInt(m[3], 10) : 0) + (m[4] ? parseInt(m[4], 10) / 60 : 0);
    return sign * minutes;
  }

  return null;
}

/**
 * Parse a `TZ_ALIAS` value into the remapping table `parseTimestamp` consumes.
 *
 * The value is a comma-separated list of `<abbreviation>=<timezone>` pairs, per
 * props.conf.spec: `TZ_ALIAS = EST=GMT-5:00,METT=GMT+1:00`. Keys are upper-cased
 * because the zone written in an event is not reliably cased, and the target is
 * kept verbatim so it can be anything `resolveTzOffsetMinutes` or the IANA
 * formatter accepts — an offset, another abbreviation, or `America/New_York`.
 *
 * A pair that is not in that form is returned in `invalid` rather than dropped,
 * so the caller can say so. A pair whose *target* does not resolve is not
 * reported here: that failure already has a mechanism in the unresolved-zone
 * warning, and two diagnostics for one mistake is worse than one.
 */
export function parseTzAlias(value: string): {
  aliases: ReadonlyMap<string, string>;
  invalid: readonly string[];
} {
  const aliases = new Map<string, string>();
  const invalid: string[] = [];

  for (const pair of value.split(',')) {
    const text = pair.trim();
    if (!text) continue;
    // Split on the first `=` only: the target may itself contain one in
    // principle, and the abbreviation never does.
    const eq = text.indexOf('=');
    const from = eq === -1 ? '' : text.slice(0, eq).trim();
    const to = eq === -1 ? '' : text.slice(eq + 1).trim();
    if (!from || !to) {
      invalid.push(text);
      continue;
    }
    aliases.set(from.toUpperCase(), to);
  }

  return { aliases, invalid };
}

// INDEXED_EXTRACTIONS = csv, tsv and psv: the delimited formats, with the
// structured-data attributes that change how a header and a row are read.

import type { ConfDirective, SplunkEvent } from '../types';
import { setField } from '../utils/fieldBag';
import { safeRegex, validateRegex, type SplunkRegex } from '../utils/splunkRegex';
import { atDirective } from '../parser/provenance';
import { effectiveDirective } from '../utils/directiveValues';
import type { RunContext, DiagnosticSink } from '../runContext';
import { isContentLine, parseNameList, sanitizeHeaderName } from './structuredHeader';
import { applyTimestampFields } from './timestampFields';

/** How the fields of one line are split: the body's, or the header's. */
interface LineSyntax {
  /** Field separator. Ignored when `whitespaceDelimiter` is set. */
  delimiter: string;
  /** FIELD_DELIMITER = whitespace/ws: any run of spaces and tabs separates fields. */
  whitespaceDelimiter: boolean;
  /** Quote character, or null when quoting is disabled (FIELD_QUOTE = none). */
  quote: string | null;
}

/**
 * How one delimited (csv/tsv/psv) source is read, after the format's defaults
 * have been overridden by the structured-data attributes.
 */
interface DelimitedOptions extends LineSyntax {
  /**
   * How the header line is split. HEADER_FIELD_DELIMITER and
   * HEADER_FIELD_QUOTE override the body's syntax for that one line only;
   * without them the header is split exactly like the body.
   */
  header: LineSyntax;
  /** FIELD_HEADER_REGEX: marks the header line; the header is the text after the match. */
  fieldHeaderRegex: SplunkRegex | null;
  /** HEADER_FIELD_ACCEPTABLE_SPECIAL_CHARACTERS: characters header cleaning keeps. */
  acceptableSpecialChars: string;
  /** MISSING_VALUE_REGEX: true for a value that is absent, not a value. */
  isMissingValue: ((value: string) => boolean) | null;
  /** FIELD_NAMES: explicit header, for data with no header line. */
  fieldNames: string[] | null;
  /** HEADER_FIELD_LINE_NUMBER: 1-based header line; 0 locates it automatically. */
  headerLineNumber: number;
  /** PREAMBLE_REGEX: leading lines matching this are not data. */
  preambleRegex: SplunkRegex | null;
}

/**
 * Decode the single-character tokens the structured-header settings accept:
 * a literal character (optionally double-quoted), `\t`/`tab`, `space`, the
 * ASCII separator names (`fs`/`gs`/`rs`/`us`), `\xHH`, `whitespace`/`ws`
 * (FIELD_DELIMITER only) and `none` (FIELD_QUOTE only).
 */
function decodeDelimiterChar(raw: string): { char?: string; whitespace?: true; none?: true } | null {
  const v = raw.trim();
  switch (v.toLowerCase()) {
    case 'space':
      return { char: ' ' };
    case 'tab':
    case '\\t':
      return { char: '\t' };
    case 'fs':
      return { char: '\x1c' };
    case 'gs':
      return { char: '\x1d' };
    case 'rs':
      return { char: '\x1e' };
    case 'us':
      return { char: '\x1f' };
    case 'none':
      return { none: true };
    case 'whitespace':
    case 'ws':
      return { whitespace: true };
  }
  if (/^\\x[0-9a-f]{2}$/i.test(v)) return { char: String.fromCharCode(parseInt(v.slice(2), 16)) };
  const unquoted = v.length >= 2 && v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1) : v;
  return unquoted.length > 0 ? { char: unquoted.charAt(0) } : null;
}

function delimitedOptions(
  directives: ConfDirective[],
  defaultDelimiter: string,
  diagnostics?: DiagnosticSink,
): DelimitedOptions {
  const find = (key: string) => effectiveDirective(directives, key);

  const body: LineSyntax = { delimiter: defaultDelimiter, whitespaceDelimiter: false, quote: '"' };
  applySyntaxOverrides(body, find('FIELD_DELIMITER'), find('FIELD_QUOTE'));
  // The header starts from the body's syntax, not the format default, so a
  // FIELD_DELIMITER that applies to the whole file still splits the header
  // when no HEADER_FIELD_DELIMITER says otherwise.
  const header: LineSyntax = { ...body };
  applySyntaxOverrides(header, find('HEADER_FIELD_DELIMITER'), find('HEADER_FIELD_QUOTE'));

  const opts: DelimitedOptions = {
    ...body,
    header,
    fieldHeaderRegex: compileOption(
      find('FIELD_HEADER_REGEX'),
      'The header was located as if it were unset.',
      diagnostics,
    ),
    // ASCII below 128 only, per the spec; anything else is not a character
    // the header processor can be told to keep.
    acceptableSpecialChars: Array.from(find('HEADER_FIELD_ACCEPTABLE_SPECIAL_CHARACTERS')?.value.trim() ?? '')
      .filter((ch) => ch.charCodeAt(0) < 128)
      .join(''),
    isMissingValue: wholeValueTest(
      compileOption(find('MISSING_VALUE_REGEX'), 'No value was treated as missing.', diagnostics),
    ),
    fieldNames: null,
    headerLineNumber: 0,
    preambleRegex: null,
  };

  const namesDir = find('FIELD_NAMES');
  if (namesDir) {
    // Positional, as a header line is: `FIELD_NAMES = ts,,b` leaves the second
    // column unnamed, so it extracts nothing, and names the third `b` (propslab#449).
    const names = parseNameList(namesDir.value, true);
    if (names.some((name) => name !== '')) opts.fieldNames = names;
  }

  const headerLineDir = find('HEADER_FIELD_LINE_NUMBER');
  if (headerLineDir) {
    const n = parseInt(headerLineDir.value.trim(), 10);
    if (Number.isFinite(n) && n > 0) opts.headerLineNumber = n;
  }

  opts.preambleRegex = compileOption(find('PREAMBLE_REGEX'), 'No preamble lines were skipped.', diagnostics);

  return opts;
}

/** Apply a delimiter/quote directive pair to `syntax` in place. */
function applySyntaxOverrides(
  syntax: LineSyntax,
  delimiterDir: ConfDirective | undefined,
  quoteDir: ConfDirective | undefined,
): void {
  if (delimiterDir) {
    const decoded = decodeDelimiterChar(delimiterDir.value);
    if (decoded?.whitespace) syntax.whitespaceDelimiter = true;
    else if (decoded?.char !== undefined) {
      syntax.delimiter = decoded.char;
      syntax.whitespaceDelimiter = false;
    }
  }
  if (quoteDir) {
    const decoded = decodeDelimiterChar(quoteDir.value);
    if (decoded?.none) syntax.quote = null;
    else if (decoded?.char !== undefined) syntax.quote = decoded.char;
  }
}

/**
 * Compile a regex-valued attribute, or warn and return null. A pattern that
 * fails is reported rather than dropped silently: an unapplied regex looks
 * exactly like one that matched nothing.
 */
function compileOption(
  dir: ConfDirective | undefined,
  consequence: string,
  diagnostics?: DiagnosticSink,
): SplunkRegex | null {
  if (!dir) return null;
  const pattern = dir.value.trim();
  if (pattern === '') return null;
  const compiled = safeRegex(pattern);
  if (!compiled && diagnostics) {
    const reason = validateRegex(pattern) ?? 'invalid regex';
    diagnostics.push({
      code: 'regex-invalid',
      level: 'warning',
      message: `${dir.key} (${pattern}) does not compile (${reason}). ${consequence}`,
      file: 'props.conf',
      ...atDirective(dir),
      directiveKey: dir.key,
      reason,
    });
  }
  return compiled;
}

/**
 * MISSING_VALUE_REGEX matches a whole value, not part of one (propslab#449). Getting
 * Data In: "If Splunk software finds data that matches the specified regular
 * expression in the structured data file, it considers the value for the field
 * in the row to be empty." So with `-`, a lone dash is missing while
 * `2026-01-15` and `a-b` are values. The pattern is anchored at both ends; one
 * that cannot be wrapped in an anchored group (an unterminated `\Q`, say)
 * must instead match from the first character to the last.
 */
function wholeValueTest(regex: SplunkRegex | null): ((value: string) => boolean) | null {
  if (!regex) return null;
  const anchored = safeRegex(`\\A(?:${regex.source})\\z`, regex.flags);
  if (anchored) return (value) => anchored.test(value);
  return (value) => {
    const m = regex.exec(value);
    return m?.index === 0 && m.end === value.length;
  };
}

/** What one delimited format needs besides the stanza: its default delimiter, its name, and the input. */
interface DelimitedSource {
  delimiter: string;
  mode: string;
  /** See `applyIndexedExtractions`. */
  input: string | undefined;
}

/** The fields of each row of one delimited source, named by its header. The header is not an event. */
export function extractDelimited(
  events: SplunkEvent[],
  directives: ConfDirective[],
  source: DelimitedSource,
  ctx: RunContext,
): SplunkEvent[] {
  if (events.length === 0) return events;
  const { mode } = source;

  const opts = delimitedOptions(directives, source.delimiter, ctx.diagnostics);

  // PREAMBLE_REGEX: a leading run of matching lines is not data. Only the
  // leading run — the attribute exists for banners before the header, and
  // dropping matching lines from the middle of the data would silently lose
  // records.
  let skip = 0;
  if (opts.preambleRegex) {
    for (const e of events) {
      if (!opts.preambleRegex.test(e._raw)) break;
      skip++;
    }
  }
  const working = events.slice(skip);

  // Where the field names come from decides how much of the input is data:
  // FIELD_NAMES names them directly and consumes nothing;
  // HEADER_FIELD_LINE_NUMBER names the exact header line; otherwise the first
  // content line is the header — a leading blank or comment line that became
  // its own event must be skipped, since assuming `events[0]` is the header
  // makes every field name garbage whenever the file opens with one.
  // FIELD_HEADER_REGEX, when set, is what identifies the header line instead:
  // such headers are typically decorated with a `#` prefix, which the
  // content-line rule would otherwise skip straight past.
  const clean = (name: string) => sanitizeHeaderName(name, opts.acceptableSpecialChars);
  const headerFrom = (raw: string) =>
    parseDelimitedLine(stripHeaderPrefix(raw, opts.fieldHeaderRegex), opts.header).map(clean);
  let headers: string[];
  // Where the data rows start, as an index into `events`.
  let dataStart: number;
  if (opts.fieldNames) {
    headers = opts.fieldNames.map(clean);
    dataStart = skip;
  } else if (opts.headerLineNumber > 0) {
    // HEADER_FIELD_LINE_NUMBER counts the lines of the input, blank lines and
    // preamble lines included (propslab#449), so the header is the event that starts
    // on that line, not the nth event, and the lines before it are not
    // indexed. A header line that is preamble extracts nothing: the lines after
    // the preamble are indexed with no fields. A blank one, which no event starts on,
    // names no fields, so every value of the lines after it is named by its
    // column (below). A line past the end of the input leaves no line to
    // index.
    const line = opts.headerLineNumber;
    const headerIndex = events.findIndex((e) => e.lineNumbers.start === line);
    if (headerIndex >= 0 && headerIndex < skip) return working;
    const headerEvent = events[headerIndex];
    headers = headerEvent ? headerFrom(headerEvent._raw) : [];
    dataStart = Math.max(skip, events.filter((e) => e.lineNumbers.start <= line).length);
  } else {
    const fieldHeaderRegex = opts.fieldHeaderRegex;
    const headerIndex = fieldHeaderRegex
      ? working.findIndex((e) => fieldHeaderRegex.test(e._raw))
      : working.findIndex((e) => isContentLine(e._raw));
    const headerEvent = working[headerIndex];
    if (headerEvent === undefined) return events;
    headers = headerFrom(headerEvent._raw);
    dataStart = skip + headerIndex + 1;
  }

  // The header row (and any preamble before it) is consumed as metadata —
  // Splunk does not index it as an event.
  const rows = rejoinQuotedRows(events.slice(dataStart), opts, source).map((event) => {
    const values = parseDelimitedLine(event._raw, opts);

    const fields = { ...event.fields };
    const added: string[] = [];

    for (const [i, value] of values.entries()) {
      // A value past the end of the header is named by its column,
      // EXTRA_FIELD_4 for the fourth; one under an empty header name is not
      // extracted at all (propslab#449).
      const header = headers[i] ?? `EXTRA_FIELD_${i + 1}`;
      // MISSING_VALUE_REGEX names the placeholder a source writes for "no
      // value"; indexing the placeholder would make an absent value
      // searchable as if it were data.
      if (header && value && !opts.isMissingValue?.(value)) {
        setField(fields, header, value);
        added.push(header);
      }
    }

    return {
      ...event,
      fields,
      processingTrace: [
        ...event.processingTrace,
        {
          processor: `INDEXED_EXTRACTIONS(${mode})`,
          phase: 'index-time' as const,
          description: `Extracted ${added.length} fields from ${mode.toUpperCase()}`,
          fieldsAdded: added,
        },
      ],
    };
  });
  return applyTimestampFields(rows, directives, ctx);
}

/** A row being put back together from the events line breaking split it into. */
interface PendingRow {
  first: SplunkEvent;
  last: SplunkEvent;
  raw: string;
}

/**
 * The data rows, with a row whose quoted value holds a line break put back
 * together (propslab#449). Line breaking runs before this and splits such a row at
 * the break, so while a quoted value is open the next event continues the
 * row, joined by the line break the input had there. A quoted value that
 * never closes runs to the end of the input; a quote in the middle of a field
 * opens nothing (see `splitDelimitedLine`).
 */
function rejoinQuotedRows(events: SplunkEvent[], syntax: LineSyntax, source: DelimitedSource): SplunkEvent[] {
  const lines = source.input === undefined ? null : { text: source.input, starts: lineStartsOf(source.input) };
  const rows: SplunkEvent[] = [];
  let row: PendingRow | null = null;
  let open = false;
  for (const event of events) {
    if (row === null) {
      row = { first: event, last: event, raw: event._raw };
    } else {
      row.raw += lineBreakBefore(lines, row.raw, event) + event._raw;
      row.last = event;
    }
    open = splitDelimitedLine(event._raw, syntax, open).open;
    if (!open) {
      rows.push(joinedRow(row, source.mode));
      row = null;
    }
  }
  if (row !== null) rows.push(joinedRow(row, source.mode));
  return rows;
}

/** One event for a row, spanning the lines of every event it was put back together from. */
function joinedRow(row: PendingRow, mode: string): SplunkEvent {
  const { first, last } = row;
  if (last === first) return first;
  const lineNumbers = { start: first.lineNumbers.start, end: last.lineNumbers.end };
  return {
    ...first,
    _raw: row.raw,
    lineNumbers,
    processingTrace: [
      ...first.processingTrace,
      {
        processor: `INDEXED_EXTRACTIONS(${mode})`,
        phase: 'index-time' as const,
        description: `Lines ${lineNumbers.start}-${lineNumbers.end} are one row: a quoted value spans the line break`,
        fieldsAdded: [],
      },
    ],
  };
}

/** Where each line of `text` starts. */
function lineStartsOf(text: string): number[] {
  const starts = [0];
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) starts.push(at + 1);
  return starts;
}

const isLineBreak = (ch: string) => ch === '\r' || ch === '\n';

/**
 * The line break the input had just before `event`, which continues the row
 * `row` holds so far: the run of `\r` and `\n` that ends where `event`'s line
 * starts, less what of it `row` already ends with (a LINE_BREAKER that leaves
 * the `\r` of a `\r\n` in the event). Without the input, or when `event` is
 * not where its line number puts it, the row is joined with `\n`, as line
 * merging joins lines.
 */
function lineBreakBefore(
  lines: { text: string; starts: readonly number[] } | null,
  row: string,
  event: SplunkEvent,
): string {
  if (lines === null) return '\n';
  const at = lines.starts[event.lineNumbers.start - 1];
  if (at === undefined || !lines.text.startsWith(event._raw, at)) return '\n';
  let start = at;
  while (isLineBreak(lines.text.charAt(start - 1))) start--;
  let kept = 0;
  while (isLineBreak(row.charAt(row.length - 1 - kept))) kept++;
  return lines.text.slice(start + kept, at);
}

/**
 * FIELD_HEADER_REGEX: the header proper starts after the match, and the
 * matched decoration is not part of any field name. A line it does not match
 * (possible when HEADER_FIELD_LINE_NUMBER chose the line) is read whole.
 */
function stripHeaderPrefix(raw: string, fieldHeaderRegex: SplunkRegex | null): string {
  const m = fieldHeaderRegex?.exec(raw);
  return m ? raw.slice(m.index + m[0].length) : raw;
}

function parseDelimitedLine(line: string, opts: LineSyntax): string[] {
  return splitDelimitedLine(line, opts, false).fields;
}

/**
 * `line`'s fields, and whether a quoted value is still open at its end, which
 * is what makes the next line part of the same row. `inQuotes` starts the
 * line inside a quoted value an earlier line opened.
 */
function splitDelimitedLine(line: string, opts: LineSyntax, inQuotes: boolean): { fields: string[]; open: boolean } {
  const fields: string[] = [];
  let current = '';
  // Quoted fields preserve their interior whitespace; unquoted fields are trimmed.
  let fieldQuoted = inQuotes;

  const pushField = () => {
    fields.push(fieldQuoted ? current : current.trim());
    current = '';
    fieldQuoted = false;
  };

  const isDelimiter = (ch: string) => (opts.whitespaceDelimiter ? ch === ' ' || ch === '\t' : ch === opts.delimiter);

  for (let i = 0; i < line.length; i++) {
    const ch = line.charAt(i);

    if (inQuotes) {
      // Inside a quoted value a doubled quote is a literal one, and a single
      // quote closes the value.
      if (ch !== opts.quote) current += ch;
      else if (line.charAt(i + 1) === opts.quote) {
        current += ch;
        i++;
      } else inQuotes = false;
    } else if (ch === opts.quote && /^[ \t]*$/.test(current)) {
      // A quote opens a quoted value only at the start of a field, after any
      // spaces or tabs, which are not part of the value. Anywhere else it is a
      // literal character, as in 5'10" (propslab#449).
      current = '';
      inQuotes = true;
      fieldQuoted = true;
    } else if (isDelimiter(ch)) {
      // A whitespace delimiter separates on the RUN: consecutive delimiter
      // characters (and a leading run) do not produce empty fields.
      if (!opts.whitespaceDelimiter || current.length > 0 || fieldQuoted) pushField();
    } else {
      current += ch;
    }
  }

  if (!opts.whitespaceDelimiter || current.length > 0 || fieldQuoted) pushField();
  return { fields, open: inQuotes };
}

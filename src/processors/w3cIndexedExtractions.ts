// INDEXED_EXTRACTIONS = w3c.

import type { ConfDirective, SplunkEvent } from '../types';
import { setField } from '../utils/fieldBag';
import type { RunContext } from '../runContext';
import { isContentLine, sanitizeHeaderName } from './structuredHeader';
import { applyTimestampFields } from './timestampFields';

/**
 * W3C extended log format. Without TIMESTAMP_FIELDS the timestamp is read from
 * the `date` and `time` columns, joined in that order wherever they sit in the
 * row, as if `TIMESTAMP_FIELDS = date, time` were set. props.conf.spec does
 * not document this default (propslab#444). A row with neither column gets no
 * timestamp from elsewhere in it, whatever TIME_FORMAT says.
 */
export function extractW3c(events: SplunkEvent[], directives: ConfDirective[], ctx: RunContext): SplunkEvent[] {
  // W3C format: header line starts with #Fields:
  let headers: string[] = [];

  for (const event of events) {
    const fieldsMatch = event._raw.match(/^#Fields:\s*(.+)$/m);
    if (fieldsMatch) {
      headers = (fieldsMatch[1] ?? '')
        .trim()
        .split(/\s+/)
        .map((name) => sanitizeHeaderName(name));
      break;
    }
  }

  if (headers.length === 0) return events;

  // Drop W3C directive/comment lines (#Version, #Fields, #Software, …) — they
  // are not indexed as events. A merged event carries its directive lines
  // inline, so test every line rather than only the first.
  const rows = events
    .filter((event) => !isW3cDirectiveOnly(event._raw))
    .map((event) => {
      const values = parseW3cLine(event._raw);
      const fields = { ...event.fields };
      const added: string[] = [];

      for (const [i, header] of headers.entries()) {
        const value = values[i];
        if (header && value && value !== '-') {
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
            processor: 'INDEXED_EXTRACTIONS(w3c)',
            phase: 'index-time' as const,
            description: `Extracted ${added.length} W3C fields`,
            fieldsAdded: added,
          },
        ],
      };
    });
  return applyTimestampFields(rows, directives, ctx, { mode: 'w3c', names: ['date', 'time'] });
}

/** True when every line of the event is a W3C directive or blank. */
function isW3cDirectiveOnly(raw: string): boolean {
  return !raw.split(/\r?\n/).some(isContentLine);
}

/**
 * Split a W3C/IIS log line on unquoted whitespace, keeping double-quoted fields
 * (e.g. a User-Agent containing spaces) intact and stripping the surrounding
 * quotes. A plain `.split(/\s+/)` would tear quoted values into several columns.
 */
function parseW3cLine(line: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    tokens.push(m[1] ?? m[2] ?? '');
  }
  return tokens;
}

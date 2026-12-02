// INDEXED_EXTRACTIONS: chooses the reader of the structured format that the
// stanza names. Each format has a reader in a file of its own.

import type { ConfDirective, SplunkEvent } from '../types';
import { effectiveDirective } from '../utils/directiveValues';
import type { RunContext } from '../runContext';
import { extractDelimited } from './delimitedIndexedExtractions';
import { extractJsonFields } from './jsonIndexedExtractions';
import { extractW3c } from './w3cIndexedExtractions';
import { extractXmlIndexed } from './xmlIndexedExtractions';

export function applyIndexedExtractions(
  events: SplunkEvent[],
  directives: ConfDirective[],
  /** `ctx.now` is the index time TIMESTAMP_FIELDS parsing uses, and falls back to. */
  ctx: RunContext,
  /**
   * The text `events` were broken from, which their line numbers point into.
   * The delimited formats read back from it the line break inside a quoted
   * value that line breaking removed.
   */
  input?: string,
): SplunkEvent[] {
  const extractionDir = effectiveDirective(directives, 'INDEXED_EXTRACTIONS');
  if (!extractionDir) return events;

  const mode = extractionDir.value.trim().toLowerCase();

  switch (mode) {
    case 'json':
      return extractJsonFields(events, directives, ctx);
    case 'csv':
      return extractDelimited(events, directives, { delimiter: ',', mode: 'csv', input }, ctx);
    case 'tsv':
      return extractDelimited(events, directives, { delimiter: '\t', mode: 'tsv', input }, ctx);
    case 'psv':
      return extractDelimited(events, directives, { delimiter: '|', mode: 'psv', input }, ctx);
    case 'w3c':
      return extractW3c(events, directives, ctx);
    case 'xml':
    case 'xmlkv':
    case 'xmlkv-winevt':
      return extractXmlIndexed(events, directives, mode, ctx);
    default:
      return events;
  }
}

// TIMESTAMP_FIELDS, for each structured format that INDEXED_EXTRACTIONS reads.

import type { ConfDirective, SplunkEvent } from '../types';
import { deleteField, getField, setField } from '../utils/fieldBag';
import { effectiveDirective } from '../utils/directiveValues';
import { withDiagnostics, type RunContext } from '../runContext';
import { parseNameList } from './structuredHeader';
import { EXTRA_TIME_FIELD_NAMES, extractTimestamps } from './timestampExtractor';

/**
 * TIMESTAMP_FIELDS: `_time` read from the named fields rather than from the
 * event. props.conf.spec: "Some CSV and structured files have their timestamp
 * encompass multiple fields in the event separated by delimiters", so the
 * values are joined with a space in the declared order, then parsed with the
 * stanza's TIME_FORMAT and TZ. The joined value starts at offset 0, so
 * TIME_PREFIX and the lookahead, which place a timestamp inside a raw event, do
 * not apply to it.
 *
 * It applies to json and w3c as it does to the delimited formats. When the
 * value does not parse, or none of the fields has one, the event takes the
 * previous event's `_time`, or the time of indexing when there is no previous
 * event, and the rest of the event is not searched for another timestamp
 * (propslab#444). The values are parsed as one batch so that each inherits from the
 * one before it, as the timestamp stage's events do.
 *
 * `defaults` are the fields a format reads when TIMESTAMP_FIELDS names none,
 * which the trace labels as the format's default. Only w3c has any; the other
 * formats then keep the timestamp the timestamp stage found in the event.
 */
export function applyTimestampFields(
  events: SplunkEvent[],
  directives: ConfDirective[],
  ctx: RunContext,
  defaults?: { mode: string; names: readonly string[] },
): SplunkEvent[] {
  const listed = parseNameList(effectiveDirective(directives, 'TIMESTAMP_FIELDS')?.value ?? '');
  const names = listed.length > 0 ? listed : (defaults?.names ?? []);
  if (names.length === 0) return events;
  const named =
    defaults && names === defaults.names ? `${names.join(', ')} (${defaults.mode} default)` : names.join(', ');

  const probes = events.map((event) => ({
    ...event,
    _raw: timestampFieldsValue(event.fields, names),
    _time: null,
    fields: {},
    processingTrace: [],
  }));
  const probeDirectives = directives.filter((d) => d.key !== 'TIME_PREFIX' && d.key !== 'MAX_TIMESTAMP_LOOKAHEAD');
  // The timestamp stage has already said what is wrong with the stanza's
  // timestamp settings (an unknown TZ, a stamp out of bounds); parsing the
  // named values does not say it again.
  const quiet = withDiagnostics(ctx, ctx.diagnostics.deduplicating(ctx.diagnostics.list));
  const placed = extractTimestamps(probes, probeDirectives, quiet);
  return events.map((event, i) => {
    const probe = placed[i];
    return probe ? settleTimestamp(event, probe, named) : event;
  });
}

/** The named fields' values, joined with a space in the order named. A field with no value is left out. */
function timestampFieldsValue(fields: SplunkEvent['fields'], names: readonly string[]): string {
  const parts: string[] = [];
  for (const name of names) {
    const value = getField(fields, name);
    const first = Array.isArray(value) ? value[0] : value;
    if (first !== undefined && first !== '') parts.push(first);
  }
  return parts.join(' ');
}

/**
 * `event` with the `_time` parsing its TIMESTAMP_FIELDS value (`probe`)
 * settled on, and the probe's time fields in place of the ones the timestamp
 * stage wrote for a timestamp it found elsewhere in the event, which can be a
 * different date (propslab#618). A value that gave no timestamp fell back the way the
 * timestamp stage does, and its fields say so (`timestamp=none`). The probe's
 * `timestartpos` and `timeendpos` are offsets into the joined value, not into
 * `_raw`, so a value that parsed leaves them out. `named` says which fields
 * were read.
 */
function settleTimestamp(event: SplunkEvent, probe: SplunkEvent, named: string): SplunkEvent {
  const [step] = probe.processingTrace;
  const read = step?.timeSource === 'TIME_FORMAT' || step?.timeSource === 'auto-recognition';
  const { timestartpos: _start, timeendpos: _end, ...readFields } = probe.fields;
  return {
    ...event,
    _time: probe._time,
    fields: withTimeFields(event, read ? readFields : probe.fields),
    processingTrace: [
      ...event.processingTrace,
      {
        processor: 'INDEXED_EXTRACTIONS(TIMESTAMP_FIELDS)',
        phase: 'index-time' as const,
        description: read
          ? `_time parsed from ${named} ("${probe._raw}")`
          : `No timestamp read from ${named} ("${probe._raw}"): ${step?.description}`,
        timeSource: step?.timeSource,
        fieldsAdded: [],
        fieldsModified: ['_time'],
      },
    ],
  };
}

/**
 * `event`'s fields with the timestamp stage's time fields replaced by
 * `timeFields`. What the stage wrote describes a timestamp it read from the
 * whole event, which TIMESTAMP_FIELDS overrules. A column the extraction wrote
 * under one of those names is data, and stays.
 */
function withTimeFields(event: SplunkEvent, timeFields: SplunkEvent['fields']): SplunkEvent['fields'] {
  const extracted = new Set(
    event.processingTrace
      .filter((step) => step.processor.startsWith('INDEXED_EXTRACTIONS('))
      .flatMap((step) => step.fieldsAdded ?? []),
  );
  const fields = { ...event.fields };
  for (const name of EXTRA_TIME_FIELD_NAMES) {
    if (!extracted.has(name)) deleteField(fields, name);
  }
  for (const [name, value] of Object.entries(timeFields)) {
    if (!extracted.has(name)) setField(fields, name, value);
  }
  return fields;
}

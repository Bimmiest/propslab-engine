import type { SplunkEvent, ConfDirective, DirectiveNoOp, ParsedConf, ProcessingStep } from '../types';
import { noOpDirectiveKey, type NoOpReason } from '../noOpExplainer';
import { applyRegexTransform } from '../transforms/regexTransform';
import { applyDestKey } from '../transforms/destKeyRouter';
import { applyIngestEval } from '../transforms/ingestEval';
import { evaluateStopCondition } from '../transforms/stopProcessing';
import { byClassName } from '../utils/asciiCompare';
import { appendTraceStep, metadataChanges } from '../utils/traceStep';
import { VALID_UNSIMULATED_DEST_KEYS, normaliseDestKey } from '../transforms/destKeys';
import { atDirective, atStanza } from '../parser/provenance';
import { effectiveDirective, parseSplunkBool } from '../utils/directiveValues';
import { validateRegex } from '../utils/splunkRegex';
import { epochOutOfRangeMessage } from '../utils/epochTime';
import { indexedFields } from '../utils/metadataFields';
import { hasField } from '../utils/fieldBag';
import type { DiagnosticsCollector, RunContext } from '../runContext';

// A DEST_KEY=_raw transform that shrinks the event by at least this fraction is
// treated as accidental data loss (FORMAT did not reproduce the rest of the line).
const RAW_LOSS_THRESHOLD = 0.3;

/**
 * Locate a diagnostic at a named directive in a transform stanza, falling back
 * to the stanza header when the stanza does not carry that key. Both carry the
 * layer they came from, so the position stays unambiguous when the conf was read
 * as default/ + local/ — and it is the effective (last) definition, the one the
 * transform actually ran, rather than a shadowed one above it.
 */
function positionOfKeyOrStanza(stanza: ParsedConf['stanzas'][number], key: string) {
  const directive = effectiveDirective(stanza.directives, key);
  return directive ? atDirective(directive) : atStanza(stanza);
}

type Phase = 'index-time' | 'search-time';
type TransformStanza = ParsedConf['stanzas'][number];
type TransformResult = ReturnType<typeof applyRegexTransform>;

/**
 * The transform lists a phase runs, in the order Splunk applies them.
 *
 * When multiple TRANSFORMS-<class>/REPORT-<class> entries match, Splunk applies
 * them in ASCII order of the class name (comma-separated names within one class
 * stay list-ordered). Ordering is decisive once queue routing is last-wins.
 *
 * RULESET-<class> is the other index-time list. It does what
 * TRANSFORMS- does, and transforms.conf.spec fixes the order between them:
 * every TRANSFORMS class alphabetically, then every RULESET class
 * alphabetically, then by position within a ruleset. So the two are sorted
 * separately and concatenated rather than sorted together — a RULESET-a
 * still runs after a TRANSFORMS-z.
 */
function orderedTransformLists(directives: ConfDirective[], phase: Phase): ConfDirective[] {
  const byType = (type: string) => directives.filter((d) => d.directiveType === type).sort(byClassName);
  return phase === 'index-time' ? [...byType('TRANSFORMS'), ...byType('RULESET')] : byType('REPORT');
}

/** One applyTransforms call: its phase, and the run it reports into. */
interface TransformsRun {
  phase: Phase;
  ctx: RunContext;
  diagnostics: DiagnosticsCollector;
  stanzaMap: Map<string, TransformStanza>;
}

/**
 * The run-wide key for a once-per-stanza warning. The index-time stage and the
 * CLONE_SOURCETYPE pass share the run's ledger, so a clone, which is its own
 * applyTransforms call, does not repeat what the originals reported. Keyed by
 * phase too: a stanza reached by both TRANSFORMS- and REPORT- is reported on
 * each pass.
 */
function warnKey(run: TransformsRun, warning: string, stanzaName: string): string {
  return `transforms|${run.phase}|${warning}|${stanzaName}`;
}

/** One event on its way through the transform lists. */
interface EventState {
  event: SplunkEvent;
  /**
   * CLONE_SOURCETYPE copies show up alongside the original. Collected
   * rather than emitted inline: the clone is taken from the event as it stood
   * when the transform matched, and the original carries on through the rest
   * of the list unchanged.
   */
  clones: SplunkEvent[];
  /** Directives that reached a transform and changed nothing. */
  noOps: DirectiveNoOp[];
}

/** Where one transform sits: the list directive, its label, and the stanza's name. */
interface TransformSite {
  dir: ConfDirective;
  /**
   * The trace names the list a step came from, so a RULESET- rule reads as
   * one rather than being mislabelled TRANSFORMS-.
   */
  listLabel: string;
  stanzaName: string;
}

/** A transform whose stanza exists: its site, and the stanza with the `[default]` directives. */
interface StanzaSite extends TransformSite {
  stanza: TransformStanza;
}

/** Where a no-op at `site` is reported: the list directive, naming the stanza. */
function noOpSite(site: TransformSite) {
  return { directive: `${site.dir.key} → [${site.stanzaName}]`, file: 'props.conf' as const, line: site.dir.line };
}

function noteNoOp(run: TransformsRun, state: EventState, site: TransformSite, reason: NoOpReason): void {
  state.noOps.push({ ...noOpSite(site), phase: run.phase, reason });
}

/**
 * Run an INGEST_EVAL / STOP_PROCESSING_IF stanza. Returns true when the stop
 * condition held, so the rest of the list is skipped.
 *
 * INGEST_EVAL stanzas are part of the index-time TRANSFORMS list: they
 * execute at THIS position (interleaved with regex transforms), and only
 * because a TRANSFORMS-<class> references them. A regex transform listed
 * after the eval therefore sees the evaled event. INGEST_EVAL is
 * index-time only, so it is ignored on the search-time (REPORT) pass.
 *
 * STOP_PROCESSING_IF is the same kind of stanza: like INGEST_EVAL
 * it overrides the stanza's other index-time settings, and it runs after
 * the stanza's INGEST_EVAL, so it sees the evaled event. When it holds,
 * the rules after it in this list are skipped. The spec states that
 * scope for a ruleset — "skips every rule after it in that ruleset" —
 * and the same scope is applied to a TRANSFORMS- list, which is the
 * same construct: a class's comma-separated rules. Later classes still
 * run; nothing in the spec says a stop reaches across lists.
 */
function runEvalStanza(run: TransformsRun, state: EventState, site: StanzaSite, skipped: string[]): boolean {
  if (run.phase !== 'index-time') return false;
  // applyIngestEval reads the stanza's effective INGEST_EVAL, and returns the event as it is when there is none.
  state.event = applyIngestEval([state.event], site.stanza.directives, run.ctx)[0] ?? state.event;
  const stop = evaluateStopCondition(state.event, site.stanza.directives, run.ctx);
  if (!stop) return false;
  const { listLabel } = site;
  const description = !stop.stop
    ? `STOP_PROCESSING_IF (${stop.expression}) was false — processing continues`
    : skipped.length > 0
      ? `STOP_PROCESSING_IF (${stop.expression}) was true — skipped the rest of ${listLabel}: ${skipped.join(', ')}`
      : `STOP_PROCESSING_IF (${stop.expression}) was true — no rules follow it in ${listLabel}`;
  state.event = {
    ...state.event,
    processingTrace: [
      ...state.event.processingTrace,
      { processor: `${listLabel}:${site.stanzaName}`, phase: run.phase, description },
    ],
  };
  return stop.stop;
}

/** The once-per-stanza warnings a matched regex transform can raise before routing. */
function warnMatched(run: TransformsRun, site: StanzaSite, result: TransformResult): void {
  const { diagnostics } = run;
  const { stanzaName } = site;
  // The fields or the DEST_KEY value come from part of the matches, and
  // nothing else on the event says so (propslab#874).
  if (result.limitHit !== undefined) {
    diagnostics.report(warnKey(run, 'scanLimit', stanzaName), {
      code: 'regex-limit-reached',
      level: 'warning',
      message:
        `Transform "${stanzaName}" stopped at a regex limit (${result.limitHit}) while it looked for each match ` +
        'of its REGEX, so its result is incomplete: it holds only the matches before the limit. ' +
        'Simplify the REGEX, or raise MATCH_LIMIT / DEPTH_LIMIT.',
      file: 'transforms.conf',
      ...positionOfKeyOrStanza(site.stanza, 'REGEX'),
      stanza: stanzaName,
    });
  }
  if (run.phase === 'index-time') warnIndexTimeNoWriteMeta(run, site, result);
  // applyRegexTransform already ignored DEST_KEY on the search-time pass
  // (it is index-time only); say so, rather than silently applying half
  // the stanza.
  if (run.phase === 'search-time') {
    warnSearchTimeDestKey(run, site);
    warnSearchTimeNoFormat(run, site, result);
  }
}

/** The indexed fields `before` held that `after` does not: what a DEST_KEY = _meta replacement dropped. */
function droppedMetaFields(before: SplunkEvent, after: SplunkEvent): string[] {
  return Object.keys(indexedFields(before._meta)).filter((key) => !hasField(after._meta, key));
}

/** The trace text for a transform that matched. */
function describeMatch(
  result: TransformResult,
  discardedFields: string[],
  cloneType: string | undefined,
  metaDropped: string[],
): string {
  const extracted = Object.keys(result.fields);
  if (metaDropped.length > 0) {
    return `Transform replaced _meta, dropping the indexed fields written before it: ${metaDropped.join(', ')}`;
  }
  if (result.destKey) return `Transform routed to ${result.destKey}`;
  if (discardedFields.length > 0) {
    return `Transform matched, but without WRITE_META = true or a DEST_KEY its fields are not stored: ${discardedFields.join(', ')}`;
  }
  if (extracted.length > 0) return `Transform extracted fields: ${extracted.join(', ')}`;
  // A stanza that exists for CLONE_SOURCETYPE, or a REGEX with nothing to
  // capture, matched and extracted nothing — say what it did instead of
  // "extracted fields:" over an empty list.
  return cloneType
    ? `Transform matched; it extracts no fields, and CLONE_SOURCETYPE = ${cloneType} copies the event`
    : 'Transform matched; it extracted no fields';
}

/**
 * CLONE_SOURCETYPE is index-time only. Splunk emits a copy carrying the new
 * sourcetype and lets the original continue untouched; the copy re-enters the
 * pipeline and picks up the new sourcetype's props — its SEDCMD and TRANSFORMS
 * in cloneSourcetype.ts, its search-time config through the per-event path for
 * any event whose metadata changed.
 */
function cloneEvent(event: SplunkEvent, cloneType: string, processor: string, phase: Phase): SplunkEvent {
  return {
    ...event,
    metadata: { ...event.metadata, sourcetype: cloneType },
    clonedFrom: event.metadata.sourcetype,
    processingTrace: [
      ...event.processingTrace,
      {
        processor,
        phase,
        description: `CLONE_SOURCETYPE = ${cloneType} — emitted a copy of this event under sourcetype "${cloneType}"`,
      },
    ],
  };
}

/** Say, once per run, that CLONE_SOURCETYPE stopped at `RunLimits.maxClones`. */
function warnCloneLimit(run: TransformsRun, site: StanzaSite): void {
  run.diagnostics.report('maxClones', {
    code: 'clone-limit-reached',
    level: 'warning',
    message:
      `CLONE_SOURCETYPE stopped at ${run.ctx.limits.maxClones.toLocaleString('en-US')} copies, the most one run makes. ` +
      'Splunk makes the rest, and the preview does not show them. A copy that matches a CLONE_SOURCETYPE ' +
      'transform is copied again: transforms under [default] apply to each new sourcetype.',
    file: 'transforms.conf',
    ...positionOfKeyOrStanza(site.stanza, 'CLONE_SOURCETYPE'),
    stanza: site.stanzaName,
  });
}

/** Route a matched transform's result onto the event, tracing and cloning as it says. */
function applyMatch(run: TransformsRun, state: EventState, site: StanzaSite, result: TransformResult): void {
  const { phase, diagnostics } = run;
  const { stanzaName, stanza: transformStanza } = site;
  warnMatched(run, site, result);
  // An index-time extraction with neither WRITE_META = true nor a
  // DEST_KEY stores nothing in Splunk. The warning above says so, and the
  // preview has to agree with it: showing the fields anyway would make the
  // dead config look like a working one. The field names are still reported,
  // in the warning and
  // the trace, so the reader can see what was lost.
  const discardedFields =
    phase === 'index-time' && !result.destKey && !stanzaWritesMeta(transformStanza) ? Object.keys(result.fields) : [];
  const effective = discardedFields.length > 0 ? { ...result, fields: {} } : result;
  const beforeRaw = state.event._raw;
  // applyDestKey records queue values onto _meta._queue rather than dropping
  // the event — a later transform in the list can still overwrite the queue
  // (last-wins). nullQueue events are flagged (and shown as dropped) only
  // after the whole list runs; they are never removed mid-list.
  const routed = applyDestKey(state.event, effective, {
    // WRITE_META is index-time only: a REPORT- stanza that sets it writes nothing to _meta.
    writeMeta: phase === 'index-time' && stanzaWritesMeta(transformStanza),
    onTimeOutOfRange: (value) => {
      diagnostics.report(warnKey(run, 'timeOutOfRange', stanzaName), {
        code: 'epoch-out-of-range',
        level: 'warning',
        message: epochOutOfRangeMessage(`DEST_KEY = _time in transform "${stanzaName}"`, value),
        file: 'transforms.conf',
        ...positionOfKeyOrStanza(transformStanza, 'DEST_KEY'),
        stanza: stanzaName,
        value,
      });
    },
  });
  if (result.destKey === '_raw') warnRawLoss(run, site, { before: beforeRaw, after: routed._raw });
  const metaDropped = droppedMetaFields(state.event, routed);
  warnMetaReplaced(run, site, metaDropped);
  if (result.destKey) warnUnsimulatedDestKey(run, site, result.destKey);
  // DEST_KEY = _raw overwrites the whole event with the FORMAT output,
  // destroying field values by the same mechanism as SEDCMD. The
  // rewrite is recorded (appendTraceStep) so the same counterfactual
  // attribution applies, with the before/after text — the path
  // INGEST_EVAL's `_raw=` shares. Only DEST_KEY = _raw can
  // change _raw here, so an unchanged _raw records nothing.
  const cloneType =
    phase === 'index-time'
      ? effectiveDirective(transformStanza.directives, 'CLONE_SOURCETYPE')?.value.trim()
      : undefined;
  const copied = cloneType && run.ctx.clones.take() ? cloneType : undefined;
  if (cloneType && !copied) warnCloneLimit(run, site);
  const metaChanges = metadataChanges(state.event.metadata, routed.metadata);
  const processor = `${site.listLabel}:${stanzaName}`;
  const step: ProcessingStep = {
    processor,
    phase,
    description: describeMatch(result, discardedFields, copied, metaDropped),
    ...writtenFields(Object.keys(effective.fields), phase, state.event.fields),
    ...(metaChanges.length > 0 ? { metadataChanges: metaChanges } : {}),
  };
  state.event = appendTraceStep(routed, step, beforeRaw);
  if (copied) state.clones.push(cloneEvent(state.event, copied, processor, phase));
}

/**
 * The fields a matched stanza wrote, split at search time into the new ones
 * and the ones that the event had before (propslab#900). At index time
 * `fieldsModified` is for a `_raw` rewrite that changed an extracted value
 * (attributeRawMutations), so every field stays in `fieldsAdded`.
 */
function writtenFields(
  names: string[],
  phase: Phase,
  before: SplunkEvent['fields'],
): Pick<ProcessingStep, 'fieldsAdded' | 'fieldsModified'> {
  if (phase === 'index-time') return { fieldsAdded: names };
  const modified = names.filter((f) => hasField(before, f));
  return {
    fieldsAdded: names.filter((f) => !hasField(before, f)),
    ...(modified.length > 0 ? { fieldsModified: modified } : {}),
  };
}

/** Run one REGEX (or DELIMS) transform stanza against the event. */
function runRegexStanza(run: TransformsRun, state: EventState, site: StanzaSite): void {
  const { phase, diagnostics } = run;
  const { stanzaName, stanza: transformStanza } = site;
  const result = applyRegexTransform(state.event, transformStanza, {
    onInvalidRegex: (pattern) => {
      const reason = validateRegex(pattern) ?? 'invalid regex';
      diagnostics.report(warnKey(run, 'invalidRegex', stanzaName), {
        code: 'regex-invalid',
        level: 'warning',
        message: `Transform "${stanzaName}" was skipped: its REGEX (${pattern}) does not compile (${reason}).`,
        file: 'transforms.conf',
        ...positionOfKeyOrStanza(transformStanza, 'REGEX'),
        stanza: stanzaName,
        reason,
      });
    },
    phase,
    mayExplain: () => run.ctx.explanations.take(noOpDirectiveKey(noOpSite(site))),
    memo: run.ctx.memo,
  });

  // Fires whether or not the transform matched: a DELIMS stanza reached
  // through TRANSFORMS- extracts nothing at all, so `matched` is false and
  // a warning gated on it would never reach the one config that needs it.
  if (phase === 'index-time') warnIndexTimeSearchOnlyAttrs(run, site);

  if (result.matched) applyMatch(run, state, site, result);
  else if (result.noOp) noteNoOp(run, state, site, result.noOp);
}

/**
 * The transforms.conf stanzas by name, each with the `[default]` stanza's
 * directives (and any written above the first header) in front of its own.
 * Every .conf file applies its `[default]` settings to all its stanzas, and a
 * stanza's own setting wins, which putting them first gives under the readers'
 * last-definition rule (propslab#615). Without a default stanza the stanzas are
 * returned as parsed. Built once per run: the regex cache is keyed by stanza.
 */
function stanzasWithDefaults(conf: ParsedConf): Map<string, TransformStanza> {
  const defaults = conf.stanzas.find((s) => s.type === 'default')?.directives ?? [];
  return new Map(
    conf.stanzas.map((s) => [
      s.name,
      defaults.length > 0 && s.type !== 'default' ? { ...s, directives: [...defaults, ...s.directives] } : s,
    ]),
  );
}

/** Run one TRANSFORMS-/RULESET-/REPORT- list against the event. */
function runTransformList(run: TransformsRun, state: EventState, dir: ConfDirective): void {
  // Value can be comma-separated list of transform stanza names
  const stanzaNames = dir.value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const listLabel = `${dir.directiveType}-${dir.className ?? ''}`;

  for (const [position, stanzaName] of stanzaNames.entries()) {
    const site: TransformSite = { dir, listLabel, stanzaName };
    const transformStanza = run.stanzaMap.get(stanzaName);
    if (!transformStanza) {
      noteNoOp(run, state, site, { kind: 'transforms-stanza-missing', name: stanzaName });
      continue;
    }
    const found: StanzaSite = { ...site, stanza: transformStanza };
    if (transformStanza.directives.some((d) => d.key === 'INGEST_EVAL' || d.key === 'STOP_PROCESSING_IF')) {
      if (runEvalStanza(run, state, found, stanzaNames.slice(position + 1))) break;
      continue;
    }
    runRegexStanza(run, state, found);
  }
}

/** One pass of the transform lists: the props directives that name them, the stanzas, and the phase. */
export interface TransformsPass {
  directives: ConfDirective[];
  transformsConf: ParsedConf;
  phase: Phase;
}

export function applyTransforms(
  events: SplunkEvent[],
  { directives, transformsConf, phase }: TransformsPass,
  /** `ctx.now` is what INGEST_EVAL's now()/time() read. */
  ctx: RunContext,
): SplunkEvent[] {
  const transformDirectives = orderedTransformLists(directives, phase);
  if (transformDirectives.length === 0) return events;

  const run: TransformsRun = {
    phase,
    ctx,
    diagnostics: ctx.diagnostics,
    stanzaMap: ctx.memo.get('transforms stanzas', transformsConf, () => stanzasWithDefaults(transformsConf)),
  };

  return events.flatMap((event) => {
    const state: EventState = { event, clones: [], noOps: [] };
    for (const dir of transformDirectives) runTransformList(run, state, dir);

    const { noOps, clones } = state;
    const resolved =
      noOps.length > 0 ? { ...state.event, noOps: [...(state.event.noOps ?? []), ...noOps] } : state.event;
    return clones.length > 0 ? [resolved, ...clones] : [resolved];
  });
}

/**
 * Whether the stanza's effective WRITE_META is true. Last definition wins, as
 * applyRegexTransform reads it — the warning and the discard must not disagree
 * with the extraction about a stanza that sets it twice.
 */
function stanzaWritesMeta(transformStanza: ParsedConf['stanzas'][number]): boolean {
  return parseSplunkBool(effectiveDirective(transformStanza.directives, 'WRITE_META')?.value, false);
}

/**
 * Warn when an index-time transform extracts fields but writes nowhere — no
 * WRITE_META = true and no DEST_KEY. In real Splunk such a stanza does nothing at
 * index time (index-time field extraction requires WRITE_META), so a config that
 * "works" in the preview would ship dead. Fires at most once per stanza.
 */
function warnIndexTimeNoWriteMeta(run: TransformsRun, site: StanzaSite, result: TransformResult): void {
  const { stanzaName, stanza: transformStanza } = site;
  // Only a concern when the transform produced fields and did not route anywhere.
  if (result.destKey || Object.keys(result.fields).length === 0) return;
  if (stanzaWritesMeta(transformStanza)) return;

  run.diagnostics.report(warnKey(run, 'noWriteMeta', stanzaName), {
    code: 'transform-no-write-meta',
    level: 'warning',
    message:
      `Index-time transform "${stanzaName}" extracts fields (${Object.keys(result.fields).join(', ')}) but has no ` +
      'WRITE_META = true and no DEST_KEY. In real Splunk an index-time TRANSFORMS stanza only stores fields when ' +
      'WRITE_META = true (or it routes via DEST_KEY); without either it has no effect. If you meant a search-time ' +
      'extraction, reference it with REPORT-<class> instead of TRANSFORMS-<class>.',
    file: 'transforms.conf',
    ...atStanza(transformStanza),
    stanza: stanzaName,
  });
}

/**
 * Attributes transforms.conf documents as valid only for search-time field
 * extractions. Reached through an index-time `TRANSFORMS-`, Splunk ignores them.
 *
 * DELIMS and FIELDS are the consequential pair: they are the *alternative* to
 * REGEX, so a DELIMS stanza used index-time has no extraction mechanism left and
 * does nothing whatsoever — the config looks reasonable and produces no fields.
 */
const SEARCH_TIME_ONLY_ATTRS = ['DELIMS', 'FIELDS', 'MV_ADD', 'CLEAN_KEYS', 'KEEP_EMPTY_VALS'];

function warnIndexTimeSearchOnlyAttrs(run: TransformsRun, site: StanzaSite): void {
  const { stanzaName, stanza: transformStanza } = site;
  const present = SEARCH_TIME_ONLY_ATTRS.filter((attr) => transformStanza.directives.some((d) => d.key === attr));
  if (present.length === 0) return;

  run.diagnostics.report(warnKey(run, 'searchOnlyAttrs', stanzaName), {
    code: 'setting-inert-in-phase',
    level: 'warning',
    message:
      `Transform "${stanzaName}" sets ${present.join(', ')}, but it is referenced by an index-time TRANSFORMS-. ` +
      `${present.length === 1 ? 'That attribute is' : 'Those attributes are'} valid only for search-time field ` +
      'extractions, so Splunk ignores ' +
      `${present.length === 1 ? 'it' : 'them'} here. ` +
      (present.includes('DELIMS')
        ? 'DELIMS is the alternative to REGEX, so this stanza extracts nothing at all. '
        : '') +
      'Reference the stanza with REPORT-<class> instead.',
    file: 'transforms.conf',
    ...positionOfKeyOrStanza(transformStanza, present[0] ?? 'DELIMS'),
    stanza: stanzaName,
    attributes: present,
  });
}

/**
 * A stanza referenced by `REPORT-` runs at search time, where transforms.conf
 * defines DEST_KEY as having no meaning. Splunk performs the field extraction
 * and ignores the routing; say so rather than silently dropping half the stanza.
 */
function warnSearchTimeDestKey(run: TransformsRun, site: StanzaSite): void {
  const { stanzaName } = site;
  const destKeyDir = effectiveDirective(site.stanza.directives, 'DEST_KEY');
  if (!destKeyDir) return;
  const destKey = destKeyDir.value.trim();
  run.diagnostics.report(warnKey(run, 'searchTimeDestKey', stanzaName), {
    code: 'setting-inert-in-phase',
    level: 'warning',
    message:
      `Transform "${stanzaName}" sets DEST_KEY = ${destKey}, but it is referenced by a search-time REPORT-. ` +
      'DEST_KEY is index-time only, so Splunk applies the field extraction and ignores the routing. ' +
      'Reference the stanza from TRANSFORMS- instead if the routing is intended.',
    file: 'transforms.conf',
    ...atDirective(destKeyDir),
    stanza: stanzaName,
    value: destKey,
  });
}

/**
 * A REPORT- whose REGEX matched but produced nothing because it has no FORMAT
 * and no named groups. At search time FORMAT has no default — the
 * `<stanza>::$1` default is index-time only — so this is a silent no-op in
 * Splunk, and the most likely cause is a config written with the index-time
 * default in mind.
 */
function warnSearchTimeNoFormat(run: TransformsRun, site: StanzaSite, result: TransformResult): void {
  const { stanzaName, stanza: transformStanza } = site;
  if (Object.keys(result.fields).length > 0) return;
  const has = (attr: string) => transformStanza.directives.some((d) => d.key === attr);
  if (has('FORMAT') || has('DELIMS')) return;
  // A named group that simply did not participate in this match also leaves
  // `fields` empty; that is data, not config, so stay quiet for it.
  const regex = effectiveDirective(transformStanza.directives, 'REGEX')?.value ?? '';
  if (/\(\?P?<(?![=!])/.test(regex)) return;
  run.diagnostics.report(warnKey(run, 'searchTimeNoFormat', stanzaName), {
    code: 'report-no-format',
    level: 'warning',
    message:
      `Transform "${stanzaName}" is referenced by a search-time REPORT- and its REGEX matched, but it has no ` +
      'FORMAT and no named capture groups, so it extracts nothing. At search time FORMAT has no default ' +
      `(the "${stanzaName}::$1" default applies only to index-time TRANSFORMS-). Add a FORMAT such as ` +
      'field::$1, or name the groups: (?<field>…).',
    file: 'transforms.conf',
    ...positionOfKeyOrStanza(transformStanza, 'REGEX'),
    stanza: stanzaName,
  });
}

/**
 * Note a DEST_KEY that is a valid Splunk routing key this tool does not model
 * (`_TCP_ROUTING` and friends). A key outside the documented set is not
 * reported here: the config-time lint (`lintDestKeys`) already says it has no
 * routing effect, and the router leaves the event alone for it, so a second,
 * runtime warning could only repeat or contradict that one. Fires once per stanza.
 */
function warnUnsimulatedDestKey(run: TransformsRun, site: StanzaSite, destKey: string): void {
  const { diagnostics } = run;
  const { stanzaName, stanza: transformStanza } = site;
  // Mirror the router's _MetaData:→MetaData: alias normalisation before comparing.
  const normalized = normaliseDestKey(destKey);
  if (!VALID_UNSIMULATED_DEST_KEYS.has(normalized) || !diagnostics.once(warnKey(run, 'unknownDestKey', stanzaName))) {
    return;
  }

  const line = effectiveDirective(transformStanza.directives, 'DEST_KEY')?.line ?? transformStanza.lineRange.start;
  diagnostics.push({
    code: 'dest-key-not-simulated',
    level: 'info',
    message: `DEST_KEY = ${destKey} in transform "${stanzaName}" is a valid Splunk routing key but is not simulated here — the event is shown unchanged.`,
    file: 'transforms.conf',
    line,
    stanza: stanzaName,
  });
}

/**
 * Warn when a DEST_KEY = _meta transform replaced `_meta` and so dropped indexed
 * fields an earlier transform wrote — the spec calls DEST_KEY = _meta "not
 * recommended" for exactly this reason. Fires at most once per stanza.
 */
function warnMetaReplaced(run: TransformsRun, site: StanzaSite, dropped: string[]): void {
  const { stanzaName } = site;
  if (dropped.length === 0) return;
  run.diagnostics.report(warnKey(run, 'metaReplaced', stanzaName), {
    code: 'meta-fields-dropped',
    level: 'warning',
    message:
      `DEST_KEY = _meta in transform "${stanzaName}" replaced _meta, dropping the indexed fields written before it ` +
      `(${dropped.join(', ')}). Start FORMAT with $0 to keep them, or set WRITE_META = true in place of ` +
      'DEST_KEY = _meta, which appends.',
    file: 'transforms.conf',
    ...positionOfKeyOrStanza(site.stanza, 'FORMAT'),
    stanza: stanzaName,
  });
}

/**
 * Warn when a DEST_KEY=_raw transform discards a large chunk of the event — the
 * classic footgun where FORMAT captures only part of the line and the rest is
 * lost. Fires at most once per stanza.
 */
function warnRawLoss(run: TransformsRun, site: StanzaSite, raw: { before: string; after: string }): void {
  const { stanzaName } = site;
  const origLen = raw.before.length;
  const dropped = origLen - raw.after.length;
  if (origLen === 0 || dropped <= 0 || dropped / origLen <= RAW_LOSS_THRESHOLD) return;

  run.diagnostics.report(warnKey(run, 'rawLoss', stanzaName), {
    code: 'raw-text-dropped',
    level: 'warning',
    message:
      `DEST_KEY = _raw in transform "${stanzaName}" replaced the event and dropped ${dropped} of ${origLen} characters. ` +
      'DEST_KEY = _raw overwrites the entire event with the FORMAT output — any text the REGEX does not capture and ' +
      'FORMAT does not reproduce is discarded. To keep the surrounding text, capture the whole line ' +
      '(e.g. REGEX = (.*?)(secret)(.*), FORMAT = $1XXXX$3) or use SEDCMD to substitute in place.',
    file: 'transforms.conf',
    ...positionOfKeyOrStanza(site.stanza, 'DEST_KEY'),
    stanza: stanzaName,
    count: dropped,
  });
}

// ---------------------------------------------------------------------------
// runContext.ts
// The state one pipeline run shares across its stages.
//
// `runPipeline` builds one of these and every stage reads its run state from
// it. A stage takes no optional `now` or diagnostics list of its own: a default
// of `Date.now()` or a fresh array gives a call site that drops one a silently
// different result (propslab#416). A stage keeps no "already warned" set of its
// own either, because such a set forgets between calls (propslab#418).
// ---------------------------------------------------------------------------

import type { RunStage } from './runStages';
import type { ValidationDiagnostic } from './types';

/** Anything diagnostics can be pushed into: a plain array or a collector. */
export interface DiagnosticSink {
  push(...diagnostics: ValidationDiagnostic[]): unknown;
}

/** Bounds on how much work one run does. */
export interface RunLimits {
  /** Input past this many characters is cut back to the last line break. */
  readonly maxRawChars: number;
  /**
   * The most events line breaking produces. It stops at this many, and the
   * rest of the input is dropped with a warning: a `LINE_BREAKER` that breaks
   * on every character turns a megabyte into a million events, which no caller
   * can hold, clone or render. CLONE_SOURCETYPE copies come on top of it, up
   * to `maxClones`.
   */
  readonly maxEvents: number;
  /**
   * The most CLONE_SOURCETYPE copies one run makes. A copy gets the TRANSFORMS
   * of its new sourcetype and can be copied again, so a few stanzas under
   * `[default]` multiply one event into hundreds of thousands (#86).
   */
  readonly maxClones: number;
  /**
   * Missed events a directive's no-match is analysed for (the partial-match
   * probe), per run. Later misses record `{ kind: 'not-explained' }`: each
   * analysis costs about log(atoms) regex runs, and events × non-matching
   * directives grows without bound on a large config.
   */
  readonly explanationsPerDirective: number;
  /**
   * Milliseconds the stages may run for. Past it, the stage running stops at
   * its next regex call and the stages after it do not run, with an error
   * diagnostic. Unbounded by default, so a library run gives the same result
   * on a slow machine as on a fast one: the browser app sets it below its
   * worker watchdog, and the MCP server terminates its worker instead (propslab#560).
   */
  readonly maxRunMs: number;
}

export const DEFAULT_LIMITS: RunLimits = Object.freeze({
  maxRawChars: 1_000_000,
  maxEvents: 25_000,
  maxClones: 50_000,
  explanationsPerDirective: 50,
  maxRunMs: Infinity,
});

/**
 * The run's diagnostics. `push` appends; `once` is the run-wide "already
 * reported" ledger, so a warning keyed on a stanza or field is raised once per
 * run however many events or stage calls reach it.
 */
export interface DiagnosticsCollector extends DiagnosticSink {
  push(...diagnostics: ValidationDiagnostic[]): void;
  /** True the first time `key` is seen in this run, false after. */
  once(key: string): boolean;
  /** Push `diagnostic` unless `key` was already reported in this run. */
  report(key: string, diagnostic: ValidationDiagnostic): void;
  /** Everything pushed so far, in order. */
  readonly list: readonly ValidationDiagnostic[];
  /**
   * A view that writes into this collector and shares its ledger, but drops a
   * diagnostic identical in everything a reader sees to one this view (or
   * `seed`) already holds. For stages called once per event, where a
   * config-level problem would otherwise be reported once per event.
   */
  deduplicating(seed?: readonly ValidationDiagnostic[]): DiagnosticsCollector;
}

function visibleKey(d: ValidationDiagnostic): string {
  return `${d.code}|${d.level}|${d.file}|${d.layer ?? ''}|${d.line ?? ''}|${d.directiveKey ?? ''}|${d.message}`;
}

function makeCollector(
  sink: ValidationDiagnostic[],
  keys: Set<string>,
  visible: Set<string> | undefined,
): DiagnosticsCollector {
  const collector: DiagnosticsCollector = {
    push(...diagnostics) {
      for (const d of diagnostics) {
        if (visible) {
          const key = visibleKey(d);
          if (visible.has(key)) continue;
          visible.add(key);
        }
        sink.push(d);
      }
    },
    once(key) {
      if (keys.has(key)) return false;
      keys.add(key);
      return true;
    },
    report(key, diagnostic) {
      if (collector.once(key)) collector.push(diagnostic);
    },
    get list() {
      return sink;
    },
    deduplicating(seed = []) {
      return makeCollector(sink, keys, new Set(seed.map(visibleKey)));
    },
  };
  return collector;
}

/** A collector over `sink`, which it appends to (a fresh array by default). */
export function createCollector(sink: ValidationDiagnostic[] = []): DiagnosticsCollector {
  return makeCollector(sink, new Set(), undefined);
}

/**
 * How many missed events each directive has had analysed this run. Keyed by
 * whatever identifies the directive to the reader (file, line, name).
 */
export interface ExplanationBudget {
  /** True while `directive` is under the limit, counting this call. */
  take(directive: string): boolean;
}

function createBudget(limit: number): ExplanationBudget {
  const used = new Map<string, number>();
  return {
    take(directive) {
      const n = used.get(directive) ?? 0;
      if (n >= limit) return false;
      used.set(directive, n + 1);
      return true;
    },
  };
}

/** How many CLONE_SOURCETYPE copies the run can still make. */
export interface CloneBudget {
  /** True while the run is under `limits.maxClones`, counting this call. */
  take(): boolean;
}

function createCloneBudget(limit: number): CloneBudget {
  let used = 0;
  return { take: () => used < limit && ++used > 0 };
}

/**
 * The most text the EVAL and INGEST_EVAL results of one run hold together, by
 * `valueSize`. Each result has a limit of its own (`MAX_VALUE_SIZE`), but a
 * run has thousands of events and each can hold many results (#87).
 */
export const MAX_EVAL_OUTPUT = 200_000_000;

/** What the results of EVAL and INGEST_EVAL can still take in this run. */
export interface EvalOutputBudget {
  /** Count a result of `size`; throws once the run's results pass {@link MAX_EVAL_OUTPUT}. */
  add(size: number): void;
}

function createEvalOutputBudget(): EvalOutputBudget {
  let used = 0;
  return {
    add(size) {
      if (used + size > MAX_EVAL_OUTPUT) {
        throw new Error(
          `the results of this run are larger than ${MAX_EVAL_OUTPUT.toLocaleString('en-US')} characters together, the most the simulator holds`,
        );
      }
      used += size;
    },
  };
}

/**
 * Work derived from a config object that every event of the run would
 * otherwise redo, kept for the run's length (a parsed expression, say). The
 * config objects are the same ones for every event, so they are the key; a
 * different run gets a fresh cache, so nothing outlives the config it came from.
 */
export interface RunMemo {
  /** The value `make` built for `owner` under `namespace`, built on first use. */
  get<T>(namespace: string, owner: object, make: () => T): T;
}

function createMemo(): RunMemo {
  const spaces = new Map<string, WeakMap<object, unknown>>();
  return {
    get<T>(namespace: string, owner: object, make: () => T): T {
      let space = spaces.get(namespace);
      if (!space) spaces.set(namespace, (space = new WeakMap()));
      if (space.has(owner)) return space.get(owner) as T;
      const made = make();
      space.set(owner, made);
      return made;
    },
  };
}

export interface RunContext {
  /**
   * The run's clock, in epoch ms, read once so every stage agrees on it. See
   * `PipelineOptions.now`.
   */
  readonly now: number;
  /** Keep capture spans for positional EXTRACTs. See `PipelineOptions.captureOffsets`. */
  readonly captureOffsets: boolean;
  readonly diagnostics: DiagnosticsCollector;
  readonly limits: RunLimits;
  /** The `Date.now()` time `limits.maxRunMs` runs out at. */
  readonly deadline: number;
  readonly explanations: ExplanationBudget;
  readonly evalOutput: EvalOutputBudget;
  readonly clones: CloneBudget;
  /** Per-run cache of compiled config; see {@link RunMemo}. */
  readonly memo: RunMemo;
  /** Told as each stage starts. See `PipelineOptions.onStage`. */
  readonly onStage?: (stage: RunStage, events: number) => void;
}

export interface RunContextInit {
  now: number;
  captureOffsets?: boolean;
  /** Where diagnostics go; a fresh array when omitted. */
  diagnostics?: ValidationDiagnostic[];
  limits?: Partial<RunLimits>;
  /** The deadline of the run this one replays; `limits.maxRunMs` from now otherwise. */
  deadline?: number;
  onStage?: (stage: RunStage, events: number) => void;
}

export function createRunContext(init: RunContextInit): RunContext {
  const limits = Object.freeze({ ...DEFAULT_LIMITS, ...init.limits });
  return Object.freeze({
    now: init.now,
    captureOffsets: init.captureOffsets ?? true,
    diagnostics: createCollector(init.diagnostics),
    limits,
    deadline: init.deadline ?? Date.now() + limits.maxRunMs,
    explanations: createBudget(limits.explanationsPerDirective),
    evalOutput: createEvalOutputBudget(),
    clones: createCloneBudget(limits.maxClones),
    memo: createMemo(),
    ...(init.onStage ? { onStage: init.onStage } : {}),
  });
}

/** The same run, with diagnostics going through `diagnostics` instead. */
export function withDiagnostics(ctx: RunContext, diagnostics: DiagnosticsCollector): RunContext {
  return Object.freeze({ ...ctx, diagnostics });
}

/**
 * A context for replaying stages whose output is kept but whose diagnostics
 * and no-op reasons are not: it reports nowhere and explains nothing.
 */
export function replayContext(ctx: RunContext): RunContext {
  return createRunContext({
    now: ctx.now,
    captureOffsets: false,
    limits: { ...ctx.limits, explanationsPerDirective: 0 },
    deadline: ctx.deadline,
  });
}

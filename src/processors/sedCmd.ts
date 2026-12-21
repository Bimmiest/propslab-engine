import type {
  SplunkEvent,
  ConfDirective,
  DiagnosticCode,
  DirectiveNoOp,
  RawMutation,
  ValidationDiagnostic,
} from '../types';
import { explainNoMatch, noOpDirectiveKey } from '../noOpExplainer';
import { safeRegex, validateRegex, type RegexMatch, type SplunkRegex } from '../utils/splunkRegex';
import { byClassName } from '../utils/asciiCompare';
import { changeWindow } from '../utils/changeWindow';
import { atDirective } from '../parser/provenance';
import type { RunContext, DiagnosticSink } from '../runContext';

interface SedCommand {
  /** The `s///` pattern; absent for `y///`. */
  pattern?: SplunkRegex;
  /** The `s///` replacement, expanded per match. */
  replacement: (match: RegexMatch) => string;
  global: boolean;
  /**
   * Character map for the `y///` transliterate form. When present the command
   * substitutes per character through this table rather than expanding
   * `replacement`, which has no meaning for a transliteration.
   */
  translate?: Map<string, string>;
}

/** A replacement template: literal text, or a group number (0 = whole match). */
type ReplacementPart = string | number;

/**
 * Parse a sed replacement string. The expression parser preserves backslashes
 * verbatim, so this single left-to-right pass resolves the escapes with sed's
 * semantics — not PCRE2's substitution syntax, which Splunk does not use:
 *   - `\1`..`\9`  → that capture group (empty when it did not participate)
 *   - `\0` and a bare `&` → the whole match
 *   - `\<char>`   → the escaped literal, with the backslash dropped (this covers
 *                   an escaped delimiter like `s/b/x\/y/` → `x/y`, plus `\\` → `\`
 *                   and `\&` → a literal ampersand)
 *   - `$` is an ordinary character
 */
function buildReplacement(raw: string): (match: RegexMatch) => string {
  const parts: ReplacementPart[] = [];
  let literal = '';
  const flush = () => {
    if (literal) parts.push(literal);
    literal = '';
  };
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charAt(i);
    if (c === '\\' && i + 1 < raw.length) {
      const next = raw.charAt(i + 1);
      if (next >= '0' && next <= '9') {
        flush();
        parts.push(Number(next));
      } else {
        literal += next;
      }
      i++;
      continue;
    }
    if (c === '&') {
      flush();
      parts.push(0);
      continue;
    }
    literal += c;
  }
  flush();
  return (match) => {
    let out = '';
    for (const part of parts) out += typeof part === 'string' ? part : (match[part] ?? '');
    return out;
  };
}

/**
 * A sed command is a verb followed by its delimiter, and the delimiter is any
 * character that is not alphanumeric, `_`, or whitespace.
 *
 * Testing `startsWith('s')` / `startsWith('y')` instead read ordinary prose as
 * a command: `SEDCMD-x = yes` was reported as unsimulated `y///`
 * transliteration, and `SEDCMD-x = something` was parsed as a substitution with
 * `o` for a delimiter — producing a nonsense pattern/replacement split rather
 * than "this is not a sed expression".
 */
const SED_COMMAND_RE = /^([sy])([^\w\s])/;

/** Shared shape for every diagnostic this file raises about one directive. */
function sedWarning(dir: ConfDirective | undefined, code: DiagnosticCode, message: string): ValidationDiagnostic {
  return {
    code,
    level: 'warning',
    message: `SEDCMD-${dir?.className ?? ''}: ${message}`,
    file: 'props.conf',
    ...atDirective(dir),
    directiveKey: dir?.key,
  };
}

/**
 * Resolve the escapes sed recognises inside a `y///` set. The expression parser
 * keeps backslashes verbatim so `s///` can hand them to the regex engine, but a
 * transliteration set is a literal list of characters, so they resolve here.
 */
function unescapeTranslateSet(set: string, delimiter: string): string {
  let out = '';
  for (let i = 0; i < set.length; i++) {
    const ch = set.charAt(i);
    if (ch !== '\\' || i === set.length - 1) {
      out += ch;
      continue;
    }
    const next = set.charAt(++i);
    out += next === 'n' ? '\n' : next === 't' ? '\t' : next === 'r' ? '\r' : next === delimiter ? delimiter : next;
  }
  return out;
}

/**
 * Build the `y/<from>/<to>/` transliterate form: replace every occurrence of
 * each character in `from` with the character at the same position in `to`.
 *
 * Unlike `s///` this is unconditionally global and has no flags — `y/abc/ABC/`
 * rewrites the `abc` inside `abcdef` as well as a standalone one, and leaves
 * `def` alone.
 */
function parseTransliterate(
  parts: string[],
  delimiter: string,
  dir?: ConfDirective,
  diagnostics?: DiagnosticSink,
): SedCommand | null {
  const from = Array.from(unescapeTranslateSet(parts[0] ?? '', delimiter));
  const to = Array.from(unescapeTranslateSet(parts[1] ?? '', delimiter));

  if (from.length === 0) return null;
  if (from.length !== to.length) {
    // sed itself rejects this outright, so producing a partial transliteration
    // would be inventing behaviour no implementation has.
    diagnostics?.push(
      sedWarning(
        dir,
        'sed-sets-unequal-length',
        `y/// needs both character sets to be the same length (got ${from.length} and ${to.length}), ` +
          'so the directive was ignored.',
      ),
    );
    return null;
  }

  const translate = new Map<string, string>();
  // A character repeated in the source set takes its FIRST mapping, which is
  // what sed does — later duplicates are dead entries rather than overrides.
  from.forEach((ch, i) => {
    if (!translate.has(ch)) translate.set(ch, to[i] ?? ch);
  });

  return {
    replacement: () => '',
    global: true,
    translate,
  };
}

/**
 * The fields of a sed expression after its verb and delimiter (`trimmed`
 * starts with both), split at each unescaped delimiter, and how many of them a
 * delimiter closed. Backslashes are kept verbatim, so the `s///` pattern
 * reaches the regex engine as written.
 *
 * The expression is `s<d>regex<d>replacement<d>flags`: the regex and the
 * replacement each end at a delimiter. `rest` is the text after the second
 * one: the flags, then any further commands.
 */
function splitSedFields(trimmed: string, delimiter: string): { parts: string[]; closed: number; rest: string } {
  const parts: string[] = [];
  let current = '';
  let escaped = false;

  for (let i = 2; i < trimmed.length; i++) {
    const ch = trimmed.charAt(i);
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      current += '\\';
      continue;
    }
    if (ch === delimiter) {
      parts.push(current);
      current = '';
      if (parts.length === 2) return { parts, closed: 2, rest: trimmed.slice(i + 1) };
      continue;
    }
    current += ch;
  }
  return { parts, closed: parts.length, rest: '' };
}

/** One command of a SEDCMD value, split into its fields and not compiled. */
interface SedFields {
  verb: string;
  delimiter: string;
  parts: string[];
  flags: string;
}

/**
 * The commands of a SEDCMD value, in order: props.conf.spec calls a sed script
 * a space-separated list of commands (doc-derived, with no Splunk capture).
 * Text that is no command ends the list, with a diagnostic: read as flags, it
 * hid a second masking rule and showed the data that the rule masks (#84).
 */
function splitSedCommands(value: string, dir?: ConfDirective, diagnostics?: DiagnosticSink): SedFields[] {
  const commands: SedFields[] = [];
  let text = value.trim();
  while (text) {
    const command = SED_COMMAND_RE.exec(text);
    if (!command) {
      diagnostics?.push(
        commands.length === 0
          ? sedWarning(
              dir,
              'sed-not-an-expression',
              `"${text}" is not a sed expression and was ignored. SEDCMD takes ` +
                's/<regex>/<replacement>/<flags> (any non-alphanumeric character may be the delimiter).',
            )
          : sedWarning(
              dir,
              'sed-text-ignored',
              `"${text}" is not a sed command and was ignored. Only another s/// or y/// can follow a command.`,
            ),
      );
      break;
    }

    const [, verb = 's', delimiter = '/'] = command;
    const { parts, closed, rest } = splitSedFields(text, delimiter);
    if (closed < 2) {
      diagnostics?.push(
        sedWarning(
          dir,
          'sed-delimiter-missing',
          `"${text}" is missing its closing delimiter "${delimiter}" and was ignored. ` +
            `SEDCMD takes s${delimiter}<regex>${delimiter}<replacement>${delimiter}<flags>.`,
        ),
      );
      break;
    }

    const flags = /^\S*/.exec(rest)?.[0] ?? '';
    const unknown = verb === 'y' ? flags : flags.replace(/[g\d]/g, '');
    if (unknown) {
      diagnostics?.push(
        sedWarning(
          dir,
          'sed-text-ignored',
          `"${flags}" after the last "${delimiter}" is not a flag that SEDCMD takes (g, or a number), and ` +
            `"${unknown}" was ignored. Put a space between two commands.`,
        ),
      );
    }
    commands.push({ verb, delimiter, parts, flags });
    text = rest.slice(flags.length).trim();
  }
  return commands;
}

/**
 * The regex of each `s///` command of a SEDCMD value, in order, exactly as
 * `parseSedCommands` compiles them. A `y///` transliteration has none. For
 * callers that need the patterns without compiling them (the MCP server's
 * regex-suspect list).
 */
export function sedPatterns(value: string): string[] {
  return splitSedCommands(value).flatMap(({ verb, parts }) => (verb === 'y' ? [] : [parts[0] ?? '']));
}

/** The first of {@link sedPatterns}, or null when there is none. */
export function sedPattern(value: string): string | null {
  return sedPatterns(value)[0] ?? null;
}

/**
 * Parse and compile the commands of one SEDCMD value, pushing a diagnostic for
 * anything that stops one applying; the other commands still apply. Exported
 * for static lint (the MCP validate tool), which checks every stanza's
 * SEDCMDs whether or not a sample would reach them.
 */
export function parseSedCommands(value: string, dir?: ConfDirective, diagnostics?: DiagnosticSink): SedCommand[] {
  return splitSedCommands(value, dir, diagnostics).flatMap(
    (fields) => compileSedCommand(fields, dir, diagnostics) ?? [],
  );
}

/** The first of {@link parseSedCommands}, or null when none compiles. Reports on every command. */
export function parseSedExpression(
  value: string,
  dir?: ConfDirective,
  diagnostics?: DiagnosticSink,
): SedCommand | null {
  return parseSedCommands(value, dir, diagnostics)[0] ?? null;
}

function compileSedCommand(
  { verb, delimiter, parts, flags }: SedFields,
  dir?: ConfDirective,
  diagnostics?: DiagnosticSink,
): SedCommand | null {
  if (verb === 'y') return parseTransliterate(parts, delimiter, dir, diagnostics);

  const patternStr = parts[0] ?? '';
  const replacement = buildReplacement(parts[1] ?? '');
  const isGlobal = flags.includes('g');

  // The s/.../.../N occurrence flag (replace only the Nth match) is not simulated —
  // the engine replaces the first match (or all, with g). Warn so the divergence is visible.
  if (/\d/.test(flags)) {
    diagnostics?.push(
      sedWarning(
        dir,
        'sed-flag-not-simulated',
        `the numeric occurrence flag (s/.../.../N) is not simulated — the preview replaces the ${isGlobal ? 'matches globally' : 'first match'} instead of only the Nth.`,
      ),
    );
  }

  const regex = safeRegex(patternStr);
  if (!regex) {
    // Every other regex-bearing directive already warns here (LINE_BREAKER,
    // BREAK_ONLY_BEFORE, MUST_BREAK_AFTER, EXTRACT, TRANSFORMS). SEDCMD is the
    // one most often used for masking PII, so a silent drop is the most costly
    // place to have it: the preview reads as "the pattern didn't match this
    // sample" when the truth is "the pattern never compiled".
    const reason = validateRegex(patternStr) ?? 'invalid regex';
    diagnostics?.push({
      ...sedWarning(
        dir,
        'regex-invalid',
        `the pattern (${patternStr}) does not compile (${reason}). ` +
          'The substitution was skipped, so the event is shown unmodified.',
      ),
      reason,
    });
    return null;
  }

  return {
    pattern: regex,
    replacement,
    global: isGlobal,
  };
}

export function applySedCommands(events: SplunkEvent[], directives: ConfDirective[], ctx: RunContext): SplunkEvent[] {
  const { diagnostics } = ctx;
  const sedDirectives = directives.filter((d) => d.directiveType === 'SEDCMD').sort(byClassName);

  if (sedDirectives.length === 0) return events;

  // The expressions are parsed on every call, and a call is made per clone
  // (applyCloneIndexTime), so a malformed one would warn once per event. Route
  // its parse warnings through the run's ledger, keyed by where the directive
  // is and what it says, so each is reported once per run.
  const parseSink: DiagnosticSink = {
    push: (...found) => {
      for (const d of found) {
        diagnostics.report(`SEDCMD parse|${d.file}|${d.layer ?? ''}|${d.line ?? ''}|${d.message}`, d);
      }
    },
  };
  const commands = sedDirectives.flatMap((dir) =>
    parseSedCommands(dir.value, dir, parseSink).map((cmd) => ({ ...cmd, directive: dir })),
  );

  if (commands.length === 0) return events;

  return events.map((event) => {
    let raw = event._raw;
    const traces: SplunkEvent['processingTrace'] = [];
    const mutations: RawMutation[] = [];
    // A SEDCMD that leaves _raw byte-for-byte identical is the classic silent
    // no-op: the masking rule ships, the data is not masked, and the preview
    // looks exactly like a working one.
    // Per directive: one command of a value that finds nothing is no fault when
    // another of them changes the event.
    const misses = new Map<ConfDirective, DirectiveNoOp>();
    const applied = new Set<ConfDirective>();

    for (const cmd of commands) {
      const before = raw;
      const table = cmd.translate;
      if (table) {
        let out = '';
        for (const ch of raw) out += table.get(ch) ?? ch;
        raw = out;
      } else if (cmd.pattern) {
        raw = cmd.pattern.replace(raw, cmd.replacement, cmd.global);
      }

      if (raw !== before) {
        // A global scan that stopped at a limit replaced only the matches
        // before it, and a part-masked event looks like a masked one (propslab#874).
        const limitHit = cmd.pattern?.lastError;
        if (limitHit !== undefined) {
          const { directive } = cmd;
          diagnostics.report(
            `SEDCMD limit|${directive.layer ?? ''}|${directive.line}|${directive.key}`,
            sedWarning(
              directive,
              'regex-limit-reached',
              `the scan for each match stopped at a regex limit (${limitHit}), so the substitution is incomplete: ` +
                'only the matches before the limit were replaced, and the rest of the event is unchanged.',
            ),
          );
        }
        // Each command is attributed separately: two SEDCMDs masking two
        // different fields must not collapse into one undifferentiated "masking
        // happened" note.
        applied.add(cmd.directive);
        mutations.push({
          traceIndex: event.processingTrace.length + traces.length,
          rawBefore: before,
          rawAfter: raw,
        });
        traces.push({
          processor: `SEDCMD-${cmd.directive.className ?? ''}`,
          phase: 'index-time',
          description: `Applied sed substitution`,
          ...changeWindow(before, raw),
        });
      } else {
        const limitHit = cmd.pattern?.lastError;
        const site = { directive: cmd.directive.key, file: 'props.conf' as const, line: cmd.directive.line };
        const missed: DirectiveNoOp = {
          ...site,
          phase: 'index-time',
          reason:
            limitHit !== undefined
              ? { kind: 'regex-limit', error: limitHit }
              : cmd.pattern?.test(before)
                ? // Unchanged `_raw` does not mean no match: the replacement can equal the
                  // text it replaced, and a partial-match analysis would send the user to
                  // debug a correct pattern (propslab#875).
                  { kind: 'replacement-identical' }
                : cmd.pattern
                  ? explainNoMatch(cmd.pattern.source, before, ctx.explanations.take(noOpDirectiveKey(site)))
                  : { kind: 'no-match' },
        };
        if (limitHit !== undefined || !misses.has(cmd.directive)) misses.set(cmd.directive, missed);
      }
    }

    const noOps = [...misses].filter(([dir]) => !applied.has(dir)).map(([, noOp]) => noOp);
    return {
      ...event,
      _raw: raw,
      processingTrace: [...event.processingTrace, ...traces],
      rawMutations: [...(event.rawMutations ?? []), ...mutations],
      ...(noOps.length > 0 ? { noOps: [...(event.noOps ?? []), ...noOps] } : {}),
    };
  });
}

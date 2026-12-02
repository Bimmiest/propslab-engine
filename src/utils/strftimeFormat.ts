// ---------------------------------------------------------------------------
// Formatting (the inverse of the parsing in strftime.ts), shared by eval strftime() and
// the editor's TIME_FORMAT preview. See https://github.com/Bimmiest/propslab/blob/main/docs/adr/0003-one-strftime-directive-table.md.
// ---------------------------------------------------------------------------

import { DIRECTIVE_MAP, directiveAt, expandComposites } from './strftimeDirectives';

/**
 * Format a Date with a Splunk strftime string. Uses the time zone of the host
 * (the browser, or the MCP server process), because a run has no zone input and
 * Splunk's user time zone setting is not modelled. docs/fidelity.md, "Time zone
 * of `strftime()`", gives the divergence (propslab#877). Renders every specifier the parser reads, from the same table; anything
 * else is left as literal text, which unsupportedSpecifiers flags. `dialect`
 * says whose reading a directive takes where TIME_FORMAT and eval's
 * `strftime()` differ (`%l`).
 */
export function formatStrftime(date: Date, format: string, dialect: 'TIME_FORMAT' | 'eval' = 'TIME_FORMAT'): string {
  // An epoch outside the Date range yields an Invalid Date, whose accessors all
  // return NaN — %F would render "NaN-NaN-NaN", and the %b/%B/%a/%A name lookups
  // would index their table with NaN. Reject it deliberately, so the error names
  // the function that caused it — and so every accessor past this point is
  // known to be in its documented range.
  if (Number.isNaN(date.getTime())) {
    throw new Error('strftime(): timestamp is out of range');
  }

  const expanded = expandComposites(format);
  let out = '';
  let i = 0;
  while (i < expanded.length) {
    if (expanded[i] === '%') {
      const directive = directiveAt(expanded, i);
      if (directive) {
        const render = (dialect === 'eval' ? directive.meta.evalFormat : undefined) ?? directive.meta.format;
        out += render(date);
        i += directive.spec.length;
        continue;
      }
      if (expanded.slice(i, i + 2) === '%%') {
        out += '%';
        i += 2;
        continue;
      }
    }
    out += expanded.charAt(i);
    i += 1;
  }
  return out;
}

/**
 * strftime specifiers this simulator understands, derived from the parsing
 * table rather than restated — a specifier added to one and forgotten in
 * the other would make the editor confidently flag a working format.
 */
export function supportedSpecifiers(): Set<string> {
  // Expanded before lookup rather than carried in the table, plus the escape.
  return new Set([...Object.keys(DIRECTIVE_MAP), '%T', '%F', '%%']);
}

/** A specifier in a TIME_FORMAT, where it sits, and whether this simulator implements it. */
export interface FormatSpecifier {
  specifier: string;
  index: number;
  supported: boolean;
}

/**
 * Every specifier in a TIME_FORMAT, in order, tokenised as parsing and
 * formatting read it: table directives longest first, and the composites %T
 * and %F and the %% escape whole. The Timestamp tab's breakdown reads a format
 * with this, so it names the same tokens the parser does.
 */
export function formatSpecifiers(format: string): FormatSpecifier[] {
  const found: FormatSpecifier[] = [];

  let i = 0;
  while (i < format.length) {
    if (format[i] !== '%') {
      i += 1;
      continue;
    }

    const directive = directiveAt(format, i);
    if (directive) {
      found.push({ specifier: directive.spec, index: i, supported: true });
      i += directive.spec.length;
      continue;
    }

    const two = format.slice(i, i + 2);
    if (two === '%%' || two === '%T' || two === '%F') {
      found.push({ specifier: two, index: i, supported: true });
      i += 2;
      continue;
    }
    if (two.length < 2) {
      found.push({ specifier: '%', index: i, supported: false });
      break;
    }
    // An unknown width, e.g. %0N, is reported whole rather than as `%0`.
    const specifier = /^%\dN/.exec(format.slice(i, i + 3))?.[0] ?? two;
    found.push({ specifier, index: i, supported: false });
    i += specifier.length;
  }

  return found;
}

/**
 * Specifiers in a TIME_FORMAT that this simulator does not implement, with the
 * offset each sits at. A `%` followed by nothing recognisable is reported too:
 * `%Y-%m-%d %H:%i` is a real mistake (`%i` is MySQL, not strftime) and silently
 * matching the literal `i` is how it survives to production.
 */
export function unsupportedSpecifiers(format: string): { specifier: string; index: number }[] {
  return formatSpecifiers(format)
    .filter((s) => !s.supported)
    .map(({ specifier, index }) => ({ specifier, index }));
}

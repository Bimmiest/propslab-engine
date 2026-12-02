// The names of a structured header, and the lines that carry data, as the
// delimited reader and the w3c reader both read them.

/**
 * A comma-separated list of names, each optionally double-quoted. Empty entries
 * are dropped unless `positional`, where each entry names a column and an empty
 * one leaves its column unnamed.
 */
export function parseNameList(raw: string, positional = false): string[] {
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const name = part
      .trim()
      .replace(/^"(.*)"$/, '$1')
      .trim();
    if (name || positional) out.push(name);
  }
  return out;
}

/** True for a line that carries data — not blank, not a `#` comment/directive. */
export function isContentLine(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.length > 0 && !trimmed.startsWith('#');
}

/**
 * Normalise a structured-header token into the field name Splunk indexes.
 *
 * Splunk's structured-header processor replaces every character that is not
 * alphanumeric or `_` (props.conf.spec, `HEADER_FIELD_ACCEPTABLE_SPECIAL_CHARACTERS`),
 * and strips the leading underscores it reserves for internal fields, so a
 * W3C/IIS log's `cs-uri-stem` is indexed as `cs_uri_stem`.
 *
 * `acceptable` is HEADER_FIELD_ACCEPTABLE_SPECIAL_CHARACTERS: characters that
 * survive cleaning. The spec's wording exempts a space by default too; this
 * still replaces it: nothing observed settles the point, and changing every
 * spaced header name on a doc reading alone risks a confident wrong answer.
 * Naming a space in the attribute keeps it.
 */
export function sanitizeHeaderName(name: string, acceptable = ''): string {
  let out = '';
  for (const ch of name) out += /[A-Za-z0-9_]/.test(ch) || acceptable.includes(ch) ? ch : '_';
  return out.replace(/^_+/, '');
}

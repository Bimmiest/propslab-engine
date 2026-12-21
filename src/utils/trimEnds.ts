/**
 * `text` without the leading and trailing characters that `chars` holds.
 *
 * A scan from each end, not `/[...]+$/`: a JS regex tries that pattern again
 * from each character of a run that does not reach the end, so one long run of
 * spaces inside a value costs the square of its length, and no deadline stops
 * a JS regex (#88).
 */
export function trimEnds(text: string, chars: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && chars.includes(text.charAt(start))) start++;
  while (end > start && chars.includes(text.charAt(end - 1))) end--;
  return text.slice(start, end);
}

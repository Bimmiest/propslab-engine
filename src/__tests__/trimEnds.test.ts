import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { runPipeline } from '../pipeline';
import { fcSeed } from '../test/fcSeed';
import { trimEnds } from '../utils/trimEnds';

fc.configureGlobal({ seed: fcSeed(88), numRuns: 1000 });

describe('trimEnds (#88)', () => {
  const units = fc.array(fc.constantFrom(' ', '\t', '\n', '\v', '\f', '\r', '\u00a0', 'a', 'é'), { maxLength: 12 });

  it('trims what the regexes it replaced trimmed, and nothing else', async () => {
    await fc.assert(
      fc.property(units, (parts) => {
        const text = parts.join('');
        expect(trimEnds(text, ' ')).toBe(text.replace(/^ +| +$/g, ''));
        expect(trimEnds(text, ' \t\n\v\f\r')).toBe(text.replace(/^[ \t\n\v\f\r]+/, '').replace(/[ \t\n\v\f\r]+$/, ''));
      }),
    );
  });

  const run = (raw: string, props: string) =>
    runPipeline(
      raw,
      { index: 'main', host: 'h', source: '/log', sourcetype: 'st' },
      `[st]\nSHOULD_LINEMERGE = false\nTRUNCATE = 0\nMAX_TIMESTAMP_LOOKAHEAD = 10\n${props}`,
      '',
      { perEventPipeline: false, captureOffsets: false, now: Date.UTC(2026, 8, 1) },
    ).result.events;

  // No stopwatch (propslab#507): a quadratic trim of this input cannot finish
  // inside the test's timeout.
  it('answers on a long run of spaces inside the value of an EXTRACT', () => {
    const value = `x${' '.repeat(900_000)}y`;
    expect(run(`a="${value}"`, 'KV_MODE = none\nEXTRACT-a = a="(?<a>[^"]*)"\n')[0]?.fields['a']).toBe(value);
  });

  // KV_MODE reads 10,240 characters of an event, so the input is many events.
  it('answers on a long run of spaces inside a value of KV_MODE in each event', () => {
    const value = `x${' '.repeat(9_900)}y`;
    const events = run(`a="${value}"\n`.repeat(100), 'KV_MODE = auto\n');
    expect(events).toHaveLength(100);
    expect(events.every((e) => e.fields['a'] === value)).toBe(true);
  });
});

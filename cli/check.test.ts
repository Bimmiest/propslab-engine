import { describe, expect, it } from 'vitest';
import { run } from './check';

const FILES: Record<string, string> = {
  'app.log': '2026-08-15T10:00:00Z user=alice action=login\n2026-08-15T10:00:05Z user=bob action=logout\n',
  'empty.log': '\n',
  'good.conf':
    '[app]\nSHOULD_LINEMERGE = false\nTIME_FORMAT = %Y-%m-%dT%H:%M:%SZ\nTZ = UTC\nEXTRACT-user = user=(?<user>\\w+)\n',
  'bad-regex.conf': '[app]\nSHOULD_LINEMERGE = false\nEXTRACT-user = user=(?<user>\\w+\n',
  'misspelled.conf': '[app]\nSHOULD_LINEMERGE = false\nTIME_FROMAT = %Y\n',
  'missing-transform.conf': '[app]\nSHOULD_LINEMERGE = false\nTRANSFORMS-x = nowhere\n',
  'default-only.conf': '[default]\nSHOULD_LINEMERGE = false\n',
  'uses-transform.conf': '[app]\nSHOULD_LINEMERGE = false\nREPORT-action = action\n',
  'transforms.conf': '[action]\nREGEX = action=(\\w+)\nFORMAT = action::$1\n',
  'right.json': JSON.stringify({
    events: 2,
    checks: [{ event: 2, time: '2026-08-15T10:00:05Z', fields: { user: 'bob' } }],
  }),
  'wrong.json': JSON.stringify({
    events: 3,
    checks: [{ event: 1, time: '2026-08-15T11:00:00Z', fields: { user: 'bob', toString: 'x' } }, { event: 9 }],
  }),
  'action.json': JSON.stringify({ checks: [{ event: 1, fields: { action: 'login' } }] }),
  'text.json': 'not json',
};

function readFile(path: string): string {
  const text = FILES[path];
  if (text === undefined) throw new Error('ENOENT');
  return text;
}

function check(props: string, ...more: string[]) {
  const argv = ['check', '--props', props, '--sourcetype', 'app', '--now', '2026-09-01T00:00:00Z', ...more, 'app.log'];
  return run(argv, readFile);
}

describe('propslab check', () => {
  it('passes a config with no problem', () => {
    expect(check('good.conf')).toEqual({ exitCode: 0, stdout: 'app.log: ok, 2 events\n', stderr: '' });
  });

  it.each([
    ['a pattern that does not compile', 'bad-regex.conf', 'regex-invalid', 3],
    ['a misspelled attribute', 'misspelled.conf', 'directive-misspelled', 3],
    ['a transform that is not there', 'missing-transform.conf', 'transform-not-found', 3],
  ])('fails on %s, and says where it is', (_what, props, code, line) => {
    const { exitCode, stdout } = check(props);
    expect(exitCode).toBe(1);
    expect(stdout).toContain(`${props}:${line}: `);
    expect(stdout).toContain(`[${code}]`);
  });

  it('lets a warning pass with --fail-on error, and still writes it', () => {
    const { exitCode, stdout } = check('misspelled.conf', '--fail-on', 'error');
    expect(exitCode).toBe(0);
    expect(stdout).toContain('[directive-misspelled]');
    expect(check('missing-transform.conf', '--fail-on', 'error').exitCode).toBe(1);
  });

  it('lets only the allowed code pass', () => {
    expect(check('misspelled.conf', '--allow', 'directive-misspelled').exitCode).toBe(0);
    expect(check('misspelled.conf', '--allow', 'regex-invalid').exitCode).toBe(1);
  });

  it('fails when no stanza other than [default] matches the sample', () => {
    const { exitCode, stdout } = check('default-only.conf');
    expect(exitCode).toBe(1);
    expect(stdout).toContain('no stanza of default-only.conf matches the sourcetype app');
  });

  it('reads the transforms.conf', () => {
    expect(check('uses-transform.conf', '--transforms', 'transforms.conf', '--expect', 'action.json')).toMatchObject({
      exitCode: 0,
    });
  });

  it('compares the events with the expected ones', () => {
    expect(check('good.conf', '--expect', 'right.json').exitCode).toBe(0);
    const { exitCode, stdout } = check('good.conf', '--expect', 'wrong.json', '--json');
    expect(exitCode).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({
      ok: false,
      failures: [
        'expected 3 events, got 2',
        'event 1: expected the time 2026-08-15T11:00:00Z, got 2026-08-15T10:00:00.000Z',
        'event 1: expected user = "bob", got "alice"',
        'event 1: expected toString = "x", got no such field',
        'event 9: the sample has 2 events',
      ],
    });
  });

  it('writes the events and the diagnostics as JSON', () => {
    const { stdout } = check('misspelled.conf', '--json');
    expect(JSON.parse(stdout)).toMatchObject({
      ok: false,
      diagnostics: [{ code: 'directive-misspelled', line: 3 }],
      events: [{ metadata: { sourcetype: 'app', source: 'app.log', host: 'localhost', index: 'main' } }, {}],
    });
  });

  it('writes the usage', () => {
    expect(run(['--help'], readFile)).toMatchObject({ exitCode: 0, stderr: '' });
  });
});

describe('a wrong argument or file', () => {
  const REQUIRED = ['check', '--props', 'good.conf', '--sourcetype', 'app'];

  it.each([
    ['no command', []],
    ['another command', ['lint', 'app.log']],
    ['no sample', REQUIRED],
    ['two samples', [...REQUIRED, 'app.log', 'app.log']],
    ['no props.conf', ['check', '--sourcetype', 'app', 'app.log']],
    ['no sourcetype', ['check', '--props', 'good.conf', 'app.log']],
    ['an unknown option', [...REQUIRED, '--wat', 'app.log']],
    ['an unknown level', [...REQUIRED, '--fail-on', 'info', 'app.log']],
    ['an unknown code', [...REQUIRED, '--allow', 'nope', 'app.log']],
    ['a wrong time', [...REQUIRED, '--now', 'yesterday', 'app.log']],
    ['a file that is not there', [...REQUIRED, 'gone.log']],
    ['an empty sample', [...REQUIRED, 'empty.log']],
    ['expectations that are not JSON', [...REQUIRED, '--expect', 'text.json', 'app.log']],
  ])('gives exit code 2 for %s', (_what, argv) => {
    const { exitCode, stdout, stderr } = run(argv, readFile);
    expect({ exitCode, stdout }).toEqual({ exitCode: 2, stdout: '' });
    expect(stderr).toMatch(/^propslab: /);
  });

  it.each([
    ['not an object', []],
    ['an unknown key', { event: 2 }],
    ['a count that is not a number', { events: '2' }],
    ['checks that are not a list', { checks: {} }],
    ['a check that is not an object', { checks: [1] }],
    ['a check with an unknown key', { checks: [{ event: 1, feilds: {} }] }],
    ['an event number below 1', { checks: [{ event: 0 }] }],
    ['a time that is not a time', { checks: [{ event: 1, time: 'noon' }] }],
    ['fields that are not an object', { checks: [{ event: 1, fields: [] }] }],
    ['a field that is not text', { checks: [{ event: 1, fields: { status: 200 } }] }],
  ])('refuses expectations with %s', (_what, expectations) => {
    const outcome = run([...REQUIRED, '--expect', 'e.json', 'app.log'], (path) =>
      path === 'e.json' ? JSON.stringify(expectations) : readFile(path),
    );
    expect(outcome.exitCode).toBe(2);
  });
});

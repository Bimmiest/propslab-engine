// What `propslab check` does, apart from the process: it takes the arguments
// and a way to read a file, and gives the text and the exit code. main.ts
// connects it to the process, so a test needs no child process.
import { parseArgs } from 'node:util';
import {
  type DiagnosticCode,
  DIAGNOSTIC_CODES,
  type EventMetadata,
  getField,
  matchStanzas,
  parseConf,
  type ProcessingResult,
  runPipeline,
  type ValidationDiagnostic,
} from '../src/index';

export const USAGE = `Usage: propslab check --props <props.conf> --sourcetype <name> [options] <sample.log>

Runs a sample log through a props.conf as Splunk does, and fails when the
config has a problem or the result is not the expected one.

  --props <file>        The props.conf to check
  --transforms <file>   The transforms.conf that it uses
  --sourcetype <name>   The sourcetype of the sample
  --source <path>       The source of the sample (default: the path of the sample)
  --host <name>         The host of the sample (default: localhost)
  --index <name>        The index of the sample (default: main)
  --expect <file>       A JSON file with the expected events
  --now <time>          The current time of the run, in ISO 8601 (default: the clock)
  --fail-on <level>     The lowest level that fails: warning (default) or error
  --allow <code>        A diagnostic code that does not fail. Can be repeated
  --json                Write the result as JSON
  --help                Write this text

Exit codes: 0 no problem, 1 a problem, 2 a wrong argument or file.
`;

export interface CheckOutcome {
  exitCode: 0 | 1 | 2;
  stdout: string;
  stderr: string;
}

interface ExpectedEvent {
  /** The number of the event, from 1. */
  event: number;
  time?: string;
  fields?: Record<string, string | string[]>;
}

interface Expectations {
  events?: number;
  checks?: ExpectedEvent[];
}

/** A wrong argument or file: the message goes to the user, with no stack. */
class UsageError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Refuses a key that the format does not have: a misspelled one would check nothing. */
function refuseUnknownKeys(value: Record<string, unknown>, known: string[], where: string): void {
  const unknown = Object.keys(value).find((key) => !known.includes(key));
  if (unknown !== undefined) throw new UsageError(`${where} has the unknown key "${unknown}".`);
}

function isFieldValue(value: unknown): value is string | string[] {
  return typeof value === 'string' || (Array.isArray(value) && value.every((item) => typeof item === 'string'));
}

function readExpectedEvent(value: unknown, where: string): ExpectedEvent {
  if (!isRecord(value)) throw new UsageError(`${where} is not an object.`);
  refuseUnknownKeys(value, ['event', 'time', 'fields'], where);
  const { event, time, fields } = value;
  if (typeof event !== 'number' || !Number.isInteger(event) || event < 1) {
    throw new UsageError(`${where} needs "event", the number of an event from 1.`);
  }
  if (time !== undefined && (typeof time !== 'string' || Number.isNaN(Date.parse(time)))) {
    throw new UsageError(`${where} has a "time" that is not an ISO 8601 time.`);
  }
  const expected: ExpectedEvent = { event };
  if (time !== undefined) expected.time = time;
  if (fields !== undefined) {
    if (!isRecord(fields)) throw new UsageError(`${where} has "fields" that is not an object.`);
    expected.fields = Object.fromEntries(
      Object.entries(fields).map(([name, field]) => {
        if (!isFieldValue(field)) {
          throw new UsageError(`${where} has the field "${name}", which is not a string or a list of strings.`);
        }
        return [name, field];
      }),
    );
  }
  return expected;
}

function readExpectations(text: string, path: string): Expectations {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new UsageError(`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(value)) throw new UsageError(`${path} is not a JSON object.`);
  refuseUnknownKeys(value, ['events', 'checks'], path);
  const { events, checks } = value;
  const expected: Expectations = {};
  if (events !== undefined) {
    if (typeof events !== 'number' || !Number.isInteger(events) || events < 0) {
      throw new UsageError(`${path} has "events" that is not a number of events.`);
    }
    expected.events = events;
  }
  if (checks !== undefined) {
    if (!Array.isArray(checks)) throw new UsageError(`${path} has "checks" that is not a list.`);
    expected.checks = checks.map((check, i) => readExpectedEvent(check, `${path}, check ${i + 1}`));
  }
  return expected;
}

/** Each difference between the events and the expected ones, as a sentence. */
function differences(result: ProcessingResult, expected: Expectations): string[] {
  const found: string[] = [];
  if (expected.events !== undefined && expected.events !== result.eventCount) {
    found.push(`expected ${expected.events} events, got ${result.eventCount}`);
  }
  for (const check of expected.checks ?? []) {
    const event = result.events[check.event - 1];
    if (!event) {
      found.push(`event ${check.event}: the sample has ${result.eventCount} events`);
      continue;
    }
    if (check.time !== undefined && event._time?.getTime() !== Date.parse(check.time)) {
      found.push(`event ${check.event}: expected the time ${check.time}, got ${event._time?.toISOString() ?? 'none'}`);
    }
    for (const [name, want] of Object.entries(check.fields ?? {})) {
      const got = getField(event.fields, name);
      if (JSON.stringify(got) !== JSON.stringify(want)) {
        const shown = got === undefined ? 'no such field' : JSON.stringify(got);
        found.push(`event ${check.event}: expected ${name} = ${JSON.stringify(want)}, got ${shown}`);
      }
    }
  }
  return found;
}

function isDiagnosticCode(code: string): code is DiagnosticCode {
  return (DIAGNOSTIC_CODES as readonly string[]).includes(code);
}

function readArguments(argv: string[]) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        props: { type: 'string' },
        transforms: { type: 'string' },
        sourcetype: { type: 'string' },
        source: { type: 'string' },
        host: { type: 'string', default: 'localhost' },
        index: { type: 'string', default: 'main' },
        expect: { type: 'string' },
        now: { type: 'string' },
        'fail-on': { type: 'string', default: 'warning' },
        allow: { type: 'string', multiple: true, default: [] },
        json: { type: 'boolean', default: false },
      },
    });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  const [command, sample, ...rest] = positionals;
  if (command !== 'check') throw new UsageError(`The command is "check", not "${command ?? ''}".`);
  if (sample === undefined || rest.length > 0) throw new UsageError('Give one sample log.');
  if (values.props === undefined) throw new UsageError('Give the props.conf with --props.');
  if (values.sourcetype === undefined) throw new UsageError('Give the sourcetype of the sample with --sourcetype.');
  const failOn = values['fail-on'];
  if (failOn !== 'warning' && failOn !== 'error') throw new UsageError('--fail-on is "warning" or "error".');
  const unknown = values.allow.find((code) => !isDiagnosticCode(code));
  if (unknown !== undefined) throw new UsageError(`--allow has the unknown code "${unknown}".`);
  const now = values.now === undefined ? Date.now() : Date.parse(values.now);
  if (Number.isNaN(now)) throw new UsageError('--now is not an ISO 8601 time.');
  const metadata: EventMetadata = {
    index: values.index,
    host: values.host,
    source: values.source ?? sample,
    sourcetype: values.sourcetype,
  };
  return { ...values, props: values.props, sample, failOn, now, metadata };
}

function describe(diagnostic: ValidationDiagnostic, paths: Record<ValidationDiagnostic['file'], string>): string {
  const place = [paths[diagnostic.file], diagnostic.line].filter((part) => part !== undefined).join(':');
  return `${place}: ${diagnostic.level}: ${diagnostic.message} [${diagnostic.code}]`;
}

function check(argv: string[], readFile: (path: string) => string): CheckOutcome {
  const args = readArguments(argv);
  const read = (path: string): string => {
    try {
      return readFile(path);
    } catch (error) {
      throw new UsageError(`Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const raw = read(args.sample);
  if (!raw.trim()) throw new UsageError(`${args.sample} is empty, so there is nothing to check.`);
  const props = read(args.props);
  const transforms = args.transforms === undefined ? '' : read(args.transforms);
  const expected = args.expect === undefined ? {} : readExpectations(read(args.expect), args.expect);

  const { result, diagnostics } = runPipeline(raw, args.metadata, props, transforms, {
    now: args.now,
    perEventPipeline: true,
    captureOffsets: false,
  });

  const failures = differences(result, expected);
  // Without this, a wrong --sourcetype checks nothing and passes.
  const matched = matchStanzas(parseConf(props, 'props.conf').stanzas, args.metadata);
  if (!matched.some((stanza) => stanza.type !== 'default')) {
    failures.unshift(`no stanza of ${args.props} matches the sourcetype ${args.metadata.sourcetype}`);
  }

  const fails = ({ level, code }: ValidationDiagnostic): boolean =>
    (level === 'error' || (level === 'warning' && args.failOn === 'warning')) && !args.allow.includes(code);
  const ok = failures.length === 0 && !diagnostics.some(fails);
  const exitCode = ok ? 0 : 1;

  if (args.json) {
    const events = result.events.map(({ _raw, _time, fields, metadata }) => ({ _raw, _time, fields, metadata }));
    return {
      exitCode,
      stdout: `${JSON.stringify({ ok, failures, diagnostics, events }, null, 2)}\n`,
      stderr: '',
    };
  }
  const paths = { 'props.conf': args.props, 'transforms.conf': args.transforms ?? 'transforms.conf', raw: args.sample };
  const lines = [
    ...diagnostics.map((diagnostic) => describe(diagnostic, paths)),
    ...failures.map((failure) => `${args.sample}: error: ${failure}`),
    `${args.sample}: ${ok ? 'ok' : 'failed'}, ${result.eventCount} events`,
  ];
  return { exitCode, stdout: `${lines.join('\n')}\n`, stderr: '' };
}

/** Runs the command line `argv`, without the names of Node and the script. */
export function run(argv: string[], readFile: (path: string) => string): CheckOutcome {
  if (argv.includes('--help')) return { exitCode: 0, stdout: USAGE, stderr: '' };
  try {
    return check(argv, readFile);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    return { exitCode: 2, stdout: '', stderr: `propslab: ${error.message}\nRun "propslab --help" for the usage.\n` };
  }
}

// The entry of the `propslab` command. The build puts pcre2.wasm next to it
// (vite.cli.config.ts).
import { readFileSync } from 'node:fs';
import { initRegexEngineSync } from '../src/index';
import { run } from './check';

initRegexEngineSync(readFileSync(new URL('./pcre2.wasm', import.meta.url)));
const { exitCode, stdout, stderr } = run(process.argv.slice(2), (path) => readFileSync(path, 'utf8'));
process.stdout.write(stdout);
process.stderr.write(stderr);
// Not process.exit(): it can cut a long output that goes to a pipe.
process.exitCode = exitCode;

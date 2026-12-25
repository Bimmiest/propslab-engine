// ---------------------------------------------------------------------------
// pack-cli.mjs
//
// Makes the release tarball of the `propslab` command (ADR 0009) from the build
// in dist/: the bundle, a manifest with no dependencies, the guide, and the
// licences and notices of what the bundle holds, which is this engine and
// pcre2-wasm-utf16. `npm pack` writes it, so that npm and npx install it from
// its URL.
//
//   node scripts/pack-cli.mjs [out-dir]      (default: the cwd)
//
// Build first: `npm run build:cli`.
// ---------------------------------------------------------------------------

import { execSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { orExit } from './lib/orExit.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const regexEngine = dirname(createRequire(import.meta.url).resolve('pcre2-wasm-utf16/pcre2.wasm'));
const out = resolve(process.argv[2] ?? '.');
const stage = mkdtempSync(join(tmpdir(), 'propslab-cli-'));

try {
  orExit(
    () => {
      for (const file of ['propslab.js', 'pcre2.wasm']) copyFileSync(join(root, 'dist', file), join(stage, file));
    },
    `The build is not in ${join(root, 'dist')}. Run \`npm run build:cli\` first.`,
  );
  for (const file of ['LICENSE', 'LICENSE-OCSF', 'NOTICE']) copyFileSync(join(root, file), join(stage, file));
  mkdirSync(join(stage, 'pcre2-wasm-utf16'));
  for (const file of ['LICENSE', 'LICENCE-PCRE2.md', 'NOTICE']) {
    copyFileSync(join(regexEngine, file), join(stage, 'pcre2-wasm-utf16', file));
  }
  copyFileSync(join(root, 'docs', 'cli.md'), join(stage, 'README.md'));

  const { version, repository, license } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const manifest = {
    name: 'propslab',
    version,
    description: 'Checks a Splunk props.conf and transforms.conf against a sample log.',
    license: `${license} AND Apache-2.0 AND BSD-3-Clause WITH PCRE2-exception`,
    repository,
    type: 'module',
    bin: { propslab: 'propslab.js' },
    // parseArgs, and the syntax that vite.cli.config.ts builds for.
    engines: { node: '>=22' },
  };
  writeFileSync(join(stage, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  // The command is fixed text: a path in it would be shell syntax, so the
  // tarball is packed in the stage and then copied to `out`.
  const packed = execSync('npm pack --json --loglevel=error', {
    cwd: stage,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const [{ filename }] = Object.values(JSON.parse(packed));
  mkdirSync(out, { recursive: true });
  copyFileSync(join(stage, filename), join(out, filename));
  console.log(join(out, filename));
} finally {
  rmSync(stage, { recursive: true, force: true });
}

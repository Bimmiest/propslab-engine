// ---------------------------------------------------------------------------
// check-cli-tarball.mjs
//
// Proves that the release tarball of the `propslab` command works as a user
// gets it (ADR 0009): it names no dependency, and the command in it runs with
// nothing installed, passes a correct config and fails a wrong one.
//
//   node scripts/check-cli-tarball.mjs <path of the .tgz>
// ---------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const tarball = resolve(process.argv[2] ?? '');
const dir = mkdtempSync(join(tmpdir(), 'propslab-cli-check-'));

try {
  execFileSync('tar', ['-xzf', tarball, '-C', dir]);
  const manifest = JSON.parse(readFileSync(join(dir, 'package', 'package.json'), 'utf8'));
  assert.equal(manifest.dependencies, undefined);

  writeFileSync(join(dir, 'app.log'), 'user=alice action=login\n');
  writeFileSync(join(dir, 'good.conf'), '[app]\nDATETIME_CONFIG = CURRENT\nEXTRACT-user = user=(?<user>\\w+)\n');
  writeFileSync(join(dir, 'bad.conf'), '[app]\nDATETIME_CONFIG = CURRENT\nEXTRACT-user = user=(?<user>\\w+\n');
  writeFileSync(join(dir, 'expect.json'), '{"events": 1, "checks": [{"event": 1, "fields": {"user": "alice"}}]}');
  const check = (props) =>
    spawnSync(
      process.execPath,
      [
        join(dir, 'package', manifest.bin.propslab),
        ...['check', '--props', props, '--sourcetype', 'app', '--expect', 'expect.json', 'app.log'],
      ],
      { cwd: dir, encoding: 'utf8', timeout: 60_000 },
    );

  const good = check('good.conf');
  assert.equal(good.status, 0, `${good.stdout}${good.stderr}`);
  const bad = check('bad.conf');
  assert.equal(bad.status, 1, `${bad.stdout}${bad.stderr}`);
  assert.match(bad.stdout, /bad\.conf:3: .*\[regex-invalid\]/);
  console.log(`${tarball}: OK, version ${manifest.version}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

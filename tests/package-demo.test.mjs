import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('a refused Pages destination preserves the standalone demo and a clean retry builds both', t => {
  const root = mkdtempSync(join(tmpdir(), 'delayedbuy-package-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const standalone = join(root, 'demo.html');
  const pages = join(root, 'site');
  mkdirSync(pages);
  writeFileSync(standalone, 'Previous release');
  const receipt = join(pages, 'receipt');
  writeFileSync(receipt, 'Previous receipt');
  const run = () => spawnSync('python3', ['scripts/package_demo.py', '--standalone', standalone, '--pages', pages],
    { encoding: 'utf8' });
  const refused = run();
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /empty staging directory/);
  assert.ok(readFileSync(standalone, 'utf8') === 'Previous release', 'the previous release was overwritten');
  assert.equal(readFileSync(receipt, 'utf8'), 'Previous receipt');
  assert.deepEqual(readdirSync(pages), ['receipt']);
  rmSync(receipt);
  const accepted = run();
  assert.equal(accepted.status, 0, accepted.stderr);
  // A byte diff of two stale bundles can exhaust memory, so report the fix instead.
  for (const release of ['docs/index.html', 'downloads/delayedbuy-demo.html'])
    assert.ok(readFileSync(standalone).equals(readFileSync(release)), release + ' is stale. Run: npm run build');
  assert.ok(readFileSync(join(pages, 'index.html')).equals(readFileSync('index.html')));
});

test('a failed standalone publication rolls back only the newly staged Pages files', t => {
  const root = mkdtempSync(join(tmpdir(), 'delayedbuy-package-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'existing-directory');
  const pages = join(root, 'empty-staging');
  mkdirSync(directory);
  mkdirSync(pages);
  writeFileSync(join(directory, 'existing-file'), 'Keep');
  const run = spawnSync('python3', ['scripts/package_demo.py', '--standalone', directory, '--pages', pages],
    { encoding: 'utf8' });
  assert.notEqual(run.status, 0);
  assert.equal(readFileSync(join(directory, 'existing-file'), 'utf8'), 'Keep');
  assert.deepEqual(readdirSync(pages), []);
});

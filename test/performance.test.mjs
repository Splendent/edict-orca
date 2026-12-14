import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { measure, report } from '../src/performance.mjs';
import { runOrca } from '../src/orca.mjs';

function temp(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'edict-perf-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test('perf filters runs, counts failures and never stores raw CLI values', t => {
  const home = temp(t);
  const cli = fileURLToPath(new URL('../bin/edict.mjs', import.meta.url));
  const invoke = (args, profile = '1') => spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, EDICT_HOME: home, EDICT_PROFILE: profile }, encoding: 'utf8'
  });
  const args = ['work', 'secret-subcommand', '--run', 'secret-run', '--session', 'secret-session', '--work', 'secret-work'];
  assert.equal(invoke(args, '0').status, 1);
  assert.equal(fs.existsSync(path.join(home, 'performance')), false);
  assert.equal(invoke(args).status, 1);
  const data = JSON.parse(invoke(['perf', '--run', 'secret-run']).stdout);
  assert.equal(data.commands[0].failures, 1);
  assert.equal(data.commands[0].command, 'work');
  const dir = path.join(home, 'performance');
  const logs = fs.readdirSync(dir, { recursive: true }).filter(x => x.endsWith('.jsonl'));
  assert.equal(logs.length, 1);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, logs[0]), 'utf8'), /secret/);
});

test('timing records the native exit status, skips broken lines and expires only owned logs', async t => {
  const home = temp(t), dir = path.join(home, 'performance', '2000-01-01T00');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'edict-123.jsonl'), 'expired');
  fs.writeFileSync(path.join(dir, 'other.jsonl'), 'keep');
  await measure(home, 'sync', { run: 'private' }, () => {
    runOrca(process.execPath, ['-e', 'process.exit(7)']);
    return 1;
  });
  assert.deepEqual(fs.readdirSync(dir), ['other.jsonl']);
  const root = path.dirname(dir);
  const file = path.join(root, fs.readdirSync(root, { recursive: true }).find(f => f.endsWith('edict-' + process.pid + '.jsonl')));
  const row = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(row.orca[0].exit, 7);
  assert.ok(row.orca[0].ms > 0);
  assert.doesNotMatch(JSON.stringify(row), /private|process.exit/);
  fs.appendFileSync(file, '{');
  assert.equal(report(home).skipped, 1);
});

test('a blocked profile directory cannot change the result of the operation', async t => {
  const home = temp(t);
  fs.writeFileSync(path.join(home, 'performance'), 'blocked');
  assert.equal(await measure(home, 'sync', {}, () => 0), 0);
  await assert.rejects(measure(home, 'sync', {}, () => { throw new Error('original'); }), /original/);
});

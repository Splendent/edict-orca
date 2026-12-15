import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { measure, profile, report, stageEvent } from '../src/performance.mjs';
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
  assert.equal(invoke(['perf', '--work', 'secret-work']).status, 1);
  const filtered = JSON.parse(invoke(['perf', '--run', 'secret-run', '--work', 'secret-work']).stdout);
  assert.equal(filtered.summary.coverage, 'empty');
  assert.deepEqual(filtered.works, []);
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

test('perf counts elapsed wall time once across parallel executors, waits and work items', async t => {
  const home = temp(t), run = 'private-run', work = 'private-work';
  await measure(home, 'relay', { run }, () => {
    const row = profile();
    row.pending = [];
    const emit = (at, type, op) => {
      stageEvent(type, op);
      row.pending.at(-1).at = at;
    };
    const a = { work, id: 'op1', position: 'executor', phase: 'implementation', operationKind: 'start' };
    const b = { ...a, id: 'op2', replaces: 'op0' };
    const c = { ...a, work: 'other', id: 'op3', phase: 'verification', operationKind: 'continuation' };
    const q = { work, queueId: 'private-queue' };
    const question = { questionId: 'private-question', blocks: [work, 'other'] };
    emit(0, 'work-added', { work });
    emit(10, 'planned', { work });
    emit(11, 'plan-approval-rejected', { work });
    emit(12, 'planned', { work });
    emit(15, 'plan-approval-approved', { work });
    emit(20, 'queue-queued', q);
    emit(30, 'queue-offered', q);
    emit(35, 'queue-started', q);
    emit(35, 'dispatch', a);
    emit(40, 'dispatch', b);
    emit(45, 'dispatch', c);
    emit(50, 'settled', a);
    emit(55, 'question-asked', question);
    emit(60, 'settled', b);
    emit(65, 'settled', c);
    emit(70, 'question-answered', question);
    emit(72, 'artifact-acceptance-rejected', { work });
    emit(73, 'closure-confirmation-rejected', { work });
    emit(80, 'closure-confirmation-approved', { work });
    row.events.push(...row.pending);
    return 0;
  });
  const all = report(home, run);
  assert.equal(all.works.length, 2);
  assert.equal(all.summary.executorMs, 30);
  assert.equal(all.summary.counts.continuations, 1);
  assert.equal(all.summary.counts.answers, 1);
  assert.equal(all.summary.waitOutsideExecutorMs, 20);
  const single = report(home, run, work);
  assert.equal(single.works.length, 1);
  const [stats] = single.works;
  assert.equal(stats.coverage, 'current');
  assert.equal(stats.counts.reopened, 0);
  assert.equal(stats.elapsedMs, 80);
  assert.equal(stats.toFirstPlanMs, 10);
  assert.equal(stats.toFirstApprovalMs, 5);
  assert.deepEqual(stats.phaseMs, { implementation: 25 });
  assert.deepEqual(stats.waitByReasonMs, { inQueue: 10, slotOffered: 5, answer: 15 });
  assert.equal(stats.waitMs, 30);
  assert.equal(stats.waitOutsideExecutorMs, 25);
  assert.equal(stats.unclassifiedMs, 30);
  assert.equal(stats.unmatched, 0);
  assert.equal(stats.counts.retries, 1);
  assert.equal(stats.counts.executorStarts, 2);
  for (const name of ['planReturns', 'acceptanceReturns', 'closureReturns']) assert.equal(stats.counts[name], 1);
  assert.doesNotMatch(JSON.stringify(all), /private-|op[0123]/);
  assert.equal(report(home, run, 'missing').works.length, 0);
});

test('incomplete and older perf events keep unknown durations separate', async t => {
  const home = temp(t);
  await measure(home, 'sync', { run: 'R' }, () => {
    const add = (at, type, operation) => profile().events.push({ at, type, operation, work: 'W', position: 'executor' });
    add(0, 'settled', 'lost');
    add(1, 'dispatch', 'old');
    add(6, 'settled', 'old');
    add(8, 'dispatch', 'open');
    return 0;
  });
  const [stats] = report(home, 'R').works;
  assert.equal(stats.coverage, 'legacy');
  assert.equal(stats.counts.answers, null);
  assert.equal(stats.counts.continuations, null);
  assert.equal(stats.counts.executorStarts, 2);
  assert.equal(stats.elapsedMs, null);
  assert.equal(stats.unclassifiedMs, null);
  assert.equal(stats.unmatched, 2);
  assert.deepEqual(stats.phaseMs, { unknown: 5 });
});

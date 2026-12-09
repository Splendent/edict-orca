import test from 'node:test';
// Fail any write that commits a contradictory Run state (src/workflow.mjs invariantViolations).
process.env.EDICT_CHECK_INVARIANTS = '1';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Workflow } from '../src/workflow.mjs';
import { activate, readSession, writeSession } from '../src/session.mjs';
import { defaults } from '../src/config.mjs';
import { runRelay } from '../src/relay.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edict-workflow-'));
  const previous = process.env.EDICT_HOME;
  process.env.EDICT_HOME = path.join(dir, 'state');
  t.after(() => { if (previous === undefined) delete process.env.EDICT_HOME; else process.env.EDICT_HOME = previous; fs.rmSync(dir, { recursive: true, force: true }); });
  const project = path.join(dir, 'project'); fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  const proof = path.join(dir, 'proof.txt'); fs.writeFileSync(proof, 'reviewed evidence');
  activate('codex:workflow', defaults(), project);
  const runtime = {
    actor: { owner: true }, calls: [], rows: [], counter: 0,
    identity() { return this.actor; },
    open() { return 'run-test'; },
    start(runId, settings, spec, options, requestId) {
      this.calls.push({ settings, spec, options, requestId });
      if (this.onStart) this.onStart();
      const dispatchId = `dispatch-${++this.counter}`, taskId = `task-${this.counter}`;
      this.rows.push({ dispatchId, state: 'ready' });
      return { dispatchId, taskId, runId };
    },
    workers() { return this.rows; },
    stallEvidence() { return { handle: 'term_test', state: 'ready', stage: 'running', liveness: 'live', agentWait: null, terminalStatus: 'running', draft: null, updatePrompt: false, menu: null }; },
    submitDraft() { assert.fail('unexpected draft submission'); },
    rename(runId, dispatchId, title) { return { state: 'applied', handle: `term_${dispatchId}`, title }; },
    stop(dispatchId) { this.rows.find(x => x.dispatchId === dispatchId).state = 'stopped'; return { dispatchId, state: 'stopped' }; },
    send(runId, dispatchId, body, requestId) { this.calls.push({ dispatchId, body, requestId }); // Orca gives every delivered message its own ID.
      return { messageId: `message-${this.calls.length}` }; },
    remind(runId, body, requestId) { this.calls.push({ remind: body, requestId }); return { messageId: 'reminder-test' }; },
    mailbox: [], mailboxComplete: true,
    inbox(runId, handle) { return { messages: this.mailbox.filter(x => x.to_handle === handle), complete: this.mailboxComplete }; },
  };
  const w = new Workflow('codex:workflow', runtime); w.open('Test independent work');
  const root = () => { runtime.actor = { owner: true }; };
  const as = member => { runtime.actor = { owner: false, dispatchId: member.dispatchId }; };
  const add = (id = 'W-001') => w.add('run-test', { id, title: id, requirement: 'Implement in assigned scope', reads: ['src'], writes: ['src'], resources: [], acceptance: ['Check actual output'] });
  add();
  const head = (role, work = 'W-001') => w.launch('run-test', role, 'head', role === 'zhongshu' ? undefined : work, { spec: 'Perform only assigned role', generation: 1 }).member;
  const zhongshu = head('zhongshu'); as(zhongshu);
  root(); w.launch('run-test', 'menxia', 'head', undefined, { spec: 'Wait for an authorized plan handoff' });
  w.launch('run-test', 'shangshu', 'head', undefined, { spec: 'Wait for an approved execution handoff' });
  as(zhongshu);
  const plan = (work = 'W-001') => w.plan('run-test', work, { generation: 1, description: 'Write src/result.txt', reads: ['src'], writes: ['src'], acceptance: ['Check actual output'] });
  let proposal = plan();
  const menxia = head('menxia');
  const approve = (digest = proposal.digest, work = 'W-001', verdict = 'approved') => w.review('run-test', work, { generation: 1, kind: 'plan-approval', digest, verdict, evidence: [proof] });
  as(menxia); approve();
  as(zhongshu); const shangshu = head('shangshu');
  as(shangshu); const bingbu = head('bingbu'), xingbu = head('xingbu');
  const launch = (work = 'W-001', data = {}) => w.launch('run-test', 'bingbu', 'executor', work, { spec: 'Write assigned file and submit evidence', generation: 1, ...data });
  as(bingbu);
  return { w, runtime, dir, project, proof, root, as, add, head, plan, approve, launch, zhongshu, menxia, shangshu, bingbu, xingbu, proposal };
}

const settle = (f, dispatchId, state = 'succeeded') => { f.runtime.rows.find(x => x.dispatchId === dispatchId).state = state; f.root(); f.w.sync('run-test'); };
const interrupting = f => {
  const sent = [];
  f.runtime.send = (runId, dispatchId, body, requestId, type, interrupt) => { sent.push({ dispatchId, body, interrupt }); return { messageId: `swap-${sent.length}` }; };
  return sent;
};

test('swap asks a running head for its handover with interrupt, then replaces it once it ends', t => {
  const f = fixture(t), sent = interrupting(f);
  f.root();
  const result = f.w.swap('run-test', [f.bingbu.id], { interrupt: true });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].dispatchId, f.bingbu.dispatchId);
  assert.equal(sent[0].interrupt, true);
  assert.match(sent[0].body, /換手通知/);
  assert.equal(result.members[0].state, 'waiting');
  assert.equal(f.w.swapDue('run-test')[0].state, 'waiting');
  settle(f, f.bingbu.dispatchId);
  const [row] = f.w.swapDue('run-test');
  assert.equal(row.state, 'started');
  const run = f.w.run('run-test');
  assert.equal(run.members[f.bingbu.id].retired, true);
  assert.equal(run.members[row.replacement].replaces, f.bingbu.id);
  assert.equal(run.history.at(-1).swap, true);
  // Done: later rounds do nothing for this member.
  assert.deepEqual(f.w.swapDue('run-test'), []);
});

test('swap replaces an ended head at once without a notice, using the settings saved before it', t => {
  const f = fixture(t), sent = interrupting(f);
  settle(f, f.bingbu.dispatchId);
  const state = readSession('codex:workflow');
  state.config.positionOverrides = { bingbu: { head: { agent: 'claude', model: 'claude-opus-5-5', effort: null } } };
  writeSession(state);
  const before = f.runtime.calls.length;
  const result = f.w.swap('run-test', [f.bingbu.id]);
  assert.equal(sent.length, 0);
  assert.equal(result.members[0].notice, 'none');
  assert.equal(result.members[0].state, 'started');
  assert.equal(f.runtime.calls.length, before + 1);
  assert.deepEqual(f.runtime.calls.at(-1).settings, { agent: 'claude', model: 'claude-opus-5-5', effort: null });
});

test('swap is only for the owner and a running executor is not interrupted', t => {
  const f = fixture(t), sent = interrupting(f);
  f.as(f.bingbu);
  assert.throws(() => f.w.swap('run-test', [f.bingbu.id]), /owner/);
  const started = f.launch('W-001', { writes: ['src/a.txt'], reads: [] });
  f.root();
  const result = f.w.swap('run-test', [started.member.id], { interrupt: true });
  assert.equal(sent.length, 0);
  assert.equal(result.members[0].state, 'waiting');
  // A swap message is refused to anyone but the root, and for a member nobody arranged a swap for.
  f.as(f.shangshu);
  assert.throws(() => f.w.message('run-test', f.bingbu.id, undefined, 'x', undefined, undefined, 'swap'), /原對話/);
  f.root();
  assert.throws(() => f.w.message('run-test', f.xingbu.id, undefined, 'x', undefined, undefined, 'swap'), /原對話/);
});

test('swap targets accept role keys and --heads, and reject unknown names', t => {
  const f = fixture(t);
  assert.deepEqual(f.w.swapTargets('run-test', ['bingbu']).map(m => m.id), [f.bingbu.id]);
  const heads = f.w.swapTargets('run-test', [], { heads: true }).map(m => m.id);
  for (const m of [f.zhongshu, f.menxia, f.shangshu, f.bingbu, f.xingbu]) assert.ok(heads.includes(m.id));
  assert.throws(() => f.w.swapTargets('run-test', ['nobody']), /找不到/);
  assert.throws(() => f.w.swapTargets('run-test', []), /請指定/);
});

test('relay recovers an orphaned unknown send once, then completes the swap it blocked', async t => {
  const f = fixture(t), started = f.launch('W-001', { writes: ['src/a.txt'], reads: [] });
  const file = path.join(f.project, 'src/a.txt'); fs.writeFileSync(file, 'v1');
  f.as(started.member); f.w.result('run-test', started.operation.id, { files: [file] });
  settle(f, started.member.dispatchId);
  f.as(f.bingbu);
  f.runtime.send = () => { throw new Error('response lost'); };
  assert.throws(() => f.w.message('run-test', started.member.id, 'W-001', 'Repair file', undefined, 1), /response lost/);
  const op = Object.values(f.w.run('run-test').operations).findLast(x => x.operationKind === 'continuation');
  assert.equal(f.w.run('run-test').operations[op.id].state, 'unknown');
  f.runtime.request = () => ({ state: 'absent' });
  f.runtime.mailbox = [];
  // The sender is still running: not an orphan yet.
  f.root();
  assert.deepEqual(f.w.orphans('run-test'), []);
  interrupting(f);
  f.w.swap('run-test', [f.bingbu.id]);
  settle(f, f.bingbu.dispatchId);
  assert.deepEqual(f.w.orphans('run-test').map(x => x.id), [op.id]);
  assert.equal(f.w.swapDue('run-test')[0].state, 'blocked');
  // Orca's request record shows the follow-up it opened: the relay binds it and then replaces bingbu.
  f.runtime.rows.push({ dispatchId: 'recovered-new', state: 'ready' });
  f.runtime.request = () => ({ state: 'pending', receipt: { accepted: { dispatchId: 'recovered-new', taskId: 'new-task' } } });
  f.runtime.dispatch = () => ({ id: 'recovered-new', taskId: 'new-task', runId: 'run-test' });
  const output = [];
  await runRelay(f.w, 'run-test', { once: true, remindInterval: 0, output: row => output.push(row) });
  const recovered = output.find(x => x.type === 'orphan-recover');
  assert.ok(recovered, JSON.stringify(output));
  assert.equal(recovered.operationId, op.id);
  assert.equal(f.w.run('run-test').operations[op.id].state === 'unknown', false, JSON.stringify(recovered));
  const swapped = output.find(x => x.type === 'swap');
  assert.equal(swapped?.state, 'started', JSON.stringify(output));
  assert.equal(f.w.run('run-test').members[f.bingbu.id].retired, true);
  // Each orphan is recovered once only.
  assert.deepEqual(f.w.recoverOrphans('run-test', { skip: id => f.w.run('run-test').relayMarks?.[`orphan:${id}`] }), []);
});

test('relay tells the root once when it cannot settle an orphaned send', async t => {
  const f = fixture(t), started = f.launch('W-001', { writes: ['src/a.txt'], reads: [] });
  const file = path.join(f.project, 'src/a.txt'); fs.writeFileSync(file, 'v1');
  f.as(started.member); f.w.result('run-test', started.operation.id, { files: [file] });
  settle(f, started.member.dispatchId);
  f.as(f.bingbu);
  f.runtime.send = () => { throw new Error('response lost'); };
  assert.throws(() => f.w.message('run-test', started.member.id, 'W-001', 'Repair file', undefined, 1), /response lost/);
  const op = Object.values(f.w.run('run-test').operations).findLast(x => x.operationKind === 'continuation');
  settle(f, f.bingbu.dispatchId);
  f.runtime.request = () => ({ state: 'absent' });
  f.runtime.mailbox = []; f.runtime.mailboxComplete = false;
  await runRelay(f.w, 'run-test', { once: true, remindInterval: 0, output: () => {} });
  await runRelay(f.w, 'run-test', { once: true, remindInterval: 0, output: () => {} });
  const alerts = f.runtime.calls.filter(x => x.remind?.includes(op.id));
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].remind, /edict recover/);
  assert.equal(f.w.run('run-test').operations[op.id].state, 'unknown');
});

test('swap --force stops a running head with a guarded stop and replaces it once Orca confirms', t => {
  const f = fixture(t), sent = interrupting(f), stops = [];
  f.runtime.stop = dispatchId => { stops.push(dispatchId); f.runtime.rows.find(x => x.dispatchId === dispatchId).state = 'stopped'; return { dispatchId, state: 'stopped' }; };
  f.root();
  const result = f.w.swap('run-test', [f.bingbu.id], { force: true });
  assert.equal(sent.length, 0);
  assert.deepEqual(stops, [f.bingbu.dispatchId]);
  assert.equal(result.members[0].notice, 'stop');
  assert.equal(result.members[0].state, 'started');
  assert.equal(f.w.run('run-test').members[f.bingbu.id].retired, true);
});

test('swap --force never replaces on an unconfirmed stop', t => {
  const f = fixture(t);
  f.runtime.stop = () => { throw Object.assign(new Error('stop_unknown'), { code: 'stop_unknown' }); };
  f.root();
  const result = f.w.swap('run-test', [f.bingbu.id], { force: true });
  assert.equal(result.members[0].state, 'blocked');
  assert.match(result.members[0].error, /無法確認已停止/);
  assert.notEqual(f.w.run('run-test').members[f.bingbu.id].retired, true);
  assert.equal(Object.values(f.w.run('run-test').operations).some(x => x.replacesMember === f.bingbu.id), false);
});

test('a member waiting for its swap is replaced, not woken, after an interruption', t => {
  const f = fixture(t);
  settle(f, f.bingbu.dispatchId);
  // Mark its last Dispatch as cut off mid-turn, as the stall check does when Orca fails it.
  f.w.mutate('run-test', run => {
    const last = Object.values(run.operations).filter(x => x.memberId === f.bingbu.id && x.dispatchId).at(-1);
    last.interrupted = { state: 'failed', stage: 'settled', at: new Date().toISOString() };
  });
  assert.equal(f.w.interrupted('run-test').some(x => x.memberId === f.bingbu.id), true);
  f.w.mutate('run-test', run => { run.members[f.bingbu.id].swap = { requestedAt: new Date().toISOString() }; });
  assert.equal(f.w.interrupted('run-test').some(x => x.memberId === f.bingbu.id), false);
});

test('handoff --to opens the taker with the accept command in the project, and names a custom EDICT_HOME', async t => {
  const { handoffPrompt } = await import('../src/workflow.mjs');
  const f = fixture(t), launches = [];
  f.runtime.launchAgent = request => { launches.push(request); return { outcome: { kind: 'chat' } }; };
  const packet = { project: f.project };
  assert.deepEqual(f.w.handoffLaunch('/h/p.json', packet, { agent: 'claude', model: 'claude-opus-5-5' }), { outcome: { kind: 'chat' } });
  assert.equal(launches[0].worktree, f.project);
  assert.equal(launches[0].model, 'claude-opus-5-5');
  assert.match(launches[0].prompt, /^\/edict handoff accept "\/h\/p\.json"/);
  assert.equal(handoffPrompt('codex', '/h/p.json', {}), '$edict handoff accept "/h/p.json"');
  assert.match(handoffPrompt('claude', '/h/p.json', { EDICT_HOME: '/x/edict' }), /EDICT_HOME=/);
  assert.throws(() => f.w.handoffLaunch('/h/p.json', packet, {}), /--to/);
  assert.throws(() => f.w.handoffLaunch('/h/p.json', packet, { agent: 'claude', effort: 'high' }), /--model/);
});

test('review: an executor that finished on its own keeps its delivery and is not redone', t => {
  const f = fixture(t), started = f.launch('W-001', { writes: ['src/a.txt'], reads: [] });
  f.root();
  f.w.swap('run-test', [started.member.id]);
  const file = path.join(f.project, 'src/a.txt'); fs.writeFileSync(file, 'v1');
  f.as(started.member); f.w.result('run-test', started.operation.id, { files: [file] });
  settle(f, started.member.dispatchId);
  const starts = f.runtime.calls.filter(x => x.settings).length;
  const [row] = f.w.swapDue('run-test');
  assert.equal(row.state, 'finished');
  assert.equal(f.runtime.calls.filter(x => x.settings).length, starts);
  assert.notEqual(f.w.run('run-test').items['W-001'].result, null);
  assert.deepEqual(f.w.swapDue('run-test'), []);
});

test('review: a swap can be cancelled before it happens', t => {
  const f = fixture(t); interrupting(f);
  f.root();
  f.w.swap('run-test', [f.bingbu.id]);
  assert.equal(f.w.swap('run-test', [f.bingbu.id], { cancel: true }).members[0].state, 'cancelled');
  settle(f, f.bingbu.dispatchId);
  assert.deepEqual(f.w.swapDue('run-test'), []);
  assert.notEqual(f.w.run('run-test').members[f.bingbu.id].retired, true);
});

test('review: --force on an executor that already delivered finishes the swap instead of redoing it', t => {
  const f = fixture(t), started = f.launch('W-001', { writes: ['src/a.txt'], reads: [] });
  const file = path.join(f.project, 'src/a.txt'); fs.writeFileSync(file, 'v1');
  f.as(started.member); f.w.result('run-test', started.operation.id, { files: [file] });
  settle(f, started.member.dispatchId);
  f.root();
  const starts = f.runtime.calls.filter(x => x.settings).length;
  assert.equal(f.w.swap('run-test', [started.member.id], { force: true }).members[0].state, 'finished');
  assert.equal(f.runtime.calls.filter(x => x.settings).length, starts);
});

test('review: a swap whose force stop was sent cannot be cancelled', t => {
  const f = fixture(t), started = f.launch('W-001', { writes: ['src/a.txt'], reads: [] });
  f.root();
  f.runtime.stop = () => { throw new Error('no answer'); };
  f.w.swap('run-test', [started.member.id], { force: true });
  assert.throws(() => f.w.swap('run-test', [started.member.id], { cancel: true }), /不能取消/);
});

test('review: a replacement Orca refuses is reported, then not retried until the root swaps again', t => {
  const f = fixture(t); interrupting(f);
  settle(f, f.bingbu.dispatchId);
  f.root();
  const start = f.runtime.start;
  let attempts = 0;
  f.runtime.start = () => { attempts++; throw Object.assign(new Error('unknown model'), { receipt: { ok: false, error: { data: { effectsApplied: false } } } }); };
  assert.equal(f.w.swap('run-test', [f.bingbu.id]).members[0].state, 'blocked');
  assert.equal(f.w.swapDue('run-test')[0].state, 'blocked');
  assert.equal(attempts, 1);
  f.runtime.start = start;
  assert.equal(f.w.swap('run-test', [f.bingbu.id]).members[0].state, 'started');
});

test('review: a swapped executor whose turn was cut off without a delivery is replaced, not reported finished', t => {
  const f = fixture(t), started = f.launch('W-001', { writes: ['src/a.txt'], reads: [] });
  f.root();
  f.w.swap('run-test', [started.member.id]);
  settle(f, started.member.dispatchId);
  f.w.mutate('run-test', run => { run.operations[started.operation.id].interrupted = { stage: 'terminal_missing' }; });
  const [row] = f.w.swapDue('run-test');
  assert.equal(row.state, 'started');
  assert.ok(row.replacement);
});

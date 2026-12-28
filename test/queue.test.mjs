import test from 'node:test';
// Fail any write that commits a contradictory Run state (src/workflow.mjs invariantViolations).
process.env.EDICT_CHECK_INVARIANTS = '1';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Workflow, setExecutorLimit, capacityLimits, DEFAULT_EXECUTOR_LIMIT } from '../src/workflow.mjs';
import { activate } from '../src/session.mjs';
import { defaults } from '../src/config.mjs';
import { runRelay } from '../src/relay.mjs';
import { measure, report } from '../src/performance.mjs';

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

const settle = (f, dispatchId) => { f.runtime.rows.find(x => x.dispatchId === dispatchId).state = 'succeeded'; f.root(); f.w.sync('run-test'); };
const files = n => ({ reads: [`src/f${n}`], writes: [`src/f${n}`] });

test('the executor limit defaults to 6 and can be changed at any time', t => {
  const f = fixture(t);
  assert.equal(DEFAULT_EXECUTOR_LIMIT, 6);
  assert.equal(capacityLimits().executors, 6);
  for (let i = 1; i <= 6; i++) assert.equal(f.launch('W-001', files(i)).confirmed, true);
  assert.equal(f.launch('W-001', files(7)).queued, true);
  setExecutorLimit(8);
  // A fresh delegation still waits behind the one already queued.
  assert.equal(f.launch('W-001', files(8)).queued, true);
  assert.throws(() => setExecutorLimit(0), /1 到 64/);
  assert.throws(() => setExecutorLimit(2.5), /1 到 64/);
});

test('a full limit queues the delegation, the relay keeps a slot for it, and only its head can start it', async t => {
  const f = fixture(t); setExecutorLimit(1);
  const first = f.launch('W-001', files(1));
  const queued = f.launch('W-001', files(2));
  assert.equal(queued.queued, true);
  assert.match(queued.next, /edict queue start/);
  // No slot yet: nothing is offered.
  f.root();
  assert.deepEqual(f.w.offerSlots('run-test'), []);
  settle(f, first.member.dispatchId);
  const sent = [];
  f.runtime.send = (runId, dispatchId, body) => { sent.push({ dispatchId, body }); return { messageId: `slot-${sent.length}` }; };
  const output = [];
  await runRelay(f.w, 'run-test', { once: true, remindInterval: 0, output: row => output.push(row) });
  const offer = output.find(x => x.type === 'slot');
  assert.equal(offer?.id, queued.queueId, JSON.stringify(output));
  assert.equal(sent.at(-1).dispatchId, f.bingbu.dispatchId);
  assert.match(sent.at(-1).body, new RegExp(queued.queueId));
  // The kept slot is not taken by anyone else.
  f.as(f.bingbu);
  assert.equal(f.launch('W-001', files(3)).queued, true);
  f.as(f.xingbu);
  assert.throws(() => f.w.startQueued('run-test', queued.queueId), /只能建立自己省部|可由你啟動/);
  f.as(f.bingbu);
  const started = f.w.startQueued('run-test', queued.queueId);
  assert.equal(started.confirmed, true);
  const entry = f.w.run('run-test').queue.find(q => q.id === queued.queueId);
  assert.equal(entry.state, 'started');
  // Orca records the head as the creator: the start ran from the head's own identity.
  assert.equal(f.w.run('run-test').operations[started.operation.id].actorId, f.bingbu.id);
  assert.throws(() => f.w.startQueued('run-test', queued.queueId), /只能建立自己省部|可由你啟動/);
});

test('reviews are offered a slot before implementation, and an expired offer yields to every waiting delegation', t => {
  const f = fixture(t); setExecutorLimit(1);
  const first = f.launch('W-001', files(1));
  const impl = f.launch('W-001', files(2));
  f.as(f.xingbu);
  const review = f.w.launch('run-test', 'xingbu', 'executor', 'W-001', { spec: 'Verify output', generation: 1, phase: 'verification' });
  assert.equal(review.queued, true);
  settle(f, first.member.dispatchId);
  f.runtime.send = () => ({ messageId: 'slot-note' });
  const [offer] = f.w.offerSlots('run-test');
  assert.equal(offer.id, review.queueId);
  assert.deepEqual(f.w.offerSlots('run-test'), []);
  f.w.mutate('run-test', run => { run.queue.find(q => q.id === review.queueId).offeredAt = new Date(Date.now() - 16 * 60 * 1000).toISOString(); });
  const [again] = f.w.offerSlots('run-test');
  assert.equal(again.id, impl.queueId);
  assert.equal(f.w.run('run-test').queue.find(q => q.id === review.queueId).expiredOffers, 1);
  assert.equal(f.w.run('run-test').queue.find(q => q.id === review.queueId).state, 'queued');
});

test('perf links committed queue, execution and answer events without user content', async t => {
  const f = fixture(t), run = 'run-test', work = 'W-001', home = process.env.EDICT_HOME;
  setExecutorLimit(1);
  await measure(home, 'relay', { run }, () => {
    const first = f.launch(work, files(1)), next = f.launch(work, files(2));
    settle(f, first.member.dispatchId);
    f.w.control(run, 'pause', work);
    f.w.control(run, 'resume', work);
    f.w.offerSlots(run);
    f.as(f.bingbu);
    const started = f.w.startQueued(run, next.queueId);
    settle(f, started.member.dispatchId);
    f.w.remindAsk(run, 'private question', undefined, [work], {kind:'question',brief:{background:'pending',proposal:'review'}});
    assert.throws(() => f.w.remindAnswer(run, 'A2: invalid'));
    f.w.remindAnswer(run, 'A1: 決定：private answer');
    f.w.remindReopen(run);
    f.w.remindAnswer(run, 'A1: 決定：replacement answer');
    return 0;
  });
  const { timeline, works: [stats] } = report(home, run, work);
  assert.deepEqual(timeline.filter(e => e.type.startsWith('queue-')).map(e => e.type),
    ['queue-queued', 'queue-offered', 'queue-started']);
  assert.equal(stats.counts.executorStarts, 2);
  assert.equal(stats.counts.retries, 0);
  assert.equal(stats.counts.answers, 2);
  assert.equal(stats.counts.reopened, 1);
  assert.equal(stats.unmatched, 0);
  assert.ok(stats.phaseMs.implementation >= 0);
  for (const reason of ['inQueue', 'slotOffered', 'answer', 'paused']) assert.ok(stats.waitByReasonMs[reason] >= 0);
  assert.doesNotMatch(JSON.stringify(timeline), /private|replacement answer|W-001|run-test/);
});

test('paused work keeps its place without holding a slot or blocking fresh work', t => {
  const f = fixture(t); setExecutorLimit(1);
  f.root(); f.add('W-002'); f.as(f.zhongshu);
  const plan = f.plan('W-002'); f.as(f.menxia); f.approve(plan.digest, 'W-002');
  f.as(f.shangshu); f.head('bingbu', 'W-002'); f.as(f.bingbu);
  const first = f.launch('W-001', files(1));
  const waiting = f.launch('W-001', files(2));
  f.root(); f.w.control('run-test', 'pause', 'W-001');
  settle(f, first.member.dispatchId);
  assert.deepEqual(f.w.offerSlots('run-test'), []);
  f.as(f.bingbu);
  const other = f.launch('W-002', files(3));
  assert.equal(other.confirmed, true);
  settle(f, other.member.dispatchId);
  f.w.control('run-test', 'resume', 'W-001');
  assert.equal(f.w.offerSlots('run-test')[0].id, waiting.queueId);
  f.as(f.bingbu);
  assert.equal(f.w.startQueued('run-test', waiting.queueId).confirmed, true);
});

for (const work of ['W-001', undefined]) {
  test(`pausing ${work || 'the Run'} releases an offer without counting an expiry`, t => {
    const f = fixture(t); setExecutorLimit(1);
    const first = f.launch('W-001', files(1));
    const waiting = f.launch('W-001', files(2));
    settle(f, first.member.dispatchId);
    assert.equal(f.w.offerSlots('run-test')[0].id, waiting.queueId);
    f.w.control('run-test', 'pause', work);
    const row = () => f.w.run('run-test').queue.find(q => q.id === waiting.queueId);
    assert.equal(row().state, 'queued');
    assert.equal(row().offeredAt, undefined);
    // Simulate an old persisted offer from before the pause fix.
    f.w.mutate('run-test', run => {
      Object.assign(run.queue[0], { state: 'offered', offeredAt: new Date(0).toISOString(), expiredOffers: 2 });
    }, { active: false });
    assert.deepEqual(f.w.offerSlots('run-test'), []);
    assert.equal(row().expiredOffers, 2);
    assert.equal(row().state, 'queued');
    f.w.control('run-test', 'resume', work);
    assert.equal(f.w.offerSlots('run-test')[0].id, waiting.queueId);
  });
}

test('queued delegations of a retired head are dropped instead of offered', t => {
  const f = fixture(t); setExecutorLimit(1);
  const first = f.launch('W-001', files(1));
  const queued = f.launch('W-001', files(2));
  settle(f, first.member.dispatchId);
  f.w.mutate('run-test', run => { run.members[f.bingbu.id].retired = true; });
  assert.deepEqual(f.w.offerSlots('run-test'), []);
  assert.equal(f.w.run('run-test').queue.find(q => q.id === queued.queueId).state, 'dropped');
});

test('review: a head replaced while its delegation waits hands the queue entry to its successor', t => {
  const f = fixture(t); setExecutorLimit(1);
  const first = f.launch('W-001', files(1));
  const queued = f.launch('W-001', files(2));
  settle(f, f.bingbu.dispatchId);
  { let n = 0; f.runtime.send = () => ({ messageId: `n${++n}` }); }
  const swapped = f.w.swap('run-test', [f.bingbu.id]).members[0];
  assert.equal(swapped.state, 'started');
  settle(f, first.member.dispatchId);
  const [offer] = f.w.offerSlots('run-test');
  assert.equal(offer?.id, queued.queueId);
  assert.equal(offer.actorId, swapped.replacement);
  f.as(f.w.run('run-test').members[swapped.replacement]);
  assert.equal(f.w.startQueued('run-test', queued.queueId).confirmed, true);
});

test('review: an unwanted offer goes to the back, is dropped after three expiries, and can be cancelled', t => {
  const f = fixture(t); setExecutorLimit(1);
  const first = f.launch('W-001', files(1));
  const a = f.launch('W-001', files(2)), b = f.launch('W-001', files(3));
  settle(f, first.member.dispatchId);
  { let n = 0; f.runtime.send = () => ({ messageId: `n${++n}` }); }
  const expire = id => f.w.mutate('run-test', run => { run.queue.find(q => q.id === id).offeredAt = new Date(Date.now() - 16 * 60 * 1000).toISOString(); });
  assert.equal(f.w.offerSlots('run-test')[0].id, a.queueId);
  expire(a.queueId);
  // a expired: b, now ahead of it, gets the slot.
  assert.equal(f.w.offerSlots('run-test')[0].id, b.queueId);
  f.as(f.bingbu);
  assert.equal(f.w.cancelQueued('run-test', b.queueId).state, 'cancelled');
  f.root();
  for (let i = 0; i < 2; i++) { assert.equal(f.w.offerSlots('run-test')[0]?.id, a.queueId); expire(a.queueId); }
  const [dropped, ...rest] = f.w.offerSlots('run-test');
  assert.deepEqual(rest, []);
  assert.equal(dropped.id, a.queueId);
  assert.match(dropped.dropped, /3 次/);
  const entry = f.w.run('run-test').queue.find(q => q.id === a.queueId);
  assert.equal(entry.state, 'dropped');
  assert.match(entry.droppedReason, /3 次/);
});

test('review: a start Orca refuses without effects keeps the entry startable', t => {
  const f = fixture(t); setExecutorLimit(1);
  const first = f.launch('W-001', files(1));
  const queued = f.launch('W-001', files(2));
  settle(f, first.member.dispatchId);
  { let n = 0; f.runtime.send = () => ({ messageId: `n${++n}` }); }
  f.w.offerSlots('run-test');
  f.as(f.bingbu);
  const start = f.runtime.start;
  f.runtime.start = () => { throw Object.assign(new Error('refused'), { receipt: { ok: false, error: { data: { effectsApplied: false } } } }); };
  assert.throws(() => f.w.startQueued('run-test', queued.queueId), /refused/);
  assert.equal(f.w.run('run-test').queue.find(q => q.id === queued.queueId).state, 'offered');
  f.runtime.start = start;
  assert.equal(f.w.startQueued('run-test', queued.queueId).confirmed, true);
});

test('review: a second start with an unknown result never reopens the entry for a third start', t => {
  const f = fixture(t); setExecutorLimit(1);
  const first = f.launch('W-001', files(1));
  const queued = f.launch('W-001', files(2));
  settle(f, first.member.dispatchId);
  { let n = 0; f.runtime.send = () => ({ messageId: `n${++n}` }); }
  f.w.offerSlots('run-test');
  f.as(f.bingbu);
  const start = f.runtime.start;
  f.runtime.start = () => { throw Object.assign(new Error('refused'), { receipt: { ok: false, error: { data: { effectsApplied: false } } } }); };
  assert.throws(() => f.w.startQueued('run-test', queued.queueId));
  f.runtime.start = () => { throw new Error('timeout'); };
  assert.throws(() => f.w.startQueued('run-test', queued.queueId), /timeout/);
  assert.equal(f.w.run('run-test').queue.find(q => q.id === queued.queueId).state, 'started');
  assert.throws(() => f.w.startQueued('run-test', queued.queueId), /佇列中沒有可由你啟動/);
  f.runtime.start = start;
});

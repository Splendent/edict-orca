import test from 'node:test';
process.env.EDICT_CHECK_INVARIANTS = '1';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Workflow, setExecutorLimit } from '../src/workflow.mjs';
import { activate } from '../src/session.mjs';
import { defaults } from '../src/config.mjs';
import { runRelay } from '../src/relay.mjs';
import { FakeOrca } from './fake-orca.mjs';

// Same world as simulation.test.mjs: FakeOrca applies Orca's recorded rules (a head's Dispatch ends after each turn;
// only the coordinator or a Dispatch's creator can reopen it).
function world(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edict-sim-'));
  const previous = process.env.EDICT_HOME;
  process.env.EDICT_HOME = path.join(dir, 'state');
  t.after(() => { if (previous === undefined) delete process.env.EDICT_HOME; else process.env.EDICT_HOME = previous; fs.rmSync(dir, { recursive: true, force: true }); });
  const project = path.join(dir, 'project'); fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  const proof = path.join(dir, 'proof.txt'); fs.writeFileSync(proof, 'reviewed');
  activate('codex:sim', defaults(), project);
  const orca = new FakeOrca(), w = new Workflow('codex:sim', orca);
  const runId = w.open('Simulated objective').id;
  const member = id => w.run(runId).members[id];
  const root = () => { orca.actor = { owner: true }; };
  const as = id => { orca.actor = { owner: false, dispatchId: member(id).dispatchId }; };
  const done = id => { orca.finish(member(id).dispatchId); root(); w.sync(runId); };
  const relayRound = async () => { root(); const out = []; await runRelay(w, runId, { once: true, remindInterval: 0, output: row => out.push(row) }); return out; };
  // An approved item with 三省 and 兵部 heads, all ended after their turns.
  root();
  w.add(runId, { id: 'W-001', title: 'feature', requirement: 'Implement', reads: ['src'], writes: ['src'], acceptance: ['works'] });
  const zhongshu = w.launch(runId, 'zhongshu', 'head', undefined, { spec: 'Plan' }).member.id;
  const menxia = w.launch(runId, 'menxia', 'head', undefined, { spec: 'Review' }).member.id;
  const shangshu = w.launch(runId, 'shangshu', 'head', undefined, { spec: 'Dispatch' }).member.id;
  as(zhongshu); const plan = w.plan(runId, 'W-001', { generation: 1, description: 'Write src', reads: ['src'], writes: ['src'], acceptance: ['works'] });
  as(menxia); w.review(runId, 'W-001', { generation: 1, kind: 'plan-approval', digest: plan.digest, verdict: 'approved', evidence: [proof] });
  as(shangshu); const bingbu = w.launch(runId, 'bingbu', 'head', 'W-001', { spec: 'Implement', generation: 1 }).member.id;
  for (const id of [zhongshu, menxia, shangshu]) done(id);
  return { orca, w, runId, member, root, as, done, relayRound, zhongshu, menxia, shangshu, bingbu, project, proof };
}
const files = n => ({ spec: `Write src/f${n}`, generation: 1, reads: [`src/f${n}`], writes: [`src/f${n}`] });

test('sim: a queued delegation is offered to its ended head, which reopens and starts it as its creator', async t => {
  const s = world(t); setExecutorLimit(1);
  s.as(s.bingbu);
  const first = s.w.launch(s.runId, 'bingbu', 'executor', 'W-001', files(1));
  const queued = s.w.launch(s.runId, 'bingbu', 'executor', 'W-001', files(2));
  assert.equal(queued.queued, true);
  s.done(s.bingbu);
  s.done(first.member.id);
  const out = await s.relayRound();
  const slot = out.find(x => x.type === 'slot');
  assert.ok(slot && slot.notice !== 'failed', JSON.stringify(out.filter(x => x.type !== 'settle')));
  // The notice reopened bingbu as a follow-up Dispatch; it starts the queued delegation from there.
  s.as(s.bingbu);
  const started = s.w.startQueued(s.runId, queued.queueId);
  assert.equal(started.confirmed, true);
  const startLog = s.orca.log.filter(x => x.kind === 'start').at(-1);
  assert.equal(startLog.by, s.member(s.bingbu).dispatchId);
});

test('sim: swapping ended heads replaces each at once with the saved settings and keeps the hierarchy', async t => {
  const s = world(t);
  s.done(s.bingbu);
  const result = s.w.swap(s.runId, [s.shangshu, s.bingbu]);
  assert.deepEqual(result.members.map(x => x.state), ['started', 'started'], JSON.stringify(result.members));
  const run = s.w.run(s.runId);
  const newShangshu = result.members[0].replacement, newBingbu = result.members[1].replacement;
  assert.equal(run.members[s.shangshu].retired, true);
  assert.match(Object.values(run.operations).find(op => op.memberId === newShangshu).spec, /W-001.*已核准/);
  // The department head now answers to the new shangshu, not the retired one.
  assert.equal(run.members[newBingbu].supervisor, newShangshu);
  // The new shangshu manages the department head now: it can delegate onward without errors.
  s.done(newShangshu);
  s.as(newShangshu);
  const msg = s.w.message(s.runId, newBingbu, 'W-001', 'Continue', undefined, 1);
  assert.ok(['delivered', 'owner-required'].includes(msg.state), JSON.stringify(msg));
});

test('sim: swap of a head mid-turn waits, then the relay replaces it after its turn ends', async t => {
  const s = world(t);
  s.root();
  // bingbu is woken by its superior and is mid-turn.
  s.as(s.shangshu);
  s.w.message(s.runId, s.bingbu, 'W-001', 'Start the work', undefined, 1);
  s.root();
  const result = s.w.swap(s.runId, [s.bingbu], { interrupt: true });
  assert.equal(result.members[0].state, 'waiting', JSON.stringify(result));
  assert.notEqual(result.members[0].notice, 'failed', JSON.stringify(result));
  s.done(s.bingbu);
  const out = await s.relayRound();
  const swap = out.find(x => x.type === 'swap');
  assert.equal(swap?.state, 'started', JSON.stringify(out.filter(x => x.type !== 'settle')));
});

test('sim: a report to a head waiting for its swap goes to the replacement, not the old head', async t => {
  const s = world(t);
  // shangshu is reopened by a forwarded message and is mid-turn when the swap is arranged.
  s.as(s.menxia); { const m = s.w.message(s.runId, s.shangshu, 'W-001', 'Coordinate', undefined, 1); s.root(); s.w.forward(s.runId, m.messageId); }
  s.as(s.shangshu); s.w.message(s.runId, s.bingbu, 'W-001', 'Go', undefined, 1);
  s.root(); assert.equal(s.w.swap(s.runId, [s.shangshu]).members[0].state, 'waiting');
  s.done(s.shangshu);
  s.as(s.bingbu); const report = s.w.message(s.runId, s.shangshu, 'W-001', 'Report', undefined, 1);
  assert.equal(report.state, 'owner-required');
  const oldDispatch = s.member(s.shangshu).dispatchId, sendsBefore = s.orca.log.filter(x => x.kind === 'send').length;
  const first = await s.relayRound();
  assert.equal(first.find(x => x.type === 'swap')?.state, 'started');
  assert.equal(s.orca.log.filter(x => x.kind === 'send').length, sendsBefore, 'nothing was sent to the old head');
  await s.relayRound();
  const replacement = s.w.run(s.runId).members[s.shangshu].replacedBy;
  const forward = s.orca.log.filter(x => x.kind === 'send').at(-1);
  assert.notEqual(forward.dispatchId, oldDispatch);
  assert.equal(forward.dispatchId, s.member(replacement).dispatchId);
});

test('sim: a lost start Orca never made is settled by the relay from the task list, and its slot goes to the queue', async t => {
  const s = world(t); setExecutorLimit(1);
  s.as(s.bingbu);
  const start = s.orca.start.bind(s.orca);
  s.orca.start = () => { throw new Error('timeout'); };
  assert.throws(() => s.w.launch(s.runId, 'bingbu', 'executor', 'W-001', files(1)), /timeout/);
  s.orca.start = start;
  const lost = Object.values(s.w.run(s.runId).operations).find(x => x.operationKind === 'start' && x.state === 'unknown');
  const queued = s.w.launch(s.runId, 'bingbu', 'executor', 'W-001', files(2));
  assert.equal(queued.queued, true);
  s.done(s.bingbu);
  // Too early to judge: a slow start must not be taken for a missing one; nothing is written.
  const sequence = () => JSON.parse(fs.readFileSync(path.join(process.env.EDICT_HOME, 'workflow.json'), 'utf8')).sequence;
  await s.relayRound();
  const before = sequence();
  assert.deepEqual((await s.relayRound()).filter(x => ['slot', 'orphan-recover'].includes(x.type)), []);
  assert.equal(sequence(), before, 'an idle round over a young lost start writes nothing');
  s.root();
  s.w.mutate(s.runId, run => { run.operations[lost.id].submittedAt = new Date(Date.now() - 16 * 60 * 1000).toISOString(); });
  const out = await s.relayRound();
  assert.equal(out.find(x => x.type === 'orphan-recover')?.state, 'refused', JSON.stringify(out));
  assert.equal(out.find(x => x.type === 'slot')?.id, queued.queueId);
  assert.equal(out.some(x => x.type === 'alert' && x.kind === 'orphan'), false);
  s.as(s.bingbu);
  assert.equal(s.w.startQueued(s.runId, queued.queueId).confirmed, true);
});

test('sim: a lost start Orca did make is found by its task title and bound, even when the title is long', async t => {
  const s = world(t);
  s.as(s.bingbu);
  const start = s.orca.start.bind(s.orca);
  s.orca.start = (...args) => { start(...args); throw new Error('response lost'); };
  const spec = { ...files(1), title: 'A very long delegation title that pushes the Orca task title well past its eighty character limit' };
  assert.throws(() => s.w.launch(s.runId, 'bingbu', 'executor', 'W-001', spec), /response lost/);
  s.orca.start = start;
  const lost = Object.values(s.w.run(s.runId).operations).find(x => x.operationKind === 'start' && x.state === 'unknown');
  const title = [...s.orca.dispatches.values()].at(-1).title;
  assert.ok(title.length <= 80 && title.endsWith(lost.memberId.slice(0, 8)), title);
  s.done(s.bingbu);
  s.w.mutate(s.runId, run => { run.operations[lost.id].submittedAt = new Date(Date.now() - 16 * 60 * 1000).toISOString(); });
  const out = await s.relayRound();
  const op = s.w.run(s.runId).operations[lost.id];
  assert.equal(op.state, 'accepted', JSON.stringify(out.filter(x => x.type !== 'settle')));
  assert.equal(s.member(lost.memberId).dispatchId, [...s.orca.dispatches.values()].at(-1).dispatchId);
});

// A start whose answer is lost, made old enough for the relay to judge it.
function loseStart(s, data, { lands = false } = {}) {
  s.as(s.bingbu);
  const start = s.orca.start.bind(s.orca);
  s.orca.start = (...args) => { if (lands) start(...args); throw new Error('response lost'); };
  assert.throws(() => s.w.launch(s.runId, 'bingbu', 'executor', 'W-001', data), /response lost/);
  s.orca.start = start;
  const lost = Object.values(s.w.run(s.runId).operations).find(x => x.operationKind === 'start' && x.state === 'unknown');
  s.root();
  s.w.mutate(s.runId, run => { run.operations[lost.id].submittedAt = new Date(Date.now() - 16 * 60 * 1000).toISOString(); });
  return lost;
}

test('sim: a lost start in a new child worktree is bound with its worktree, so the executor can deliver', async t => {
  const s = world(t);
  const lost = loseStart(s, { ...files(1), worktree: 'new-child' }, { lands: true });
  s.done(s.bingbu);
  await s.relayRound();
  const op = s.w.run(s.runId).operations[lost.id];
  assert.equal(op.state, 'accepted');
  assert.equal(op.root, `/fake-worktrees/wt-${op.dispatchId}`);
});

test('sim: a task Orca created without a Dispatch is judged not started once the wait is over', async t => {
  const s = world(t);
  const lost = loseStart(s, files(1));
  const tasks = s.orca.tasks.bind(s.orca);
  s.orca.tasks = () => [...tasks(), { id: 'task-orphan', status: 'failed', title: `兵部郎中｜W-001｜${lost.memberId.slice(0, 8)}` }];
  s.done(s.bingbu);
  const out = await s.relayRound();
  assert.equal(out.find(x => x.type === 'orphan-recover')?.state, 'refused', JSON.stringify(out));
  assert.match(s.w.run(s.runId).operations[lost.id].resolution.evidence, /沒有 Dispatch/);
});

test('sim: a start still submitted while its caller runs is not judged; once the caller ends it is', async t => {
  const s = world(t);
  s.as(s.shangshu); s.w.message(s.runId, s.bingbu, 'W-001', 'Go', undefined, 1);
  s.as(s.bingbu);
  const op = s.w.launch(s.runId, 'bingbu', 'executor', 'W-001', files(1)).operation;
  // The caller's worker-start call is taken to be still in flight: the operation never left submitted.
  s.root();
  s.w.mutate(s.runId, run => { Object.assign(run.operations[op.id], { state: 'submitted', dispatchId: null, submittedAt: new Date(Date.now() - 16 * 60 * 1000).toISOString() }); run.members[op.memberId].dispatchId = null; });
  const tasks = s.orca.tasks.bind(s.orca);
  s.orca.tasks = () => tasks().filter(x => !x.title?.endsWith(op.memberId.slice(0, 8)));
  assert.deepEqual((await s.relayRound()).filter(x => x.type === 'orphan-recover'), []);
  s.done(s.bingbu);
  const out = await s.relayRound();
  assert.equal(out.find(x => x.type === 'orphan-recover')?.state, 'refused', JSON.stringify(out.filter(x => x.type !== 'settle')));
});

test('sim: a lost plain delegation judged not started is told to its head once, which blocks acceptance until re-delegated', async t => {
  const s = world(t);
  s.as(s.bingbu); const kept = s.w.launch(s.runId, 'bingbu', 'executor', 'W-001', files(2));
  const lost = loseStart(s, files(1));
  s.done(s.bingbu);
  const out = await s.relayRound();
  assert.equal(out.find(x => x.type === 'orphan-recover')?.notStarted, true);
  assert.equal(out.filter(x => x.type === 'alert' && x.kind === 'not-started').length, 0, JSON.stringify(out.filter(x => x.type !== 'settle')));
  const notices = s.w.run(s.runId).messages.filter(x => x.kind === 'lost');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].to, s.bingbu);
  assert.match(notices[0].body, new RegExp(`"replaces":"${lost.id}"`));
  assert.equal((await s.relayRound()).filter(x => x.type === 'alert').length, 0);
  assert.equal(s.w.run(s.runId).messages.filter(x => x.kind === 'lost').length, 1);
  // The other executor delivers; the lost part still blocks acceptance and is shown as a blocker.
  const file = path.join(s.w.run(s.runId).project, 'src', 'f2'); fs.writeFileSync(file, 'x');
  s.as(kept.member.id); const delivered = s.w.result(s.runId, kept.operation.id, { files: [file] }).result;
  s.done(kept.member.id); s.done(s.bingbu);
  const blockers = s.w.view(s.w.run(s.runId)).items.find(x => x.id === 'W-001').blockers;
  assert.ok(blockers?.some(b => b.kind === 'undelivered-attempts' && b.operations.some(x => x.operationId === lost.id)), JSON.stringify(blockers));
  s.as(s.shangshu); const xingbu = s.w.launch(s.runId, 'xingbu', 'head', 'W-001', { spec: 'Verify', generation: 1 }).member.id;
  s.as(xingbu);
  assert.throws(() => s.w.review(s.runId, 'W-001', { generation: 1, kind: 'artifact-acceptance', digest: delivered.digest, verdict: 'approved', evidence: [file] }), /不能驗收/);
});

test('sim: while Orca cannot list tasks, the relay writes nothing and alerts nothing, then settles once it can', async t => {
  const s = world(t);
  const lost = loseStart(s, files(1));
  s.done(s.bingbu);
  const tasks = s.orca.tasks.bind(s.orca);
  // NativeRuntime.call marks a failure to reach Orca as nativeFailure.
  s.orca.tasks = () => { throw Object.assign(new Error('connect ECONNREFUSED'), { nativeFailure: true }); };
  const sequence = () => JSON.parse(fs.readFileSync(path.join(process.env.EDICT_HOME, 'workflow.json'), 'utf8')).sequence;
  await s.relayRound();
  const before = sequence();
  const out = await s.relayRound();
  assert.equal(sequence(), before);
  assert.equal(out.filter(x => x.type === 'alert').length, 0, JSON.stringify(out));
  s.orca.tasks = tasks;
  await s.relayRound();
  assert.equal(s.w.run(s.runId).operations[lost.id].state, 'refused');
});

test('sim: two titles with the same tag, or an old start whose title was cut, are told apart by the member line', async t => {
  const s = world(t);
  const lost = loseStart(s, files(1), { lands: true });
  // An unrelated task whose title ends with the same tag and whose spec quotes this member's block before its own.
  const tasks = s.orca.tasks.bind(s.orca);
  const quoted = `\nRun：${s.runId}\n成員：${lost.memberId}\n`;
  s.orca.tasks = (runId, options) => [{ id: 'task-quote', status: 'completed', title: `刑部郎中｜W-001｜${lost.memberId.slice(0, 8)}`,
    ...(options?.full ? { spec: `# Edict 刑部郎中\n\n引用：${quoted}\n\n對話：x\nRun：${s.runId}\n成員：00000000-0000-0000-0000-000000000000\n` } : {}) }, ...tasks(runId, options)];
  s.w.mutate(s.runId, run => { delete run.operations[lost.id].tagged; });
  s.done(s.bingbu);
  await s.relayRound();
  const op = s.w.run(s.runId).operations[lost.id];
  assert.equal(op.state, 'accepted');
  assert.notEqual(op.taskId, 'task-quote');
});

test('sim: a receipt arriving after a start was judged not started undoes the judgement', async t => {
  const s = world(t); setExecutorLimit(1);
  s.as(s.bingbu);
  const first = s.w.launch(s.runId, 'bingbu', 'executor', 'W-001', files(9));
  const queued = s.w.launch(s.runId, 'bingbu', 'executor', 'W-001', files(2));
  s.done(first.member.id); s.done(s.bingbu);
  await s.relayRound();
  s.as(s.bingbu);
  const start = s.orca.start.bind(s.orca);
  let landed;
  s.orca.start = (...args) => { landed = start(...args); throw new Error('response lost'); };
  assert.throws(() => s.w.startQueued(s.runId, queued.queueId), /response lost/);
  s.orca.start = start;
  s.root();
  const lost = Object.values(s.w.run(s.runId).operations).find(x => x.queueId === queued.queueId);
  s.w.mutate(s.runId, run => { run.operations[lost.id].submittedAt = new Date(Date.now() - 16 * 60 * 1000).toISOString(); });
  const tasks = s.orca.tasks.bind(s.orca);
  s.orca.tasks = (...a) => tasks(...a).filter(x => x.id !== landed.taskId);
  await s.relayRound();
  assert.equal(s.w.run(s.runId).operations[lost.id].state, 'refused');
  s.w.recordReceipt(s.runId, lost.id, landed);
  const run = s.w.run(s.runId);
  assert.equal(run.operations[lost.id].state, 'accepted');
  assert.notEqual(run.members[lost.memberId].retired, true);
  assert.equal(run.queue.find(q => q.id === queued.queueId).state, 'started');
});

test('sim: the only queued delegation, judged not started, goes back to the queue and is offered again', async t => {
  const s = world(t); setExecutorLimit(1);
  s.as(s.bingbu);
  const first = s.w.launch(s.runId, 'bingbu', 'executor', 'W-001', files(9));
  const queued = s.w.launch(s.runId, 'bingbu', 'executor', 'W-001', files(2));
  s.done(first.member.id); s.done(s.bingbu);
  await s.relayRound();
  s.as(s.bingbu);
  const start = s.orca.start.bind(s.orca);
  s.orca.start = () => { throw new Error('response lost'); };
  assert.throws(() => s.w.startQueued(s.runId, queued.queueId), /response lost/);
  s.orca.start = start;
  s.root();
  const lost = Object.values(s.w.run(s.runId).operations).find(x => x.queueId === queued.queueId);
  s.w.mutate(s.runId, run => { run.operations[lost.id].submittedAt = new Date(Date.now() - 16 * 60 * 1000).toISOString(); });
  const out = await s.relayRound();
  assert.equal(s.w.run(s.runId).operations[lost.id].state, 'refused');
  assert.equal(out.find(x => x.type === 'slot')?.id, queued.queueId, JSON.stringify(out.filter(x => x.type !== 'settle')));
});

test('sim: a tagged start whose task title lost the tag is still found by its member line, never refused', async t => {
  const s = world(t);
  const lost = loseStart(s, files(1), { lands: true });
  const tasks = s.orca.tasks.bind(s.orca);
  s.orca.tasks = (...a) => tasks(...a).map(x => ({ ...x, title: x.title?.replace(/｜[0-9a-f]{8}$/, '…') }));
  s.done(s.bingbu);
  await s.relayRound();
  assert.equal(s.w.run(s.runId).operations[lost.id].state, 'accepted');
});

test('sim: an error that is not a failed Orca read is reported once instead of retried in silence', async t => {
  const s = world(t);
  loseStart(s, files(1));
  s.orca.tasks = () => { throw new Error('Orca task-list 回應缺少任務清單；未判定啟動結果'); };
  s.done(s.bingbu);
  const out = await s.relayRound();
  assert.equal(out.filter(x => x.type === 'alert' && x.kind === 'orphan').length, 1, JSON.stringify(out.filter(x => x.type !== 'settle')));
});


test('sim: a queued delegation restarted after a not-started judgement replaces that attempt, so the item can be accepted', async t => {
  const s = world(t); setExecutorLimit(1);
  s.as(s.bingbu);
  const first = s.w.launch(s.runId, 'bingbu', 'executor', 'W-001', files(9));
  const queued = s.w.launch(s.runId, 'bingbu', 'executor', 'W-001', files(2));
  s.done(first.member.id); s.done(s.bingbu);
  await s.relayRound();
  s.as(s.bingbu);
  const start = s.orca.start.bind(s.orca);
  s.orca.start = () => { throw new Error('response lost'); };
  assert.throws(() => s.w.startQueued(s.runId, queued.queueId), /response lost/);
  s.orca.start = start;
  s.root();
  const lost = Object.values(s.w.run(s.runId).operations).find(x => x.queueId === queued.queueId);
  s.w.mutate(s.runId, run => { run.operations[lost.id].submittedAt = new Date(Date.now() - 16 * 60 * 1000).toISOString(); });
  await s.relayRound();
  s.as(s.bingbu);
  const again = s.w.startQueued(s.runId, queued.queueId);
  assert.equal(again.confirmed, true);
  assert.equal(s.w.run(s.runId).operations[lost.id].supersededBy, again.operation.id);
});

test('sim: a plain delegation judged not started is replaced with --replaces, as the notice asks', async t => {
  const s = world(t);
  const lost = loseStart(s, files(1));
  s.done(s.bingbu);
  await s.relayRound();
  assert.match(s.w.run(s.runId).messages.find(x => x.kind === 'lost').body, new RegExp(lost.id));
  s.as(s.bingbu);
  const again = s.w.launch(s.runId, 'bingbu', 'executor', 'W-001', { ...files(1), replaces: lost.id });
  assert.equal(again.confirmed, true);
  assert.equal(s.w.run(s.runId).operations[lost.id].supersededBy, again.operation.id);
  // The replacement's delivery is the item's only required one, so acceptance goes through.
  const file = path.join(s.w.run(s.runId).project, 'src', 'f1'); fs.writeFileSync(file, 'x');
  s.as(again.member.id); const delivered = s.w.result(s.runId, again.operation.id, { files: [file] }).result;
  s.done(again.member.id); s.done(s.bingbu);
  s.as(s.shangshu); const xingbu = s.w.launch(s.runId, 'xingbu', 'head', 'W-001', { spec: 'Verify', generation: 1 }).member.id;
  s.as(xingbu);
  s.w.review(s.runId, 'W-001', { generation: 1, kind: 'artifact-acceptance', digest: delivered.digest, verdict: 'approved', evidence: [file] });
});

test('sim: a start still submitted waits while its caller runs, for an hour at most', async t => {
  const s = world(t);
  s.as(s.shangshu); s.w.message(s.runId, s.bingbu, 'W-001', 'Go', undefined, 1);
  s.as(s.bingbu);
  const op = s.w.launch(s.runId, 'bingbu', 'executor', 'W-001', files(1)).operation;
  s.root();
  const age = minutes => s.w.mutate(s.runId, run => { Object.assign(run.operations[op.id], { state: 'submitted', dispatchId: null, submittedAt: new Date(Date.now() - minutes * 60 * 1000).toISOString() }); run.members[op.memberId].dispatchId = null; });
  age(50);
  assert.deepEqual((await s.relayRound()).filter(x => x.type === 'orphan-recover'), []);
  age(61);
  assert.equal((await s.relayRound()).find(x => x.type === 'orphan-recover')?.operationId, op.id);
});

test('sim: a delegation the item no longer needs after its start was judged not started does not block acceptance', async t => {
  const s = world(t);
  const lost = loseStart(s, files(1));
  s.done(s.bingbu);
  await s.relayRound();
  // Re-delegated without replaces (or replaced twice, or by a swap retry): the refused attempt owes nothing.
  s.as(s.bingbu);
  const again = s.w.launch(s.runId, 'bingbu', 'executor', 'W-001', files(1));
  const file = path.join(s.w.run(s.runId).project, 'src', 'f1'); fs.writeFileSync(file, 'x');
  s.as(again.member.id); const delivered = s.w.result(s.runId, again.operation.id, { files: [file] }).result;
  s.done(again.member.id); s.done(s.bingbu);
  s.as(s.shangshu); const xingbu = s.w.launch(s.runId, 'xingbu', 'head', 'W-001', { spec: 'Verify', generation: 1 }).member.id;
  s.as(xingbu);
  s.w.review(s.runId, 'W-001', { generation: 1, kind: 'artifact-acceptance', digest: delivered.digest, verdict: 'approved', evidence: [file] });
  assert.equal(s.w.run(s.runId).operations[lost.id].state, 'refused');
});

test('sim: a department and 刑部 pass deliveries and rework straight to each other, never between departments', async t => {
  const s = world(t);
  s.as(s.shangshu); const xingbu = s.w.launch(s.runId, 'xingbu', 'head', 'W-001', { spec: 'Verify', generation: 1 }).member.id;
  s.as(s.shangshu); const libu = s.w.launch(s.runId, 'libu', 'head', 'W-001', { spec: 'Docs', generation: 1 }).member.id;
  s.as(s.bingbu); const op = s.w.launch(s.runId, 'bingbu', 'executor', 'W-001', files(1));
  const file = path.join(s.w.run(s.runId).project, 'src', 'f1'); fs.writeFileSync(file, 'x');
  s.as(op.member.id); s.w.result(s.runId, op.operation.id, { files: [file] });
  s.done(op.member.id); s.done(s.bingbu); s.done(xingbu); s.done(libu);
  // 兵部 → 刑部: Orca lets only the creator (尚書) or coordinator reopen 刑部, so the relay forwards it as is.
  s.as(s.bingbu);
  const ask = s.w.message(s.runId, xingbu, 'W-001', 'Please accept the delivery', undefined, 1);
  assert.ok(['delivered', 'owner-required'].includes(ask.state), JSON.stringify(ask));
  await s.relayRound();
  assert.equal(s.w.run(s.runId).messages.find(x => x.id === ask.messageId).state, 'delivered');
  s.done(xingbu);
  // 刑部 → 兵部 rework, and 刑部 → 尚書 report.
  s.as(xingbu);
  assert.ok(['delivered', 'owner-required'].includes(s.w.message(s.runId, s.bingbu, 'W-001', 'Rework: f1 is empty', undefined, 1).state));
  assert.ok(['delivered', 'owner-required'].includes(s.w.message(s.runId, s.shangshu, 'W-001', 'Accepted', undefined, 1, 'report').state));
  // Departments still do not route among themselves.
  s.as(s.bingbu);
  assert.throws(() => s.w.message(s.runId, libu, 'W-001', 'Hi', undefined, 1), /越級/);
});

test('sim: 尚書 runs a small department job without a department head, through 刑部 acceptance to closure', async t => {
  const s = world(t);
  s.as(s.shangshu); const op = s.w.launch(s.runId, 'bingbu', 'executor', 'W-001', files(1));
  assert.equal(s.w.run(s.runId).members[op.member.id].supervisor, s.shangshu);
  // Other heads still delegate only their own role.
  s.as(s.bingbu);
  assert.throws(() => s.w.launch(s.runId, 'libu', 'executor', 'W-001', files(2)), /自己省部/);
  const file = path.join(s.w.run(s.runId).project, 'src', 'f1'); fs.writeFileSync(file, 'x');
  s.as(op.member.id); const delivered = s.w.result(s.runId, op.operation.id, { files: [file] }).result;
  s.done(op.member.id); s.done(s.shangshu);
  s.as(s.shangshu); const check = s.w.launch(s.runId, 'xingbu', 'executor', 'W-001', { spec: 'Verify f1', generation: 1, phase: 'verification', reads: ['src/f1'] });
  const proof = path.join(s.w.run(s.runId).project, 'src', 'proof'); fs.writeFileSync(proof, 'ok');
  s.as(check.member.id); s.w.review(s.runId, 'W-001', { generation: 1, kind: 'artifact-acceptance', digest: delivered.digest, verdict: 'approved', evidence: [proof] });
  s.done(check.member.id);
  s.as(s.menxia);
  assert.throws(() => s.w.review(s.runId, 'W-001', { generation: 1, kind: 'closure-confirmation', digest: delivered.digest, verdict: 'approved', evidence: [proof] }), /尚書/);
  s.as(s.shangshu);
  s.w.message(s.runId, s.menxia, 'W-001', 'Integrated', undefined, 1, 'handoff', false, false, false, undefined, delivered.digest);
  await s.relayRound();
  s.as(s.menxia); s.w.review(s.runId, 'W-001', { generation: 1, kind: 'closure-confirmation', digest: delivered.digest, verdict: 'approved', evidence: [proof] });
  assert.equal(s.w.run(s.runId).items['W-001'].done, true);
});

test('sim: compare during verification, close only on delivered integration of the accepted bytes', async t => {
  const s = world(t), { w, runId, as, done, root, proof } = s;
  as(s.bingbu);
  const writer = w.launch(runId, 'bingbu', 'executor', 'W-001', files(1));
  const file = path.join(s.project, 'src', 'f1');
  fs.writeFileSync(file, 'original');
  as(writer.member.id);
  const { result } = w.result(runId, writer.operation.id, { files: [file] });
  done(writer.member.id);
  as(s.shangshu);
  const verifier = w.launch(runId, 'xingbu', 'executor', 'W-001', { generation: 1, phase: 'verification', spec: 'Verify output', reads: ['src/f1'] });
  const notices = () => (w.run(runId).messages.filter(m => m.to === s.menxia && m.body?.includes(result.digest)));
  await s.relayRound();
  assert.equal(notices().length, 1);
  assert.equal(notices()[0].state, 'delivered');
  assert.equal(w.run(runId).operations[verifier.operation.id].state, 'accepted');
  await s.relayRound();
  assert.equal(notices().length, 1);
  const review = kind => w.review(runId, 'W-001', { kind, generation: 1, digest: result.digest, verdict: 'approved', evidence: [proof] });
  as(s.menxia);
  assert.throws(() => review('closure-confirmation'), /獨立驗收/);
  as(verifier.member.id);
  review('artifact-acceptance');
  done(verifier.member.id);
  as(s.menxia);
  assert.throws(() => review('closure-confirmation'), /尚書/);
  done(s.menxia);
  as(s.shangshu);
  const integrate = digest => w.message(runId, s.menxia, 'W-001', 'Integrated', undefined, 1, 'handoff', false, false, false, undefined, digest);
  assert.throws(() => integrate('earlier-version'), /整合/);
  fs.writeFileSync(file, 'changed');
  assert.throws(() => integrate(result.digest), /整合/);
  fs.writeFileSync(file, 'original');
  assert.equal(integrate(result.digest).state, 'owner-required');
  as(s.menxia);
  assert.throws(() => review('closure-confirmation'), /尚書/);
  await s.relayRound();
  as(s.menxia);
  review('closure-confirmation');
  root();
  assert.equal(w.run(runId).items['W-001'].done, true);
});

test('sim: a lost shangshu is replaced in one relay round without repeating approved work', async t => {
  const s = world(t), { w, runId, as, orca, member, shangshu } = s;
  as(s.bingbu);
  const busy = w.launch(runId, 'bingbu', 'executor', 'W-001', files(1));
  as(s.menxia);
  w.message(runId, shangshu, 'W-001', 'Continue approved work', undefined, 1);
  await s.relayRound();
  const old = member(shangshu).dispatchId;
  const approval = w.run(runId).decisions[0];
  Object.assign(orca.dispatches.get(old), { state: 'failed', lost: true });
  await s.relayRound();
  const successor = member(shangshu).replacedBy;
  assert.ok(successor);
  assert.equal(member(s.bingbu).supervisor, successor);
  const run = w.run(runId);
  assert.deepEqual(run.decisions[0], approval);
  assert.equal(run.operations[busy.operation.id].state, 'accepted');
  const replacement = Object.values(run.operations).find(op => op.replacesMember === shangshu);
  assert.match(replacement.spec, /W-001.*已核准.*已派實作中已交付 0\/1.*在途 1/);
  await s.relayRound();
  assert.equal(Object.values(w.run(runId).operations).filter(op => op.replacesMember === shangshu).length, 1);
  as(successor);
  assert.throws(() => w.launch(runId, 'bingbu', 'executor', 'W-001', files(1)), /衝突/);
  assert.ok(w.launch(runId, 'bingbu', 'executor', 'W-001', files(2)).member);
});

test('sim: a second shangshu replacement cannot start while the first receipt is pending', t => {
  const s = world(t);
  const start = s.orca.start.bind(s.orca);
  const replace = () => s.w.replace(s.runId, s.shangshu, { spec: 'Take over the approved plan' });
  let calls = 0;
  s.orca.start = (...args) => {
    assert.equal(++calls, 1);
    assert.throws(replace, /已有接替操作/);
    return start(...args);
  };
  const next = replace();
  assert.equal(calls, 1);
  assert.equal(s.member(s.shangshu).replacedBy, next.member.id);
  assert.equal(s.member(s.bingbu).supervisor, next.member.id);
});

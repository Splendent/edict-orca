import test from 'node:test';
process.env.EDICT_CHECK_INVARIANTS = '1';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Workflow } from '../src/workflow.mjs';
import { activate } from '../src/session.mjs';
import { defaults } from '../src/config.mjs';
import { runRelay } from '../src/relay.mjs';
import { beat, kickRelay } from '../src/relay-heartbeat.mjs';
import { FakeOrca } from './fake-orca.mjs';

// Whole-Run simulation: one work item from objective to closure, every member acting through Edict and every native
// call going through FakeOrca's recorded rules. Each member's Dispatch ends after it acts, as real workers do.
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
  // The member's current Dispatch finishes its turn; the owner's sync records it as Orca reports it.
  const done = id => { orca.finish(member(id).dispatchId); root(); w.sync(runId); };
  const relayRound = () => { root(); return runRelay(w, runId, { once: true, remindInterval: 0, output: () => {} }); };
  return { dir, project, proof, orca, w, runId, member, root, as, done, relayRound };
}

async function closeOneItem(s, { relay = true, onPeerRefused } = {}) {
  const { w, runId, root, as, done, project, proof } = s;
  root();
  w.add(runId, { id: 'W-001', title: 'feature', requirement: 'Implement', reads: ['src'], writes: ['src'], acceptance: ['works'] });
  const zhongshu = w.launch(runId, 'zhongshu', 'head', undefined, { spec: 'Plan' }).member.id;
  const menxia = w.launch(runId, 'menxia', 'head', undefined, { spec: 'Review' }).member.id;
  const shangshu = w.launch(runId, 'shangshu', 'head', undefined, { spec: 'Dispatch' }).member.id;
  for (const id of [zhongshu, menxia, shangshu]) done(id);
  // A peer head writes to another head that the coordinator started and that has ended: Orca refuses it.
  const peer = async (from, to, body, integratedDigest) => {
    as(from);
    const sent = w.message(runId, to, 'W-001', body, undefined, 1, 'handoff', false, false, false, undefined, integratedDigest);
    if (sent.state === 'owner-required') {
      onPeerRefused?.(sent);
      if (!relay) return sent;
      await s.relayRound();
      const forwarded = w.run(runId).messages.find(x => x.forwardOf === sent.messageId);
      assert.equal(forwarded?.state, 'delivered', 'relay forwarded the refused peer message');
    }
    return sent;
  };
  as(zhongshu);
  const plan = w.plan(runId, 'W-001', { generation: 1, description: 'Write src/out.txt', reads: ['src'], writes: ['src'], acceptance: ['works'] });
  // Heads receive work scope through an ensure call by their superior (existing head, no new Dispatch).
  w.launch(runId, 'menxia', 'head', 'W-001', { spec: 'Review W-001', generation: 1 });
  if ((await peer(zhongshu, menxia, 'Please review the plan')).state === 'owner-required' && !relay) return { blocked: 'zhongshu->menxia' };
  done(zhongshu);
  as(menxia); w.review(runId, 'W-001', { generation: 1, kind: 'plan-approval', digest: plan.digest, verdict: 'approved', evidence: [proof] });
  w.launch(runId, 'shangshu', 'head', 'W-001', { spec: 'Dispatch W-001', generation: 1 });
  await peer(menxia, shangshu, 'Approved; dispatch it'); done(menxia);
  as(shangshu); const bingbu = w.launch(runId, 'bingbu', 'head', 'W-001', { spec: 'Implement', generation: 1 }).member.id;
  const xingbu = w.launch(runId, 'xingbu', 'head', 'W-001', { spec: 'Verify', generation: 1 }).member.id;
  done(shangshu);
  as(bingbu); const worker = w.launch(runId, 'bingbu', 'executor', 'W-001', { spec: 'Write src/out.txt', generation: 1 });
  done(bingbu);
  const file = path.join(project, 'src', 'out.txt'); fs.writeFileSync(file, 'out');
  as(worker.member.id); const delivered = w.result(runId, worker.operation.id, { files: [file] }).result;
  done(worker.member.id);
  await peer(bingbu, shangshu, 'Delivered'); done(bingbu);
  await peer(shangshu, xingbu, 'Verify the delivery'); done(shangshu);
  as(xingbu); w.review(runId, 'W-001', { generation: 1, kind: 'artifact-acceptance', digest: delivered.digest, verdict: 'approved', evidence: [proof] });
  await peer(xingbu, shangshu, 'Accepted'); done(xingbu);
  await peer(shangshu, menxia, 'Ready to close', delivered.digest); done(shangshu);
  as(menxia); w.review(runId, 'W-001', { generation: 1, kind: 'closure-confirmation', digest: delivered.digest, verdict: 'approved', evidence: [proof] });
  root();
  return { item: w.run(runId).items['W-001'] };
}

test('a Run closes its item with relay forwarding every peer message Orca refuses', async t => {
  const s = world(t), refused = [];
  const { item } = await closeOneItem(s, { onPeerRefused: sent => refused.push(sent) });
  assert.equal(item.done, true);
  // Real Orca refuses head-to-head sends to Dispatches the sender did not start; the run must survive all of them.
  assert.ok(refused.length >= 3, `expected refused peer sends, got ${refused.length}`);
  const run = s.w.run(s.runId);
  assert.ok(!run.messages.some(x => ['owner-required', 'forwarding', 'unknown', 'submitted'].includes(x.state)));
});

test('a closed item moves its specs, message bodies and receipts to the archive file; open work stays whole', async t => {
  const s = world(t), { w, runId, root } = s;
  await closeOneItem(s);
  root();
  const before = w.run(runId), open = Object.values(before.operations).find(x => !x.work && typeof x.spec === 'string').id;
  const closedOps = Object.values(before.operations).filter(x => x.work === 'W-001' && ['settled', 'message-delivered', 'forwarded'].includes(x.state));
  assert.ok(closedOps.some(x => typeof x.spec === 'string' && x.receiptHistory?.length));
  w.sync(runId);
  const run = w.run(runId), file = path.join(process.env.EDICT_HOME, 'archive', `${runId}.jsonl`);
  const lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).map(x => JSON.parse(x));
  for (const op of closedOps) {
    const now = run.operations[op.id];
    assert.ok(now.archived && now.spec === undefined, `${op.id} archived`);
    assert.deepEqual(now.receiptHistory?.map(x => x.digest), op.receiptHistory?.map(x => x.digest), 'receipt digests still recognize a replay');
    assert.deepEqual(lines.find(x => x.kind === 'operation' && x.id === op.id).record.spec, op.spec);
  }
  const message = before.messages.find(x => x.work === 'W-001' && x.state === 'delivered');
  assert.equal(run.messages.find(x => x.id === message.id).body, undefined);
  assert.equal(lines.find(x => x.kind === 'message' && x.id === message.id).record.body, message.body);
  assert.equal(run.operations[open].spec, before.operations[open].spec, 'work outside a closed item is untouched');
  assert.equal(run.items['W-001'].result.digest, before.items['W-001'].result.digest);
  assert.ok(Buffer.byteLength(JSON.stringify(run)) < Buffer.byteLength(JSON.stringify(before)));
  assert.deepEqual(w.archive(runId), { operations: 0, messages: 0 });
  assert.equal(fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).length, lines.length, 'nothing is written twice');
  assert.ok(w.show(runId, 'W-001') && w.show(runId, 'W-001', { full: true }));
});

test('archive never strips a record changed after its copy was written, and recovers from a cut-off line', async t => {
  const s = world(t), { w, runId, root } = s;
  await closeOneItem(s);
  root();
  const stale = w.run(runId), changed = Object.values(stale.operations).find(x => x.work === 'W-001' && x.state === 'settled' && typeof x.spec === 'string');
  // A receipt recorded between the archive's read and its transaction.
  w.mutate(runId, run => { run.operations[changed.id].receiptHistory = [...(run.operations[changed.id].receiptHistory || []), { digest: 'late', receipt: { messageId: 'late' } }]; }, { active: false });
  const file = path.join(process.env.EDICT_HOME, 'archive', `${runId}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '{"kind":"operation","id":"cut');
  w.archive(runId, stale);
  assert.equal(w.run(runId).operations[changed.id].spec, changed.spec, 'changed after the copy: kept whole');
  w.archive(runId);
  assert.equal(w.run(runId).operations[changed.id].spec, undefined);
  const lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/);
  assert.equal(lines[0], '{"kind":"operation","id":"cut');
  const latest = lines.slice(1).map(x => JSON.parse(x)).filter(x => x.kind === 'operation' && x.id === changed.id).at(-1);
  assert.equal(latest.record.receiptHistory.at(-1).digest, 'late', 'the archived copy holds the late receipt');
});

test('without a running relay, a refused peer message reaches the coordinator inbox instead of waiting silently', async t => {
  const s = world(t);
  const result = await closeOneItem(s, { relay: false });
  assert.equal(result.blocked, 'zhongshu->menxia');
  assert.equal(s.orca.inbox.length, 1);
  assert.match(s.orca.inbox[0].body, /頭領訊息待轉送.*relay 沒有在執行.*自動啟動 relay/s);
});

test('a refused peer message whose recipient was replaced meanwhile is forwarded to the replacement', async t => {
  const s = world(t), { w, runId, root, as, done } = s;
  root();
  w.add(runId, { id: 'W-001', title: 'feature', requirement: 'Implement', reads: ['src'], writes: ['src'], acceptance: ['works'] });
  const zhongshu = w.launch(runId, 'zhongshu', 'head', undefined, { spec: 'Plan' }).member.id;
  const menxia = w.launch(runId, 'menxia', 'head', undefined, { spec: 'Review' }).member.id;
  done(zhongshu); done(menxia);
  as(zhongshu);
  w.plan(runId, 'W-001', { generation: 1, description: 'Write src/out.txt', reads: ['src'], writes: ['src'], acceptance: ['works'] });
  w.launch(runId, 'menxia', 'head', 'W-001', { spec: 'Review W-001', generation: 1 });
  const sent = w.message(runId, menxia, 'W-001', 'Please review', undefined, 1);
  assert.equal(sent.state, 'owner-required');
  root(); const fresh = w.replace(runId, menxia, { spec: 'Take over the review' }).member.id;
  await s.relayRound();
  const run = w.run(runId), forwarded = run.messages.find(x => x.forwardOf === sent.messageId);
  assert.equal(forwarded.state, 'delivered');
  assert.equal(forwarded.to, fresh);
  assert.equal(forwarded.retargetedFrom, menxia);
  assert.equal(run.messages.find(x => x.id === sent.messageId).state, 'delivered');
});

// Approved W-001 with bingbu (head) and optionally its executor still mid-turn when Orca restarts.
function midTurnRestart(s, { executor = true } = {}) {
  const { w, runId, root, as, done, orca, proof } = s;
  root();
  w.add(runId, { id: 'W-001', title: 'feature', requirement: 'Implement', reads: ['src'], writes: ['src'], acceptance: ['works'] });
  const zhongshu = w.launch(runId, 'zhongshu', 'head', undefined, { spec: 'Plan' }).member.id;
  const menxia = w.launch(runId, 'menxia', 'head', undefined, { spec: 'Review' }).member.id;
  const shangshu = w.launch(runId, 'shangshu', 'head', undefined, { spec: 'Dispatch' }).member.id;
  for (const id of [zhongshu, menxia, shangshu]) done(id);
  as(zhongshu); const plan = w.plan(runId, 'W-001', { generation: 1, description: 'Write src/out.txt', reads: ['src'], writes: ['src'], acceptance: ['works'] });
  w.launch(runId, 'menxia', 'head', 'W-001', { spec: 'Review W-001', generation: 1 });
  as(menxia); w.review(runId, 'W-001', { generation: 1, kind: 'plan-approval', digest: plan.digest, verdict: 'approved', evidence: [proof] });
  w.launch(runId, 'shangshu', 'head', 'W-001', { spec: 'Dispatch W-001', generation: 1 });
  as(shangshu); const bingbu = w.launch(runId, 'bingbu', 'head', 'W-001', { spec: 'Implement', generation: 1 }).member.id;
  const worker = executor ? (as(bingbu), w.launch(runId, 'bingbu', 'executor', 'W-001', { spec: 'Write src/out.txt', generation: 1 }).member.id) : null;
  orca.restart();
  root();
  return { bingbu, worker, finished: [zhongshu, menxia, shangshu] };
}

test('after an Orca restart the relay wakes each cut-off member once, then replaces it once, then asks the root', async t => {
  const s = world(t), { w, runId, orca } = s;
  const { bingbu, worker, finished } = midTurnRestart(s);
  const before = { bingbu: s.member(bingbu).dispatchId, worker: s.member(worker).dispatchId };
  await s.relayRound();
  const notice = orca.inbox.find(x => /已自動恢復/.test(x.body));
  assert.ok(notice, 'the root is told which members were revived');
  assert.match(notice.body, /bingbu W-001.*terminal_missing.*叫回原成員/s);
  assert.ok(!orca.inbox.some(x => /派工中斷：/.test(x.body)), orca.inbox.map(x => x.body).join(" | "));
  // Members that finished their turn normally are not woken.
  assert.ok(!orca.log.some(x => x.kind === 'send' && finished.some(id => x.dispatchId === s.member(id).dispatchId)));
  // Each wake-up reopened the same member as a follow-up Dispatch that carries the check-before-resend notice.
  for (const id of [bingbu, worker]) {
    const member = s.member(id), key = id === bingbu ? 'bingbu' : 'worker';
    assert.notEqual(member.dispatchId, before[key]);
    assert.equal(orca.dispatches.get(member.dispatchId).followUpOf, before[key]);
    assert.match(orca.log.findLast(x => x.kind === 'send' && x.dispatchId === before[key]).body, /恢復通知.*重送/s);
  }
  await s.relayRound();
  assert.equal(orca.inbox.filter(x => /已自動恢復/.test(x.body)).length, 1, 'nothing left to revive');
  // Cut off again: the wake-up already failed once, so each is replaced by a new member.
  orca.restart();
  await s.relayRound();
  const run = w.run(runId);
  assert.ok(run.members[bingbu].replacedBy && run.members[worker].replacedBy);
  assert.match(orca.inbox.findLast(x => /已自動恢復/.test(x.body)).body, /由新成員接手/);
  // Cut off a third time: the automatic attempts are used up, so the relay asks the root instead.
  orca.restart();
  await s.relayRound();
  const asked = orca.inbox.find(x => /派工中斷：/.test(x.body));
  assert.match(asked.body, /bingbu W-001.*edict revive --run/s);
  assert.equal(w.interrupted(runId).length, 2);
  await s.relayRound();
  assert.equal(orca.inbox.filter(x => /派工中斷：/.test(x.body)).length, 1);
});

test('a member whose wake-up fails again is replaced by the root on the next revive', async t => {
  const s = world(t), { w, runId, orca } = s;
  const { bingbu } = midTurnRestart(s, { executor: false });
  orca.faults.followUpReadiness = true;
  const first = w.revive(runId);
  // Orca failed the reopened Dispatch at agent_readiness before the notice went in: nothing was sent.
  assert.deepEqual([first.members[0].action, first.members[0].state], ['wake', 'not-sent']);
  assert.deepEqual(w.interrupted(runId).map(x => [x.memberId, x.wakeFailed]), [[bingbu, true]]);
  const second = w.revive(runId);
  assert.deepEqual(second.members.map(x => [x.memberId, x.action, x.state]), [[bingbu, 'replace', 'started']]);
  const run = w.run(runId), fresh = run.members[second.members[0].replacement];
  assert.equal(run.members[bingbu].replacedBy, fresh.id);
  assert.equal(fresh.supervisor, run.members[bingbu].supervisor, 'the replacement keeps the original supervisor');
  assert.deepEqual(w.revive(runId).members, []);
});

test('a forward whose follow-up Orca fails at terminal_create stops blocking: the member is reported and replaced at once', async t => {
  const s = world(t), { w, runId, root, as, done, orca } = s;
  root();
  w.add(runId, { id: 'W-001', title: 'feature', requirement: 'Implement', reads: ['src'], writes: ['src'], acceptance: ['works'] });
  const zhongshu = w.launch(runId, 'zhongshu', 'head', undefined, { spec: 'Plan' }).member.id;
  const menxia = w.launch(runId, 'menxia', 'head', undefined, { spec: 'Review' }).member.id;
  done(zhongshu); done(menxia);
  as(zhongshu);
  w.plan(runId, 'W-001', { generation: 1, description: 'Write src/out.txt', reads: ['src'], writes: ['src'], acceptance: ['works'] });
  w.launch(runId, 'menxia', 'head', 'W-001', { spec: 'Review W-001', generation: 1 });
  const sent = w.message(runId, menxia, 'W-001', 'Please review', undefined, 1);
  assert.equal(sent.state, 'owner-required');
  orca.faults.followUpTerminalCreate = true;
  await s.relayRound();
  // Orca returned the follow-up pair but "nothing was sent": the forward is not delivered and the message waits again.
  // The failed Dispatch ends as interrupted at once; reopening the same conversation would fail the same way, so the
  // same round's revive replaces the member without a wake-up.
  let run = w.run(runId);
  const first = run.messages.find(x => x.forwardOf === sent.messageId);
  assert.deepEqual([first.state, first.notSent.stage, run.messages.find(x => x.id === sent.messageId).state], ['refused', 'terminal_create', 'owner-required']);
  assert.deepEqual(w.interrupted(runId), []);
  assert.ok(run.members[menxia].replacedBy);
  assert.equal(run.messages.filter(x => x.forwardOf === sent.messageId).length, 1);
  assert.ok(orca.inbox.some(x => /已自動恢復.*menxia.*terminal_create.*由新成員接手/s.test(x.body)));
  await s.relayRound();
  run = w.run(runId);
  const second = run.messages.filter(x => x.forwardOf === sent.messageId).at(-1);
  assert.deepEqual([second.state, second.to, run.messages.find(x => x.id === sent.messageId).state], ['delivered', run.members[menxia].replacedBy, 'delivered']);
});

test('settle stops reading every Dispatch once the failed ones are settled', t => {
  const s = world(t), { w, runId, orca } = s;
  midTurnRestart(s, { executor: false });
  orca.faults.followUpReadiness = true;
  w.revive(runId); w.revive(runId);
  const failed = orca.workers().filter(x => x.state === 'failed' && x.stage === 'agent_readiness').map(x => x.dispatchId);
  assert.ok(failed.length, 'a failed Dispatch without exit evidence stays in the native list');
  assert.ok(Object.values(w.run(runId).operations).filter(x => failed.includes(x.dispatchId)).every(x => x.state === 'settled'));
  // Live run_196d0722f532: six failed Dispatches settled long ago made every settle read all 1229 Dispatches
  // one by one (about 0.45s each), so each relay round and sync took 6 to 9 minutes.
  const dispatch = orca.dispatch.bind(orca); let reads = 0;
  orca.dispatch = id => { reads++; return dispatch(id); };
  s.root(); w.settle(runId);
  assert.equal(reads, 0);
});

test('recover corrects a forward that an earlier version recorded as delivered although Orca sent nothing', async t => {
  const s = world(t), { w, runId, root, as, done, orca } = s;
  root();
  w.add(runId, { id: 'W-001', title: 'feature', requirement: 'Implement', reads: ['src'], writes: ['src'], acceptance: ['works'] });
  const zhongshu = w.launch(runId, 'zhongshu', 'head', undefined, { spec: 'Plan' }).member.id;
  const menxia = w.launch(runId, 'menxia', 'head', undefined, { spec: 'Review' }).member.id;
  done(zhongshu); done(menxia);
  as(zhongshu);
  w.plan(runId, 'W-001', { generation: 1, description: 'Write src/out.txt', reads: ['src'], writes: ['src'], acceptance: ['works'] });
  w.launch(runId, 'menxia', 'head', 'W-001', { spec: 'Review W-001', generation: 1 });
  const sent = w.message(runId, menxia, 'W-001', 'Please review', undefined, 1);
  orca.faults.followUpTerminalCreate = true;
  await s.relayRound();
  // What run_196d0722f532 stored: the forward and its original marked delivered, the receipt saying nothing was sent.
  const forward = w.run(runId).messages.find(x => x.forwardOf === sent.messageId);
  w.mutate(runId, run => {
    const message = run.messages.find(x => x.id === forward.id), original = run.messages.find(x => x.id === sent.messageId);
    delete message.notSent; message.state = 'delivered';
    Object.assign(original, { state: 'delivered', forwardedBy: forward.id });
    Object.assign(run.operations[sent.messageId], { state: 'forwarded', supersededBy: forward.id });
  });
  orca.request = () => ({ state: 'completed', receipt: forward.receipt });
  root(); w.recover(runId, forward.id);
  const run = w.run(runId);
  assert.equal(run.messages.find(x => x.id === forward.id).state, 'refused');
  assert.equal(run.messages.find(x => x.id === sent.messageId).state, 'owner-required');
  assert.equal(run.operations[sent.messageId].state, 'owner-required');
});

test('only the root can wake an interrupted member, and only an interrupted one', t => {
  const s = world(t), { w, runId, as } = s;
  const { bingbu, finished } = midTurnRestart(s, { executor: false });
  as(finished[2]);
  assert.throws(() => w.message(runId, bingbu, 'W-001', 'wake', undefined, 1, 'revive'), /只有原對話可以叫回/);
  s.root();
  assert.throws(() => w.message(runId, finished[0], undefined, 'wake', undefined, undefined, 'revive'), /只有原對話可以叫回/);
});

test('a forward whose recipient waits on the hooks prompt is not delivered until the agent starts, and the human is asked', async t => {
  const s = world(t), { w, runId, root, as, done, orca, proof } = s;
  root();
  w.add(runId, { id: 'W-001', title: 'feature', requirement: 'Implement', reads: ['src'], writes: ['src'], acceptance: ['works'] });
  const zhongshu = w.launch(runId, 'zhongshu', 'head', undefined, { spec: 'Plan' }).member.id;
  const menxia = w.launch(runId, 'menxia', 'head', undefined, { spec: 'Review' }).member.id;
  done(zhongshu); done(menxia);
  as(zhongshu);
  const plan = w.plan(runId, 'W-001', { generation: 1, description: 'Write src/out.txt', reads: ['src'], writes: ['src'], acceptance: ['works'] });
  const sent = w.message(runId, menxia, 'W-001', 'Please review', undefined, 1);
  assert.equal(sent.state, 'owner-required');
  // The coordinator's forward reopens menxia, whose new agent stops on the hooks review prompt (starting/awaiting_agent).
  orca.faults.followUpHooks = true;
  await s.relayRound();
  let run = w.run(runId);
  const forward = run.messages.find(x => x.forwardOf === sent.messageId);
  assert.deepEqual([forward.state, run.messages.find(x => x.id === sent.messageId).state], ['awaiting-start', 'forwarding']);
  assert.ok(orca.inbox.some(x => /需要你決定.*hooks 審查/s.test(x.body)), 'the human is asked about the hooks review');
  assert.ok(!orca.inbox.some(x => /轉送需要人工處理/.test(x.body)), 'a forward waiting for its recipient to start is not a manual case');
  // The human trusts the hooks; the agent starts and Orca puts the message in.
  orca.startReady(forward.receipt.dispatchId);
  await s.relayRound();
  run = w.run(runId);
  assert.deepEqual([run.messages.find(x => x.id === forward.id).state, run.messages.find(x => x.id === sent.messageId).state], ['delivered', 'delivered']);
  assert.equal(run.messages.filter(x => x.forwardOf === sent.messageId).length, 1);
  as(menxia); const review = w.review(runId, 'W-001', { generation: 1, kind: 'plan-approval', digest: plan.digest, verdict: 'approved', evidence: [proof] });
  assert.equal(review.verdict, 'approved');
});

test('a forward Orca fails at agent_readiness wakes the member, then reaches it', async t => {
  const s = world(t), { w, runId, root, as, done, orca } = s;
  root();
  w.add(runId, { id: 'W-001', title: 'feature', requirement: 'Implement', reads: ['src'], writes: ['src'], acceptance: ['works'] });
  const zhongshu = w.launch(runId, 'zhongshu', 'head', undefined, { spec: 'Plan' }).member.id;
  const menxia = w.launch(runId, 'menxia', 'head', undefined, { spec: 'Review' }).member.id;
  done(zhongshu); done(menxia);
  as(zhongshu);
  w.plan(runId, 'W-001', { generation: 1, description: 'Write src/out.txt', reads: ['src'], writes: ['src'], acceptance: ['works'] });
  const sent = w.message(runId, menxia, 'W-001', 'Please review', undefined, 1);
  orca.faults.followUpReadiness = true;
  await s.relayRound();
  let run = w.run(runId);
  assert.equal(run.messages.find(x => x.forwardOf === sent.messageId).notSent.stage, 'agent_readiness');
  assert.ok(!run.members[menxia].replacedBy, 'agent_readiness is woken first, not replaced');
  assert.ok(orca.inbox.some(x => /已自動恢復.*menxia.*agent_readiness.*叫回原成員/s.test(x.body)));
  await s.relayRound();
  run = w.run(runId);
  assert.deepEqual([run.messages.filter(x => x.forwardOf === sent.messageId).at(-1).state, run.messages.find(x => x.id === sent.messageId).state], ['delivered', 'delivered']);
});

test('a direct message Orca never sent is carried in the replacement start notice', async t => {
  const s = world(t), { w, runId, root, as, done, orca, proof } = s;
  root();
  w.add(runId, { id: 'W-001', title: 'feature', requirement: 'Implement', reads: ['src'], writes: ['src'], acceptance: ['works'] });
  const zhongshu = w.launch(runId, 'zhongshu', 'head', undefined, { spec: 'Plan' }).member.id;
  const menxia = w.launch(runId, 'menxia', 'head', undefined, { spec: 'Review' }).member.id;
  const shangshu = w.launch(runId, 'shangshu', 'head', undefined, { spec: 'Dispatch' }).member.id;
  for (const id of [zhongshu, menxia, shangshu]) done(id);
  as(zhongshu); const plan = w.plan(runId, 'W-001', { generation: 1, description: 'Write src/out.txt', reads: ['src'], writes: ['src'], acceptance: ['works'] });
  as(menxia); w.review(runId, 'W-001', { generation: 1, kind: 'plan-approval', digest: plan.digest, verdict: 'approved', evidence: [proof] });
  as(shangshu); const bingbu = w.launch(runId, 'bingbu', 'head', 'W-001', { spec: 'Implement', generation: 1 }).member.id;
  as(bingbu); const worker = w.launch(runId, 'bingbu', 'executor', 'W-001', { spec: 'Write src/out.txt', generation: 1 }).member.id;
  done(worker);
  orca.faults.followUpTerminalCreate = true;
  as(bingbu); const sent = w.message(runId, worker, 'W-001', 'Also handle the empty input case', undefined, 1);
  assert.equal(sent.state, 'not-sent');
  await s.relayRound();
  assert.ok(w.run(runId).members[worker].replacedBy, 'terminal_create replaces the executor');
  const start = orca.log.findLast(x => x.kind === 'start');
  assert.match(start.spec, /Orca 沒有送出（terminal_create）[\s\S]*Also handle the empty input case/);
  assert.ok(w.run(runId).messages.find(x => x.id === sent.id).notSent.carriedBy, 'the replacement start carried it');
  assert.deepEqual(w.interrupted(runId), []);
});


test('an interrupted notice that Orca fails to deliver is sent again next round', async t => {
  const s = world(t), { w, runId, orca } = s;
  const { bingbu } = midTurnRestart(s, { executor: false });
  // The one automatic wake-up and replacement are already used, so the root must be told.
  for (const key of ['wake', 'replace']) w.claimMark(runId, `revive:${key}:${bingbu}`);
  const remind = orca.remind.bind(orca);
  orca.remind = () => { throw Object.assign(new Error('spawnSync orca ENOENT'), { code: 'ENOENT' }); };
  await s.relayRound();
  assert.ok(!orca.inbox.some(x => /派工中斷：/.test(x.body)));
  orca.remind = remind;
  await s.relayRound();
  assert.equal(orca.inbox.filter(x => /派工中斷：bingbu/.test(x.body)).length, 1);
  await s.relayRound();
  assert.equal(orca.inbox.filter(x => /派工中斷：bingbu/.test(x.body)).length, 1);
});

test('a head cut off on an item cancelled since is woken without it, and a forward waits only while the relay still revives', async t => {
  const s = world(t), { w, runId, orca } = s;
  const { bingbu } = midTurnRestart(s, { executor: false });
  w.add(runId, { id: 'W-002', title: 'next', requirement: 'Next', reads: ['src'], writes: [], acceptance: ['works'] });
  w.control(runId, 'cancel', 'W-001');
  // The wake-up no longer names the cancelled item, so it is not refused.
  await s.relayRound();
  const revived = orca.inbox.find(x => /已自動恢復/.test(x.body));
  assert.match(revived?.body ?? '', /bingbu（Dispatch/, orca.inbox.map(x => x.body).join(' | '));
  // A head cut off with its automatic revive used up: a peer message refused meanwhile is forwarded, not held for it.
  const heads = Object.values(w.run(runId).members), zhongshu = heads.find(x => x.role === 'zhongshu').id, menxia = heads.find(x => x.role === 'menxia').id;
  s.root(); w.message(runId, zhongshu, undefined, 'Look at W-002');
  orca.restart(); s.root(); w.sync(runId);
  w.claimMark(runId, `revive:wake:${zhongshu}`);
  s.as(menxia);
  const sent = w.message(runId, zhongshu, undefined, 'Status?');
  assert.equal(sent.state, 'owner-required');
  await s.relayRound();
  assert.equal(w.run(runId).messages.find(x => x.forwardOf === sent.messageId)?.state, 'delivered');
});

test('a refused peer message kicks the live relay, a second forward is told it is done, and a relay that lost the race skips it', async t => {
  const s = world(t), { w, runId, root, as, done } = s;
  root();
  w.add(runId, { id: 'W-001', title: 'feature', requirement: 'Implement', reads: ['src'], writes: ['src'], acceptance: ['works'] });
  const zhongshu = w.launch(runId, 'zhongshu', 'head', undefined, { spec: 'Plan' }).member.id;
  const menxia = w.launch(runId, 'menxia', 'head', undefined, { spec: 'Review' }).member.id;
  for (const id of [zhongshu, menxia]) done(id);
  as(zhongshu); w.plan(runId, 'W-001', { generation: 1, description: 'Write src/out.txt', reads: ['src'], writes: ['src'], acceptance: ['works'] });
  w.launch(runId, 'menxia', 'head', 'W-001', { spec: 'Review W-001', generation: 1 });
  beat(runId, 30, { session: w.session });
  const kick = path.join(process.env.EDICT_HOME, 'relay', `${encodeURIComponent(runId)}.kick`);
  as(zhongshu); const first = w.message(runId, menxia, 'W-001', 'Review this', undefined, 1);
  assert.equal(first.state, 'owner-required');
  assert.ok(fs.existsSync(kick), 'the sender asked the live relay for a round now');
  root(); const forwarded = w.forward(runId, first.messageId);
  assert.equal(forwarded.state, 'delivered');
  const again = w.forward(runId, first.messageId);
  assert.deepEqual([again.state, again.alreadyForwarded, again.forwardedMessageId], ['delivered', true, forwarded.id]);
  done(menxia);
  as(zhongshu); const second = w.message(runId, menxia, 'W-001', 'And this', undefined, 1);
  assert.equal(second.state, 'owner-required');
  // The root forwards by hand between the relay's read and its own admission.
  root(); const own = w.forward.bind(w);
  w.forward = (id, messageId, relay) => { if (relay) own(id, messageId); return own(id, messageId, relay); };
  const rows = w.relay(runId);
  w.forward = own;
  const row = rows.find(x => x.messageId === second.messageId);
  assert.deepEqual([row.state, row.manualRequired, row.skipped], ['delivered', false, true]);
});

test('a kick starts the next polling relay round before its interval ends', async t => {
  const s = world(t), { w, runId, root } = s;
  root();
  let rounds = 0; const own = w.relay.bind(w);
  w.relay = (...args) => { rounds += 1; return own(...args); };
  const stop = new AbortController();
  const running = runRelay(w, runId, { interval: 30, remindInterval: 0, output: () => {}, signal: stop.signal });
  const until = async ok => { for (let i = 0; i < 100 && !ok(); i++) await new Promise(r => setTimeout(r, 50)); };
  await until(() => rounds === 1);
  kickRelay(runId);
  await until(() => rounds === 2);
  stop.abort(); await running;
  assert.equal(rounds, 2, 'the kick started a second round well inside the 30-second interval');
});

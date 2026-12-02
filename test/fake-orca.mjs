// A fake Orca whose rules come from receipts recorded in a live Run (run_196d0722f532), not from what Edict expects:
// - Every Dispatch remembers who started it: the coordinator or the Dispatch of the member that called start.
// - send to a Dispatch that is still open delivers into it: a message-only receipt (delivery_contract current_delivery).
// - send to an ended Dispatch reopens it as a follow-up Dispatch with a new Task/Dispatch pair, but only for the
//   coordinator or the Dispatch's creator; anyone else gets task_not_found "is not a helper of", no effects applied.
// - A worker that answered once ends (heads and executors alike), so the next message reopens it.
// - Each delivered message gets its own message ID; the coordinator inbox (run:<id>) receives reminders and alerts.
export class FakeOrca {
  constructor(runId = 'run-sim') {
    // faults.followUpReadiness: the next reopened Dispatch stops on Codex's hooks review prompt and Orca fails it at
    // agent_readiness; the send then exits non-zero with ok:true and the pair (15 such sends in the recorded Run).
    Object.assign(this, { runId, actor: { owner: true }, dispatches: new Map(), counter: 0, inbox: [], log: [], evidence: new Map(), faults: {} });
  }
  identity() { return this.actor; }
  open() { return this.runId; }
  caller() { return this.actor.owner ? 'coordinator' : this.actor.dispatchId; }
  newDispatch(creator, followUpOf = null) {
    const n = ++this.counter, dispatch = { dispatchId: `ctx-${n}`, taskId: `task-${n}`, runId: this.runId, creator, followUpOf, state: 'ready' };
    this.dispatches.set(dispatch.dispatchId, dispatch);
    return dispatch;
  }
  start(runId, settings, spec) {
    const dispatch = this.newDispatch(this.caller());
    this.log.push({ kind: 'start', dispatchId: dispatch.dispatchId, by: this.caller(), spec });
    return { dispatchId: dispatch.dispatchId, taskId: dispatch.taskId, runId };
  }
  send(runId, dispatchId, body) {
    const target = this.dispatches.get(dispatchId), by = this.caller(), id = `msg-${++this.counter}`;
    if (!target) throw Object.assign(new Error('unknown dispatch'), { code: 'task_not_found', receipt: { ok: false, error: { code: 'task_not_found', data: { effectsApplied: false } } } });
    this.log.push({ kind: 'send', dispatchId, by, body });
    if (target.state === 'ready') return { messageId: id, message: { id, run_id: runId, to_handle: `dispatch:${dispatchId}`, delivery_contract: 'current_delivery' } };
    if (by !== 'coordinator' && by !== target.creator) {
      const latest = [...this.dispatches.values()].findLast(x => x.followUpOf === dispatchId);
      const subject = latest ? `Dispatch ${dispatchId}'s latest work, Dispatch ${latest.dispatchId},` : `Dispatch ${dispatchId}`;
      const message = `${subject} is not a helper of Dispatch ${by}, so only the coordinator or the worker that started it can give it more work; to hand this to a helper, start new helper work with worker-start --spec. No effects were applied.`;
      throw Object.assign(new Error(`Orca orchestration send 失敗或未確認：${message}`), { code: 'task_not_found', receipt: { ok: false, error: { code: 'task_not_found', message, data: { effectsApplied: false } } } });
    }
    const follow = this.newDispatch(target.creator, dispatchId);
    // faults.followUpTerminalCreate: Orca cannot reopen the member's conversation (recorded in run_196d0722f532 after a
    // restart): the follow-up fails at terminal_create without a terminal, "nothing was sent".
    if (this.faults.followUpTerminalCreate) {
      this.faults.followUpTerminalCreate = false;
      Object.assign(follow, { state: 'failed', terminalCreate: true });
      return { dispatchId: follow.dispatchId, taskId: follow.taskId, runId, followUpOf: dispatchId, state: 'failed', stage: 'terminal_create', sendUnverified: true };
    }
    if (this.faults.followUpReadiness) {
      this.faults.followUpReadiness = false;
      follow.state = 'failed';
      this.evidence.set(follow.dispatchId, { handle: `term-${follow.dispatchId}`, state: 'failed', stage: 'agent_readiness', liveness: 'unverifiable', activity: null, lastOutputAt: null,
        agentWait: { source: 'prompt-text', reason: 'agent-hooks-review-prompt' }, draft: null, updatePrompt: false, menu: '› 1. Review hooks' });
      // What NativeRuntime.send returns for Orca's ok:true reply with a non-zero exit.
      return { dispatchId: follow.dispatchId, taskId: follow.taskId, runId, followUpOf: dispatchId, state: 'failed', stage: 'agent_readiness', sendUnverified: true };
    }
    return { dispatchId: follow.dispatchId, taskId: follow.taskId, runId, followUpOf: dispatchId, messageId: id };
  }
  remind(runId, body) { const id = `msg-${++this.counter}`; this.inbox.push({ id, body }); return { messageId: id }; }
  // The worker finished its turn: Orca reports the Dispatch as ended.
  finish(dispatchId) { this.dispatches.get(dispatchId).state = 'succeeded'; }
  // Orca restarts: every Dispatch still mid-turn loses its terminal and fails; finished ones stay finished. Unverified
  // against a real restart; terminal_missing with a missing local observation is what Edict already settles on.
  restart() { for (const x of this.dispatches.values()) if (x.state === 'ready') Object.assign(x, { state: 'failed', lost: true }); }
  // A failed Dispatch whose terminal is still open is not reported as ended (Edict's executionSettled needs exit evidence).
  workers() { return [...this.dispatches.values()].map(x => ({ dispatchId: x.dispatchId, taskId: x.taskId, runId: x.runId, state: x.state,
    ...(x.terminalCreate ? { stage: 'terminal_create', agentTerminalHandle: null }
      : x.lost ? { stage: 'terminal_missing', hostScope: { kind: 'local' }, observation: { status: 'missing' } }
      : x.state === 'failed' ? { stage: 'agent_readiness', projection: { liveness: { verdict: 'unverifiable' } } } : {}) })); }
  stallEvidence(runId, dispatchId) {
    return this.evidence.get(dispatchId) || { handle: `term-${dispatchId}`, state: 'ready', stage: 'running', liveness: 'live', activity: 'working', lastOutputAt: Date.now(), agentWait: null, draft: null, updatePrompt: false, menu: null };
  }
  rename(runId, dispatchId, title) { return { state: 'applied', handle: `term-${dispatchId}`, title }; }
  stop(dispatchId) { this.dispatches.get(dispatchId).state = 'stopped'; this.evidence.delete(dispatchId); return { dispatchId, state: 'stopped' }; }
  dispatch(id) { const x = this.dispatches.get(id); return { id: x.dispatchId, taskId: x.taskId, runId: x.runId, followUpOf: x.followUpOf }; }
  request() { return { state: 'absent' }; }
}

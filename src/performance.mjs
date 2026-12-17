import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { ROLES } from './roles.mjs';

const context = new AsyncLocalStorage();
const key = id => typeof id === 'string' && id ? createHash('sha256').update(id).digest('hex').slice(0, 24) : undefined;
const ms = n => Math.round(n * 100) / 100;
export const profile = () => context.getStore()?.row;

export function beginRound() {
  const state = context.getStore();
  if (!state || state.row) return;
  state.start = performance.now();
  state.row = { at: Date.now(), command: state.command, run: key(state.run), work: key(state.work),
    reads: 0, readMs: 0, parseMs: 0, writes: 0, writeMs: 0, waitMs: 0, heldMs: 0, orca: [], events: [] };
}

export async function measure(home, command, options, execute) {
  if (process.env.EDICT_PROFILE === '0') return execute();
  return context.run({ home, command, run: options.run, work: options.work }, async () => {
    beginRound();
    let status = 1;
    try { status = await execute(); return status; }
    finally { finishRound(status === 0); }
  });
}

export function bindRun(id) {
  const row = profile();
  if (row) row.run = key(id);
}

// A receipt replay counts only when its transaction commits the change.
export function stageEvent(type, op, message) {
  const row = profile(), pending = row?.pending;
  if (!pending || (op.runId && key(op.runId) !== row.run)) return;
  pending.push({ v: 2, at: Date.now(), type, role: Object.hasOwn(ROLES, op.role) ? op.role : undefined,
    position: ['head', 'executor'].includes(op.position) ? op.position : undefined,
    phase: ['planning', 'plan-review', 'coordination', 'implementation', 'verification'].includes(op.phase) ? op.phase : undefined,
    attempt: op.replaces ? 'retry' : ['replacement', 'continuation', 'start'].includes(op.operationKind) ? op.operationKind : undefined,
    queue: key(op.queueId), question: key(op.questionId),
    blocks: op.questionId && Array.isArray(op.blocks) ? [...new Set(op.blocks.map(key).filter(Boolean))] : undefined,
    work: key(op.work), operation: key(op.id), dispatch: key(op.dispatchId),
    message: key(message?.forwardOf || message?.id) });
}

export function recordOrca(args, start, result) {
  const row = profile();
  if (!row) return;
  const name = args[0] === 'status' ? 'status' : args.slice(0, 2).join(' ');
  row.orca.push({ name: /^[a-z-]+( [a-z-]+)?$/.test(name) ? name : 'other',
    ms: ms(performance.now() - start), exit: result?.status ?? null });
}

function files(root) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory() && /^\d{4}-\d\d-\d\dT\d\d$/.test(d.name))
    .flatMap(d => {
      const dir = path.join(root, d.name);
      return fs.readdirSync(dir, { withFileTypes: true }).filter(f => f.isFile() && /^edict-\d+\.jsonl$/.test(f.name))
        .map(f => path.join(dir, f.name));
    }).sort();
}

// Sweep once per new UTC hour, never on each short-lived CLI invocation.
function prune(root, now) {
  const cutoff = new Date(now - 14 * 86400000).toISOString().slice(0, 13);
  let bytes = 0;
  for (const file of files(root).reverse()) {
    const dir = path.dirname(file);
    const size = fs.statSync(file).size;
    if (path.basename(dir) >= cutoff && bytes + size <= 100 * 1024 * 1024) { bytes += size; continue; }
    fs.unlinkSync(file);
    try { fs.rmdirSync(dir); } catch (error) { if (error.code !== 'ENOTEMPTY') throw error; }
  }
}

let warned = false;
export function finishRound(ok) {
  const row = profile();
  if (!row) return;
  const state = context.getStore();
  state.row = null;
  try {
    row.ms = ms(performance.now() - state.start);
    row.ok = ok;
    for (const k of ['readMs', 'parseMs', 'writeMs', 'waitMs', 'heldMs']) row[k] = ms(row[k]);
    const root = path.join(state.home, 'performance');
    const dir = path.join(root, new Date().toISOString().slice(0, 13));
    const created = fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(dir, 'edict-' + process.pid + '.jsonl'), JSON.stringify(row) + '\n', { mode: 0o600 });
    if (created) prune(root, Date.now());
  } catch {
    if (!warned) process.emitWarning('Edict 效能紀錄寫入或清理失敗，統計可能不完整');
    warned = true;
  }
}

// Merge overlapping wall-clock spans, including those belonging to different executors.
function duration(spans) {
  let end = -Infinity, total = 0;
  for (const [a, b] of spans.slice().sort((x, y) => x[0] - y[0])) {
    total += Math.max(0, b - Math.max(a, end));
    end = Math.max(end, b);
  }
  return total;
}

function summarize(events, window) {
  const legacy = events.filter(e => e.v !== 2).length;
  const coverage = !events.length ? 'empty' : !legacy ? 'current' : legacy === events.length ? 'legacy' : 'mixed';
  const active = [], waiting = [], phases = new Map(), reasons = new Map(), pending = new Map();
  const executing = new Set();
  const counts = { executorStarts: 0, retries: 0, continuations: 0, replacements: 0,
    planReturns: 0, acceptanceReturns: 0, closureReturns: 0, queueDrops: 0, answers: 0, reopened: 0 };
  let unmatched = 0;
  function record(groups, all, label, a, b) {
    const span = [a, b];
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(span);
    all.push(span);
  }
  function close(id, at) {
    const start = pending.get(id);
    if (!start) { unmatched++; return; }
    record(reasons, waiting, start.reason, start.at, at);
    pending.delete(id);
  }
  for (const e of events) {
    if (e.position === 'executor' && e.type === 'dispatch') {
      executing.add(e.operation);
      counts.executorStarts++;
      if (e.attempt === 'retry') counts.retries++;
      if (e.attempt === 'continuation') counts.continuations++;
      if (e.attempt === 'replacement') counts.replacements++;
    }
    if (e.position === 'executor' && e.type === 'settled') {
      executing.delete(e.operation);
      if (e.observedMs === undefined) unmatched++;
      else record(phases, active, e.phase || 'unknown', e.at - e.observedMs, e.at);
    }
    if (e.type === 'plan-approval-rejected') counts.planReturns++;
    if (e.type === 'artifact-acceptance-rejected') counts.acceptanceReturns++;
    if (e.type === 'closure-confirmation-rejected') counts.closureReturns++;
    if (e.type === 'queue-dropped') counts.queueDrops++;
    if (e.queue && ['queue-queued', 'queue-offered', 'queue-started', 'queue-cancelled', 'queue-dropped'].includes(e.type)) {
      const id = 'queue:' + e.queue;
      if (pending.has(id) || e.type !== 'queue-queued') close(id, e.at);
      if (e.type === 'queue-queued') pending.set(id, { reason: 'inQueue', at: e.at });
      if (e.type === 'queue-offered') pending.set(id, { reason: 'slotOffered', at: e.at });
    }
    if (e.type === 'question-asked' || e.type === 'question-reopened') {
      if (e.type === 'question-reopened') counts.reopened++;
      pending.set('question:' + e.question, { reason: 'answer', at: e.at });
    }
    if (e.type === 'question-answered' || e.type === 'question-withdrawn') {
      if (e.type === 'question-answered') counts.answers++;
      close('question:' + e.question, e.at);
    }
    const pause = 'pause:' + (e.work || 'run');
    if (e.type === 'control-pause' && !pending.has(pause)) pending.set(pause, { reason: 'paused', at: e.at });
    if (e.type === 'control-resume' || (e.type === 'control-cancel' && pending.has(pause))) close(pause, e.at);
    if (e.type === 'forwarding' && e.queueMs !== undefined) record(reasons, waiting, 'forward', e.at - e.queueMs, e.at);
  }
  const totals = groups => Object.fromEntries([...groups].map(([name, spans]) => [name, duration(spans)]));
  // A missing counter in an older capture is not evidence that nothing happened.
  if (coverage !== 'current') {
    for (const name of ['retries', 'continuations', 'replacements', 'queueDrops', 'answers', 'reopened']) {
      if (!counts[name]) counts[name] = null;
    }
  }
  const spans = [...active, ...waiting];
  const executorMs = duration(active), coveredMs = duration(spans);
  const unclassified = window && window[1] >= window[0] ? window[1] - window[0] -
    duration(spans.map(([a, b]) => [Math.max(a, window[0]), Math.min(b, window[1])])) : null;
  return { coverage, executorMs, phaseMs: totals(phases), waitMs: duration(waiting), waitByReasonMs: totals(reasons),
    waitOutsideExecutorMs: coveredMs - executorMs, ...(window ? { unclassifiedMs: unclassified } : {}),
    counts, unmatched: unmatched + pending.size + executing.size };
}

function workSummary(timeline) {
  const groups = new Map();
  for (const e of timeline) {
    for (const work of e.work ? [e.work] : Array.isArray(e.blocks) ? e.blocks : []) {
      if (!groups.has(work)) groups.set(work, []);
      groups.get(work).push(e);
    }
  }
  return [...groups].map(([work, events]) => {
    const start = events.find(e => e.type === 'work-added')?.at;
    const end = events.findLast(e => e.type === 'closure-confirmation-approved')?.at;
    const plan = events.find(e => e.type === 'planned')?.at;
    const approved = events.find(e => e.type === 'plan-approval-approved')?.at;
    const between = (a, b) => b >= a ? b - a : null;
    return { work, elapsedMs: between(start, end), toFirstPlanMs: between(start, plan),
      toFirstApprovalMs: between(plan, approved), ...summarize(events, [start, end]) };
  });
}

export function report(home, run, work) {
  const groups = new Map(), timeline = [], filter = key(run), target = key(work);
  let skipped = 0;
  for (const file of files(path.join(home, 'performance'))) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      let row;
      try { row = JSON.parse(line); } catch { skipped++; continue; }
      if (!row || typeof row.command !== 'string' || !Number.isFinite(row.ms) ||
          !Array.isArray(row.events) || !row.events.every(e => Number.isFinite(e?.at)) ||
          !Array.isArray(row.orca) || !row.orca.every(c => Number.isFinite(c?.ms))) { skipped++; continue; }
      if (filter && row.run !== filter) continue;
      const events = target ? row.events.filter(e => e.work === target || (Array.isArray(e.blocks) && e.blocks.includes(target))) : row.events;
      if (target && !events.length) continue;
      if (!groups.has(row.command)) groups.set(row.command, []);
      groups.get(row.command).push(row);
      if (filter) timeline.push(...events);
    }
  }
  const commands = Array.from(groups, ([command, rows]) => {
    const times = rows.map(r => r.ms).sort((a, b) => a - b);
    const total = field => ms(rows.reduce((sum, r) => sum + r[field], 0));
    const calls = rows.flatMap(r => r.orca);
    const n = rows.length;
    return { command, count: n, failures: rows.filter(r => !r.ok).length,
      medianMs: ms((times[Math.floor((n - 1) / 2)] + times[Math.floor(n / 2)]) / 2), p95Ms: times[Math.ceil(n * .95) - 1],
      orcaCalls: calls.length, orcaMs: ms(calls.reduce((sum, c) => sum + c.ms, 0)),
      reads: total('reads'), readMs: total('readMs'), parseMs: total('parseMs'),
      writes: total('writes'), writeMs: total('writeMs'), waitMs: total('waitMs'), heldMs: total('heldMs') };
  });
  if (!filter) return { commands, skipped };
  const queued = new Map(), sent = new Map(), dispatched = new Map();
  for (const e of timeline.sort((a, b) => a.at - b.at)) {
    if (e.message && e.type === 'owner-required') queued.set(e.message, e.at);
    if (e.message && e.type === 'forwarding' && queued.has(e.message)) {
      e.queueMs = e.at - queued.get(e.message);
      queued.delete(e.message);
    }
    if (!e.operation) continue;
    if (['requested', 'sending', 'forwarding'].includes(e.type)) sent.set(e.operation, e.at);
    if (e.type === 'dispatch') dispatched.set(e.operation, e.at);
    if (['dispatch', 'delivered'].includes(e.type) && sent.has(e.operation)) e.confirmationMs = e.at - sent.get(e.operation);
    if (e.type === 'settled' && dispatched.has(e.operation)) e.observedMs = e.at - dispatched.get(e.operation);
  }
  const works = workSummary(timeline).filter(x => !target || x.work === target);
  return { commands, skipped, summary: summarize(timeline), works, timeline };
}

import fs from 'node:fs';
import { setupReview, version as reviewVersion, pendingQuestions, chatChange, applyFeedback, replyReview } from './review.mjs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { home, readSession, requireActive, atomicJSON, writeSession, readJSON } from './session.mjs';
import { ROLES, HANLIN_WRITE_LIMIT, HANLIN_HEAD_LIMIT, workerSpec } from './roles.mjs';
import { resolveSettings } from './config.mjs';
import { geometry, mergeGeometry, overlapDetails } from './ranges.mjs';
import { NativeRuntime, sendArgs, startArgs, preflightNative, nativeArgs, HANDOFF_SUBJECT } from './native.mjs';
import { windowsCommandLength } from './orca.mjs';
import { relayStatus, logTaijianCheck, taijianChecks, kickRelay } from './relay-heartbeat.mjs';
import { nativeWithReceipt, saveNativeReceipt, nativeReceipts, acknowledgeNativeReceipts } from './workflow-receipts.mjs';
import { bindRun, profile, stageEvent } from './performance.mjs';

const departments = ['hubu', 'libu', 'bingbu', 'xingbu', 'gongbu', 'libu_hr'];
// A department hands a delivery straight to 刑部 for acceptance and 刑部 returns rework straight to it, so the
// deliver-verify-fix loop does not wait on a 尚書 turn each way; 尚書 still hears the outcome.
// 尚書 may run a small department job itself: it delegates that department's executors without opening a head.
const mayDelegate = (actor, role) => actor.position === 'head' && (actor.role === role || actor.role === 'shangshu' && departments.includes(role));
const departmentRoutes = role => !departments.includes(role) ? [] : role === 'xingbu' ? ['shangshu', ...departments.filter(x => x !== 'xingbu')] : ['shangshu', 'xingbu'];
const hash = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const fail = message => { throw new Error(message); };
// Same digest as hash(fs.readFileSync(file)), which hashes the Buffer's JSON form; stored digests use that form,
// and reading it in chunks keeps a large file under Node's string length limit.
export function fileDigest(file) {
  const digest = createHash('sha256').update('{"type":"Buffer","data":['), chunk = Buffer.alloc(1 << 20), fd = fs.openSync(file, 'r');
  try {
    for (let n, first = true; (n = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0; first = false) digest.update((first ? '' : ',') + chunk.subarray(0, n).join(','));
  } finally { fs.closeSync(fd); }
  return digest.update(']}').digest('hex');
}
const validId = value => typeof value === 'string' && value.trim().length > 0;
const displayText = value => String(value).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').replace(/\s+/gu, ' ').trim().slice(0, 72);
export const TASK_TITLE_LIMIT = 80;
const memberTag = memberId => `｜${memberId.slice(0, 8)}`;
export function taskTitle(label, memberId) {
  const tag = memberTag(memberId), body = label.endsWith(tag) ? label.slice(0, -tag.length) : label;
  return body.length + tag.length <= TASK_TITLE_LIMIT ? body + tag : `${body.slice(0, TASK_TITLE_LIMIT - tag.length - 1)}…${tag}`;
}
// A start whose answer was lost is judged from Orca's task list only after this long, so a slow start is never taken
// for one that did not happen.
export const START_SETTLE_MS = 15 * 60 * 1000;
function memberSummary(run, member) {
  const operations = Object.values(run.operations).filter(x => x.memberId === member.id);
  const nativeOperation = operations.findLast(x => x.dispatchId && x.dispatchId === member.dispatchId);
  const op = operations.findLast(x => x.dispatchId && x.dispatchId === member.dispatchId || x.state === 'message-delivered') || operations.at(-1);
  const item = run.items[op?.work], supervisor = run.members[member.supervisor];
  const assignment = displayText((item && amendedTitle(run, item)?.title) || op?.title || item?.title || (member.id === 'root' ? '需求與工作控制' : '協調與交接'));
  const title = member.title || ROLES[member.role]?.name || member.role;
  const label = `${title}｜${op?.work ? `${displayText(op.work)} ` : ''}${assignment}${supervisor ? `｜←${supervisor.title || ROLES[supervisor.role]?.name}` : ''}｜${member.id.slice(0, 8)}`;
  return { memberId: member.id, role: member.role, position: member.position, title, label, assignment,
    supervisorId: member.supervisor || null, work: op?.work || null, scopes: member.scopes,
    dispatchId: member.dispatchId || null, worktree: nativeOperation?.native?.projection?.workspace?.id || op?.root || op?.worktree || run.project,
    operationState: op?.state || null, workerState: nativeOperation?.native?.state || nativeOperation?.native?.workerState || null,
    observedAt: nativeOperation?.observedAt || null, retired: member.retired || false, presentation: member.presentation || null };
}
function hierarchy(run, scopes) {
  const members = Object.values(run.members);
  let visible = members;
  if (scopes) {
    const ids = new Set(members.filter(member => member.scopes.some(id => scopes.includes(id))).map(member => member.id));
    for (const id of ids) {
      let parent = run.members[id]?.supervisor;
      while (parent && !ids.has(parent)) { ids.add(parent); parent = run.members[parent]?.supervisor; }
    }
    visible = members.filter(member => ids.has(member.id));
    run = { ...run, operations: Object.fromEntries(Object.entries(run.operations).filter(([, op]) => !op.work || scopes.includes(op.work))) };
  }
  const nodes = visible.map(member => ({ ...memberSummary(run, member), scopes: scopes ? member.scopes.filter(id => scopes.includes(id)) : member.scopes, children: [] }));
  const byId = new Map(nodes.map(node => [node.memberId, node]));
  const roots = [];
  for (const node of nodes) {
    const parent = byId.get(node.supervisorId);
    if (parent) parent.children.push(node); else roots.push(node);
  }
  return roots;
}
const text = (value, label) => typeof value === 'string' && value.trim() ? value : fail(`缺少 ${label}`);
const list = (value, label) => Array.isArray(value) && value.every(x => typeof x === 'string' && x.trim()) ? [...new Set(value)] : fail(`${label} 必須是非空字串陣列`);
const subset = (a, b) => a.every(x => b.includes('*') || b.some(y => x === y || x.startsWith(y + '/')));
const resourceSubset = (a, b) => a.every(x => b.includes('*') || b.includes(x));
// work show output: raw Orca receipts and worker rows repeat every message body and pushed one Run
// (run_196d0722f532, 2370 operations) to 67 MB, past agents' 30 MB output buffers. Compact keeps their IDs and
// state; a continuation's spec is its message body, kept once in messages. files=false lists only how many files
// an operation delivered (the item's result still lists them).
function receiptIds(r) {
  if (!r || typeof r !== 'object') return r;
  return { messageId: r.messageId ?? r.message?.id ?? null, dispatchId: r.dispatchId ?? null, taskId: r.taskId ?? null, ...(r.error ? { error: r.error.code || r.error.message || true } : {}) };
}
// Records of a closed item (done or cancelled) that no later step reads in full: an ended operation and a message
// that was delivered or dismissed. Their bulky payloads (spec, message body, Orca receipts) are what made the state
// file grow with every message ever sent (run_196d0722f532: 88.6 MB, about 60 MB of it in closed items).
const ARCHIVED_OPERATION_STATES = ['settled', 'message-delivered', 'forwarded'];
function archivable(run) {
  const closed = work => !!work && !!(run.items[work]?.done || run.items[work]?.cancelled);
  const operations = Object.values(run.operations).filter(op => !op.archived && closed(op.work) && ARCHIVED_OPERATION_STATES.includes(op.state) && !op.stopRequested);
  // A message is kept whole while its own send operation is still open, since settle may judge it again from the receipt.
  const messages = run.messages.filter(x => !x.archived && closed(x.work) && ['delivered', 'dismissed'].includes(x.state) && !x.notSent &&
    (!run.operations[x.id] || ARCHIVED_OPERATION_STATES.includes(run.operations[x.id].state)));
  return { operations, messages };
}
const archiveFile = runId => path.join(home(), 'archive', `${encodeURIComponent(runId)}.jsonl`);
function recentDiscussion(q) {
  const latest = new Map();
  for (const [index, part] of (q.parts || []).entries()) for (const e of part.log || []) {
    if (!['回覆','提問','要求修改','要求補充','退回重做','代理回覆'].includes(e.action) || !e.text) continue;
    const agent = e.action === '代理回覆';
    if ((latest.get(agent)?.at || '') > (e.at || '')) continue;
    latest.set(agent, {part:index + 1, version:e.version, at:e.at, action:e.action,
      excerpt:e.text.length > 240 ? e.text.slice(0,240) + '…' : e.text});
  }
  return [...latest.values()].sort((a,b) => (b.at || '').localeCompare(a.at || ''));
}
// Never promote a coordinator's paraphrase to a recorded user instruction.
function verifyMedia(run, db, q, spec) {
  if (['discussion','clarification'].includes(q.kind)) { delete q.mediaReview; return; }
  const media = [q.attachment, ...q.parts.flatMap(p=>p.files)].filter(a=>/^(image|video)\//.test(a?.type));
  if (!media.length) { delete q.mediaReview; return; }
  const scope=[...q.blocks || []].sort();
  const files=media.map(a=>({key:hash([scope,a.file]),name:a.name}));
  try {
    checkAttachments(run,db,q,spec,media);
  } catch (error) {
    error.submission={scope,files};
    throw error;
  }
  if (run.reminders) run.reminders=run.reminders.filter(r=>!r.mediaKey || !files.some(x=>x.key===r.mediaKey));
}

function failedReviews(run) {
  return (run.reminders || []).filter(x=>x.mediaKey);
}

function checkAttachments(run,db,q,spec,media) {
  const receipts = media.map(a=>{
    const receipt = run.mediaChecks?.[hash(a.file)];
    if (!receipt?.opened || receipt.more || (a.type.startsWith('video/') && !receipt.segment) || receipt.digest !== mediaDigest(a.file))
      fail(a.name+' 尚未送審，待太子查驗。用 inspect 搭配 options.file 查看本版檔案，影片需逐段讀到片尾。補齊後重送審查頁，勿改在聊天要求決定。');
    return receipt.digest;
  });
  const basis = workBasis(db,run.id,spec?.basis);
  if (!basis.sources.length) fail('媒體送審需指定原始交辦 R 或已回答的 Q 編號');
  q.mediaReview = {...basis, comparison:text(spec.basis.comparison,'basis.comparison（來源比對或不適用原因）'),receipts};
}
function mediaBytes(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size>128*1024*1024) fail('查驗限 128 MiB 內的媒體檔');
  return fs.readFileSync(file);
}
function mediaDigest(file) { return createHash('sha256').update(mediaBytes(file)).digest('hex'); }

function workBasis(db, runId, basis, previous = []) {
  const entries = db.intake?.[runId];
  // Archived text is evidence only. Authorization still uses pending instructions or a grant.
  const archive = db.resolvedIntake?.[runId];
  if (!Array.isArray(basis?.sources)) fail('請用 basis.sources 列出原始交辦 R 編號，basis.assumptions 列出團隊假設，無假設填 []');
  const sources = list(basis.sources, 'basis.sources').map(id => {
    if (/^Q[1-9]\d*$/.test(id)) {
      const q = [...db.runs[runId].answeredQuestions || [], ...db.runs[runId].reviewArchive || []]
        .find(x=>'Q'+x.number===id && !x.withdrawnAt && x.answeredAt && x.userQuote?.trim());
      if (!q) fail('找不到已回答的原話 '+id+'，請引用原始交辦 R 或有效回答 Q');
      return {id,text:q.userQuote};
    }
    const source = entries?.find(x => x.id === id && !x.viaHanlin) ?? previous.find(x => x.id === id)
      ?? (archive && Object.hasOwn(archive,id) ? archive[id] : undefined);
    if (!source || source.text === '<REDACTED>' || source.text.endsWith('…（已截短）')) fail('找不到完整交辦原文 ' + id);
    return {id, text:source.text};
  });
  if (!sources.length && entries?.some(x => !x.viaHanlin && x.text !== '<REDACTED>' && !x.text.endsWith('…（已截短）'))) fail('請指定相關原始交辦 R 編號，不可拿團隊假設代替原話');
  return {sources, assumptions:list(basis.assumptions, 'basis.assumptions'), ...(!sources.length ? {unverified:true} : {})};
}

function workContext(run, item, owner) {
  const related = q => q.blocks?.includes(item.id) || q.gitJob?.source === item.id;
  const questions = [...run.reviewArchive || [], ...run.answeredQuestions || [], ...pendingQuestions(run)].filter(related);
  const ids = new Set([item.id, ...questions.map(q => 'Q'+q.number)]);
  const history = run.history.filter(x => x.work === item.id || x.links?.some(id => ids.has(id)))
    .map(x => x.action === 'request-resolved' ? {...x,sourceId:x.sourceId ?? null} : x);
  const reviews = questions.map(q => ({
    ...(owner && q.parts?.length && {discussion:recentDiscussion(q)}),
    number:q.number, title:(q.question || '').split('\n')[0], at:q.at, answer:q.answer, userQuote:q.userQuote,
    withdrawnAt:q.withdrawnAt, reason:q.reason, replaces:q.replaces, replacedBy:q.replacedBy,
    ...(q.gitJob && {fileCount:q.gitJob.files.length})
  }));
  const folders = new Map();
  for (const {file} of item.result?.files || []) {
    const dir = path.dirname(path.relative(run.project,file));
    folders.set(dir,(folders.get(dir) || 0)+1);
  }
  return {history,reviews,deliveryByFolder:Object.fromEntries(folders),
    ...(folders.size && {fileDigestFormat:'SHA-256(JSON.stringify(Buffer))'})};
}
function compactView(view, { files }) {
  const bodies = new Map(view.messages.map(m => [m.id, m.body]));
  const operations = Object.fromEntries(Object.entries(view.operations).map(([id, op]) => {
    const { physicalReads, physicalWrites, receiptHistory, rawReceipt, recovery, deliveryCheck, receipt, native, spec, result, ...rest } = op;
    const inMessage = spec !== undefined && bodies.get(op.id) === spec;
    return [id, { ...rest,
      ...(receipt !== undefined ? { receipt: receiptIds(receipt) } : {}),
      ...(native ? { native: { state: native.workerState || native.state || native.status || null, stage: native.stage || native.projection?.stage?.detail || null } } : {}),
      ...(inMessage ? { specInMessage: true } : spec !== undefined ? { spec } : {}),
      ...(result !== undefined ? { result: !files && Array.isArray(result?.files) ? { ...result, files: result.files.length } : result } : {}) }];
  }));
  const messages = view.messages.map(({ rawReceipt, receipt, ...message }) => ({ ...message, ...(receipt !== undefined ? { receipt: receiptIds(receipt) } : {}) }));
  return { ...view, operations, messages };
}
function markSettled(op) {
  if (op.state !== 'settled' && op.dispatchId) stageEvent('settled', op);
  op.state = 'settled';
}
function executionSettled(row) {
  const state = row.workerState || row.state || row.status;
  if (['completed', 'succeeded', 'stopped'].includes(state)) return true;
  if (!['failed', 'abandoned'].includes(state) || row.projection?.liveness?.verdict === 'live') return false;
  const stage = row.stage || row.projection?.stage?.detail;
  // Failed while creating its terminal: no agent ever ran for this Dispatch (Orca: "nothing was sent").
  if (state === 'failed' && stage === 'terminal_create' && !validId(row.agentTerminalHandle)) return true;
  const missing = row.hostScope?.kind === 'local' &&
    (stage === 'terminal_missing' || stage === 'settled' && row.observation?.status === 'missing');
  return missing || row.terminalState === 'released' || row.resource?.releaseState === 'released' || row.resource?.ownershipState === 'released' || row.projection?.liveness?.verdict === 'exited';
}
// open(): Dispatches with an operation Edict has not settled yet. Only those can still settle, and every other row
// costs one native read, so a long Run whose failed Dispatches were settled long ago skips the lookup entirely.
function followUpSettlements(rows, runtime, runId, open) {
  const id = row => row.dispatchId || row.id;
  const state = row => row.workerState || row.state || row.status;
  const released = row => row.terminalState === 'released' || row.resource?.releaseState === 'released' ||
    row.resource?.ownershipState === 'released' || row.projection?.liveness?.verdict === 'exited';
  let failed = rows.filter(row => ['failed', 'abandoned'].includes(state(row)) && !executionSettled(row));
  if (failed.length) { const unsettled = open(); failed = failed.filter(row => unsettled.has(id(row))); }
  const children = new Map(), byId = new Map(rows.map(row => [id(row), row]));
  if (!failed.length) return new Map();
  const dispatches = new Map();
  // Native reads must finish before the workflow transaction. followUpOf selects the
  // parent; terminal handles only corroborate that relationship when available.
  const lookup = row => {
    if (!dispatches.has(id(row))) {
      let dispatch;
      try { dispatch = runtime.dispatch(id(row)); } catch { /* Keep unconfirmed claims. */ }
      dispatches.set(id(row), dispatch?.id === id(row) && dispatch.runId === runId &&
        dispatch.taskId === row.taskId ? dispatch : null);
    }
    return dispatches.get(id(row));
  };
  for (const row of rows) {
    const dispatch = lookup(row);
    if (!dispatch || !validId(dispatch.followUpOf)) continue;
    if (validId(row.agentTerminalHandle) && validId(dispatch.assigneeHandle) &&
        dispatch.assigneeHandle !== row.agentTerminalHandle) continue;
    const parent = byId.get(dispatch.followUpOf);
    if (!parent) continue;
    const parentDispatch = validId(parent.agentTerminalHandle) ? null : lookup(parent);
    if (!validId(parent.agentTerminalHandle) && !parentDispatch) continue;
    const parentTerminal = validId(parent.agentTerminalHandle) ? parent.agentTerminalHandle : parentDispatch.assigneeHandle;
    const childTerminal = validId(row.agentTerminalHandle) ? row.agentTerminalHandle : dispatch.assigneeHandle;
    if (validId(parentTerminal) && validId(childTerminal) && parentTerminal !== childTerminal) continue;
    const siblings = children.get(dispatch.followUpOf) || [];
    siblings.push(row); children.set(dispatch.followUpOf, siblings);
  }
  const settled = (row, seen) => {
    if (seen.has(id(row)) || ['failed', 'abandoned'].includes(state(row)) && row.projection?.liveness?.verdict === 'live') return false;
    const next = new Set([...seen, id(row)]), followUps = children.get(id(row)) || [];
    if (followUps.length && !followUps.every(child => settled(child, next))) return false;
    return executionSettled(row) || released(row) ||
      ['failed', 'abandoned'].includes(state(row)) && followUps.length > 0;
  };
  return new Map(failed.filter(row => (children.get(id(row)) || []).length && settled(row, new Set()))
    .map(row => [id(row), { reason: 'native-follow-up-settled', followUpDispatchIds: children.get(id(row)).map(id) }]));
}
const safeRanges = (values, label) => list(values, label).map(value => {
  const normalized = path.posix.normalize(value.replaceAll('\\', '/'));
  if (value === '*') return value;
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../') || path.posix.isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized) || /[*?\[\]]/.test(normalized)) fail('工作範圍只接受專案相對路徑或單獨的 *');
  return normalized.replace(/\/$/, '');
});

// Extra read roots: [{ root: <existing absolute directory>, reads: [<root-relative ranges>] }]. Roots are stored by
// their real path so subset checks compare one spelling; claims use physical identities from geometry().
function realDirectory(value, label) {
  // On Windows a leading single slash is drive-relative, not absolute; require a drive or UNC root there.
  if (typeof value !== 'string' || !value.trim() || !path.isAbsolute(value) || process.platform === 'win32' && /^[\\/](?![\\/])/.test(value)) fail(`${label} 必須是既有目錄的絕對路徑`);
  let real;
  try { real = fs.realpathSync.native(path.resolve(value)); } catch { fail(`${label} 不存在：${value}`); }
  if (!fs.statSync(real).isDirectory()) fail(`${label} 不是目錄：${value}`);
  return real;
}
function extraReadList(values, label = 'extraReads') {
  if (values === undefined) return [];
  if (!Array.isArray(values)) fail(`${label} 必須是 {root, reads} 物件陣列`);
  const merged = [];
  for (const entry of values) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).some(key => !['root', 'reads'].includes(key))) fail(`${label} 每項只接受 root 與 reads`);
    const root = realDirectory(entry.root, `${label}.root`), reads = safeRanges(entry.reads, `${label}.reads`);
    if (!reads.length) fail(`${label}.reads 不可為空`);
    const existing = merged.find(x => sameDirectory(x.root, root));
    if (existing) existing.reads = [...new Set([...existing.reads, ...reads])]; else merged.push({ root, reads });
  }
  return merged;
}
// A UNC share and a drive path can name one directory (e.g. \\localhost\C$\x and C:\x); realpath keeps both
// spellings and a share cannot be mapped back to a drive safely, so roots compare by physical directory identity.
function directoryIdentity(dir) {
  try { const stat = fs.statSync(dir, { bigint: true }); return stat.isDirectory() ? `${stat.dev}:${stat.ino}` : null; } catch { return null; }
}
function sameDirectory(a, b) {
  if (a === b) return true;
  const left = directoryIdentity(a);
  return left !== null && left === directoryIdentity(b);
}
const extraGeometry = extras => mergeGeometry(...extras.map(x => geometry(x.root, x.reads)));
// Expanded physical claims are computed from an operation's declared ranges and kept only while it is outstanding;
// continuations and replacements recompute them, so settled operations never carry a file-tree expansion.
const operationShape = op => ({ physicalReads: mergeGeometry(geometry(op.root, op.reads || []), extraGeometry(op.extraReads || [])), physicalWrites: geometry(op.root, op.writes || []) });
function compactGeometry(db) {
  for (const run of Object.values(db.runs)) {
    const active = new Set(outstanding(run).map(x => x.id));
    for (const op of Object.values(run.operations)) if (!active.has(op.id)) { delete op.physicalReads; delete op.physicalWrites; }
  }
}
// Built-in convention: git:<common dir> names the shared git metadata a commit or merge writes. It is canonicalised to
// the real common dir so every spelling of one repository yields the same exclusive resource name.
// 翰林學士 and its 待詔 skip plan and review, so what they may write is bounded here: a few named files, never a directory.
function executionScope(data) {
  const writes = safeRanges(data?.writes, 'writes'), acceptance = list(data.acceptance, 'acceptance');
  if (!writes.length || writes.includes('*') || !acceptance.length) fail('執行授權需具體寫入範圍及驗收條件');
  return { title:text(data.title, 'title'), requirement:text(data.requirement, 'requirement'), writes, acceptance };
}

const unusedGrant = q => q.execution && q.answer === '授權執行' && !q.withdrawnAt && !q.usedBy;
export function unusedGrants(run) {
  return [...run.answeredQuestions || [], ...run.reviewArchive || []]
    .filter(unusedGrant)
    .map(({number, execution}) => ({ authorization:'Q' + number, ...execution }));
}

function grantIndex(run, writes, page = 1) {
  const rows = [];
  for (const q of [...pendingQuestions(run), ...run.answeredQuestions || [], ...run.reviewArchive || []]) {
    if (!q.execution || q.withdrawnAt || q.usedBy || (q.answer && !unusedGrant(q))) continue;
    const scope = q.execution;
    if (writes.length && !subset(writes, scope.writes)) continue;
    rows.push({id:'Q'+q.number, state:unusedGrant(q) ? 'approved' : 'pending', title:scope.title.slice(0,64)});
  }
  return {total:rows.length, page, grants:rows.slice((page-1)*6,page*6)};
}

function needsGrant(run, writes) {
  return !subset(writes, ['results']) &&
    [...pendingQuestions(run), ...run.answeredQuestions || [], ...run.reviewArchive || []].some(q => !q.gitJob);
}

function hanlinWrites(values, root, run) {
  const writes = values === undefined || values?.length === 0 ? [] : safeRanges(values, 'writes');
  if (writes.length > HANLIN_WRITE_LIMIT || writes.includes('*') || writes.some(x => fs.statSync(path.join(root, x), { throwIfNoEntry: false })?.isDirectory()))
    fail(`翰林學士一次最多改 ${HANLIN_WRITE_LIMIT} 個檔案，不接受目錄或 *；超出時回報太子改走完整流程`);
  if (needsGrant(run, writes)) fail('審奏後新增專案修改請以授權工作交辦，不能改由翰林寫入');
  return writes;
}
function resourceList(values, label) {
  return [...new Set(list(values, label).map(name => {
    if (!name.startsWith('git:')) return name;
    const dir = realDirectory(name.slice(4), 'git: 資源');
    if (!fs.existsSync(path.join(dir, 'HEAD'))) fail(`git: 資源必須指向 git common dir（git rev-parse --git-common-dir 的結果）：${name}`);
    if (fs.existsSync(path.join(dir, 'commondir'))) fail(`git: 資源指向單一工作樹的 git dir；請改用 git rev-parse --git-common-dir 的結果：${name}`);
    return `git:${dir.replaceAll('\\', '/')}`;
  }))];
}

const appliedReceipts = Symbol('applied-native-receipts');
function readDb() {
  const file = path.join(home(), 'workflow.json');
  const version = () => {
    // Backup hard links change ctime without changing this snapshot's contents.
    try { const s = fs.statSync(file, { bigint: true }); return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}`; }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  for (;;) {
    const before = version();
    const db = before === null ? { version: 2, sequence: 0, runs: {}, intents: {} } : readJSON(file, profile());
    if (db.version !== 2) fail('工作資料格式不支援；未轉換或覆寫');
    const applied = [];
    db.appliedNativeReceipts ??= {};
    for (const { file, id, event } of nativeReceipts(db.appliedNativeReceipts)) {
      if (Object.hasOwn(db.appliedNativeReceipts, id) || applyNativeReceipt(db, event)) {
        // Commit the marker and its effects together; unlink is only garbage collection.
        db.appliedNativeReceipts[id] = true;
        applied.push(file);
      }
    }
    // A concurrent commit may acknowledge a receipt after this reader loaded the old main file.
    if (before !== version()) continue;
    Object.defineProperty(db, appliedReceipts, { value: applied });
    return db;
  }
}

function newRun(id, session, project) {
  return { version: 2, id, session, project, enabled: true, paused: false, cancelled: false,
    members: { root: { id: 'root', role: 'taizi', position: 'coordinator', dispatches: [], scopes: ['*'] } },
    items: {}, operations: {}, decisions: [], messages: [], history: [] };
}
// Reconciliation is local and idempotent: it never calls Orca or resends an intent.
function applyNativeReceipt(db, event) {
  if (event.kind === 'open') {
    const intent = db.intents[event.requestId];
    if (!intent || intent.session !== event.session) return false;
    if (event.status === 'error') {
      if (intent.state !== 'accepted') { intent.state = 'unknown'; intent.error = event.error.message; }
    } else {
      if (!validId(event.receipt) || !validId(event.project)) return false;
      if (db.runs[event.receipt] && db.runs[event.receipt].session !== event.session) return false;
      intent.state = 'accepted'; intent.runId = event.receipt;
      db.runs[event.receipt] ??= newRun(event.receipt, event.session, event.project);
    }
    return true;
  }
  const run = db.runs[event.runId];
  if (!run || run.session !== event.session) return false;
  if (event.kind === 'takeover') {
    if (run.handoff?.requestId !== event.requestId) return false;
    if (event.status === 'returned') run.handoff.nativeReceipt = event.receipt;
    else if (run.handoff.state !== 'accepted') Object.assign(run.handoff, { state: 'unknown', error: event.error.message, rawReceipt: event.error.receipt });
    return true;
  }
  if (['presentation', 'draft'].includes(event.kind)) {
    const member = run.members[event.memberId];
    if (member?.dispatchId !== event.dispatchId) return false;
    if ((event.kind === 'presentation' ? member.presentation?.observedAt : member.draftSubmission?.at) > event.at) return true;
    if (event.kind === 'presentation') member.presentation = event.status === 'error'
      ? { state: 'unconfirmed', error: event.error.message, label: event.label, dispatchId: event.dispatchId, observedAt: event.at }
      : { ...event.receipt, label: event.label, dispatchId: event.dispatchId, observedAt: event.at };
    else member.draftSubmission = { at: event.at, receipt: event.receipt, error: event.error?.message ?? null };
    return true;
  }
  const op = run.operations[event.operationId];
  if (!op || (event.kind === 'stop' ? op.stopAttempt?.id : op.requestId) !== event.requestId) return false;
  if (event.kind === 'stop') {
    op.stopAttempt.state = event.status === 'error' ? 'unconfirmed' : 'accepted';
    if (event.status === 'error') Object.assign(op.stopAttempt, { error: event.error.message, code: event.error.code });
    else {
      op.stopAttempt.receipt = event.receipt;
      if (!event.receipt || typeof event.receipt !== 'object') op.stopAttempt.state = 'unconfirmed';
      else {
        const state = event.receipt.worker?.state || event.receipt.state;
        if (executionSettled({ ...event.receipt, ...event.receipt.worker, state })) { markSettled(op); op.native = { ...op.native, state }; op.stopRequested = false; }
      }
    }
    return true;
  }
  if (!['start', 'message', 'receipt'].includes(event.kind)) return false;
  if (event.status === 'returned') {
    if (!event.phase && event.receipt !== undefined && ['accepted', 'settled', 'message-delivered', 'forwarded'].includes(op.state) &&
        op.receiptHistory?.some(x => x.digest === hash(event.receipt))) return true;
    if (event.root) { op.root = event.root; op.physicalReads = event.physicalReads; op.physicalWrites = event.physicalWrites; }
    if (event.rootError) op.rootError = event.rootError;
    finalizeReceipt(db, run, op.id, event.receipt);
  } else if (['submitted', 'unknown', 'owner-required', 'refused'].includes(op.state)) {
    const error = event.error, record = run.messages.find(x => x.id === op.id);
    const ownerRequired = event.kind === 'message' && !record?.forwardOf && ownerRelayRequired(error);
    const refused = !ownerRequired && error.receipt?.ok === false && error.receipt.error?.data?.effectsApplied === false &&
      (event.kind === 'start' || error.receipt.error.data.spawn?.processStarted === false);
    op.state = ownerRequired ? 'owner-required' : refused ? 'refused' : 'unknown';
    op.error = error.message; op.rawReceipt = error.receipt;
    // A message the root dismissed keeps that state; a late failure receipt must not put it back in the relay queue.
    if (record && record.state !== 'dismissed') Object.assign(record, { state: op.state, error: error.message, rawReceipt: error.receipt });
    if (refused) {
      op.effectsApplied = false;
      if (record) {
        record.effectsApplied = false;
        if (op.work && event.previousResult) run.items[op.work].result = event.previousResult;
        if (record.forwardOf) reopenForward(run, record.forwardOf);
      } else run.members[op.memberId].retired = true;
    }
  }
  return true;
}

// A refused forward returns its original message to the owner-required queue only while that message is still
// waiting on the forward; one that was dismissed or forwarded since keeps its state.
function reopenForward(run, messageId) {
  const original = run.messages.find(x => x.id === messageId);
  if (original?.state === 'forwarding') original.state = 'owner-required';
}
function lockSnapshot(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) return null;
    return { stat, text: fs.readFileSync(file, 'utf8') };
  } catch (error) {
    // Windows may deny the read while the holder is removing the lock.
    // An unreadable snapshot never authorizes recovery. Retry under the existing deadline.
    if (error.code === 'ENOENT' || (process.platform === 'win32' && error.code === 'EPERM')) return null;
    throw error;
  }
}
function sameLock(a, b) { return a && b && a.stat.dev === b.stat.dev && a.stat.ino === b.stat.ino && a.text === b.text; }
function deadLock(snapshot) {
  if (!snapshot) return false;
  let owner;
  try { owner = JSON.parse(snapshot.text); } catch { return false; }
  if (owner.host !== os.hostname() || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
  try { process.kill(owner.pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
}
function openLock(file) {
  // Windows can deny exclusive creation while the previous lock is being deleted.
  for (let attempt = 0; ; attempt++) {
    try { return fs.openSync(file, 'wx', 0o600); }
    catch (error) {
      if (process.platform !== 'win32' || error.code !== 'EPERM' || attempt >= 2) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}
function recoverLock(file) {
  const original = lockSnapshot(file);
  if (!deadLock(original)) return false;
  const recovery = file + '.recovery';
  let fd;
  try { fd = openLock(recovery); }
  catch (error) { if (error.code === 'EEXIST') return false; throw error; }
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, host: os.hostname() }));
    const current = lockSnapshot(file);
    if (!sameLock(original, current) || !deadLock(current)) return false;
    fs.unlinkSync(file);
    return true;
  } finally { fs.closeSync(fd); fs.unlinkSync(recovery); }
}

function acquireWorkflowLock(lock) {
  const deadline = Date.now() + 30_000;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try { return openLock(lock); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (recoverLock(lock)) continue;
      if (Date.now() >= deadline) throw Object.assign(new Error(`工作資料鎖仍被使用或無法確認；本次尚未取得寫入權。請核對 ${lock} 及 ${lock}.recovery；不依鎖齡移除回收鎖`), { code: 'EDICT_LOCK_BUSY' });
      Atomics.wait(pause, 0, 0, 20);
    }
  }
}
function transaction(fn) {
  fs.mkdirSync(home(), { recursive: true, mode: 0o700 });
  const lock = path.join(home(), 'workflow.lock');
  const stats = profile(), start = performance.now();
  let fd;
  try { fd = acquireWorkflowLock(lock); }
  finally { if (stats) stats.waitMs += performance.now() - start; }
  const acquired = performance.now();
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, host: os.hostname(), nonce: randomUUID(), acquiredAt: new Date().toISOString() }));
    if (stats) stats.pending = [];
    const db = readDb();
    const result = fn(db);
    db.sequence++;
    if (process.env.EDICT_CHECK_INVARIANTS === '1') {
      const found = Object.entries(db.runs || {}).flatMap(([id, run]) => invariantViolations(run).map(x => `${id}: ${x}`));
      if (found.length) throw Object.assign(new Error(`Invariant violated:\n${found.join('\n')}`), { code: 'EDICT_INVARIANT' });
    }
    compactGeometry(db);
    const writing = performance.now();
    try { atomicJSON(path.join(home(), 'workflow.json'), db, { keepPrevious: true }); }
    finally { if (stats) stats.writeMs += performance.now() - writing; }
    if (stats) {
      stats.writes++;
      for (const event of stats.pending) stats.events.push(event);
    }
    acknowledgeNativeReceipts(db[appliedReceipts]);
    return result;
  } finally {
    if (stats) { delete stats.pending; stats.heldMs += performance.now() - acquired; }
    fs.closeSync(fd); fs.unlinkSync(lock);
  }
}

// A held composer draft belongs to this Dispatch only when it is Orca's own dispatch preamble or wake-up notice, the
// Edict worker spec header (roles.mjs workerSpec), or carries the start of one of the member's Edict specs.
// Anything else may be a human's half-typed text.
const squash = value => String(value ?? '').replace(/\s+/gu, ' ').trim();
function isWakeNotice(draft) {
  const text = squash(draft);
  const command = text.replace(/^You have \d+ (?:new )?orchestration messages?\b[.!]?\s*/i, '');
  return !command || /^Run `?orca orchestration check(?: --run [\w-]+)?(?: --terminal [\w-]+)?`?\.?$/i.test(command);
}
function dispatchDraft(draft, specs, runId, handle) {
  if (specs.some(spec => draft === spec)) return true;
  if (!isWakeNotice(draft) || !/^You have \d+ (?:new )?orchestration messages?[.!]? Run .*orca orchestration check/.test(draft)) return false;
  const run = draft.match(/--run ([\w-]+)/)?.[1], terminal = draft.match(/--terminal ([\w-]+)/)?.[1];
  return (!run || run === runId) && (!terminal || terminal === handle);
}
const THREE_HEADS = ['zhongshu', 'menxia', 'shangshu'];
function getRun(db, session, runId) {
  const run = db.runs[runId];
  if (!run || run.session !== session) fail('Run 不屬於本對話');
  // The 三省 heads act on every item; what they may do is already bounded by role, plan, approval and generation
  // checks. Their per-item grant only cost a turn whenever someone forgot it, so Runs saved with one are widened.
  for (const member of Object.values(run.members || {})) if (member.position === 'head' && THREE_HEADS.includes(member.role) && !member.scopes?.includes('*')) member.scopes = ['*'];
  return run;
}
// Orca lets only a Run's coordinator or a Dispatch's creator reopen a settled Dispatch. A peer head's send is then
// refused either as consumer_fenced or as task_not_found ("... is not a helper of Dispatch ..., No effects were
// applied."). Both are owner-relay cases for the original conversation, not unknown side effects: forward resends
// the same body as root, and the reopened Dispatch pair in the receipt rebinds the member.
function ownerRelayRequired(error) {
  if (error.code === 'consumer_fenced') return true;
  const native = error.receipt?.error;
  return error.code === 'task_not_found' && native?.data?.effectsApplied === false && /is not a helper of/.test(native.message || '');
}
function canContinueHead(run, op, receipt, id, parent) {
  const member = run.members[op.memberId], previous = run.operations[op.supersedes];
  return member?.position === 'head' && !member.retired && validId(parent) && member.dispatchId === parent &&
    previous?.memberId === member.id && previous.dispatchId === parent && op.sequence > (member.dispatchSequence ?? 0) &&
    !Object.values(run.members).some(m => m.dispatches.includes(id)) &&
    [receipt?.runId, receipt?.message?.run_id].every(x => x === undefined || x === run.id);
}

function bindDispatch(run, op, id, taskId, message) {
  const member = run.members[op.memberId], changed = op.dispatchId !== id;
  op.dispatchId = id; op.taskId = taskId;
  if (changed) stageEvent('dispatch', op, message);
  if (op.state !== 'settled') op.state = 'accepted';
  const currentSequence = member.dispatchSequence ?? Math.max(0, ...Object.values(run.operations).filter(x => x.dispatchId === member.dispatchId).map(x => x.sequence));
  if (op.sequence >= currentSequence) { member.dispatchId = id; member.dispatchSequence = op.sequence; }
  if (!member.dispatches.includes(id)) member.dispatches.push(id);
}

function memberFor(run, identity) {
  if (identity.owner) return run.members.root;
  const member = Object.values(run.members).find(x => x.dispatches.includes(identity.dispatchId));
  // Orca may create the follow-up after acknowledging delivery to the old dispatch.
  // Reconcile only a verified caller with an actual handoff. Reads use a snapshot, writes recheck under lock.
  if (!member && validId(identity.followUpOf) && validId(identity.taskId) && validId(identity.dispatchId)) {
    const { dispatchId, followUpOf, taskId } = identity;
    const op = Object.values(run.operations).findLast(o => {
      if (o.position !== 'head' || o.operationKind !== 'continuation' || o.state !== 'message-delivered' || o.dispatchId) return false;
      const target = o.receipt?.message?.to_handle;
      return (target === 'dispatch:' + dispatchId || target === 'dispatch:' + followUpOf) &&
        canContinueHead(run, o, o.receipt, dispatchId, followUpOf);
    });
    if (op) {
      bindDispatch(run, op, dispatchId, taskId, run.messages.find(m => m.id === op.id));
      return run.members[op.memberId];
    }
  }
  if (!member || member.dispatchId !== identity.dispatchId || member.retired) fail('原生呼叫者沒有有效團隊成員綁定');
  return member;
}
// Only the original caller may check its operation, except that root takes over once that caller is gone:
// recover only reads Orca records by request ID and mailbox, so it never resends.
function mayRecover(run, actor, op) {
  if (!op) return false;
  if (op.actorId === actor.id) return true;
  if (actor.id !== 'root') return false;
  const origin = run.members[op.actorId];
  return !origin || origin.retired || !Object.values(run.operations).some(x => x.memberId === origin.id && ['submitted', 'accepted', 'unknown'].includes(x.state));
}
// Codex invokes skills with $; Claude Code and the others with /. A non-default EDICT_HOME is named so the taker uses it.
// The accepted handoff the current coordinator took the Run with (null before any). A handoff keeps the session ID,
// so this is what tells the relay of one coordinator from the next.
// Once a handoff is exported the exporting conversation only waits: the taker decides from there on. Reads, sync and
// the relay (verbatim forwards, settling, revives) go on; any command that decides, dispatches or forwards by hand
// waits for the taker, or for handoff cancel.
export function handoffFrozen(workflow, runId, command, sub) {
  // A Run this conversation cannot read is left to the command, which reports its own error.
  const run = readDb().runs[runId], handoff = run?.session === workflow.session ? run.handoff : null;
  if (!['pending', 'accepting', 'unknown'].includes(handoff?.state)) return;
  if (['sync', 'stalls', 'relay', 'handoff'].includes(command) || command === 'work' && sub === 'show' || command === 'remind' && ['list', 'show'].includes(sub)) return;
  if (!workflow.runtime.identity(runId).owner) return;
  throw new Error(`已匯出交棒（${handoff.id}），等待接手：原對話不再派工、轉送、審查或修改，收到的訊息留給接手對話處理。要自己繼續協調，先執行 edict handoff cancel --run ${runId}`);
}

export function coordinatorEpoch(run) {
  return run.history.findLast(x => x.action === 'handoff-accept')?.id ?? null;
}
export function handoffPrompt(agent, file, env = process.env) {
  return `${agent === 'codex' ? '$edict' : '/edict'} handoff accept ${JSON.stringify(file)}${env.EDICT_HOME ? `（EDICT_HOME=${path.resolve(env.EDICT_HOME)}）` : ''}`;
}
// A member with a start, a delegation or a message still in flight or unresolved has not ended.
const busy = (run, member) => Object.values(run.operations).some(x => x.memberId === member.id && ['submitted', 'accepted', 'unknown'].includes(x.state));
const SWAP_NOTICE = '換手通知：原對話已安排由新成員以新設定接手你的職務。請立即把目前進度、未完成事項與下一步寫成交接說明（放在你的報告），不要再開始新的工作或委派，然後回報 worker_done 結束。你的下屬會由新成員接管。';
const SWAP_SPEC = '依原對話安排換手：以目前設定接手原成員的職務。原成員的交接說明在它最後的報告與訊息中。';
// The board shows member IDs cut to 8 characters, so a unique prefix of at least 8 names a member.
function memberKey(run, id) {
  if (typeof id !== 'string' || run.members[id]) return id;
  const found = id.length >= 8 ? Object.keys(run.members).filter(key => key.startsWith(id)) : [];
  if (found.length === 1) return found[0];
  fail(found.length ? `成員 ID ${id} 對應 ${found.length} 位成員；請用完整 ID` : `找不到成員 ${id}；用 board 成員欄的 ID 或完整成員 ID`);
}
function currentHolder(run, memberId) {
  let member = run.members[memberId];
  for (const seen = new Set(); member?.retired && member.replacedBy && !seen.has(member.id);) { seen.add(member.id); member = run.members[member.replacedBy]; }
  return member;
}
function amendedTitle(run, item) {
  const change = run.history.findLast(x => x.work === item.id && x.action === 'amend' && (x.changes?.acceptance || x.changes?.requirement || x.changes?.basis));
  return change && {
    title: '修訂 #' + change.sequence + ' · ' + displayText(change.reason),
    originalTitle: item.title,
    acceptanceUpdated: {sequence:change.sequence, at:change.at, reason:change.reason,
      note:'originalTitle 保留立案標題；歷次需求見 history，現行需求見 requirement。修訂部分以目前 acceptance 及核對過的使用者更正為準。'}
  };
}
function itemFor(run, id) { return run.items[id] || fail('工作項目不存在'); }
function generationFor(item, value) { if (value !== item.generation) fail('工作世代不符或未指定；舊指令不能作用於重新授權的工作'); }
function controlAllowed(run, item, active = true) {
  if (item?.carryPending) fail(`${item.id} 等待移到 ${item.carryPending}：只讓在途工作結束，不再派新工作；之後在新 Run 處理`);
  if (!active || run.enabled === false || run.paused || run.cancelled || item?.paused || item?.cancelled || item?.done) fail('工作已停用、暫停、取消或結案，禁止推進');
}
function roleIs(actor, ...roles) { if (!roles.includes(actor.role)) fail(`此操作不屬於 ${actor.role} 的職權`); }
function isHead(actor) { if (actor.position !== 'head' && actor.position !== 'coordinator') fail('執行代理沒有派工權'); }
// Planning-only work: the requirement authorizes no writes and nothing was delivered, so the approved plan is the result.
// The step a Review item waits on, in the order closure requires them.
// A part delivered while other parts are still being written is not ready for acceptance yet.
const implementing = (run, item) => outstanding(run, item).filter(x => x.position === 'executor' && x.phase === 'implementation');
function reviewQueue(run, item) {
  const questions = pendingQuestions(run).filter(q=>q.blocks?.includes(item.id));
  if (!questions.length) return {next:reviewStep(run,item),questions:[]};
  return {next:questions.map(q=>'Q'+q.number+(q.withdrawalRequest || q.parts?.some(p=>p.waiting)?' 待太子':' 審查頁')).join('、'),
    questions:questions.map(q=>'Q'+q.number)};
}

const preReviewNotice = Symbol('preReviewNotice');
function acceptanceFor(run, item) {
  return run.decisions.findLast(x => x.kind === 'artifact-acceptance' && x.work === item.id &&
    x.generation === item.generation && x.digest === item.result?.digest);
}
function waitingIntegration(run, item, accepted) {
  return accepted?.requiresIntegration && accepted.digest === item.result?.digest &&
    !run.messages.some(m => m.integration === accepted.id && m.state === 'delivered');
}
function canPreReview(run, item) {
  const notice = item.preReview;
  return notice && !notice.message && !run.cancelled && !run.paused && run.enabled !== false &&
    !item.done && !item.cancelled && !item.paused && !item.carryPending && notice.digest === item.result?.digest &&
    notice.generation === item.generation && notice.revision === item.revision && approval(run, item) &&
    acceptedByXingbu(item) && !acceptanceFor(run, item) && deliveryComplete(run, item) &&
    !outstanding(run, item).some(op => op.writes.length);
}
function reviewStep(run, item) {
  if (item.plan && !approval(run, item)) return '門下審查方案';
  if (!item.result) return '核可或驗收';
  const open = implementing(run, item).length;
  if (open) return `部門實作（${open} 項子工作還在進行）`;
  const accepted = acceptanceFor(run, item);
  if (accepted?.verdict === 'rejected') return '尚書依退回意見安排修正與重驗，超出授權或無法解決時立即回報';
  if (acceptedByXingbu(item) && (accepted?.verdict !== 'approved' || !validEvidence(accepted.evidence))) return '刑部驗收成果';
  if (waitingIntegration(run, item, accepted)) return '尚書確認本版整合後交門下';
  // A rejected closure of the current result goes back to 尚書; a changed result needs a new acceptance anyway.
  const closure = run.decisions.findLast(x => x.kind === 'closure-confirmation' && x.work === item.id && x.generation === item.generation && x.digest === item.result.digest);
  return closure?.verdict === 'rejected' ? '尚書依門下退回意見修正（成果有變更須重新經刑部驗收；只補證據時再交門下確認）' : '門下結案確認';
}
// 刑部 accepts what runs or ships (code, assets, executable settings); research, proposals, document wording, commits and
// recorded decisions are checked by 門下 at closure. 中書 chooses per plan and 門下 approves that choice with the plan.
const ACCEPTERS = ['xingbu', 'menxia'];
const acceptedByXingbu = item => (item.plan?.acceptanceBy || 'xingbu') === 'xingbu';
function designOnly(item) { return !item.writes.length && !item.result; }

function enqueueQuestion(run, db, actorId, body, file, blocks) {
  const at = new Date().toISOString();
  const later = run.laterQuestions || [];
  const last = later.at(-1) || run.userQuestion;
  if (!last && run.answeredQuestions?.length) {
    (run.reviewArchive ??= []).push(...run.answeredQuestions);
    run.answeredQuestions = [];
  } else if (!last) run.answeredQuestions = [];
  // Older Runs reset numbers per set but recorded each registration in history.
  run.lastQuestionNumber ??= questionSerial(run);
  const number = ++run.lastQuestionNumber;
  const position = (run.answeredQuestions?.length || 0) + later.length + (last ? 2 : 1);
  const entry = { at, question: body, file: file ? path.resolve(file) : null, number, blocks };
  if (run.userQuestion) run.laterQuestions = [...later, entry]; else run.userQuestion = entry;
  run.history.push({ action: 'user-question', number, sequence: ++db.sequence, actor: actorId, at });
  stageEvent('question-asked', { questionId: String(number), blocks });
  return { userQuestion: entry, position, total: position };
}

class GitReadError extends Error {}
function readGit(root, args, input) {
  const result = spawnSync('git', ['--no-optional-locks', '-C', root, ...args], {
    input, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 10000
  });
  if (result.status === 1 && args[0] === 'check-ignore') return '';
  if (result.error || result.status !== 0) {
    throw new GitReadError('無法查證交付的 Git 版本：' + (result.error?.message || result.stderr.trim() || args[0]));
  }
  return result.stdout;
}

const workIdTaken = (run, id) => !!run.items[id] || run.reservedWorkIds?.includes(id);
function nextWorkId(run) {
  let n = Object.keys(run.items).length + 1;
  while (workIdTaken(run, 'W-' + String(n).padStart(3, '0'))) n++;
  return 'W-' + String(n).padStart(3, '0');
}

function queueCommit(run, db, job) {
  const id = nextWorkId(run);
  const title = '工部提交 ' + job.source + ' 的核准檔案';
  const requirement = '只在 gitJob.root 提交 gitJob.files 列出的版本。不可夾帶其他變更、推送或合併。工部以 work result 回報 commit 完整雜湊及操作成果目錄內的證據。';
  run.items[id] = { id, title, requirement, createdBy: 'root', generation: 1, revision: 0,
    reads: ['*'], extraReads: [], writes: [], resources: [job.resource], gitJob: job, instructionSequence:db.sequence,
    acceptance: ['Git commit 僅包含核准的交付檔案，版本相符'], paused: false, cancelled: false,
    done: false, plan: null, result: null, authors: [] };
  run.history.push({ action: 'git-queued', work: id, source: job.source, sequence: ++db.sequence, at: new Date().toISOString() });
  stageEvent('work-added', { work: id, role: 'gongbu' });
  return id;
}

function verifyCommit(job, commit) {
  if (typeof commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) fail('工部須提供完整 commit 雜湊');
  const git = (...args) => readGit(job.root, args);
  git('merge-base', '--is-ancestor', commit, 'HEAD');
  const paths = job.files.map(row => path.relative(job.root, row.file).split(path.sep).join('/'));
  const changed = new Set(git('diff-tree', '--root', '--no-commit-id', '--no-renames', '-r', '-z', '--name-only', commit).split('\0').filter(Boolean));
  if (changed.size !== paths.length || paths.some(name => !changed.has(name))) fail('commit 的檔案與核准清單不符');
  const different = new Set(git('diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', commit, '--').split('\0'));
  if (paths.some(name => different.has(name)) || !validEvidence(job.files)) fail('commit 與核准版本不符');
  return commit;
}

function trackDelivery(run, db, actor, item, exclusions = []) {
  try {
    const git = deliveryGit(run, db, actor, item, exclusions);
    if (git.links.length) item.gitLinks = git.links;
    delete item.gitRetry;
    return git;
  } catch (error) {
    if (!(error instanceof GitReadError)) throw error;
    // Keep the accepted version even if Git is temporarily unavailable.
    item.gitRetry = { exclusions, files: item.result?.files || item.gitRetry.files, after: item.gitRetry ? Date.now() + 60000 : 0 };
    return { pending: true, error: error.message };
  }
}

function deliveryGit(run, db, actor, item, exclusions) {
  const files = item.result?.files || item.gitRetry.files, jobs = [], links = [];
  const byPath = new Map(files.map(row => [row.file, row]));
  const roots = new Map(), groups = new Map(), snapshots = [];
  function repository(dir) {
    if (!roots.has(dir)) {
      const parent = path.dirname(dir);
      roots.set(dir, fs.existsSync(path.join(dir, '.git')) ? dir : parent === dir ? null : repository(parent));
    }
    return roots.get(dir);
  }
  const artifacts = path.join(home(), 'artifacts') + path.sep;
  for (const { file } of files) {
    if (file.startsWith(artifacts)) continue;
    const root = repository(path.dirname(file));
    if (!root) continue;
    if (!groups.has(root)) groups.set(root, new Map());
    groups.get(root).set(path.relative(root, file).split(path.sep).join('/'), file);
  }
  if (!Array.isArray(exclusions)) fail('gitExclusions 必須是陣列');
  const exempt = new Map(), authorizedFiles = new Set(item.commitFiles || []);
  for (const row of exclusions) {
    if (!['rejected-research', 'temporary-evidence'].includes(row?.kind) || !row.reason?.trim() || exempt.has(row.file)) fail('Git 例外需逐檔說明未採用研究或暫存證據的原因');
    if (authorizedFiles.has(path.relative(run.project, row.file).split(path.sep).join('/'))) fail('已授權提交的檔案不可列為 Git 例外');
    exempt.set(row.file, row);
  }
  for (const [root, paths] of groups) {
    const git = (args, input) => readGit(root, args, input);
    const tracked = new Set(git(['ls-files', '-z']).split('\0'));
    const dirty = new Set(git(['status', '--porcelain=v1', '--no-renames', '-z', '-uno']).split('\0').map(row => row.slice(3)));
    // Query ignore rules only for delivered paths, without walking unrelated output directories.
    const unknown = [...paths.keys()].filter(name => !tracked.has(name) && !dirty.has(name));
    const ignored = new Set(unknown.length ? git(['check-ignore', '-z', '--stdin'], unknown.join('\0') + '\0').split('\0') : []);
    const pending = [];
    for (const [name, file] of paths) {
      if (!dirty.has(name) && (tracked.has(name) || ignored.has(name) || exempt.delete(file))) continue;
      pending.push(name);
    }
    if (!pending.length) {
      if ([...paths.keys()].some(name => tracked.has(name))) snapshots.push({ root, head: git(['rev-parse', '--verify', 'HEAD']).trim() });
      continue;
    }
    const resource = resourceList(['git:' + git(['rev-parse', '--path-format=absolute', '--git-common-dir']).trim()], 'resources')[0];
    for (const authorized of [true, false]) {
      const rows = pending.map(name => byPath.get(paths.get(name))).filter(row =>
        authorizedFiles.has(path.relative(run.project, row.file).split(path.sep).join('/')) === authorized);
      if (rows.length) jobs.push({ authorized, job: { source: item.id, generation: item.generation, root, resource, files: rows } });
    }
  }
  if (exempt.size) fail('Git 例外只適用於本次交付的未追蹤檔案');
  for (const { authorized, job } of jobs) {
    if (item.localOnlyQuote) links.push({ local:true, reason:item.localOnlyQuote });
    else if (authorized) links.push({ work: queueCommit(run, db, job) });
    else {
      const names = job.files.map(row => path.relative(job.root, row.file));
      const body = item.id + '「' + (amendedTitle(run, item)?.title || item.title) + '」已結案。要把這 ' + names.length + ' 個檔案提交至 Git 嗎？\n' +
        job.root + '\n' + names.join('\n') + '\n甲：交工部 commit。乙：留在本機，不提交。';
      const { userQuestion } = enqueueQuestion(run, db, actor.id, body, null, []);
      userQuestion.gitJob = job;
      links.push({ question: userQuestion.number });
    }
  }
  return { snapshots, exclusions, links };
}
// Members whose latest Dispatch ended without finishing (Orca failed or abandoned it, for example on an Orca restart)
// while their duty is still open. Nobody else wakes them, so the Run stops there until the root revives them.
// The member Edict wrote into a worker spec: the last "Run：<id>\n成員：<id>" line, since delegations it quotes come first.
function specMember(spec, runId) {
  if (typeof spec !== 'string') return null;
  const marker = `\nRun：${runId}\n成員：`, at = spec.lastIndexOf(marker);
  if (at < 0) return null;
  const id = spec.slice(at + marker.length, at + marker.length + 36);
  return spec[at + marker.length + 36] === '\n' ? id : null;
}
const startCheckable = op => ['start', 'replacement'].includes(op?.operationKind) && ['unknown', 'submitted'].includes(op?.state) && !op.dispatchId;
// Why a lost start cannot be judged yet, or null. A slow start must not be taken for a missing one, and a start still
// "submitted" may be inside a worker-start call whose caller is still running (or the root's own call), so it waits
// for that caller to end, or an hour at most. Starts from before submittedAt existed are old enough.
function startWait(run, op) {
  const age = op.submittedAt ? Date.now() - Date.parse(op.submittedAt) : Infinity, caller = run.members[op.actorId];
  if (age < START_SETTLE_MS) return `Orca 尚未回報此啟動；${Math.ceil((START_SETTLE_MS - age) / 60000)} 分鐘後 relay 依任務清單自動判定`;
  if (op.state !== 'submitted' || age >= 4 * START_SETTLE_MS) return null;
  // Within the hour a still-running caller may be inside its worker-start call; a turn may run for hours, a call does not.
  if (op.actorId === 'root' || caller && !caller.retired && Object.values(run.operations).some(x => x.id !== op.id && x.memberId === caller.id && ['submitted', 'accepted', 'unknown'].includes(x.state)))
    return '發起者的啟動指令可能仍在執行；它結束或滿一小時後再判定';
  return null;
}
// Keep the successor's first read bounded, even on long runs. The live state remains authoritative.
function dispatchBrief(run, member) {
  if (member.role !== 'shangshu' || member.position !== 'head') return '';
  const open = Object.values(run.items).filter(x => !x.done && !x.cancelled);
  const rows = open.slice(0, 8).map(item => {
    const held = item.paused || item.carryPending || run.paused || run.cancelled || run.enabled === false;
    const attempts = requiredOperations(run, item);
    const state = held ? '暫停' : !approval(run, item) ? '未核准' : '已核准';
    const pending = outstanding(run, item).filter(x => x.position === 'executor').length;
    const next = item.result && !held && deliveryComplete(run, item) ? '，' + reviewStep(run, item) : '';
    return item.id + ' 第' + item.generation + '代 v' + item.revision + ' ' + state +
      '，已派實作中已交付 ' + attempts.filter(delivered).length + '/' + attempts.length + '，在途 ' + pending + next;
  });
  if (open.length > rows.length) rows.push('另有 ' + (open.length - rows.length) + ' 項，查 board。');
  return ['接手快照，先 sync 核對最新改令、核准與派工。沿用有效核准，不重派在途或已交付工作。刑部通過後核對整合，team send 交門下時 spec.integratedDigest 填 result.digest。', ...rows].join('\n');
}
function interruptedMembers(run) {
  if (run.cancelled || run.enabled === false) return [];
  // A member with a pending swap is replaced by swapDue instead of being woken.
  return Object.values(run.members).filter(m => !m.retired && (!m.swap || m.swap.finishedAt) && ['head', 'executor'].includes(m.position)).flatMap(member => {
    const ops = Object.values(run.operations).filter(op => op.memberId === member.id);
    if (ops.some(op => ['submitted', 'accepted', 'unknown', 'forwarding'].includes(op.state))) return [];
    const last = ops.filter(op => op.dispatchId).sort((a, b) => a.sequence - b.sequence).at(-1);
    if (!last?.interrupted || last.state !== 'settled') return [];
    if (member.position === 'executor') {
      const item = run.items[last.work];
      // An attempt a new delegation replaced (replaces) has its successor; waking it would put two workers on one duty.
      if (!item || item.done || item.cancelled || last.result || last.supersededBy) return [];
    } else if (Object.values(run.items).every(item => item.done || item.cancelled)) return [];
    // A failed wake-up (its own Dispatch interrupted, or Orca refused it) means waking again would fail the same way;
    // so does terminal_create, where Orca could not reopen the member's conversation at all.
    const wakeFailed = !!last.revive || last.interrupted.stage === 'terminal_create' ||
      (member.role === 'shangshu' && member.position === 'head' && last.interrupted.stage === 'terminal_missing') ||
      ops.some(op => op.revive && op.sequence > last.sequence && op.state === 'refused');
    return [{ member, operation: last, wakeFailed }];
  });
}
// Direct messages Orca never put into this member (a forward instead goes back to the relay queue). The revive notice
// carries their text, since the sender's turn may have ended and nobody else would send them again.
function undelivered(run, member) {
  // A message already carried by a revive notice counts as delivered unless that notice was itself not sent.
  const carried = x => { const op = run.operations[x.notSent.carriedBy]; return op && !op.interrupted && !run.messages.find(m => m.id === op.id)?.notSent; };
  return run.messages.filter(x => x.notSent && !x.forwardOf && !carried(x) && (x.to === member.id || currentHolder(run, x.to)?.id === member.id));
}
function reviveNotice(run, member, op, replacing) {
  const cut = `Dispatch ${op.dispatchId} 的上一回合沒有完成就結束了（Orca 狀態 ${op.interrupted.state}${op.interrupted.stage ? `／${op.interrupted.stage}` : ''}，常見原因是 Orca 重啟），當時進行中的動作可能沒有做完`;
  const own = Object.values(run.operations).filter(x => x.actorId === member.id).sort((a, b) => a.sequence - b.sequence).slice(-5)
    .map(x => `- ${x.operationKind === 'continuation' ? '訊息' : '派工'} → ${x.role}${x.work ? ` ${x.work}` : ''}：${x.state}`);
  const check = member.position === 'head'
    ? '先執行 edict sync 與 edict work show 核對負責的工作做到哪；已送出的派工、訊息與外部工作（例如已送出的產圖、建置或上傳）先核對結果，不要重送；確認沒有完成的部分再依角色指引繼續。'
    : '先核對工作目錄中已完成的部分（例如 git status 與已寫入的檔案），以及已送出的外部工作，不要重做或重送已完成的部分；再完成原委派並依原規則回報。';
  return [replacing ? `恢復通知：原成員 ${member.id}（${member.title || member.role}）在 ${cut}；由你接手。` : `恢復通知：你在 ${cut}。`,
    check, ...(own.length ? [`${replacing ? '原成員' : '你'}最後記錄的動作：`, ...own] : []),
    ...undelivered(run, member).flatMap(x => [`以下訊息由 ${run.members[x.from]?.role || x.from} 發給${replacing ? '原成員' : '你'}${x.work ? `（${x.work}）` : ''}，Orca 沒有送出（${x.notSent.stage || '未知階段'}），請照常處理：`, x.body])].join('\n');
}
function approval(run, item) {
  const decision = run.decisions.findLast(x => x.kind === 'plan-approval' && x.work === item.id && x.generation === item.generation && x.digest === item.plan?.digest);
  // Evidence digests are recorded for audit; a reviewer later reusing the same report path must not void the decision.
  return decision?.verdict === 'approved' ? decision : null;
}
const sorted = values => [...(values || [])].sort();
const sortedExtra = values => (values || []).map(x => ({ root: x.root, reads: sorted(x.reads) })).sort((a, b) => a.root < b.root ? -1 : a.root > b.root ? 1 : 0);
// Business content of a plan; revision, digest and author are bookkeeping, and list order carries no meaning.
function planContent(plan) {
  // reads and extraReads are declarations, so they are not part of what 門下 approves.
  return JSON.stringify([plan.description, sorted(plan.writes), sorted(plan.resources), sorted(plan.acceptance), sorted(plan.dependencies), plan.acceptanceBy || 'xingbu']);
}
function evidence(paths) {
  const names = list(paths, 'evidence');
  if (!names.length) fail('必須提供可讀取的證據檔案');
  return names.map(file => {
    if (!fs.statSync(file).isFile()) fail(`證據不是檔案：${file}`);
    return { file: path.resolve(file), digest: fileDigest(file) };
  });
}
function validEvidence(rows) {
  try { return !!rows?.length && rows.every(x => fs.statSync(x.file).isFile() && fileDigest(x.file) === x.digest); }
  catch { return false; }
}
function outstanding(run, item) {
  return Object.values(run.operations).filter(x => (!item || x.work === item.id && x.generation === item.generation) && ['submitted', 'unknown', 'accepted'].includes(x.state));
}
// Orca's run-use keeps only the Run it names, so a handoff can move one open Run; every other Run of the session
// must already be finished and quiet, and is archived when the handoff completes.
function runSettled(run, db) {
  if (failedReviews(run).length || db.intake?.[run.id]?.length || pendingQuestions(run).length || unusedGrants(run).length || Object.values(run.items).some(item => item.gitRetry)) return false;
  return !outstanding(run).length && !run.messages.some(x => ['submitted', 'unknown', 'forwarding', 'owner-required', 'awaiting-start'].includes(x.state)) &&
    Object.values(run.items).every(item => item.done || item.cancelled);
}
// What keeps an item in the old Run: an executor or a message still in flight would go on acting on the old Run, and
// Orca cannot move a Dispatch to another Run. Messages with no item are talk between the old heads, which stay behind.
function itemBlockers(run, id) {
  return [...Object.values(run.operations).filter(x => x.work === id && x.position === 'executor' && ['submitted', 'unknown', 'accepted'].includes(x.state)).map(x => `執行代理 ${x.role}（操作 ${x.id}，${x.state}）`),
    ...run.messages.filter(x => x.work === id && ['submitted', 'unknown', 'forwarding', 'awaiting-start'].includes(x.state)).map(x => `訊息 ${x.id}（${x.state}）`)];
}
// Moves every open item that has nothing in flight, with its requirement, locked acceptance and plan. A plan approved in
// the old Run keeps that approval (same generation, revision and digest: nothing changed since 門下 approved it),
// recorded with its source. Delivered results stay behind and are verified again. An item still busy is held in the old
// Run (no new work) and moves on a later call, once its executors and messages have ended.
function checkCarrySource(run) {
  if (run.archived) fail('舊 Run 已封存，不能搬移');
  if (run.cancelled) fail('舊 Run 已取消，不能搬移');
  if (run.reservedWorkIds?.length) fail('仍有工作等待搬入，請先完成原交接');
}
function carryItems(db, from, to) {
  checkCarrySource(from);
  if (to.cancelled || to.movedTo) fail('搬入目標已取消或移轉');
  if (!to.carriedFrom && from.paused) {
    to.paused = true;
    if (from.heldAt !== undefined) to.heldAt = from.heldAt;
  }
  const at = new Date().toISOString(), moved = [], approved = [], droppedResults = [];
  const copy = (item, source) => ({ ...structuredClone(item), result: null, authors: [], carryPending: undefined, carriedFrom: { run: from.id, work: item.id, generation: item.generation, revision: item.revision, ...source } });
  const open = Object.values(from.items).filter(x => !x.done && !x.cancelled);
  const waiting = new Map(open.map(x => [x.id, itemBlockers(from, x.id)]).filter(([, blockers]) => blockers.length));
  // An item whose prerequisite still waits stays with it, so the new Run never meets a missing prerequisite.
  for (let grew = true; grew;) {
    grew = false;
    for (const item of open) {
      const dep = (item.plan?.dependencies || []).find(x => waiting.has(x));
      if (!waiting.has(item.id) && dep) { waiting.set(item.id, [`前置工作 ${dep} 仍在舊 Run`]); grew = true; }
    }
  }
  for (const item of open) {
    if (waiting.has(item.id)) { item.carryPending = to.id; continue; }
    if (to.items[item.id]) fail(item.id + ' 搬入時編號衝突，已保留兩邊的工作');
    to.items[item.id] = copy(item);
    const decision = approval(from, item);
    if (decision) { to.decisions.push({ ...structuredClone(decision), id: randomUUID(), carriedFrom: { run: from.id, decision: decision.id } }); approved.push(item.id); }
    if (item.result) droppedResults.push(item.id);
    const note = `工作已移到 ${to.id}`;
    for (const entry of from.queue || []) if (entry.work === item.id && ['queued', 'offered'].includes(entry.state)) Object.assign(entry, { state: 'cancelled', cancelledAt: at, cancelledBy: 'root', note });
    for (const message of from.messages) if (message.work === item.id && message.state === 'owner-required') Object.assign(message, { state: 'dismissed', dismissed: { note, actor: 'root', at } });
    Object.assign(item, { cancelled: true, movedTo: to.id }); delete item.carryPending;
    moved.push(item.id);
  }
  // Closed items a moved plan depends on come along as they are, so the dependency check still finds them.
  const dependencyOnly = [];
  for (const id of moved) for (const dep of to.items[id].plan?.dependencies || []) if (!to.items[dep]) { to.items[dep] = copy(from.items[dep], { dependencyOnly: true }); dependencyOnly.push(dep); }
  for (const source of Object.values(from.items)) {
    if (!source.gitLinks && !source.gitRetry) continue;
    if (!to.items[source.id]) to.items[source.id] = copy(source, { dependencyOnly: true });
    if (source.gitRetry) delete source.gitRetry;
    for (const link of source.gitLinks || []) {
      const task = from.items[link.work];
      if (task && !to.items[task.id] && (task.done || task.cancelled) && !task.movedTo) to.items[task.id] = copy(task, { dependencyOnly: true });
    }
  }
  if (!to.carriedFrom) {
    to.carriedFrom = from.id;
    to.reminders = structuredClone(from.reminders || []);
    // Transfer the conversation once, even if some blocked work moves later.
    to.lastQuestionNumber = questionSerial(from);
    if (from.latestIntake) to.latestIntake = from.latestIntake;
    if (db.resolvedIntake?.[from.id]) {
      db.resolvedIntake[to.id] = db.resolvedIntake[from.id];
      delete db.resolvedIntake[from.id];
    }
    if (db.intake?.[from.id]) {
      db.intake[to.id] = db.intake[from.id];
      delete db.intake[from.id];
    }
    for (const key of ['resting', 'userQuestion', 'laterQuestions', 'answeredQuestions', 'reviewArchive', 'feedback']) {
      if (from[key] !== undefined) to[key] = from[key];
      delete from[key];
    }
  }
  to.reservedWorkIds = waiting.size ? Object.keys(from.items).filter(id => !to.items[id]) : [];
  from.movedTo = to.id; from.carryTo = waiting.size ? to.id : null;
  if (moved.length) {
    from.history.push({ action: 'carried-out', to: to.id, items: moved, sequence: ++db.sequence, actor: 'root', at });
    to.history.push({ action: 'carried-in', from: from.id, items: moved, approved, droppedResults, sequence: ++db.sequence, actor: 'root', at });
  }
  const oldHeads = Object.values(from.members).filter(x => x.position === 'head' && !x.retired).map(x => ({ memberId: x.id, role: x.role, dispatchId: x.dispatchId || null }));
  return { from: from.id, to: to.id, items: moved, approved, droppedResults, dependencyOnly, waiting: [...waiting].map(([work, blockers]) => ({ work, blockers })), oldHeads };
}
function carryNote(carried) {
  return [`新 Run ${carried.to} 須重建三省空頭領；舊 Run 的頭領（oldHeads）已無工作可派，確認閒置後關閉其終端`,
    carried.droppedResults.length ? `已交付未結案的成果不搬移，須在新 Run 重新驗收：${carried.droppedResults.join('、')}` : null,
    carried.waiting.length ? `仍有在途工作的項目留在舊 Run、不再派新工作，在途工作結束後由 relay 自動搬移（或執行 edict run carry --run ${carried.from}）：${carried.waiting.map(x => x.work).join('、')}` : null].filter(Boolean).join('；');
}
function otherOpenRuns(db, session, runId) {
  return Object.values(db.runs).filter(x => x.session === session && x.id !== runId && !x.archived && !runSettled(x, db)).map(x => x.id);
}
function handoffPending(run) {
  return {
    ownerRequired: run.messages.filter(x => x.state === 'owner-required').map(x => ({ messageId: x.id, from: x.from, to: x.to, work: x.work, kind: x.kind || 'handoff' })),
    unknown: Object.values(run.operations).filter(x => x.state === 'unknown').map(x => ({ operationId: x.id, role: x.role, position: x.position, work: x.work, actorId: x.actorId })),
    inFlight: Object.values(run.operations).filter(x => ['submitted', 'accepted'].includes(x.state)).map(x => ({ operationId: x.id, role: x.role, position: x.position, work: x.work, state: x.state, dispatchId: x.dispatchId || null })),
  };
}
function handoffFor(run, packet, token) {
  const handoff = run.handoff;
  if (!handoff || handoff.id !== packet.id || handoff.tokenDigest !== hash(token)) fail('交棒檔已失效、已被新的交棒取代，或不屬於此 Run');
  if (handoff.state === 'accepted') fail('此交棒已完成；不重複接手');
  if (handoff.state === 'revoked') fail('原協調者已撤回此交棒');
  return handoff;
}
function resourceConflict(mine, theirs) {
  if (!mine.length || !theirs.length) return null;
  if (theirs.includes('*')) return `在途操作宣告資源 *，與所有工具資源互斥（本次資源 ${mine.join(', ')}）`;
  if (mine.includes('*')) return `本次宣告資源 *，與所有工具資源互斥（在途資源 ${theirs.join(', ')}）`;
  const shared = mine.filter(x => theirs.includes(x));
  return shared.length ? `共用工具資源 ${shared.join(', ')}` : null;
}
const capacityKey = (runId, op) => JSON.stringify([runId, op.id, op.dispatchId ?? null, op.taskId ?? null, op.memberId]);

// Prepare read-only native evidence before taking workflow.lock. Each immutable cache entry
// has its own file so concurrent commands cannot overwrite another command's discoveries.
export function prepareCapacityEvidence(db, currentRunId, runtime, cacheDir = path.join(home(), 'capacity-ended')) {
  const results = new Map();
  for (const run of Object.values(db.runs)) {
    if (run.id === currentRunId) continue;
    for (const op of outstanding(run)) {
      const key = capacityKey(run.id, op), file = path.join(cacheDir, hash(key) + '.json');
      let evidence;
      try {
        const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (cached.key === key && cached.evidence?.ended === true) evidence = cached.evidence;
      } catch { /* Missing or unreadable cache entries require fresh evidence. */ }
      if (!evidence) {
        try { evidence = runtime.capacityEvidence(run.id, op); }
        catch { evidence = { ended: false, reason: 'query-unavailable' }; }
        if (evidence?.ended === true) {
          try { atomicJSON(file, { key, evidence }); }
          catch { /* A cache failure must not turn confirmed evidence into an admission failure. */ }
        }
      }
      results.set(key, evidence);
    }
  }
  return results;
}

// Pure accounting: operations absent from the pre-lock snapshot remain counted.
// Executors that may work at once across every Run of this EDICT_HOME. The member limit bounds live agent processes.
export const DEFAULT_EXECUTOR_LIMIT = 6, MEMBER_LIMIT = 16;
const executorLimit = db => db.limits?.executors ?? DEFAULT_EXECUTOR_LIMIT;
// An offered delegation keeps its slot this long for its head to start it; after that it is offered again.
export const OFFER_MS = 15 * 60 * 1000, MAX_EXPIRED = 3;
const offerValid = (entry, now = Date.now()) => entry.state === 'offered' && now - Date.parse(entry.offeredAt) < OFFER_MS;
const queuePaused = (run, entry) => run.paused || run.items[entry.work]?.paused;
function queueEvent(entry) {
  stageEvent('queue-' + entry.state, { work: entry.work, queueId: entry.id, role: entry.role, phase: entry.phase });
}
function releaseOffer(entry) {
  entry.state = 'queued';
  delete entry.offeredAt;
}
function reservedSlots(db, now, excludeId) {
  return Object.values(db.runs).reduce((count, run) => count + (run.queue || [])
    .filter(q => q.id !== excludeId && offerValid(q, now) && !queuePaused(run, q)).length, 0);
}
const capacityFull = message => { throw Object.assign(new Error(message), { code: 'EDICT_CAPACITY' }); };
export function executorPhase(role, data = {}) {
  return data.phase || (role === 'zhongshu' ? 'planning' : role === 'menxia' ? 'plan-review' : role === 'shangshu' ? 'coordination' : role === 'xingbu' ? 'verification' : 'implementation');
}
export function capacityLimits() { const db = readDb(); return { executors: executorLimit(db), members: MEMBER_LIMIT, default: DEFAULT_EXECUTOR_LIMIT }; }
export function setExecutorLimit(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 64) fail('執行者上限必須是 1 到 64 的整數');
  return transaction(db => { db.limits = { ...db.limits, executors: n }; return { executors: n, members: MEMBER_LIMIT }; });
}
export function capacityOperations(db, currentRunId, evidence = new Map()) {
  const active = [], excluded = [];
  for (const run of Object.values(db.runs)) {
    for (const op of outstanding(run)) {
      const proof = run.id === currentRunId ? null : evidence.get(capacityKey(run.id, op));
      if (proof?.ended === true) excluded.push({ runId: run.id, operationId: op.id, evidence: proof });
      else active.push(op);
    }
  }
  return { active, excluded };
}
function claim(db, candidate, ignoreMember, evidence) {
  const active = capacityOperations(db, candidate.runId, evidence).active.filter(x => x.memberId !== ignoreMember);
  const executors = new Set(active.filter(x => x.position === 'executor').map(x => x.memberId));
  const limit = executorLimit(db);
  // Slots offered to queued delegations stay held for them; a fresh delegation also waits behind this Run's queue.
  const reserved = reservedSlots(db, Date.now(), candidate.queueId);
  const run = db.runs[candidate.runId];
  const behind = candidate.fresh && run.queue?.some(q => q.state === 'queued' && !queuePaused(run, q));
  const executorFull = candidate.position === 'executor' && (executors.size + reserved >= limit || behind);
  // Only the owner's sync or relay settles this Run's natively ended operations, so name that step in the refusal.
  const full = executorFull ? active.filter(x => x.position === 'executor') : new Set(active.map(x => x.memberId)).size >= MEMBER_LIMIT ? active : null;
  // Capacity spans every Run on this machine, so name each holder; `work show` of one Run cannot find the others.
  if (full) (executorFull ? capacityFull : fail)(`目前派工資源已滿（${executorFull ? `本機執行者上限 ${limit}${reserved ? `，其中 ${reserved} 個名額保留給佇列` : ''}${behind ? '，且本 Run 已有排隊中的委派' : ''}` : `本機成員上限 ${MEMBER_LIMIT}`}）；沒有建立新代理。占用中：${full.map(x => `${x.runId === candidate.runId ? '' : `Run ${x.runId} `}${x.work || '無工作'} ${x.role || ''} 成員 ${x.memberId} 操作 ${x.id}（${x.state}）`).join('；')}。成員已在 Orca 結束時，relay 每輪會自動結算；relay 沒有執行時，由該 Run 的原對話執行 edict sync --run <RunID>（同時會自動啟動 relay）結算後再試`);
  // Only verification needs inputs that stay unchanged while it runs; other reads are lookups and claim nothing.
  const stable = x => x.phase === 'verification' ? x : { ...x, physicalReads: { ranges: [], unknown: false } };
  const mine = stable(candidate);
  const conflicts = active.map(op => {
    // An operation revived after settlement (e.g. by an invalid late receipt) has no stored geometry; re-expand it here.
    if (!op.physicalReads || !op.physicalWrites) op = { ...op, ...operationShape(op) };
    const resource = resourceConflict(candidate.resources, op.resources || []);
    const reasons = [...(resource ? [resource] : []), ...overlapDetails(mine, stable(op))];
    return reasons.length ? `${op.runId && op.runId !== candidate.runId ? `Run ${op.runId} ` : ''}${op.work || '無工作項目'} ${op.role}/${op.position} 操作 ${op.id}（${reasons.join('；')}）` : null;
  }).filter(Boolean);
  if (conflicts.length) fail(`與在途工作的檔案或工具範圍衝突：${conflicts.slice(0, 3).join('；')}${conflicts.length > 3 ? `；另有 ${conflicts.length - 3} 項` : ''}。同一檔案只能有一位寫入者；verification 的 reads 在執行期間不能被改寫。若無實際重疊，改宣告不重疊的 writes、不同的資源名稱或工作樹，否則等對方結束`);
}
// An operation refused with no effect (by Orca, or judged not started from Orca's task list) started no work. It owes
// no delivery once a later attempt that may write everything it could (a swap or queue retry, a re-delegation) took
// its place; until then it stays required, so a lost part of the item blocks acceptance instead of vanishing.
// Orca keeps the objective a Run was created with; Edict's own copy is the one root amends with the user's words.
const objectiveOf = (db, runId) => db.runs[runId]?.objective || Object.values(db.intents || {}).find(x => x.runId === runId)?.objective || null;
const noEffect = x => x.state === 'refused' && (x.effectsApplied === false || x.rawReceipt?.error?.data?.effectsApplied === false);
// 刑部 checks of one plan revision, new or continued. Past the limit another check will not settle it: the direction
// goes to the root (and the user), and only a changed plan, reviewed again by 門下, opens new rounds.
export const VERIFY_ROUNDS = 3;
function verifyRoundsLeft(run, item) {
  const used = Object.values(run.operations).filter(x => x.work === item.id && x.generation === item.generation && x.revision === item.revision &&
    x.role === 'xingbu' && x.position === 'executor' && x.phase === 'verification' && !noEffect(x)).length;
  if (used >= VERIFY_ROUNDS) fail(`${item.id} 目前方案（revision ${item.revision}）已派刑部驗收 ${used} 次，達上限 ${VERIFY_ROUNDS}；不再派驗收或續辦。以原生 ask 把歷次退回理由交 root，由 root 問使用者；要繼續須由中書依使用者決定修改方案並經門下重審`);
}
function requiredOperations(run, item) {
  const attempts = Object.values(run.operations).filter(x => x.work === item.id && x.generation === item.generation && x.revision === item.revision && x.position === 'executor' && x.phase === 'implementation' && !x.supersededBy && !['owner-required', 'forwarded'].includes(x.state));
  // A refused continuation leaves its member's earlier delivery standing, so it never owes one itself.
  return attempts.filter(x => !noEffect(x) || x.operationKind !== 'continuation' && !attempts.some(y => !noEffect(y) && y.sequence > x.sequence && subset(x.writes, y.writes)));
}
function resultBundle(run, item) {
  const contributions = requiredOperations(run, item).filter(x => x.result).map(x => x.result).sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : 0);
  // The latest submission of a file wins, so an integration that rewrites an earlier output yields one current digest.
  const latest = new Map(contributions.flatMap(x => x.files).map(row => [row.file, row]));
  const bundle = { files: [...latest.values()], authors: [...new Set(contributions.map(x => x.author))], contributions: contributions.map(x => ({ operationId: x.operationId, digest: x.digest })), generation: item.generation, planDigest: item.plan.digest };
  bundle.digest = hash(bundle);
  return bundle;
}
// An item whose result was cleared although every required implementation still holds its delivery (a read-only
// continuation before 0.4.0-beta.16 cleared it) gets the same bundle a submission would compute. A pending
// implementation continuation has no result yet, so it keeps the item empty.
function restorableResult(run, item) {
  if (item.result || item.cancelled || !item.plan) return false;
  const ops = requiredOperations(run, item);
  return ops.length > 0 && ops.every(x => x.result && x.result.generation === item.generation);
}
// A continuation found to have had no effect no longer owes a delivery, so the result its admission cleared comes back.
// The coordinator (root) sends with Orca's default type; any other sender is an Orca worker (see sendArgs).
const sendType = prepared => prepared.actorId === 'root' ? undefined : 'handoff';
function restoreAfterRefusal(run, op) {
  const item = op.work && run.items[op.work];
  if (item && restorableResult(run, item)) item.result = resultBundle(run, item);
}
// State rules every committed Run must satisfy. Tests set EDICT_CHECK_INVARIANTS=1 so any code path that would
// commit a contradictory state fails at the write that caused it, not only in the scenario a test anticipated.
export function invariantViolations(run) {
  const found = [], ops = Object.values(run.operations || {});
  for (const item of Object.values(run.items || {})) {
    if (restorableResult(run, item)) found.push(`${item.id}: result is null although every required implementation holds its delivery`);
    if (item.result && !item.cancelled && item.plan && item.result.generation === item.generation && item.result.digest !== resultBundle(run, item).digest)
      found.push(`${item.id}: result does not match the current required contributions`);
  }
  for (const op of ops) {
    if (op.supersededBy && !run.operations[op.supersededBy]) found.push(`${op.id}: supersededBy ${op.supersededBy} does not exist`);
    if (op.dispatchId && op.memberId && run.members?.[op.memberId] && !run.members[op.memberId].dispatches?.includes(op.dispatchId))
      found.push(`${op.id}: dispatch ${op.dispatchId} is not recorded on member ${op.memberId}`);
  }
  for (const member of Object.values(run.members || {})) {
    if (member.retired && member.replacedBy && !run.members[member.replacedBy]) found.push(`${member.id}: replacedBy ${member.replacedBy} does not exist`);
  }
  const bound = new Map();
  for (const op of ops) {
    const messageId = op.receipt?.messageId || op.receipt?.message?.id;
    if (!messageId) continue;
    if (bound.has(messageId)) found.push(`message ${messageId} is bound to both ${bound.get(messageId)} and ${op.id}`);
    bound.set(messageId, op.id);
  }
  return found;
}
const delivered = op => !!op.result && op.state === 'settled' && ['succeeded', 'completed'].includes(op.native?.state || op.native?.status);
function deliveryComplete(run, item) {
  const required = requiredOperations(run, item);
  // Current content is bound by item.result (one digest per file); an integrator may legitimately rewrite an earlier author's file.
  return required.length > 0 && required.every(delivered);
}
// Only repeated views may reuse a digest. Review always reads the actual bytes.
const viewDigests = new Map();
function viewDigest(file) {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile()) return null;
  // Restoring mtime does not restore the file identity or change time.
  const key = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  const cached = viewDigests.get(file);
  if (cached?.key === key) return cached.digest;
  const digest = fileDigest(file);
  if (viewDigests.size >= 4096) viewDigests.delete(viewDigests.keys().next().value);
  viewDigests.set(file, { key, digest });
  return digest;
}

function acceptanceBlockers(run, item, checkFiles) {
  if (item.done || item.cancelled) return [];
  const blockers = pendingRework(run).filter(q => q.blocks?.includes(item.id))
    .map(q => ({kind:'pending-rework',number:q.number}));
  if (!item.result || !item.plan || item.result.generation !== item.generation) return blockers;
  const required = requiredOperations(run, item);
  // The polling status bar reports recorded progress without rehashing deliveries.
  const changed = checkFiles ? item.result.files.filter(x => viewDigest(x.file) !== x.digest).map(x => x.file) : [];
  if (changed.length) {
    const deliveredAt = new Map(required.filter(x => x.result).flatMap(x => x.result.files.map(f => [f.file, Date.parse(x.result.at)])));
    const since = Math.min(...changed.map(file => deliveredAt.get(file) ?? 0));
    const by = [...new Set(Object.values(run.operations).filter(x => x.work !== item.id && x.result && Date.parse(x.result.at) > since && x.result.files?.some(f => changed.includes(f.file))).map(x => x.work))];
    blockers.push({ kind: 'changed-files', files: changed, by });
  }
  const attempts = required.filter(x => x.state === 'settled' && !delivered(x) || noEffect(x));
  if (attempts.length) blockers.push({ kind: 'undelivered-attempts', operations: attempts.map(x => ({ operationId: x.id, memberId: x.memberId, nativeState: noEffect(x) ? '未啟動' : x.native?.state || x.native?.status || null, hasResult: !!x.result })) });
  return blockers;
}
// Open items whose delivered files the given writes may rewrite; a rewritten delivery can no longer be accepted.
function unacceptedOverlap(run, work, root, writes) {
  if (!root) return [];
  return Object.values(run.items).filter(x => x.id !== work && !x.done && !x.cancelled && x.result).map(x => {
    const files = x.result.files.map(f => f.file).filter(file => {
      const relative = path.relative(root, file).replaceAll('\\', '/');
      return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('../') && subset([relative], writes);
    });
    return files.length ? { work: x.id, count: files.length, files: files.slice(0, 5) } : null;
  }).filter(Boolean);
}
function blockerText(item, blockers) {
  return blockers.map(b => b.kind === 'pending-rework' ? 'Q' + b.number + ' 已退回，等待新版審查' : b.kind === 'changed-files'
    ? `成果中 ${b.files.length} 個檔案在交件後被改過（${b.files.slice(0, 3).map(x => path.basename(x)).join('、')}${b.files.length > 3 ? ' 等' : ''}${b.by.length ? `；之後由 ${b.by.slice(0, 5).join('、')} 交件修改` : ''}），刑部無法驗收原交件內容：請尚書以續辦請原作者重新提交目前版本，或此項已被其他項目取代時 edict control cancel --work ${item.id}`
    : `${b.operations.length} 筆實作嘗試未啟動或已結束但沒有成功交付（${b.operations.slice(0, 3).map(x => `${x.operationId.slice(0, 8)} ${x.nativeState || '未知'}${x.hasResult ? '' : '、無成果'}`).join('；')}${b.operations.length > 3 ? ' 等' : ''}）：由原委派頭領以新委派帶 replaces 取代該筆重試、續辦原成員，或不再需要時 edict control cancel --work ${item.id}`).join('；');
}

// A Dispatch that was starting when a message was sent to it: 'delivered' once Orca shows the agent past startup,
// 'not-sent' when Orca failed or abandoned it first, otherwise null (still starting).
function misrecorded(message, op) {
  return message.state === 'delivered' && op?.state === 'accepted' && message.receipt && inputOutcome(message.receipt) !== 'delivered';
}
function startResolved(row) {
  const state = row.workerState || row.state || row.status, stage = row.stage || row.projection?.stage?.detail;
  if (row.turnStart === 'observed' || stage === 'input_accepted' || hasInput(row.effects) || state === 'ready') return 'delivered';
  if (['failed', 'abandoned', 'stopped', 'cancelled'].includes(state)) return 'not-sent';
  if (['completed', 'succeeded'].includes(state) || row.workerOutcome === 'succeeded') return 'delivered';
  return null;
}
const hasInput = effects => Array.isArray(effects) && effects.some(e => e?.kind === 'dispatch_input' && e.state === 'accepted');
// Orca put a send's or start's text into the agent only when its receipt lists a dispatch_input effect accepted (a
// plain message receipt into an open Dispatch is delivered as is). Real receipts (run_196d0722f532) show follow-up
// Dispatches that failed at terminal_create or agent_readiness, or still wait at awaiting_agent (a hooks prompt),
// with valid Task/Dispatch IDs but no such effect: nothing was sent. Receipts without effects keep the older rule.
export function inputOutcome(receipt) {
  if (!receipt || typeof receipt !== 'object' || !(receipt.dispatchId || receipt.taskId)) return 'delivered';
  const stage = receipt.failedStage || receipt.stage;
  if (!Array.isArray(receipt.effects)) return receipt.state === 'failed' && stage === 'terminal_create' && !validId(receipt.agentTerminalHandle) ? 'not-sent' : 'delivered';
  if (hasInput(receipt.effects)) return 'delivered';
  return ['failed', 'abandoned'].includes(receipt.state) ? 'not-sent' : 'awaiting-start';
}
// Records what happened to a message: delivered, not sent (a forward goes back to the relay queue for the member's
// revived self or replacement; a direct message is carried in that member's revive notice), or waiting for its
// recipient to start (settle resolves it from the Dispatch's later state).
function applyDelivery(db, run, message, outcome, receipt) {
  if (message.state !== outcome) stageEvent(outcome, run.operations[message.id] || message, message);
  message.receipt = receipt;
  const original = message.forwardOf && run.messages.find(x => x.id === message.forwardOf);
  if (outcome === 'awaiting-start') { message.state = 'awaiting-start'; return; }
  if (outcome === 'not-sent') {
    message.state = 'refused'; message.notSent = { stage: receipt.failedStage || receipt.stage || null, error: receipt.lastError || null };
    if (original && (original.state === 'forwarding' || original.forwardedBy === message.id)) {
      original.state = 'owner-required'; delete original.forwardedBy;
      if (original.relayAttempt) (original.relayHistory ??= []).push(original.relayAttempt);
      delete original.relayAttempt;
      const originalOp = run.operations[original.id];
      if (originalOp?.state === 'forwarded' && originalOp.supersededBy === message.id) { originalOp.state = 'owner-required'; delete originalOp.supersededBy; }
    }
    return;
  }
  // A mailbox-only delivery has no new Dispatch to settle. Track both kinds at delivery.
  if (message.state !== 'delivered' && message.from === 'root' && message.kind === 'handoff'
    && !message.work && run.members[message.to]?.role === 'hanlin' && run.members[message.to]?.position === 'head') {
    recordIntake(db, run.id, message.body, { viaHanlin: message.id });
  }
  message.state = 'delivered'; delete message.notSent;
  if (original) {
    original.state = 'delivered'; original.forwardedBy = message.id;
    if (run.operations[original.id]) { run.operations[original.id].state = 'forwarded'; run.operations[original.id].supersededBy = message.id; }
  }
}
function finalizeReceipt(db, run, operationId, receipt) {
  const op = run.operations[operationId];
  if (!op) fail('未知操作');
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    const message = run.messages.find(x => x.id === operationId);
    if (!['accepted', 'settled', 'message-delivered', 'forwarded'].includes(op.state)) {
      op.state = 'unknown'; op.receipt = receipt ?? null;
      if (message) { message.state = 'unknown'; message.receipt = receipt ?? null; }
    }
    return { operation: op, message, confirmed: false };
  }
  op.receiptHistory ??= [];
  const digest = hash(receipt);
  if (!op.receiptHistory.some(x => x.digest === digest)) op.receiptHistory.push({ digest, receipt });
  if (op.state === 'forwarded') return { operation: op, confirmed: true, forwarded: true };
  // A start Edict judged not started from Orca's task list, whose receipt still came: the worker runs after all, so the
  // judgement is undone and the member binds as usual; a queue entry put back for it is taken again.
  // shortcut: a duty delegated again in between would then have two workers. startWait judges only after the caller's
  // worker-start call has ended, after which Orca does not create the task, so this needs Orca itself to misbehave.
  if (op.state === 'refused' && op.resolution?.by === 'edict' && receipt.dispatchId) {
    op.state = 'submitted'; delete op.effectsApplied; op.overturned = op.resolution; delete op.resolution;
    if (run.members[op.memberId]) run.members[op.memberId].retired = false;
    const entry = op.queueId && (run.queue || []).find(q => q.id === op.queueId);
    if (entry && ['queued', 'offered'].includes(entry.state)) Object.assign(entry, { state: 'started', startedAt: new Date().toISOString() });
  }
  const message = run.messages.find(x => x.id === operationId);
  const normalized = { ...receipt };
  // The recipient may have advanced or been replaced while worker-show was in flight.
  if (receipt.headParent && op.position === 'head' && !op.dispatchId &&
      !canContinueHead(run, op, receipt, normalized.dispatchId, receipt.headParent)) {
    delete normalized.dispatchId;
    delete normalized.taskId;
  }
  if (!Object.hasOwn(normalized, 'messageId') && receipt.message?.id) normalized.messageId = receipt.message.id;
  if (!Object.hasOwn(normalized, 'runId') && receipt.message?.run_id) normalized.runId = receipt.message.run_id;
  const continuation = op.operationKind === 'continuation';
  // Orca records a worker's status mail to its own creator as a progress note on the sender's task and delivers nothing
  // (recipients 0, no messages). The send had no effect on the recipient, so it is refused and its slot freed.
  if (continuation && (['submitted', 'unknown'].includes(op.state) || op.passiveNote) && receipt.recorded && receipt.recipients === 0 &&
      Array.isArray(receipt.messages) && receipt.messages.length === 0) {
    op.receipt = receipt; op.state = 'refused'; op.effectsApplied = false; op.passiveNote = true;
    if (message) {
      message.receipt = receipt; message.effectsApplied = false; message.passiveNote = true;
      if (message.state !== 'dismissed') message.state = 'refused';
      if (message.forwardOf) reopenForward(run, message.forwardOf);
    }
    restoreAfterRefusal(run, op);
    return { operation: op, message, confirmed: false, passiveNote: true };
  }
  const hasPair = normalized.dispatchId !== undefined || normalized.taskId !== undefined;
  const validMessage = continuation && op.position === 'head' && !hasPair && validId(normalized.messageId) && (normalized.runId === undefined || normalized.runId === run.id);
  const validPair = validId(normalized.dispatchId) && validId(normalized.taskId) && normalized.runId === run.id && (normalized.messageId === undefined || validId(normalized.messageId));
  const previous = op.supersedes ? run.operations[op.supersedes] : null;
  if ((!validMessage && !validPair) || continuation && op.position === 'executor' && normalized.dispatchId === previous?.dispatchId || op.dispatchId && validPair && op.dispatchId !== normalized.dispatchId) {
    op.state = 'unknown'; op.receipt = receipt;
    if (message) { message.state = 'unknown'; message.receipt = receipt; }
    return { operation: op, message, confirmed: false };
  }
  op.receipt = receipt;
  const member = run.members[op.memberId];
  if (validPair) {
    bindDispatch(run, op, normalized.dispatchId, normalized.taskId, message);
  } else if (!op.dispatchId && op.state !== 'settled') op.state = 'message-delivered';
  if (continuation && op.position === 'executor' && previous) previous.supersededBy = op.id;
  if (op.operationKind === 'replacement' && validPair) {
    const replaced = run.members[op.replacesMember];
    if (replaced && !replaced.retired) {
      replaced.retired = true; replaced.replacedBy = member.id;
      for (const child of Object.values(run.members)) if (child.supervisor === replaced.id) child.supervisor = member.id;
    }
    if (op.position === 'executor' && previous) {
      previous.supersededBy = op.id;
      const item = run.items[op.work];
      if (item && item.generation === op.generation && item.revision === op.revision && op.phase === 'implementation') item.result = null;
    }
  }
  const outcome = validPair ? inputOutcome(receipt) : 'delivered';
  // Orca opened the Dispatch but failed it before any input reached the agent (terminal_create, agent_readiness):
  // nothing was sent and nothing runs, so the operation ends here as interrupted and revive wakes or replaces it.
  if (outcome === 'not-sent' && op.state !== 'settled') {
    markSettled(op); op.interrupted ??= { state: 'failed', stage: receipt.failedStage || receipt.stage || null, at: new Date().toISOString() };
  }
  if (message) applyDelivery(db, run, message, outcome, receipt);
  // Queue a read-only comparison on a real verification dispatch, never on an empty head start.
  const candidate = op.role === 'xingbu' && op.work && run.items[op.work];
  if (candidate?.result && candidate.generation === op.generation && candidate.revision === op.revision &&
      candidate.preReview?.digest !== candidate.result.digest && outcome !== 'not-sent' &&
      (op.position === 'executor' && op.phase === 'verification' || message?.kind === 'handoff' || !message && op.position === 'head') &&
      acceptedByXingbu(candidate) && !acceptanceFor(run, candidate)) {
    candidate.preReview = { digest: candidate.result.digest, generation: op.generation, revision: op.revision, operation: op.id };
  }
  if (op.replaces && run.operations[op.replaces] && !run.operations[op.replaces].supersededBy) {
    const replaced = run.operations[op.replaces], item = run.items[op.work];
    replaced.supersededBy = op.id;
    // A replaced failed attempt's files leave the deliverable; the result waits for the retry's own submission.
    if (replaced.result && item && item.generation === op.generation && item.revision === op.revision) { item.result = null; restoreAfterRefusal(run, op); }
  }
  const cancelPending = op.position === 'executor' && !!(run.cancelled || run.items[op.work]?.cancelled);
  if (cancelPending && op.state !== 'settled') op.stopRequested = true;
  return { operation: op, member, confirmed: true, cancelPending, message };
}

// Items an open question to the user holds up (remind ask --blocks): the 太監 does not chase them while the user decides.
function withdrawPending(run,db,actor,id,reason) {
  const pending = pendingQuestions(run);
  const index = pending.findIndex(q => 'Q' + (q.number || 1) === id);
  if (index < 0) fail('找不到待答題號');
  run.lastQuestionNumber ??= questionSerial(run);
  const [q] = pending.splice(index, 1);
  const number = q.number || 1, at = new Date().toISOString();
  if (q.gitJob) {
    const link = itemFor(run, q.gitJob.source).gitLinks?.find(x => x.question === number);
    if (!link || link.work || link.local) fail('Git 提交狀態與待答題目不符');
    link.withdrawn = true;
  }
  (run.reviewArchive ??= []).push({ ...q, withdrawnAt: at, reason: reason.trim() });
  run.userQuestion = pending[0] || null;
  run.laterQuestions = pending.slice(1);
  run.history.push({ action: 'question-withdrawn', number, reason: reason.trim(), actor: actor.id, at, sequence: ++db.sequence });
  stageEvent('question-withdrawn', { questionId: String(number), blocks: q.blocks });
  return { withdrawn: id, reason: reason.trim(), left: pending.length };
}
export const pendingRework = run => (run.reviewArchive || []).filter(q => q.rework && !q.replacedBy);
const waitingOnUser = run => new Set([run.userQuestion, ...(run.laterQuestions || [])].flatMap(q => q?.blocks || []));
function finishQuestion(run, db, actor, rest, index, userQuote, answer) {
  const runId = run.id;
  const [question] = rest.splice(index, 1);
  const number = question.number || 1;
  const answeredAt = new Date().toISOString();
  if (question.gitJob) {
    if (!['甲', '乙'].includes(answer)) fail('請明確選擇甲（commit）或乙（留在本機）');
    const link = itemFor(run, question.gitJob.source).gitLinks.find(x => x.question === number);
    if (answer === '甲') link.work = queueCommit(run, db, question.gitJob);
    else link.local = true;
  }
  if (question.execution) question.grantSequence = db.sequence;
  question.number = number;
  run.history.push({ action: 'user-answer', number, question: question.question, userQuote, sequence: ++db.sequence, actor: actor.id, at: answeredAt });
  run.answeredQuestions = [...(run.answeredQuestions || []), { ...question, answer, userQuote, answeredAt }];
  stageEvent('question-answered', { questionId: String(number), blocks: question.blocks });
  run.userQuestion = rest[0] || null;
  run.laterQuestions = rest.slice(1);
  return { ...question, answer, answeredAt, next: run.userQuestion, left: rest.length };
}

function questionSerial(run) {
  const last = run.laterQuestions?.at(-1) || run.userQuestion || run.answeredQuestions?.at(-1);
  return run.lastQuestionNumber ?? Math.max(last ? last.number || 1 : 0, run.history.filter(x => x.action === 'user-question').length);
}
const maxReminderAttempts = 3;
function captureRemainder(db, runId, quote, answer, number, discussion) {
  const entries = db.intake?.[runId] || [];
  const matched = entries.findLastIndex(x => !x.viaHanlin && !x.links.length && x.text === quote);
  if (discussion || requestParts(answer).length > 1) {
    const id = entries[matched]?.id ?? recordIntake(db, runId, quote).id;
    const entry = db.intake[runId].find(x => x.id === id);
    entry.answerTo = 'Q' + number;
    entry.beforeReview = false;
    if (entry.parts.length && !discussion) entry.parts[0].outcome = { link:entry.answerTo };
    entry.links.push(entry.answerTo);
    return id;
  }
  if (matched >= 0) entries.splice(matched, 1);
}
function requestParts(text) {
  return text.split(/(?:[\r\n；;。]+|，|,\s+|\s+and\s+|並(?:且)?(?=執行測試|補|修|更新|測試|檢查|確認|移除|新增|調整|保留|提供|實作|提交|驗證))/i)
    .map(s => s.trim()).filter(Boolean).map(text => ({text}));
}
// Pending instructions are reconciled by the coordinator, never by guessing from punctuation.
function priorPermissions(db, run, entry) {
  if (entry.viaHanlin) return [];
  const seq = Number(entry.id.slice(1));
  const paused=pausedWork(run,entry);
  if (paused) return Object.values(run.items).filter(item=>!item.done && !item.paused && !item.cancelled && affected(run,item,paused)).map(item=>item.id);
  return [
    ...(db.intake?.[run.id] || []).filter(x => x.beforeReview && Number(x.id.slice(1)) < seq &&
      x.parts?.some(p => !p.outcome && directInstruction(p.text))).map(x => x.id),
    ...[...run.answeredQuestions || [], ...run.reviewArchive || []]
      .filter(q => unusedGrant(q) && (q.grantSequence ?? 0) < seq).map(q => 'Q' + q.number),
    ...[...Object.values(run.items), ...Object.values(db.runs[run.carriedFrom]?.items || {}).filter(x => x.carryPending === run.id)]
      .filter(x => !x.cancelled && !x.done && !x.paused && permissionSequence(x) < seq).map(x => x.id)
  ];
}
// Preserve the whole request for the normal planning route. A per-part shortcut
// additionally needs a literal file list and cannot discard a condition elsewhere.
// Recognize complete clauses. Unknown text stays available for planning, not implicit execution.
const localOnly = /^(?:請)?(?:只留(?:在)?本機|(?:不要|不|勿|禁止)\s*(?:提交|commit))$/i;
function clauseScope(value) {
  const body = value.replace(/^(?:請)?(?:幫我)?(?:現在|立即|直接)?/, '').trim();
  if (/^(?:對外)?(?:發[布佈]|推送|提交)前(?:請)?先問我$/.test(body)) return 'reserved';
  if (localOnly.test(body)) return 'reserved';
  if (/^(?:更新|修正|補上|新增|修改)(?:使用|安裝|操作)?(?:文件|說明|手冊)(?:就好)?$/.test(body)) return 'docs';
  if (/^(?:補上|新增|更新|補)(?:單元|整合|回歸|自動化|端對端)?測試$/.test(body)) return 'tests';
  if (/^把[\p{L}\p{N}]{1,30}(?:按鈕|標題|文字|文案)改成(?:「[^」]+」|『[^』]+』)$/u.test(body)) return 'code';
  if (/[?？「」“”"]|不|別|勿|禁止|前提|等|如何|怎麼|可能|風險|影響|幫我看|看過|待|僅|只|範例|假設|舉例|先|再|請勿|禁止|取消|停止|等我|暫|授權|許可|同意|討論|核准|批准|須|需經|如果|除非|之後|之前|才|能否|是否|嗎|提交|發[布佈]|推送|commit|push/i.test(body)) return;
  if (/^(?:列出|確認|檢查|驗證|執行|另研究)[\p{L}\p{N}]{0,32}(?:交付物|結果|可用|通過|測試|選項)$/u.test(body)) return 'support';
  if (/^(?:修正|修改|修復|修好|更新|新增)[\p{L}\p{N}]{1,32}(?:錯誤|逾時|錯字|問題|排版|顯示異常|失敗|功能|文字|無法連線)$/u.test(body)) return 'code';
  const named = /^(?:修正|修改|修復|修好|更新)\s+(.+?)(?:\s+的\s*[\p{L}\p{N}_. -]*(?:錯誤|錯字|問題|輸入|文字|顯示|排版|格式|說明|拼字|標題|註解|bug))?$/iu.exec(body);
  if (!named) return;
  const files = named[1].split(/\s*(?:和|與|及|、)\s*/u);
  if (files.every(file => /^[^\s，。?!！]+[.][a-z0-9_-]+$/i.test(file))) return files;
}
const directInstruction = value => {
  const scope = clauseScope(value);
  return scope && scope !== 'support' && scope !== 'reserved';
};
// A revision needs a fresh, explicit file instruction. The cancelled scope is only a ceiling.
function revisionScope(run, source, item, previous) {
  const prior = itemFor(run, previous);
  if (!prior.cancelled || prior.gitJob || prior.authorization || prior.replacedBy ||
      !source?.beforeReview || source.id !== run.latestIntake || source.text !== item.requirement ||
      Number(source.id.slice(1)) <= (prior.instructionSequence ?? 0) || needsGrant(run,item.writes) ||
      !item.writes.length || !item.writes.every(file => prior.writes.includes(file))) return false;
  const named = [];
  for (const {text} of source.parts) {
    const scope = clauseScope(text);
    if (Array.isArray(scope)) named.push(...scope);
    else if (!localOnly.test(text) && (!/^(?:保留|另列|維持|[\p{L}\p{N}]+不要|[\p{L}\p{N}]+\s*不改$)[\p{L}\p{N} ]*$/u.test(text) ||
        /[?？嗎或若如等待先暫停再才別勿禁]|授權|確認|取消|提交|修改|更新|執行|發布|發佈|推送|寫入|動手|同意|核准|開工/.test(text))) return false;
  }
  return named.length === item.writes.length && item.writes.every(file => named.includes(file));
}
function matchesRequest(parts, writes, whole) {
  const scopes = parts.map(part => clauseScope(part?.text || ''));
  if (scopes.includes(undefined)) return false;
  const named = scopes.filter(Array.isArray).flat();
  if (named.some(name => !writes.includes(name))) return false;
  if (!whole) return named.length > 0 && writes.every(file => named.includes(file));
  const required = new Set(scopes.filter(scope => ['code','docs','tests'].includes(scope)));
  const covered = new Set();
  for (const file of writes) {
    if (named.includes(file)) continue;
    if (/(?:^|\/)(?:[.]|deploy(?:ment)?\/|infra\/|secrets\/)/i.test(file)) return false;
    let category;
    if (/[.](?:mdx?|rst|txt)$/i.test(file)) category = 'docs';
    else if (/(^|\/)(?:tests?|__tests__)\/|[.](?:test|spec)[.]/i.test(file)) category = 'tests';
    else if (/[.](?:[cm]?[jt]sx?|py|rb|php|go|rs|java|kt|swift|cs|cpp|c|h|gd|lua|html|css|vue|svelte)$/i.test(file)) category = 'code';
    if (!required.has(category)) return false;
    covered.add(category);
  }
  return covered.size === required.size;
}
function checkHanlin(db, run) {
  // Starting a new head does not acknowledge outstanding instructions.
  checkIntake(db, run, 0);
}
function permissionSequence(item) {
  return item ? item.instructionSequence ?? 0 : Infinity;
}
function checkDependencies(run, item) {
  if (!item) return;
  if (pendingRework(run).some(q => q.blocks?.includes(item.id))) fail('舊方案已退回，等待新版審查');
  if (pendingQuestions(run).some(q => q.blocks?.includes(item.id))) fail('此工作仍有待處理的審奏問題');
  if (item.plan?.dependencies?.some(id => !run.items[id]?.done || run.items[id].cancelled)) fail('前置工作尚未結案；未送出原生派工');
}
// Only unambiguous, single-work pauses narrow the intake fence. Never infer from a mention.
function pausedWork(run, entry) {
  const match=/^(?:請)?(?:先)?(?:只)?(?:把)?\s*(?:(?:暫停|停下|停止|停掉|停)\s*(W-\d+)|(W-\d+)\s*(?:先)?(?:暫停|停下|停止|停掉|停))(?:[，,]\s*(?:其他|其餘)(?:工作)?(?:照常)?繼續)?[。！!]?$/i.exec(entry.text);
  const id=(match?.[1]||match?.[2])?.toUpperCase();
  return id && run.items[id] ? id : null;
}
function affected(run, item, id, seen=new Set()) {
  if (!item || seen.has(item.id)) return false;
  seen.add(item.id);
  return item.id===id || item.gitJob?.source===id ||
    (item.plan?.dependencies || []).some(dep=>affected(run,run.items[dep],id,seen));
}
function newerIntake(db, run, sequence, item) {
  return db.intake?.[run.id]?.find(x => {
    if (x.viaHanlin || Number(x.id.slice(1)) <= sequence) return false;
    const paused=pausedWork(run,x);
    return !paused || !item || affected(run,item,paused);
  });
}
function checkIntake(db, run, sequence, item) {
  const newer = newerIntake(db,run,sequence,item);
  if (newer) fail('請太子先核對後續交辦 ' + newer.id + ' 是否影響原授權，再繼續派工');
}
function recordIntake(db, runId, prompt, source = {}) {
  const entries = (db.intake ??= {})[runId] ??= [];
  const id = 'R' + (++db.sequence);
  if (!source.viaHanlin) db.runs[runId].latestIntake = id;
  const body = prompt.trim().replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  const sensitive = /-----BEGIN [^\n]*PRIVATE KEY|(?:password|passwd|token|api[_-]?key|secret|密碼|金鑰|authorization)["']?\s*[:=：]|\b(?:sk-|ghp_|github_pat_|Bearer\s+)\S{8,}|\w{1,20}:\/\/[^/\s]+:[^/\s]+@/i.test(body);
  const excerpt = sensitive ? '<REDACTED>' : body.length > 8000 ? body.slice(0, 8000) + '…（已截短）' : body;
  // A question with an introductory source qualifier has one answer.
  const parts = requestParts(excerpt);
  if (parts.length === 2 && /^(?:即使是|就算是|按照|根據|依照|就)[^，。；？！?!\n]+(?:摘要|原文|報告|紀錄|記錄|說法|資料|文件)，[^，。；？！?!\n]+[?？]$/.test(excerpt) &&
      !parts.some(p => clauseScope(p.text))) parts.splice(0, 2, {text:excerpt});
  const beforeReview = !source.answerTo && !source.viaHanlin && excerpt === body &&
    (!needsGrant(db.runs[runId], ['*']) || parts.some(p => directInstruction(p.text)));
  entries.push({ id, at: new Date().toISOString(), text: excerpt, links: [], parts, beforeReview, ...source });
  const run = db.runs[runId];
  return { id, pending: entries.length, partCount: parts.length,
    ...(needsGrant(run,['*']) && !beforeReview && {review:grantIndex(run,[])}) };
}

const replacementNotice = Symbol('replacementNotice');
function pendingReplacement(run, op, supervisor) {
  const item = run.items[op?.work];
  return run.enabled && !run.paused && !run.cancelled && item && !item.done && !item.paused && !item.cancelled &&
    op.operationKind === 'replacement' && op.actorId === 'root' && op.state === 'settled' &&
    op.generation === item.generation && op.revision === item.revision &&
    run.members[op.memberId]?.supervisor === supervisor &&
    item.result?.contributions?.some(c => c.operationId === op.id && c.digest === op.result?.digest) &&
    !run.messages.some(m => m.replacementResult === op.id);
}

export class Workflow {
  constructor(session, runtime = new NativeRuntime()) { this.session = session; this.runtime = runtime; }
  run(runId) {
    const db = readDb();
    const run = getRun(db, this.session, runId);
    run.objective ??= objectiveOf(db,runId);
    return run;
  }
  mutate(runId, fn, { active = true, capacity = false, preflight } = {}) {
    const reviewKey=run=>JSON.stringify(pendingQuestions(run).map(q=>[q.number,reviewVersion(q),!!q.withdrawalRequest]));
    let changed=false;
    const identity = this.runtime.identity(runId);
    const evidence = capacity ? prepareCapacityEvidence(readDb(), runId, this.runtime) : new Map();
    // Validate the proposed native argv against a disposable snapshot before taking the lock.
    // The transaction still repeats all admission checks against the current database.
    if (preflight) {
      const db = readDb(), run = getRun(db, this.session, runId);
      if (active) requireActive(this.session);
      preflight(fn(run, memberFor(run, identity), db, evidence), run);
    }
    const result=transaction(db => {
      const run = getRun(db, this.session, runId), actor = memberFor(run, identity);
      if (run.archived) fail('此 Run 已在交棒時封存，不再接受變更；請在接手對話使用目前的 Run');
      if (active) requireActive(this.session);
      const before=reviewKey(run);
      const value=fn(run,actor,db,evidence);
      changed=before!==reviewKey(run);
      return value;
    });
    // Notify after committing. Delivery is advisory, never fail a committed command.
    if(changed) {
      try { atomicJSON(path.join(home(),'relay',encodeURIComponent(runId)+'.review-change'),randomUUID()); }
      catch { /* Browser polling remains available. */ }
    }
    return result;
  }
  // The current coordinator hands its root duties to another conversation. The packet carries a one-time token; the
  // receiving conversation proves the native takeover with run-use before Edict records the new root.
  handoffExport(runId, note, { freshRun = false } = {}) {
    const token = randomUUID();
    const exported = this.mutate(runId, (run, actor, db) => {
      if (actor.id !== 'root') fail('只有目前協調此 Run 的對話可以交棒');
      const others = otherOpenRuns(db, this.session, runId);
      if (others.length) fail(`本對話另有未結束的 Run：${others.join(', ')}。Orca 的 run-use 只讓接手對話保留一個 Run；先完成或取消其他 Run 的工作再交棒`);
      if (['accepting', 'unknown'].includes(run.handoff?.state)) fail('上一筆交棒的原生接手結果未確認；由接手對話以同一交棒檔再次 accept 核對，不另建交棒');
      const at = new Date().toISOString();
      if (run.handoff?.state === 'pending') run.history.push({ action: 'handoff-replaced', id: run.handoff.id, sequence: ++db.sequence, actor: actor.id, at });
      run.handoff = { id: randomUUID(), tokenDigest: hash(token), state: 'pending', note: note === undefined ? null : text(note, 'note'), freshRun: !!freshRun, createdAt: at };
      run.history.push({ action: 'handoff-export', id: run.handoff.id, sequence: ++db.sequence, actor: actor.id, at });
      const view = this.view(run);
      return { handoff: run.handoff, objective: db.intents && objectiveOf(db, runId),
        items: view.items.map(x => ({ id: x.id, title: x.title, status: x.status, generation: x.generation })),
        heads: Object.values(run.members).filter(x => x.position === 'head' && !x.retired).map(x => ({ role: x.role, memberId: x.id, dispatchId: x.dispatchId, scopes: x.scopes })),
        pending: handoffPending(run), project: run.project };
    });
    return { kind: 'edict-handoff', version: 1, id: exported.handoff.id, token, session: this.session, edictHome: path.resolve(home()), runId,
      createdAt: exported.handoff.createdAt, note: exported.handoff.note, freshRun: exported.handoff.freshRun, objective: exported.objective, project: exported.project,
      items: exported.items, heads: exported.heads, pending: exported.pending };
  }
  // Opens the conversation that takes over, with the accept command as its first input. A lost launch reply is not
  // retried as a fresh launch (that could open two takers); the caller reports it instead.
  handoffLaunch(file, packet, { agent, model, effort }) {
    if (!agent) fail('--to 必須指定代理，例如 claude 或 codex');
    if (effort && !model) fail('--effort 必須搭配 --model');
    return this.runtime.launchAgent({ agent, model, effort, worktree: packet.project, prompt: handoffPrompt(agent, file) });
  }
  handoffCancel(runId) {
    return this.mutate(runId, (run, actor, db) => {
      if (actor.id !== 'root') fail('只有目前協調此 Run 的對話可以撤回交棒');
      if (run.handoff?.state !== 'pending') fail(run.handoff && ['accepting', 'unknown'].includes(run.handoff.state) ? '接手對話已送出原生接手，結果未確認；不能撤回' : '沒有待接手的交棒');
      run.handoff.state = 'revoked'; run.handoff.revokedAt = new Date().toISOString();
      run.history.push({ action: 'handoff-revoked', id: run.handoff.id, sequence: ++db.sequence, actor: actor.id, at: run.handoff.revokedAt });
      return { handoff: run.handoff };
    }, { active: false });
  }
  handoffAccept(packet) {
    if (!packet || packet.kind !== 'edict-handoff' || packet.version !== 1 || packet.session !== this.session) fail('交棒檔格式不正確或不屬於此 Edict 對話身分');
    const runId = text(packet.runId, 'runId'), token = text(packet.token, 'token');
    requireActive(this.session);
    const attempt = handoffFor(this.run(runId), packet, token);
    let before = null;
    try { before = this.runtime.identity(runId); } catch { /* An unbound conversation is the expected receiver. */ }
    const previousHandle = this.runtime.coordinator(runId)?.handle;
    const recovering = before?.owner && ['accepting','unknown'].includes(attempt.state) && attempt.previousHandle &&
      previousHandle && previousHandle !== attempt.previousHandle;
    if (before?.owner && !recovering) fail('目前對話已是此 Run 的協調者；交棒須由另一個對話接手');
    if (before && !recovering) fail('執行代理不能接手協調者職責');
    const current = this.runtime.currentRun();
    if (recovering && current !== runId) fail('目前對話未綁定接手的 Run');
    if (current && current !== runId) fail(`此對話正在協調 Run ${current}；Orca run-use 會解除該綁定。請在尚未協調任何 Run 的對話接手`);
    const requestId = transaction(db => {
      const run = getRun(db, this.session, runId), handoff = handoffFor(run, packet, token);
      const others = otherOpenRuns(db, this.session, runId);
      if (others.length) fail(`本對話另有未結束的 Run：${others.join(', ')}；交棒沒有套用`);
      // A retried accept reuses the request ID so Orca deduplicates the takeover instead of applying it twice.
      handoff.previousHandle ??= previousHandle;
      handoff.requestId ??= randomUUID(); handoff.state = 'accepting'; handoff.acceptingAt = new Date().toISOString();
      return handoff.requestId;
    });
    let receipt, owner = false;
    try { receipt = recovering ? attempt.nativeReceipt ?? { recovered:true } : nativeWithReceipt({ kind: 'takeover', session: this.session, runId, requestId }, () => this.runtime.takeover(runId, requestId)); owner = this.runtime.identity(runId).owner === true; }
    catch (error) {
      try {
        const handle = this.runtime.coordinator(runId)?.handle;
        owner = previousHandle && handle && handle !== previousHandle && this.runtime.identity(runId).owner && this.runtime.currentRun() === runId;
      } catch { /* An unknown outcome remains retryable with the same request ID. */ }
      if (!owner) {
        transaction(db => { const handoff = getRun(db, this.session, runId).handoff; handoff.state = 'unknown'; handoff.error = error.message; handoff.rawReceipt = error.receipt || null; });
        throw error;
      }
      receipt = { recovered:true };
    }
    if (!owner) {
      transaction(db => { const handoff = getRun(db, this.session, runId).handoff; handoff.state = 'unknown'; handoff.error = 'run-use 後仍未確認目前對話是此 Run 的協調者'; });
      fail('Orca 未確認接手；保留交棒紀錄，以同一交棒檔再次 accept 核對，不另建交棒');
    }
    let coordinator = null;
    try { coordinator = this.runtime.coordinator(runId); } catch { /* The binding is already proven by identity. */ }
    const accepted = transaction(db => {
      const run = getRun(db, this.session, runId), handoff = run.handoff, at = new Date().toISOString();
      Object.assign(handoff, { state: 'accepted', acceptedAt: at, coordinator, receipt, error: null });
      const archived = Object.values(db.runs).filter(x => x.session === this.session && x.id !== runId && !x.archived && runSettled(x, db));
      for (const other of archived) other.archived = { handoff: handoff.id, at };
      run.history.push({ action: 'handoff-accept', id: handoff.id, coordinator, archivedRuns: archived.map(x => x.id), sequence: ++db.sequence, actor: 'root', at });
      return { handoff, archivedRuns: archived.map(x => x.id), pending: handoffPending(run) };
    });
    const session = readSession(this.session);
    session.runId = runId;
    session.handoffs = [...(session.handoffs || []), { id: accepted.handoff.id, runId, acceptedAt: accepted.handoff.acceptedAt, coordinator }];
    let sessionIndexError = null;
    try { writeSession(session); } catch (error) { sessionIndexError = error.message; }
    const result = { ...accepted, runId, session: this.session, sessionIndexError };
    // The exporter asked for a fresh Run: the taker, now coordinating the old Run, opens the new one and moves the work
    // into it. Orca keeps the old Run bound to this conversation after run-create, so it can still finish moving later.
    if (!accepted.handoff.freshRun) return result;
    const objective = objectiveOf(readDb(), runId) || packet.objective;
    try {
      const opened = this.open(objective, runId);
      return { ...result, previousRunId: runId, runId: opened.id, carried: opened.carried, note: opened.note };
    } catch (error) {
      return { ...result, freshRunError: error.message, next: `已接手舊 Run ${runId}，但建立新 Run 失敗；確認 Orca 沒有新 Run 後執行 edict run open --objective ${JSON.stringify(objective)} --carry ${runId}` };
    }
  }
  open(objective, from) {
    assertWorkflowOwner(this.session, this.runtime);
    const session = requireActive(this.session), id = randomUUID();
    if (from) {
      if (!this.runtime.identity(from).owner) fail('只有目前協調舊 Run 的對話可以搬移它的工作');
      checkCarrySource(getRun(readDb(), this.session, from));
    }
    let carried;
    transaction(db => { db.intents[id] = { session: this.session, objective: text(objective, 'objective'), state: 'submitted' }; });
    let runId;
    try { runId = nativeWithReceipt({ kind: 'open', session: this.session, requestId: id, project: session.project }, () => this.runtime.open(objective, id)); }
    catch (error) { transaction(db => { db.intents[id].state = 'unknown'; db.intents[id].error = error.message; }); throw error; }
    transaction(db => {
      bindRun(runId);
      db.intents[id].state = 'accepted'; db.intents[id].runId = runId;
      db.runs[runId] ??= newRun(runId, this.session, session.project);
      if (from) {
        // Checked again inside the commit: the old Run may have moved on while Orca created the new one.
        carried = carryItems(db, getRun(db, this.session, from), db.runs[runId]);
      }
    });
    const current = readSession(this.session);
    current.runId = runId;
    try { writeSession(current); }
    catch (error) { return { ...this.run(runId), ...(carried ? { carried } : {}), sessionIndexError: error.message }; }
    return { ...this.run(runId), ...(carried ? { carried, note: carryNote(carried) } : {}) };
  }
  // Moves the old Run's items that have since gone quiet; relay calls it every round while some still wait.
  carry(runId) {
    return this.mutate(runId, (run, actor, db) => {
      if (actor.id !== 'root') fail('只有目前協調此 Run 的對話可以搬移工作');
      if (!run.carryTo) fail(run.movedTo ? `此 Run 的工作已全部移到 ${run.movedTo}` : '此 Run 沒有等待搬移的工作；新 Run 以 run open --carry 建立');
      const carried = carryItems(db, run, getRun(db, this.session, run.carryTo));
      return { ...carried, note: carryNote(carried) };
    }, { active: false });
  }
  setObjective(runId, value, userQuote) {
    return this.mutate(runId, (run, actor, db) => {
      if (actor.id !== 'root') fail('只有目前協調此 Run 的對話可以修改 Run 目標');
      const objective = text(value, 'objective'), quote = text(userQuote, 'user-quote（修改 Run 目標須附使用者原話）');
      const previous = objectiveOf(db, runId);
      if (objective === previous) fail('新目標與目前目標相同；沒有修改');
      run.objective = objective;
      run.history.push({ action: 'objective-amend', previous, objective, userQuote: quote, sequence: ++db.sequence, actor: actor.id, at: new Date().toISOString() });
      return { runId, previous, objective, native: 'Orca run-show 仍顯示建立時的目標；Edict 的看板、太監提醒與交棒檔使用新目標' };
    });
  }
  // requireRoute: the root's CLI path must name why the item takes the full flow, so an errand is not sent down it by
  // habit: its own one-sentence reason, the root's earlier send to 翰林學士 that came back (viaHanlin, its messageId), or
  // the user's own words asking for it.
  checkWork(runId, work, spec = {}, page = 1) {
    const db = readDb(), run = getRun(db, this.session, runId);
    if (memberFor(run, this.runtime.identity(runId)).id !== 'root') fail('只有太子可以核對授權');
    const item = work ? itemFor(run,work) : null;
    const writes = safeRanges(spec.writes ?? [], 'writes');
    const index = grantIndex(run,writes,page);
    const result = { ...index, projectReview:needsGrant(run, writes.length ? writes : ['*']),
      ...(item && {work, outsideWrites:writes.filter(file=>!subset([file],item.writes))}),
      next:'清單只比對寫入路徑。用 spec.authorization 查單題，核對需求和驗收。待答勿重送，已授權可用 work add 帶 authorization 沿用原內容。' };
    if (spec.authorization !== undefined) {
      const q = [...pendingQuestions(run), ...run.answeredQuestions || [], ...run.reviewArchive || []]
        .find(q=>'Q'+q.number===spec.authorization && q.execution);
      if (!q) fail('找不到執行授權題');
      const newer = (db.intake?.[runId] || []).find(x=>!x.viaHanlin && Number(x.id.slice(1)) > (q.grantSequence ?? 0));
      result.selected = {id:spec.authorization, state:q.withdrawnAt?'withdrawn':q.usedBy?'used':unusedGrant(q)?'approved':q.answer?'declined':'pending',
        usedBy:q.usedBy, checkFirst:newer?.id, outsideWrites:writes.filter(file=>!subset([file],q.execution.writes)), execution:q.execution};
    }
    return result;
  }
  add(runId, data, { requireRoute = false } = {}) {
    return this.mutate(runId, (run, actor, db) => {
      // Only the root sets requirements and their acceptance; 中書 splits work inside a plan's 分工表, never into new items.
      if (actor.role !== 'taizi') fail('只有原對話（太子）可以建立工作項目；中書在方案的分工表內拆分子工作，需要獨立項目時以原生 ask 請 root 建立');
      isHead(actor); controlAllowed(run);
      const grant = data.authorization && [...run.answeredQuestions || [], ...run.reviewArchive || []]
        .find(q => 'Q' + q.number === data.authorization && q.execution && q.answer === '授權執行' && !q.withdrawnAt);
      if (data.authorization !== undefined && !grant) fail('無有效授權。先用 work check 核對題號與狀態。');
      if (grant) {
        if (grant.usedBy) fail(grant.usedBy + ' 已使用此授權，勿重複建單');
        data = { ...structuredClone(grant.execution), reason:'依 ' + data.authorization + ' 授權執行', ...data };
      }
      const id = data.id || nextWorkId(run);
      if (workIdTaken(run, id)) fail('工作項目已存在或等待搬入，不重建');
      let route = null;
      if (data.viaHanlin !== undefined) {
        const op = run.operations[data.viaHanlin];
        if (!op || op.role !== 'hanlin' || op.actorId !== 'root' || !['accepted', 'settled', 'message-delivered'].includes(op.state)) fail(`viaHanlin ${data.viaHanlin} 不是太子已送達翰林學士的 team send（填 team send 回傳的 messageId）`);
        const used = Object.values(run.items).find(x => x.route?.viaHanlin === data.viaHanlin);
        if (used) fail(`viaHanlin ${data.viaHanlin} 已用於 ${used.id}；每次交辦只能轉成一個工作項目`);
        route = { viaHanlin: data.viaHanlin };
      } else if (data.userQuote !== undefined) route = { userQuote: text(data.userQuote, 'userQuote') };
      else if (data.reason !== undefined) route = { reason: text(data.reason, 'reason') };
      else if (requireRoute) fail('work add 必須帶 reason、viaHanlin 或 userQuote：明顯要改程式或重新設計的事，以 reason 寫一句為什麼要走完整流程；小事（查證、回答問題、一兩行修改）先交翰林學士，它回報「需走完整流程」時填那次 team send 的 messageId 到 viaHanlin；使用者明確要求走完整流程時把原話填入 userQuote');
      const item = { id, title: text(data.title, 'title'), requirement: text(data.requirement, 'requirement'), createdBy: actor.id, generation: 1, revision: 0,
        reads: safeRanges(data.reads || ['*'], 'reads'), extraReads: extraReadList(data.extraReads), writes: safeRanges(data.writes || [], 'writes'), resources: resourceList(data.resources || [], 'resources'),
        acceptance: list(data.acceptance, 'acceptance'), paused: false, cancelled: false, done: false, plan: null, result: null, authors: [], ...(route ? { route } : {}) };
      if (!item.acceptance.length) fail('工作必須有驗收條件');
      const noCommit = requestParts(route?.userQuote || item.requirement).find(p => localOnly.test(p.text));
      if (noCommit) item.localOnlyQuote = noCommit.text;
      if (data.commitFiles !== undefined) {
        if (data.authorization && data.commitFiles?.length) fail('執行授權不含提交。移除 commitFiles，沿用原授權建單。Git 提交另議。');
        if (noCommit && data.commitFiles?.length) fail('僅留本機與 commitFiles 衝突');
        item.commitFiles = safeRanges(data.commitFiles, 'commitFiles');
        if (item.commitFiles.includes('*') || !subset(item.commitFiles, item.writes)) fail('commitFiles 須逐檔列出寫入範圍內的已授權路徑');
      }
      if (item.commitFiles?.length) {
        const dirty = readGit(run.project, ['--literal-pathspecs','status','--porcelain=v1','--no-renames','-z','--untracked-files=all','--',...item.commitFiles]);
        if (dirty) fail('指定提交範圍已有未提交變更，先分離既有內容再授權提交');
      }
      const entries = db.intake?.[runId];
      const source = route?.viaHanlin ? entries?.find(x => x.viaHanlin === route.viaHanlin)
        : route?.userQuote && entries?.findLast(x => !x.viaHanlin && x.text === route.userQuote && x.text !== '<REDACTED>');
      const inferred = requireRoute && !subset(item.writes,['results']) && data.authorization === undefined && (run.latestIntake || entries?.some(e => !e.viaHanlin)) && (!needsGrant(run,item.writes) || source?.beforeReview);
      const revision = data.replaces !== undefined;
      if (revision && (!inferred || data.directPart !== undefined || !revisionScope(run,source,item,data.replaces)))
        fail('改版需完整新交辦、明確檔名及已取消的原工作範圍');
      if (data.directPart !== undefined || inferred) {
        const whole = data.directPart === undefined && source && source.text === item.requirement;
        const number = data.directPart ?? (source?.parts?.findIndex(p => p.text === item.requirement) + 1);
        const selected = whole ? source.parts : [source?.parts?.[number - 1]];
        if (!source?.beforeReview || source.viaHanlin ||
            (!whole && (!Number.isInteger(number) || selected[0]?.text !== item.requirement)) ||
            selected.some(p => !p || p.outcome) || (!revision && source.parts.some(p => !clauseScope(p.text))) ||
            data.authorization !== undefined || item.commitFiles?.length || (!revision && !matchesRequest(selected,item.writes,whole)) ||
            !item.writes.length || item.writes.some(file => file === '*' || fs.statSync(path.join(run.project,file), {throwIfNoEntry:false})?.isDirectory()) ||
            source.links.some(ref => run.items[ref]?.writes.some(file => subset(item.writes,[file]) || subset([file],item.writes))))
          fail('原始交辦需核對完整原話與寫入授權，逐項列出明確指名的檔案。條件未釐清時只可規劃，不可提交');
        item.instructionSequence = Number(source.id.slice(1));
        for (const part of selected) part.outcome = { link:id };
        if (whole) {
          if (revision) {
            const prior = run.items[data.replaces];
            prior.replacedBy = id;
            route.replaces = prior.id;
            item.localOnlyQuote ??= prior.localOnlyQuote;
          }
          route.intake = source.id;
          const named = selected.map(p => clauseScope(p.text)).filter(Array.isArray).flat();
          route.inferredWrites = item.writes.filter(file => !named.includes(file));
          item.acceptance = [...new Set([...item.acceptance,...selected.map(p => p.text)])];
        }
        else route.directPart = number;
      } else if (data.authorization !== undefined || requireRoute && needsGrant(run, item.writes)) {
        if (!grant) fail('審奏後新增專案寫入需有效授權。先用 work check 查待答及可用授權，勿重複出題。');
        const scope = executionScope(item);
        const changed = Object.keys(scope).filter(k => JSON.stringify(grant.execution[k]) !== JSON.stringify(scope[k]));
        if (changed.length) fail(data.authorization + ' 授權範圍不符，請核對 ' + changed.join('、'));
        item.instructionSequence = grant.grantSequence ?? 0;
        grant.usedBy = id;
        item.authorization = data.authorization;
        item.basis = {sources:[], assumptions:[], grant:{id:data.authorization, answer:grant.answer, execution:structuredClone(grant.execution)}};
      }
      // Keep authoritative direct instructions and grants even when callers supply extra context.
      if (route?.intake || route?.directPart) {
        item.basis=workBasis(db,runId,{sources:[source.id],assumptions:[]});
      }
      if (data.basis !== undefined || (requireRoute && !item.basis && entries?.some(x=>!x.viaHanlin))) {
        const extra=workBasis(db,runId,data.basis);
        for(const original of item.basis?.sources || []) {
          if(!extra.sources.some(x=>x.id===original.id)) extra.sources.unshift(original);
        }
        item.basis={...item.basis,...extra};
        if(item.basis.grant || item.basis.sources.length) delete item.basis.unverified;
      }
      if (requireRoute && !item.basis) {
        item.basis={sources:[],assumptions:[],unverified:true};
      }
      item.instructionSequence ??= source ? Number(source.id.slice(1)) : db.sequence;
      if (item.writes.length) {
        checkIntake(db, run, item.instructionSequence);
      }
      stageEvent('work-added', { work: id, role: actor.role });
      if (source) {
        if (source.viaHanlin && !source.links.length) entries.splice(entries.indexOf(source), 1);
        else source.links.push(id);
      }
      run.items[id] = item; return item;
    });
  }
  // Root-only requirement amendment: replace resources and/or the read declarations; writes never change. The
  // current plan is cleared (and the revision bumped) only when the new resources no longer cover it.
  amend(runId, work, data) {
    return this.mutate(runId, (run, actor, db) => {
      if (actor.id !== 'root') fail('只有原對話（原協調者）可以修訂需求');
      if (!data || typeof data !== 'object' || Array.isArray(data)) fail('需求修訂輸入必須是 JSON 物件，含 generation、reason 及 resources、reads、extraReads 或 acceptance');
      if (Object.hasOwn(data, 'writes')) fail('需求的 writes 不能修訂；需要新的寫入範圍時請建立新工作項目');
      const fields = ['resources', 'reads', 'extraReads', 'acceptance', 'requirement', 'basis'];
      const extra = Object.keys(data).filter(key => !['generation', 'reason', 'userQuote', ...fields].includes(key));
      if (extra.length) fail(`需求修訂只接受 generation、resources、reads、extraReads、acceptance、requirement、basis、userQuote、reason；不接受 ${extra.join(', ')}`);
      if (!fields.some(key => data[key] !== undefined)) fail('需求修訂至少須提供 resources、reads、extraReads 或 acceptance');
      const item = itemFor(run, work);
      if (item.done || item.cancelled || run.cancelled || run.enabled === false) fail('工作已結案、取消或停用；需求修訂沒有套用');
      generationFor(item, data.generation);
      const reason = text(data.reason, 'reason'), next = {};
      if (data.resources !== undefined) next.resources = resourceList(data.resources, 'resources');
      if (data.reads !== undefined) next.reads = safeRanges(data.reads, 'reads');
      if (data.extraReads !== undefined) next.extraReads = extraReadList(data.extraReads);
      if ((item.authorization || item.route?.directPart || item.route?.intake) && data.acceptance !== undefined) fail('不能更改已授權的驗收條件');
      if (data.acceptance !== undefined) { next.acceptance = list(data.acceptance, 'acceptance'); if (!next.acceptance.length) fail('工作必須有驗收條件'); }
      const same = (key, value) => key === 'extraReads' ? JSON.stringify(sortedExtra(item.extraReads)) === JSON.stringify(sortedExtra(value)) : JSON.stringify(sorted(item[key])) === JSON.stringify(sorted(value));
      for (const key of Object.keys(next)) if (same(key, next[key])) delete next[key];
      if (data.requirement !== undefined || data.basis !== undefined) {
        if (item.gitJob || item.authorization || item.route?.directPart || item.route?.intake || item.commitFiles?.length ||
            !subset(item.writes, ['results'])) fail('僅限未授權實作的研究工作可修訂需求原文及依據');
        if (!data.basis) fail("修訂研究需求須附 basis.sources 原始交辦及 basis.assumptions 團隊假設");
        const basis = workBasis(db,runId, data.basis, item.basis?.sources);
        if (JSON.stringify(item.basis) !== JSON.stringify(basis)) next.basis = basis;
        if (data.requirement !== undefined && item.requirement !== data.requirement) next.requirement = text(data.requirement, 'requirement');
      }
      if (!Object.keys(next).length) return { item, amendment: null, next: '修訂內容與目前需求相同；未變更需求、方案或核可' };
      // Dropping or rewording a condition the user set is the user's call, so it needs their words on record.
      const removed = next.acceptance ? item.acceptance.filter(x => !next.acceptance.includes(x)) : [];
      const userQuote = removed.length ? text(data.userQuote, 'userQuote（刪除或改寫驗收條件須附使用者原話）') : data.userQuote === undefined ? null : text(data.userQuote, 'userQuote');
      // A plan that still fits the amended requirement stays approved; only a plan the amendment no longer covers is cleared.
      const plan = item.plan, keepPlan = !plan || (!next.requirement && !next.basis && (!next.resources || resourceSubset(plan.resources, next.resources)) &&
        (!next.acceptance || next.acceptance.every(x => plan.acceptance.includes(x))));
      if (!keepPlan) {
        if (outstanding(run, item).some(x => x.position === 'executor')) fail('本世代仍有在途或未確認的執行代理操作；先 sync 或等其收斂再修訂需求');
        // Clearing the plan would orphan a delivered result (closure only counts the new revision), so refuse instead.
        if (item.result || Object.values(run.operations).some(x => x.work === item.id && x.generation === item.generation && x.revision === item.revision && x.position === 'executor' && x.phase === 'implementation' && x.result)) fail('本世代已有交付成果，且修訂後的需求（resources 或驗收條件）不再涵蓋目前方案；清除方案會使已完成成果失效。請保留方案使用的資源與驗收條件，或以 control cancel／restart 重新授權');
      }
      const changes = Object.fromEntries(Object.entries(next).map(([key, value]) => [key, { from: item[key] || [], to: value }]));
      const clearedPlan = !keepPlan ? { revision: plan.revision, digest: plan.digest } : null;
      Object.assign(item, next);
      // Bump the revision with the cleared plan so stale same-revision executors take the archived-only result path.
      if (!keepPlan) { item.plan = null; item.result = null; item.revision++; }
      const record = { action: 'amend', work, generation: item.generation, changes, reason, userQuote, clearedPlan, sequence: ++db.sequence, actor: actor.id, at: new Date().toISOString() };
      run.history.push(record);
      return { item, amendment: record, next: clearedPlan ? '方案與核可已清除；中書須依修訂後的需求重新提交方案並由門下重新審查' : item.plan ? '目前方案與核可保持有效；委派可使用修訂後的授權' : '中書提交方案時可宣告修訂後的範圍' };
    });
  }
  plan(runId, work, data) {
    return this.mutate(runId, (run, actor, db) => {
      roleIs(actor, 'zhongshu'); isHead(actor); const item = itemFor(run, work); controlAllowed(run, item);
      generationFor(item, data.generation);
      checkIntake(db, run, permissionSequence(item),item);
      if (item.gitJob && data.acceptanceBy && data.acceptanceBy !== 'menxia') fail('提交方案需指定門下驗收');
      const plan = { description: text(data.description, 'description'), reads: safeRanges(data.reads || item.reads, 'reads'),
        extraReads: data.extraReads === undefined ? item.extraReads || [] : extraReadList(data.extraReads), writes: safeRanges(data.writes || [], 'writes'),
        resources: resourceList(data.resources || (item.gitJob ? item.resources : []), 'resources'), acceptance: list(data.acceptance || item.acceptance, 'acceptance'), dependencies: list(data.dependencies || [], 'dependencies'),
        acceptanceBy: data.acceptanceBy ?? (item.gitJob ? 'menxia' : 'xingbu'), author: actor.id };
      if (item.route?.intake && !subset(item.writes,plan.writes)) fail('方案漏列已交辦的寫入範圍');
      for (const file of item.route?.inferredWrites || []) {
        const prefix = file + '：';
        if (!plan.description.split(/\r?\n/).some(line => line.trimStart().startsWith(prefix) && line.trimStart().slice(prefix.length).trim()))
          fail('方案 description 需逐行說明選檔依據，格式為 ' + prefix + '與原需求的關係');
      }
      if (!ACCEPTERS.includes(plan.acceptanceBy)) fail('acceptanceBy 必須為 xingbu（刑部驗收程式、素材或會被執行的設定）或 menxia（研究、方案、文件、commit、登記決定，由門下結案時核對）');
      // reads and extraReads are declarations, never passed to Orca or the agent; only writes and resources are bounded.
      if (!subset(plan.writes, item.writes) || !resourceSubset(plan.resources, item.resources)) fail('方案超出需求授權範圍（writes 或 resources）');
      if (item.gitJob && !plan.resources.includes(item.gitJob.resource)) fail('提交方案需指定原 git: 資源');
      // The requirement's acceptance is fixed: a plan may add conditions but never drop or reword one; only root's
      // amend, carrying the user's words, changes it.
      const dropped = item.acceptance.filter(x => !plan.acceptance.includes(x));
      if (dropped.length) fail(`方案的驗收條件必須原文保留需求的每一條，只能另外增加；缺少：${dropped.map(x => `「${x}」`).join('、')}。需要刪除或改寫時，以原生 ask 請 root 附使用者原話以 work amend 修訂需求驗收`);
      for (const dep of plan.dependencies) if (!run.items[dep] || dep === item.id) fail('工作相依無效');
      const visiting = new Set(), visited = new Set();
      function visit(id) {
        if (visiting.has(id)) fail('工作相依成環，不能提交方案');
        if (visited.has(id)) return;
        visiting.add(id);
        for (const dep of id === item.id ? plan.dependencies : run.items[id].plan?.dependencies || []) visit(dep);
        visiting.delete(id); visited.add(id);
      }
      visit(item.id);
      // A resubmission that differs at most in its declared reads keeps the current revision, approval, result and
      // in-flight executors; the new read declarations replace the old ones.
      if (item.plan && planContent(item.plan) === planContent(plan)) { item.plan.reads = plan.reads; item.plan.extraReads = plan.extraReads; return item.plan; }
      item.revision++; plan.revision = item.revision; plan.generation = item.generation; plan.digest = hash(plan); item.plan = plan; item.result = null;
      stageEvent('planned', { work, role: actor.role });
      return plan;
    });
  }
  review(runId, work, data) {
    const proof = evidence(data.evidence);
    return this.mutate(runId, (run, actor, db) => {
      const item = itemFor(run, work); controlAllowed(run, item); const kind = data.kind;
      if (data.verdict === 'approved') {
        checkIntake(db, run, permissionSequence(item),item);
        if (kind !== 'plan-approval') checkDependencies(run, item);
      }
      let git;
      generationFor(item, data.generation);
      if (!actor.scopes.includes('*') && !actor.scopes.includes(work)) fail('沒有此工作項目的審查委派');
      if (!['approved', 'rejected'].includes(data.verdict)) fail('verdict 必須為 approved 或 rejected');
      if (kind === 'plan-approval') {
        roleIs(actor, 'menxia'); isHead(actor);
        if (item.basis && data.verdict === 'approved') {
          const review=text(data.basisReview,'basisReview（對照原話、假設和反例，衝突未釐清先退回）');
          const refs=item.basis.sources.map(x=>x.id);
          if(item.basis.grant) refs.push(item.basis.grant.id);
          const checked=new Set(review.match(/[RQ]\d+/g));
          const missing=refs.filter(id=>!checked.has(id));
          if(missing.length) fail('basisReview 請逐項記錄核對結果並引用 '+missing.join('、'));
          if(item.basis.unverified) text(data.originalSource,'缺少原始交辦，請用 originalSource 提供可回查的來源與原話，不得用團隊推測代替');
        }
        if (!item.plan || data.digest !== item.plan.digest) fail('方案版本或審查獨立性不成立');
      } else if (kind === 'artifact-acceptance') {
        roleIs(actor, 'xingbu');
        if (!item.result || data.digest !== item.result.digest || item.authors.includes(actor.id) || item.result.authors?.includes(actor.id) || !validEvidence(item.result.files)) fail('成果版本或審查獨立性不成立');
        if (outstanding(run, item).some(x => x.writes.length)) fail('仍有可能修改成果的委派，不能驗收');
        if (!deliveryComplete(run, item)) fail('必要實作委派失敗、未交付或未確認成功，不能驗收');
      } else if (kind === 'closure-confirmation') {
        roleIs(actor, 'menxia'); isHead(actor);
        if (designOnly(item)) {
          // A design-only item (no writes, nothing delivered) closes on its approved plan: the plan is the deliverable.
          if (!item.plan || data.digest !== item.plan.digest || !approval(run, item)) fail('設計型工作缺少已核可的方案或摘要不符');
          if (outstanding(run, item).some(x => x.writes.length || x.position === 'executor')) fail('在途工作尚未收斂');
        } else {
          if (!item.result || data.digest !== item.result.digest || !validEvidence(item.result.files) || !approval(run, item) || !deliveryComplete(run, item)) fail('缺少有效方案、完整交付或成果');
          const accepted = acceptanceFor(run, item);
          if (accepted?.verdict === 'rejected') fail('成果驗證未通過，須由尚書安排修正與重驗');
          if (acceptedByXingbu(item) && (accepted?.verdict !== 'approved' || !validEvidence(accepted.evidence)) || outstanding(run, item).some(x => x.writes.length || x.position === 'executor')) fail('獨立驗收或在途工作尚未收斂');
          if (waitingIntegration(run, item, accepted)) fail('尚書須確認本版整合後 team send 交門下，spec.integratedDigest 填 result.digest');
        }
        if (data.verdict === 'approved') {
          if (item.gitJob) {
            const ops = requiredOperations(run, item);
            if (ops.length !== 1 || ops[0].role !== 'gongbu' || !deliveryComplete(run, item)) fail('缺少工部提交紀錄');
            item.commit = verifyCommit(item.gitJob, ops[0].result.commit);
            git = { commit: item.commit, source: item.gitJob.source };
          } else if (item.result) {
            git = trackDelivery(run, db, actor, item, data.gitExclusions);
          }
          item.done = true;
        }
      } else fail('未知審查種類');
      const record = { id: randomUUID(), kind, work, generation: item.generation, digest: data.digest, verdict: data.verdict, actor: actor.id, evidence: proof, reason: data.reason || '', at: new Date().toISOString() };
      if (item.basis && kind === 'plan-approval' && data.verdict === 'approved') {
        record.basisReview = data.basisReview;
        if(item.basis.unverified) record.originalSource=data.originalSource;
      }
      // A fast verifier can finish before the relay. Bind integration to the acceptance, not the notification.
      if (kind === 'artifact-acceptance' && data.verdict === 'approved' && acceptedByXingbu(item)) {
        record.requiresIntegration = true;
        record.next = '回報尚書核對整合，確認後由尚書 team send 交門下，spec.integratedDigest 填 result.digest。';
      }
      if (git) record.git = git;
      stageEvent(kind + '-' + data.verdict, { work, role: actor.role });
      run.decisions.push(record); return record;
    });
  }
  prepare(runId, role, position, work, data) {
    return this.mutate(runId, (run, actor, db, evidence) => {
      isHead(actor); const item = work ? itemFor(run, work) : null; controlAllowed(run, item);
      checkIntake(db, run, permissionSequence(item),item);
      if (item) generationFor(item, data.generation);
      if (!ROLES[role] || !['head', 'executor'].includes(position)) fail('角色或職位無效');
      const bootstrap = position === 'head' && actor.role === 'taizi' && [...THREE_HEADS, 'hanlin'].includes(role) && !work;
      if (role === 'hanlin' && work) fail('翰林學士不處理工作項目；工作項目走中書、門下、尚書的完整流程');
      if (position === 'head') {
        const allowed = bootstrap || actor.role === 'zhongshu' && ['menxia', 'shangshu'].includes(role) || actor.role === 'menxia' && role === 'shangshu' || actor.role === 'shangshu' && departments.includes(role);
        if (!allowed) fail('禁止越級建立省部頭領');
      } else if (!mayDelegate(actor, role)) fail('只能建立自己省部的執行代理；尚書可直接派六部執行代理');
      if (!bootstrap && !['zhongshu', 'hanlin'].includes(role) && (!item || !item.plan)) fail('必須有中書送審方案');
      if (!bootstrap && !['zhongshu', 'menxia', 'hanlin'].includes(role) && !approval(run, item)) fail('缺少門下對目前方案的正式核可');
      if (item && actor.scopes[0] !== '*' && !actor.scopes.includes(work)) fail('頭領沒有此工作項目的委派');
      if (position === 'head') {
        const heads = Object.values(run.members).filter(x => x.role === role && x.position === 'head' && !x.retired);
        // The root opens another 翰林學士 for an unrelated errand (new), so errands run side by side; a follow-up goes to
        // the one that already has the context, by team send to its member ID.
        if (role === 'hanlin' && data?.new) {
          if (heads.length >= HANLIN_HEAD_LIMIT) fail(`翰林學士已有 ${heads.length} 位（上限 ${HANLIN_HEAD_LIMIT}）；以 team send 把這件事交給其中一位：${heads.map(x => x.id.slice(0, 8)).join('、')}`);
        }
        const existing = role === 'hanlin' && data?.new ? null : heads[0];
        if (existing) { if (work && !existing.scopes.includes('*') && !existing.scopes.includes(work)) existing.scopes.push(work); return { existing }; }
        if (['menxia', 'shangshu'].includes(role) && !bootstrap) fail('原協調者須先建立無工作授權的三省頭領；以原生 ask 請原協調者處理，不自行增加巢狀深度');
      }
      const phase = position === 'head' ? 'coordination' : executorPhase(role, data);
      const verification = ['verification', 'plan-review'].includes(phase);
      const phases = role === 'zhongshu' ? ['planning'] : role === 'menxia' ? ['plan-review', 'verification'] : role === 'shangshu' ? ['coordination'] : ['implementation', 'verification'];
      if (position === 'executor' && !phases.includes(phase)) fail('執行階段不屬於此角色');
      if (position === 'executor' && role === 'xingbu' && phase === 'verification' && item) verifyRoundsLeft(run, item);
      const writes = position === 'executor' && role === 'hanlin' ? hanlinWrites(data.writes, run.project, run) : position === 'head' || verification || role === 'zhongshu' || role === 'shangshu' ? [] : safeRanges(data.writes || item.plan.writes, 'writes');
      if (!item && writes.length) checkHanlin(db, run);
      const reads = position === 'head' ? [] : safeRanges(data.reads || item?.plan?.reads || item?.reads || ['*'], 'reads');
      const extraReads = position === 'head' ? [] : data.extraReads === undefined ? item?.plan?.extraReads || item?.extraReads || [] : extraReadList(data.extraReads);
      // Resources are exclusive claims, so a delegation holds only the ones it names; omission no longer inherits the plan's.
      const resources = position === 'head' ? [] : resourceList(data.resources || [], 'resources');
      if (!item && extraReads.length) fail('extraReads 只能用於已授權的工作項目');
      // Writes and resources stay within the approved plan; reads are declarations used only for verification conflicts.
      if (item && (!subset(writes, item.plan?.writes || item.writes) || !resourceSubset(resources, item.plan?.resources || item.resources))) fail('委派超出已核可範圍（writes 或 resources）');
      const replaces = data.replaces ? run.operations[data.replaces] : null;
      const sameDuty = replaces && !replaces.supersededBy && currentHolder(run, replaces.actorId)?.id === actor.id && replaces.work === work && replaces.generation === item?.generation && replaces.revision === item?.revision && replaces.role === role && replaces.position === position && replaces.phase === phase;
      const refusedNoEffect = sameDuty && replaces.state === 'refused' && (replaces.rawReceipt?.error?.data?.effectsApplied === false || replaces.resolution?.outcome === 'not-started') && subset(replaces.writes, writes) && subset(writes, replaces.writes) && subset(replaces.reads, reads) && subset(reads, replaces.reads) && subset(replaces.resources, resources) && subset(resources, replaces.resources) && JSON.stringify(replaces.extraReads || []) === JSON.stringify(extraReads);
      // A retry of an implementation attempt that ended without a successful delivery (for example the worker reported
      // its output failed self-review); it must be able to rewrite everything the failed attempt was allowed to write.
      const failedAttempt = sameDuty && position === 'executor' && phase === 'implementation' && replaces.state === 'settled' && !delivered(replaces) && subset(replaces.writes, writes);
      if (data.replaces && !refusedNoEffect && !failedAttempt) fail('只能明確取代自己同階段、同世代的操作：原生已證明無副作用的拒絕（範圍須相同），或已結束但沒有成功交付的實作嘗試（新 writes 須涵蓋原 writes）');
      checkDependencies(run, item);
      const worktree = data.worktree || 'current';
      if (!['current', 'new-child'].includes(worktree) && !worktree.startsWith('path:')) fail('工作樹必須為 current、new-child 或既有 path');
      const root = worktree === 'current' ? run.project : worktree.startsWith('path:') ? worktree.slice(5) : null;
      if (item?.gitJob && phase === 'implementation') {
        if (role !== 'gongbu' || !resources.includes(item.gitJob.resource) || !root || path.resolve(root) !== item.gitJob.root) fail('提交工作限工部在指定工作樹持有 git: 資源執行');
        if (requiredOperations(run, item).some(op => op.id !== data.replaces)) fail('已有工部提交委派');
        if (!validEvidence(item.gitJob.files)) fail('交付版本已變更，禁止提交');
      }
      const shape = operationShape({ root, reads, extraReads, writes });
      const entry = data.queueId ? (run.queue || []).find(q => q.id === data.queueId) : null;
      if (data.queueId && (!entry || !['queued', 'offered'].includes(entry.state) || currentHolder(run, entry.actorId)?.id !== actor.id)) fail('佇列中沒有可由你啟動的此委派');
      claim(db, { runId, position, phase, reads, extraReads, writes, resources, ...shape, fresh: !data.queueId, queueId: data.queueId }, undefined, evidence);
      if (entry) { entry.state = 'started'; entry.startedAt = new Date().toISOString(); queueEvent(entry); }
      const member = { id: randomUUID(), role, position, title: position === 'head' ? ROLES[role].head : ROLES[role].executor,
        supervisor: actor.id, scopes: THREE_HEADS.includes(role) && position === 'head' ? ['*'] : work ? [work] : [], dispatches: [], dispatchId: null, generation: 1 };
      const session = requireActive(this.session), settings = resolveSettings(session.config, role, position);
      const op = { id: randomUUID(), requestId: randomUUID(), memberId: member.id, actorId: actor.id, role, position, runId, work: work || null, generation: item?.generation || 0,
        revision: item?.revision || 0, writes, reads, extraReads, resources, worktree, root, ...shape, settings, state: 'submitted', sequence: ++db.sequence,
        spec: bootstrap ? '空頭領待命，等待正式交接。' : text(data.spec, 'spec'), title: data.title === undefined ? null : displayText(text(data.title, 'title')),
        phase, operationKind: 'start', replaces: replaces?.id || null, planDigest: item?.plan?.digest || null, tagged: true, submittedAt: new Date().toISOString() };
      if (entry) op.queueId = entry.id;
      stageEvent('requested', op);
      run.members[member.id] = member; run.operations[op.id] = op;
      if (op.phase === 'implementation' && item) item.authors.push(member.id);
      const overwrites = op.phase === 'implementation' && item ? unacceptedOverlap(run, work, root, writes) : [];
      return { operation: op, member, ...(overwrites.length ? { overwrites } : {}) };
    }, { capacity: true, preflight: (prepared, run) => this.preflightStart(prepared, run) });
  }
  launch(runId, role, position, work, data) {
    let prepared;
    try { prepared = this.prepare(runId, role, position, work, data); }
    catch (error) {
      // No executor slot: the delegation waits in the queue and its head is told when a slot is kept for it.
      if (error.code !== 'EDICT_CAPACITY' || position !== 'executor' || data?.queueId) throw error;
      return this.enqueue(runId, role, work, data, error.message);
    }
    if (prepared.existing) return { ...prepared, member: prepared.existing };
    const started = this.startPrepared(runId, prepared), relayNotice = this.watchRelay(runId);
    // Only a notice: the delegation already started; the head decides whether those items get accepted first.
    const overwrites = prepared.overwrites ? { overwrites: prepared.overwrites, overwritesNote: '這次委派的 writes 涵蓋上列未結案項目已交件的檔案；改寫後那些交件無法再驗收。需要保留時先完成其驗收，或由單一整合項目負責共用檔案' } : {};
    return { ...started, ...(relayNotice ? { relayNotice } : {}), ...overwrites };
  }
  // A supervisor hands a settled member's assignment to a new native worker that uses the current role settings,
  // for example after config set switched the agent or model, or when the member's context is exhausted.
  // revive: the root replaces any interrupted member after waking it failed, since its supervisor may be interrupted too.
  replace(runId, memberId, data, { revive = false, swap = false } = {}) {
    const prepared = this.mutate(runId, (run, actor, db, evidence) => {
      isHead(actor);
      const target = run.members[memberKey(run, memberId)];
      if (!target || target.id === 'root' || !['head', 'executor'].includes(target.position)) fail('找不到可換手的團隊成員');
      if (target.retired) fail('此成員已停用或已被換手');
      if (Object.values(run.operations).some(op => op.replacesMember === target.id && op.state !== 'refused'))
        fail('已有接替操作，請核對收據，勿再次換手');
      if (target.supervisor !== actor.id && !((revive || swap) && actor.id === 'root')) fail('只有此成員的直接上級可以換手');
      if (!target.dispatchId) fail('此成員尚未取得原生 Dispatch；先 recover 原操作');
      if (Object.values(run.operations).some(x => x.memberId === target.id && ['submitted', 'unknown', 'accepted'].includes(x.state))) fail('原成員仍在執行或結果未確認；等它回報結束並 sync 後再換手，不同時保留兩位執行者');
      if (Object.values(run.operations).some(x => x.actorId === target.id && ['submitted', 'unknown'].includes(x.state))) fail('原成員發起的操作結果未確認；須由原成員 recover 後再換手');
      if (run.messages.some(x => x.from === target.id && ['submitted', 'unknown', 'forwarding', 'owner-required'].includes(x.state))) fail('原成員的交接訊息尚未送達或待 owner 轉交；先處理後再換手');
      const previous = Object.values(run.operations).findLast(x => x.memberId === target.id && x.state === 'settled');
      const work = target.position === 'executor' ? previous?.work : null;
      const item = work ? itemFor(run, work) : null;
      controlAllowed(run, item);
      checkIntake(db, run, permissionSequence(item),item);
      if (target.position === 'executor') {
        if (!previous || !item) fail('找不到原執行代理已結束的委派');
        generationFor(item, data.generation);
        if (previous.generation !== item.generation || previous.revision !== item.revision) fail('換手不能跨工作世代或已變更方案；須建立新的明確委派');
        if (!['zhongshu', 'menxia'].includes(target.role) && !approval(run, item)) fail('缺少門下對目前方案的正式核可');
        checkDependencies(run, item);
      }
      const scope = target.position === 'executor' ? previous : { reads: [], extraReads: [], writes: [], resources: [], worktree: 'current', root: run.project };
      const shape = operationShape(scope);
      claim(db, { runId, position: target.position, phase: target.position === 'head' ? 'coordination' : previous.phase, reads: scope.reads, extraReads: scope.extraReads || [], writes: scope.writes, resources: scope.resources, ...shape }, target.id, evidence);
      const session = requireActive(this.session), settings = resolveSettings(session.config, target.role, target.position);
      const member = { id: randomUUID(), role: target.role, position: target.position, title: target.title, supervisor: target.supervisor,
        scopes: [...target.scopes], dispatches: [], dispatchId: null, generation: 1, replaces: target.id };
      const handover = `接手說明：你接替成員 ${target.id}（${target.title}）的${work ? ` ${work} ` : ''}職務；原成員已結束並將停用。先讀 work show 中原成員的 operations、messages 與 decisions 了解進度，再依本角色指引繼續。`;
      const op = { id: randomUUID(), requestId: randomUUID(), memberId: member.id, actorId: actor.id, role: target.role, position: target.position, runId, work,
        generation: item?.generation || 0, revision: item?.revision || 0, writes: scope.writes, reads: scope.reads, extraReads: scope.extraReads || [], resources: scope.resources,
        worktree: scope.worktree, root: scope.root, ...shape, settings, state: 'submitted', sequence: ++db.sequence,
        spec: [text(data.spec, 'spec'), handover, dispatchBrief(run, target)].filter(Boolean).join('\n\n'), title: previous?.title || null, phase: target.position === 'head' ? 'coordination' : previous.phase,
        operationKind: 'replacement', replacesMember: target.id, supersedes: previous?.id || null, replaces: null, planDigest: item?.plan?.digest || null, tagged: true, submittedAt: new Date().toISOString() };
      stageEvent('requested', op);
      run.members[member.id] = member; run.operations[op.id] = op;
      if (op.phase === 'implementation') item.authors.push(member.id);
      run.history.push({ action: 'replace', member: target.id, by: member.id, operation: op.id, settings, ...(revive ? { revive: true } : {}), ...(swap ? { swap: true } : {}), sequence: db.sequence, actor: actor.id, at: new Date().toISOString() });
      return { operation: op, member };
    }, { capacity: true, preflight: (prepared, run) => this.preflightStart(prepared, run) });
    return this.startPrepared(runId, prepared);
  }
  preflightStart(prepared, run) {
    if (prepared.existing) return;
    const op = prepared.operation;
    preflightNative(startArgs(run.id, op.settings, { worktree: op.worktree, title: taskTitle(memberSummary(run, prepared.member).label, op.memberId) }, op.requestId));
  }
  // Persist the dispatch order before handing control to Orca. A later stop must reconcile the in-flight receipt.
  admitDispatch(runId, operation) {
    const refusal = transaction(db => {
      const run = getRun(db, this.session, runId), op = run.operations[operation.id];
      if (!op || op.requestId !== operation.requestId || op.state !== 'submitted' || op.admittedAt) fail('派工已處理或已失效');
      const item = op.work && itemFor(run, op.work);
      try {
        controlAllowed(run, item);
        if (run.archived || run.movedTo) fail('此 Run 已交棒');
        if (item) {
          generationFor(item, op.generation);
          if (item.revision !== op.revision) fail('方案已變更');
          checkIntake(db, run, permissionSequence(item),item);
          checkDependencies(run,item);
          if (op.phase === 'implementation' && item.gitJob && !validEvidence(item.gitJob.files)) fail('交付版本已變更，禁止提交');
        } else if (op.writes?.length) {
          checkIntake(db, run, op.sequence);
          checkHanlin(db,run);
        }
      } catch (error) {
        return error.message;
      }
      op.admittedAt = ++db.sequence;
    });
    if (refusal) throw Object.assign(new Error(refusal), {receipt:{ok:false,error:{data:{effectsApplied:false,spawn:{processStarted:false}}}}});
  }
  startPrepared(runId, prepared) {
    const op = prepared.operation;
    const spec = workerSpec(op.role, op.spec, this.run(runId).project, { position: op.position, session: this.session, runId, memberId: op.memberId, work: op.work || undefined, phase: op.phase, stateHome: home() });
    let receipt;
    try {
      this.admitDispatch(runId, op);
      receipt = nativeWithReceipt({ kind: 'start', session: this.session, runId, operationId: op.id, requestId: op.requestId },
      () => this.runtime.start(runId, op.settings, spec, { worktree: op.worktree, title: taskTitle(memberSummary(this.run(runId), prepared.member).label, op.memberId) }, op.requestId)); }
    catch (error) {
      transaction(db => {
        const run = getRun(db, this.session, runId), stored = run.operations[op.id];
        const refused = error.receipt?.ok === false && error.receipt.error?.data?.effectsApplied === false;
        stored.state = refused ? 'refused' : 'unknown'; stored.error = error.message; stored.rawReceipt = error.receipt || null;
        if (refused) stored.effectsApplied = false;
        if (refused) run.members[stored.memberId].retired = true;
      });
      throw error;
    }
    return this.recordReceipt(runId, op.id, receipt);
  }
  // A message-only receipt can name a follow-up via to_handle. Never grant a head's role on the handle alone.
  resolveDeliveryTarget(op, receipt, run) {
    if (op?.operationKind !== 'continuation') return receipt;
    if (receipt?.dispatchId !== undefined || receipt?.taskId !== undefined) return receipt;
    const target = /^dispatch:(.+)$/.exec(receipt?.message?.to_handle || '');
    if (!target || (op.position === 'head' && target[1] === run.members[op.memberId]?.dispatchId)) return receipt;
    try {
      const dispatch = this.runtime.dispatch(target[1]);
      if (dispatch.runId !== op.runId || dispatch.id !== target[1] || !validId(dispatch.taskId)) return receipt;
      const head = op.position === 'head';
      if (head && (dispatch.capabilityRevokedAt || !canContinueHead(run, op, receipt, dispatch.id, dispatch.followUpOf))) return receipt;
      return { ...receipt, dispatchId: dispatch.id, taskId: dispatch.taskId, runId: dispatch.runId,
        ...(head ? { headParent: dispatch.followUpOf } : {}) };
    } catch { return receipt; }
  }
  recordReceipt(runId, operationId, receipt) {
    const snapshot = this.run(runId), current = snapshot.operations[operationId];
    receipt = this.resolveDeliveryTarget(current, receipt, snapshot);
    let root = current?.root, rootError;
    let shape;
    if (current?.worktree === 'new-child' && !root) {
      try { root = this.runtime.worktreeRoot(receipt); } catch (error) { rootError = error.message; }
      if (root) shape = { root, ...operationShape({ ...current, root }) };
    }
    saveNativeReceipt({ kind: 'receipt', phase: 1, session: this.session, runId, operationId, requestId: current?.requestId,
      ...shape, rootError }, { status: 'returned', receipt });
    const result = transaction(db => {
      const run = getRun(db, this.session, runId), op = run.operations[operationId];
      if (op && shape) Object.assign(op, shape);
      if (op && rootError) op.rootError = rootError;
      return finalizeReceipt(db, run, operationId, receipt);
    });
    if (result.cancelPending) result.stops = this.drainStops(runId);
    if (result.confirmed && current?.role === 'xingbu' && snapshot.items[current.work]?.result) {
      try { kickRelay(runId); } catch (error) { result.relayWarning = '驗收已派出，門下核對等下輪通知。' + error.message; }
    }
    if (result.confirmed && result.member) result.presentation = this.present(runId, result.member.id);
    // Orca tells the caller that one of its own workers asked it something it has not answered; Edict's caller must
    // see it, or the worker waits with no one replying.
    if (receipt?.openQuestion) result.openQuestion = receipt.openQuestion;
    return result;
  }
  present(runId, memberId) {
    const run = this.run(runId), member = run.members[memberId];
    if (!member?.dispatchId) return null;
    const { label } = memberSummary(run, member);
    if (member.presentation?.state === 'applied' && member.presentation.dispatchId === member.dispatchId && member.presentation.label === label) return member.presentation;
    let result;
    try { result = nativeWithReceipt({ kind: 'presentation', session: this.session, runId, memberId, dispatchId: member.dispatchId, label },
      () => this.runtime.rename(runId, member.dispatchId, label)); }
    catch (error) { result = { state: 'unconfirmed', error: error.message }; }
    const presentation = { ...result, label, dispatchId: member.dispatchId, observedAt: new Date().toISOString() };
    transaction(db => {
      const current = getRun(db, this.session, runId).members[memberId];
      if (current.dispatchId === member.dispatchId) current.presentation = presentation;
    });
    return presentation;
  }
  result(runId, operationId, data) {
    const submitted = this.submitResult(runId, operationId, data), relayNotice = this.watchRelay(runId);
    return relayNotice ? { ...submitted, relayNotice } : submitted;
  }
  // 翰林學士 edits files itself: its turn in progress holds them, so every later delegation's conflict check sees them,
  // and they are free again once the turn settles. Claims within a turn add up; a new turn starts with none.
  hanlinClaim(runId, values) {
    return this.mutate(runId, (run, actor, db, evidence) => {
      if (actor.role !== 'hanlin' || actor.position !== 'head') fail('只有翰林學士可以為自己的修改登記 writes');
      const op = Object.values(run.operations).findLast(x => x.memberId === actor.id && ['submitted', 'accepted', 'unknown'].includes(x.state));
      if (!op) fail('翰林學士目前沒有進行中的交辦');
      checkHanlin(db,run);
      const claims = { reads: [], extraReads: [], writes: hanlinWrites([...(op.writes || []), ...list(values, 'writes')], run.project, run), resources: [], root: run.project };
      const shape = operationShape(claims);
      claim(db, { runId, position: 'head', phase: op.phase, ...claims, ...shape }, actor.id, evidence);
      Object.assign(op, { writes: claims.writes, root: op.root || run.project, ...shape });
      return { operation: op.id, writes: claims.writes };
    }, { capacity: true });
  }
  submitResult(runId, operationId, data) {
    const files = evidence(data.files);
    return this.mutate(runId, (run, actor) => {
      const op = run.operations[operationId];
      if (!op || op.memberId !== actor.id || !op.work) fail('只能提交自己的委派成果');
      if (op.position !== 'executor' || op.phase !== 'implementation' || !departments.includes(actor.role)) fail('只有實作執行代理可以提交交付成果；審查與管理操作不能取代工程交付');
      const item = itemFor(run, op.work);
      if (op.worktree === 'new-child' && !op.root) fail('子工作樹位置尚未由原生收據核對，不能提交成果');
      for (const row of files) {
        const relative = path.relative(op.root || run.project, row.file).replaceAll('\\', '/');
        const reportRoot = path.join(home(), 'artifacts', operationId);
        const reportRelative = path.relative(reportRoot, row.file);
        const inProject = !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('../');
        if (!(inProject && subset([relative], op.writes)) && (path.isAbsolute(reportRelative) || reportRelative.startsWith('..'))) fail('成果檔案不在委派寫入範圍或本操作的成果目錄');
      }
      const result = { files, author: actor.id, generation: op.generation, planDigest: op.planDigest, operationId, at: new Date().toISOString() };
      if (item.gitJob) result.commit = verifyCommit(item.gitJob, data.commit);
      result.digest = hash(result); op.result = result;
      stageEvent('result', op);
      const archivedOnly = !!item.cancelled || item.generation !== op.generation || op.revision !== item.revision;
      if (!archivedOnly) item.result = resultBundle(run, item);
      return { result: archivedOnly ? result : item.result, contribution: result, archivedOnly };
    }, { active: false });
  }
  control(runId, action, work) {
    // Until carry finishes, the original Run still owns the native dispatch.
    if (work && ['pause','cancel'].includes(action)) {
      const run = this.run(runId);
      if (run.carriedFrom && !run.items[work] && this.run(run.carriedFrom).items[work]?.carryPending === runId) {
        if (!this.runtime.identity(runId).owner) fail('只有太子可以控制搬移中的工作');
        return this.control(run.carriedFrom, action, work);
      }
    }
    const result = this.mutate(runId, (run, actor, db) => {
      roleIs(actor, 'taizi'); const item = work ? itemFor(run, work) : null, target = item || run;
      if (target.done && action === 'cancel') fail('工作已結案；取消沒有套用');
      const incoming = (db.intake?.[runId] || []).filter(e => !e.viaHanlin);
      if (['pause','cancel'].includes(action)) {
        if (run.latestIntake || incoming.length) target.heldAt = db.sequence;
        for (const key of Object.keys(run.handoffDrafts || {})) {
          if (!work || affected(run,run.items[key],work)) delete run.handoffDrafts[key];
        }
      }
      if (['resume','restart'].includes(action) && target.heldAt !== undefined && !(action === 'resume' && target.cancelled)) {
        const latest = incoming.at(-1);
        const verb = action === 'resume' ? /^(?:請)?(?:恢復|繼續)(?:執行)?/ : /^(?:請)?(?:重新授權|重新開始)(?:執行)?/;
        const scope = latest?.text.replace(verb,'').replace(/[。！]$/,'').trim();
        if (!latest || latest.id !== run.latestIntake || Number(latest.id.slice(1)) <= target.heldAt ||
            !verb.test(latest.text) || !scope || (work ? scope !== work : !['全部','所有工作'].includes(scope)))
          fail('暫停或取消後需新收到的明確恢復指令，請核對工作範圍');
        delete target.heldAt;
      }
      if (action === 'pause') {
        target.paused = true;
        for (const q of run.queue || []) {
          if (q.state === 'offered' && queuePaused(run, q)) { releaseOffer(q); queueEvent(q); }
        }
      }
      else if (action === 'resume') { if (target.cancelled) fail('取消世代不能恢復；需明確重新授權'); target.paused = false; }
      else if (action === 'cancel') {
        target.cancelled = true;
        if (item?.carryPending) delete item.carryPending;
      }
      else if (action === 'restart') {
        if (!item || !item.cancelled) fail('重新授權必須指定已取消項目');
        if (item.movedTo) fail(`此工作已移到 ${item.movedTo}；在新 Run 處理`);
        if (item.gitRevoked) fail('回答已撤回，請重新回答原問題');
        if (outstanding(run, item).some(x => x.position === 'executor') || run.messages.some(x => x.work === item.id && ['submitted', 'unknown', 'forwarding', 'awaiting-start'].includes(x.state))) fail('原世代仍有在途工作或未知副作用');
        item.generation++; item.cancelled = false; item.paused = false; item.plan = null; item.result = null; item.done = false; item.authors = [];
      } else fail('未知控制操作');
      run.history.push({ action, work, sequence: ++db.sequence, actor: actor.id, at: new Date().toISOString() });
      stageEvent('control-' + action, { work });
      if (action === 'cancel') for (const op of outstanding(run, item)) if (op.position === 'executor') op.stopRequested = true;
      // Control only closes admission: list every operation still in flight (heads included) so the caller can see
      // what keeps running.
      const inFlight = outstanding(run, item).map(x => ({ operationId: x.id, memberId: x.memberId, role: x.role, position: x.position, work: x.work || null, state: x.state, dispatchId: x.dispatchId || null }));
      const note = action === 'pause' ? '已關閉新准入；inFlight 內的在途操作不會中止，會執行到該輪結束'
        : action === 'cancel' ? '取消已受理；執行代理的停止結果見 stops，inFlight 內其餘在途操作不會被中止' : undefined;
      return { action, work, pending: outstanding(run, item).filter(x => x.position === 'executor'), inFlight, ...(note ? { note } : {}) };
    }, { active: false });
    if (action === 'cancel') result.stops = this.drainStops(runId);
    return result;
  }
  preReview(runId) {
    const run = this.run(runId);
    const target = Object.values(run.members).find(m => m.role === 'menxia' && m.position === 'head' && m.dispatchId && !m.retired && (!m.swap || m.swap.finishedAt));
    if (!target) return [];
    const rows = [];
    for (const item of Object.values(run.items)) {
      if (!canPreReview(run, item)) continue;
      try {
        const sent = this.message(runId, target.id, item.id, item.result.digest, undefined, item.generation, preReviewNotice);
        rows.push({ work: item.id, state: sent.state, id: sent.id });
      } catch (error) {
        rows.push({ work: item.id, state: 'failed', error: error.message });
      }
    }
    return rows;
  }
  message(runId, targetId, work, body, forwardId, expectedGeneration, kind = 'handoff', relay = false, interrupt = false, initialGit = false, resume, integratedDigest) {
    const preview = kind === preReviewNotice;
    const previewDigest = preview ? body : null;
    if (preview) {
      kind = 'report';
      body = work + ' 成果 ' + body + ' 正送刑部。請立即獨立核對使用者原話、改令與本版成果，指出差異。僅核對，不結案。刑部通過且尚書確認整合後，重查版本再結案。';
    }
    const replacement = kind === replacementNotice ? body : null;
    if (replacement) kind = 'handoff';
    if (!['handoff', 'report', 'revive', 'swap', 'slot', 'lost'].includes(kind)) fail('訊息種類必須為 handoff 或 report');
    const revive = kind === 'revive', swap = kind === 'swap', slot = kind === 'slot', lost = kind === 'lost';
    const prepared = this.mutate(runId, (run, actor, db, evidence) => {
      isHead(actor);
      // A replaced member's duties moved to its replacement, so a message to it goes to whoever holds them now.
      const key = memberKey(run, targetId), requested = run.members[key], target = currentHolder(run, key), to = target?.id;
      if (!target?.dispatchId) fail('目標成員尚未取得原生 Dispatch');
      if (target.retired) fail('目標成員已停用');
      // The root, as Orca's coordinator, may wake any interrupted member regardless of the business routes.
      if (revive && (actor.id !== 'root' || !interruptedMembers(run).some(x => x.member.id === to))) fail('只有原對話可以叫回派工中斷的成員');
      // The root, as the one who arranged the swap, asks the member for its handover directly, like a revive.
      if (swap && (actor.id !== 'root' || !target.swap)) fail('只有原對話可以通知已安排換手的成員');
      if (lost && (actor.id !== 'root' || !Object.values(run.operations).some(x => noEffect(x) && x.resolution?.outcome === 'not-started' && currentHolder(run, x.actorId)?.id === to))) fail('只有原對話可以通知派工未啟動的頭領');
      if (slot && (actor.id !== 'root' || !(run.queue || []).some(q => currentHolder(run, q.actorId)?.id === to && q.state === 'offered'))) fail('只有原對話可以通知已保留名額的頭領');
      const item = work ? itemFor(run, work) : null;
      const canDraft = actor.id==='root' && item && kind==='handoff' && !replacement && !forwardId && !initialGit && !relay && !interrupt;
      const draft = canDraft && run.handoffDrafts?.[work];
      let content=body;
      if (resume !== undefined) {
        if (!draft || draft.id!==resume || draft.to!==to || draft.generation!==item.generation ||
            draft.revision!==item.revision || body!==undefined) fail('交辦草稿已失效或不符，請重新核對工作');
        content=draft.body;
      }
      if (kind !== 'report') {
        controlAllowed(run, item);
        if (!canDraft) checkIntake(db, run, permissionSequence(item),item);
      }
      if (preview) {
        controlAllowed(run, item);
        if (actor.id !== 'root' || target.role !== 'menxia' || target.position !== 'head' || !canPreReview(run, item) ||
            item.result.digest !== previewDigest || !validEvidence(item.result.files)) fail('成果已更新或已通知，略過本次提前核對');
      }
      if (initialGit && (!item.gitJob || item.plan || run.messages.some(m => m.work === work && m.generation === item.generation && m.from === 'root'))) fail('提交工作已送交中書');
      if (kind === 'report' && target.position !== 'head') fail('只讀回報只能送既有頭領，不能啟動執行工作');
      if (item) generationFor(item, expectedGeneration);
      let source = actor;
      if (forwardId) {
        roleIs(actor, 'taizi');
        const original = run.messages.find(x => x.id === forwardId && x.state === 'owner-required');
        if (!original || currentHolder(run, original.to)?.id !== to || original.work !== work || original.body !== body || original.generation !== (item?.generation || 0)) fail('沒有可由 owner 原樣轉交的有效世代交接');
        if (relay && original.relayAttempt) fail('relay 已嘗試此訊息；交由人工處理，不重送');
        source = run.members[original.from];
        if (!source || source.retired) fail('交接來源已失效');
        original.state = 'forwarding';
      }
      if (target.role === 'hanlin' && ['handoff', 'report'].includes(kind) &&
          (work || text(body, 'body').normalize('NFKC').match(/[\w-]+/g)?.some(id => Object.hasOwn(run.items, id) || Object.hasOwn(run.items, id.toUpperCase())))) {
        fail('翰林不承接既有工作項目。請交中書，依方案由門下或刑部驗收。');
      }
      const route = source.position === 'head' && target.position === 'executor' && target.supervisor === source.id ||
        target.position === 'head' && ({ taizi: ['zhongshu', 'hanlin'], zhongshu: ['menxia', 'shangshu', 'taizi'], menxia: ['zhongshu', 'shangshu'], shangshu: ['zhongshu', 'menxia', ...departments] }[source.role] || departmentRoutes(source.role)).includes(target.role);
      if (replacement) {
        const op = run.operations[replacement];
        if (actor.id !== 'root' || target.position !== 'head' || op?.work !== work ||
            !pendingReplacement(run, op, to)) fail('接替成果已處理或不再適用');
        body = '接替成員已交付 ' + work + ' 成果 ' + op.id + '。請核對 work show 與驗收條件，接續原交接，不要重派或重做。';
      }
      if (!route && !preview && !revive && !swap && !slot && !lost && !replacement) fail('不允許此跨省部或越級交接');
      if (item && !revive && (!source.scopes.includes('*') && !source.scopes.includes(work) || !target.scopes.includes('*') && !target.scopes.includes(work))) fail('交接不屬於來源及目標的共同工作範圍');
      // A 待詔 works on 翰林學士's own errands, which carry no item, plan or approval.
      const errand = target.role === 'hanlin' && !item;
      if (target.position === 'executor' && !errand && (!item || !approval(run, item))) fail('實作續辦缺少有效核可');
      if (canDraft) {
        const pending=newerIntake(db,run,permissionSequence(item),item);
        if (pending) {
          const saved={id:resume ?? randomUUID(),to,generation:item.generation,revision:item.revision,body:text(content,'body')};
          (run.handoffDrafts ??= {})[work]=saved;
          return {held:{state:'pending-review',sent:false,work,request:pending.id,draft:saved.id,
            next:'交辦已暫存，尚未送達。先用 remind requests 核對。原案仍適用才用同一 team send、目標與工作，spec 填 generation 和 resume 草稿編號，不重寫 body。改令時勿沿用。'}};
        }
        if (run.handoffDrafts) delete run.handoffDrafts[work];
      }
      const previous = Object.values(run.operations).findLast(x => x.memberId === target.id && ['accepted', 'settled'].includes(x.state));
      if (!previous) fail('沒有目標原委派');
      if (target.position === 'executor' && (errand ? previous.work : previous.work !== work || previous.generation !== item.generation || previous.revision !== item.revision)) fail('續辦不能跨工作、世代或已變更方案；須建立新的明確委派');
      if (target.position === 'executor' && previous.state !== 'settled') fail('實作代理仍在執行；先處理其原生回報並 sync，再續辦有界修正');
      if (target.position === 'executor' && target.role === 'xingbu' && previous.phase === 'verification' && !revive) verifyRoundsLeft(run, item);
      const unsettled = Object.values(run.operations).find(x => x.memberId === target.id && ['unknown', 'submitted'].includes(x.state));
      if (unsettled) fail(`目標仍有未確認操作 ${unsettled.id}（${unsettled.state}，${unsettled.operationKind || '委派'}，發起者 ${unsettled.actorId || '未記錄'}${unsettled.work ? `，工作 ${unsettled.work}` : ''}），不能再次傳送。由發起者執行 edict recover --run ${runId} --operation ${unsettled.id} --session <ID> 核對；發起者已不在時由 root 處理`);
      const claims = target.position === 'executor' ? previous : { reads: [], extraReads: [], writes: [], resources: [], root: run.project };
      const shape = operationShape(claims);
      claim(db, { runId, position: target.position, phase: previous.phase, reads: claims.reads, extraReads: claims.extraReads || [], writes: claims.writes, resources: claims.resources, ...shape }, target.id, evidence);
      const record = { id: randomUUID(), requestId: randomUUID(), kind, from: source.id, to, ...(requested && requested.id !== to ? { retargetedFrom: requested.id } : {}), work: work || null, generation: item?.generation || 0, revision: item?.revision || 0, body: text(replacement ? body : content, 'body'), forwardOf: forwardId || null, state: 'submitted', sequence: ++db.sequence };
      if (replacement) record.replacementResult = replacement;
      if (preview) item.preReview.message = record.id;
      if (forwardId) {
        const prior = run.messages.find(m => m.id === forwardId);
        if (prior.integration) {
          const latest = acceptanceFor(run, item);
          if (latest?.id !== prior.integration || latest.verdict !== 'approved' || !validEvidence(item.result.files))
            fail('整合交接版本已失效，請尚書核對最新成果');
          record.integration = prior.integration;
        }
      } else if (integratedDigest !== undefined) {
        const accepted = item && acceptanceFor(run, item);
        if (kind !== 'handoff' || source.role !== 'shangshu' || target.role !== 'menxia' || target.position !== 'head' ||
            accepted?.verdict !== 'approved' || !integratedDigest || integratedDigest !== item.result?.digest || !validEvidence(item.result.files))
          fail('整合交接限尚書在刑部驗收通過後交門下，spec.integratedDigest 須與目前成果相符');
        record.integration = accepted.id;
      }
      // Commit the attempt with the existing forward admission, before native I/O.
      if (relay) run.messages.find(x => x.id === forwardId).relayAttempt = { forwardedMessageId: record.id, at: new Date().toISOString() };
      run.messages.push(record);
      run.operations[record.id] = { id: record.id, operationKind: 'continuation', supersedes: previous.id, memberId: target.id,
        role: target.role, position: target.position, actorId: actor.id, runId, requestId: record.requestId,
        settings: previous.settings, phase: previous.phase, spec: record.body, title: previous.title, worktree: previous.worktree, root: previous.root,
        reads: claims.reads, extraReads: claims.extraReads || [], writes: claims.writes, resources: claims.resources, ...shape,
        planDigest: item?.plan?.digest || null, work: work || null, generation: item?.generation || 0, revision: item?.revision || 0,
        state: 'submitted', sequence: record.sequence, result: null, receipt: null, ...(revive ? { revive: true } : {}), ...(interrupt ? { interrupt: true } : {}) };
      stageEvent(forwardId ? 'forwarding' : 'sending', run.operations[record.id], record);
      const previousResult = item?.result;
      // Only an implementation continuation owes a new delivery; a verification or other read-only one keeps the result.
      if (item && target.position === 'executor' && previous.phase === 'implementation') item.result = null;
      return { record, target, source, previousResult, actorId: actor.id };
    }, { active: preview || kind !== 'report', capacity: true, preflight: prepared =>
      !prepared.held && preflightNative(sendArgs(runId, prepared.target.dispatchId, prepared.record.body, prepared.record.requestId, sendType(prepared), interrupt)) });
    if (prepared.held) return prepared.held;
    let receipt;
    try {
      if (kind !== 'report') this.admitDispatch(runId, prepared.record);
      receipt = nativeWithReceipt({ kind: 'message', session: this.session, runId, operationId: prepared.record.id,
      requestId: prepared.record.requestId, previousResult: prepared.previousResult },
      () => this.runtime.send(runId, prepared.target.dispatchId, prepared.record.body, prepared.record.requestId, sendType(prepared), interrupt)); }
    catch (error) {
      const ownerRequired = !forwardId && ownerRelayRequired(error);
      const refused = !ownerRequired && error.receipt?.ok === false && error.receipt.error?.data?.effectsApplied === false && error.receipt.error.data.spawn?.processStarted === false;
      transaction(db => {
        const run = getRun(db, this.session, runId), record = run.messages.find(x => x.id === prepared.record.id), op = run.operations[record.id];
        record.state = ownerRequired ? 'owner-required' : refused ? 'refused' : 'unknown'; record.error = error.message; record.rawReceipt = error.receipt || null;
        op.state = record.state; op.error = error.message; op.rawReceipt = error.receipt || null;
        stageEvent(record.state, op, record);
        if (refused) {
          op.effectsApplied = record.effectsApplied = false;
          if (op.work && prepared.previousResult) run.items[op.work].result = prepared.previousResult;
          if (forwardId) reopenForward(run, forwardId);
        }
      });
      if (ownerRequired) {
        // Only the coordinator can deliver this now. Without a live relay nobody would, so tell the coordinator directly.
        const relay = relayStatus(runId);
        if (relay.alive) kickRelay(runId);
        const notice = relay.alive ? null : this.alert(runId, `頭領訊息待轉送：${prepared.source.role} → ${prepared.target.role}${work ? `（${work}）` : ''}，訊息 ${prepared.record.id}。Orca 只允許協調者送達，但 relay 沒有在執行（${relay.reason}）。太子下一次執行任何帶 --run 的 edict 命令（例如 edict sync --run ${runId} --session <本對話ID>）時會在背景自動啟動 relay；急件可先 edict team forward ${prepared.record.id}。`);
        return { messageId: prepared.record.id, state: 'owner-required', relay, ...(notice ? { notice } : {}),
          next: relay.alive ? '由原對話的 relay 原樣轉交；不重新判斷業務決定，也不重送' : 'relay 沒有在執行，已通知原對話；不重送，等原對話轉交' };
      }
      throw error;
    }
    const finalized = this.recordReceipt(runId, prepared.record.id, receipt);
    const relayNotice = this.watchRelay(runId);
    // Orca reopened the target as a follow-up but did not see its agent start; stalls and relay follow that Dispatch.
    const unverified = finalized.confirmed && receipt?.sendUnverified;
    const openQuestion = receipt?.openQuestion ? { openQuestion: receipt.openQuestion } : {};
    const targetHandle = receipt?.message?.to_handle;
    if (finalized.operation?.state === 'message-delivered' && typeof targetHandle === 'string' &&
        targetHandle.startsWith('dispatch:') && targetHandle !== 'dispatch:' + finalized.member?.dispatchId) {
      finalized.message = { ...finalized.message, next: '訊息已送達，頭領的續辦身分尚未確認。收件人下次操作會再次核對，請勿重送。' };
    }
    if (finalized.passiveNote) return { messageId: prepared.record.id, confirmed: true, state: 'not-delivered',
      next: 'Orca 只把這則記成發訊者工作上的備註，沒有送達收件成員；已標為未送出並解除占用。需要時重新傳送' };
    if (finalized.message?.notSent) return { ...finalized.message, ...openQuestion, confirmed: true, state: 'not-sent',
      next: `Orca 沒有送出這則訊息（${finalized.message.notSent.error || finalized.message.notSent.stage || '未知原因'}）；收件成員會被判定派工中斷並由 relay 恢復${forwardId ? '，原訊息回到待轉送，恢復後由 relay 重新轉送' : '，恢復通知會附上這則訊息的內容'}。不要重送` };
    if (finalized.message?.state === 'awaiting-start') return { ...finalized.message, ...openQuestion, confirmed: true, state: 'awaiting-start',
      next: `收件成員的新 Dispatch 仍在啟動（${receipt.blockedReason || receipt.stage || '未知'}），訊息還沒送進去；啟動後即送達，啟動失敗時${forwardId ? '回到待轉送' : '由恢復通知帶上內容'}；relay 會通知需要人處理的提示。不要重送` };
    return { ...finalized.message, ...openQuestion, confirmed: finalized.confirmed, state: finalized.confirmed ? 'delivered' : 'unknown',
      ...(unverified ? { startUnverified: { state: receipt.state ?? null, stage: receipt.stage ?? null }, next: `訊息已交給 Orca，但收件代理的新 Dispatch 啟動未確認（${receipt.state ?? '未知'}）；relay 會檢查它，卡住或失敗時通知原對話。不要重送` } : {}),
      ...(relayNotice ? { relayNotice } : {}) };
  }
  notifyReplacement(runId, row) {
    const op = this.run(runId).operations[row.replacementResult];
    if (!op) return false;
    const sent = this.message(runId, row.memberId, op.work, op.id, null, op.generation, replacementNotice);
    return sent.state === 'delivered';
  }
  forward(runId, messageId, relay = false) {
    const original = this.run(runId).messages.find(x => x.id === messageId);
    if (!original) fail('找不到交接');
    // The relay and the root may both forward the same message; the later one finds it done and is told so.
    if (!relay && original.state === 'delivered' && original.forwardedBy) return { messageId, forwardedMessageId: original.forwardedBy,
      state: 'delivered', alreadyForwarded: true, next: `這則已由 ${original.forwardedBy} 轉送並送達；不需要再轉送` };
    if (!relay && original.state === 'forwarding') fail(`這則正在轉送中${original.relayAttempt?.forwardedMessageId ? `（轉送訊息 ${original.relayAttempt.forwardedMessageId}）` : ''}；不要重送，結果未確認時由 recover 核對`);
    return this.message(runId, original.to, original.work, original.body, messageId, original.generation, original.kind || 'handoff', relay);
  }
  relay(runId, { stopped = () => false, onResult = () => {} } = {}) {
    const snapshot = this.run(runId);
    if (!this.runtime.identity(runId).owner) fail('只有原對話 owner 可以執行 relay');
    if (snapshot.archived) fail('此 Run 已封存，不能執行 relay');
    const results = [];
    const pending = handoffPending(snapshot).ownerRequired;
    // An interrupted/unknown forward is no longer owner-required. Surface its
    // durable attempt for human recovery as well, without making another call.
    pending.push(...snapshot.messages.filter(x => x.relayAttempt && x.state === 'forwarding').map(x => ({ messageId: x.id })));
    // runRelay keeps polling after a failed round only when no forward was attempted in that round.
    let attempted = false;
    try {
    for (const { messageId } of pending) {
      if (stopped()) break;
      const original = this.run(runId).messages.find(x => x.id === messageId);
      if (original.state !== 'owner-required' && !(original.relayAttempt && original.state === 'forwarding')) continue;
      let error;
      // A recipient whose last Dispatch was cut off (or never got the message) is revived first; the forward waits
      // for the woken member or its replacement instead of reopening the failed one again.
      if (!original.relayAttempt && original.state === 'owner-required') {
        const current = this.run(runId), holder = currentHolder(current, original.to);
        const last = holder && Object.values(current.operations).filter(x => x.memberId === holder.id && x.dispatchId).sort((a, b) => a.sequence - b.sequence).at(-1);
        // Wait for the relay's own revive only while it still has one to make; once those are used up nobody else
        // wakes the member, so the forward goes now and reopens it, as a manual team forward would.
        const marks = current.relayMarks || {}, cut = holder && interruptedMembers(current).find(x => x.member.id === holder.id);
        const reviving = cut && !marks[`revive:human:${cut.operation.dispatchId}`] && !marks[`revive:${cut.wakeFailed ? 'replace' : 'wake'}:${holder.id}`];
        if (holder && (current.messages.find(x => x.id === last?.id)?.notSent || reviving)) continue;
        // An ended member waiting for its swap would be reopened with the old settings; the replacement gets it instead.
        if (holder?.swap && !holder.swap.finishedAt && !holder.swap.refused && !busy(current, holder)) continue;
        attempted = true;
        try { this.forward(runId, messageId, true); }
        catch (failure) {
          error = failure.message;
          // Preflight/admission failures have no forward record. Persist a marker
          // only for that case so later rounds and processes never retry them.
          if (!this.run(runId).messages.find(x => x.id === messageId).relayAttempt) this.mutate(runId, run => {
            const saved = run.messages.find(x => x.id === messageId);
            if (!saved.relayAttempt && saved.state === 'owner-required') saved.relayAttempt = { forwardedMessageId: null, error, at: new Date().toISOString() };
          }, { active: false });
        }
      }
      const run = this.run(runId), saved = run.messages.find(x => x.id === messageId);
      // Someone else (the root by hand) forwarded it between this round's read and its admission.
      if (!saved.relayAttempt && saved.state === 'delivered' && saved.forwardedBy) {
        const row = { messageId, forwardedMessageId: saved.forwardedBy, nativeMessageId: null, state: 'delivered', originalState: saved.state,
          manualRequired: false, skipped: true, error: null, note: `已由他人轉送 ${saved.forwardedBy}` };
        results.push(row); onResult(row); continue;
      }
      const forwarded = run.messages.find(x => x.id === saved.relayAttempt?.forwardedMessageId);
      const state = forwarded?.notSent ? 'not-sent' : forwarded?.state === 'submitted' ? 'unknown' : forwarded?.state || 'refused';
      const row = { messageId, forwardedMessageId: forwarded?.id || null,
        nativeMessageId: forwarded?.receipt?.messageId || forwarded?.receipt?.message?.id || null,
        state, originalState: saved.state, manualRequired: !['delivered', 'not-sent', 'awaiting-start'].includes(state),
        skipped: !!original.relayAttempt, error: forwarded?.error || saved.relayAttempt?.error || error || null,
        note: state === 'delivered' ? `已由 relay 轉送 ${forwarded.id}` : state === 'not-sent' ? `Orca 沒有送出（${forwarded.notSent.stage || '未知階段'}）；收件成員恢復後由 relay 重新轉送` : state === 'awaiting-start' ? '收件成員仍在啟動（例如停在啟動提示）；啟動後即送達，啟動失敗時回到待轉送' : 'relay 不重送；交由人工核對或 recover' };
      results.push(row); onResult(row);
    }
    } catch (error) {
      if (attempted && error && typeof error === 'object') error.relayForwardAttempted = true;
      throw error;
    }
    // Start the normal planning route once. The persisted message also survives relay restarts.
    if (snapshot.enabled && !snapshot.paused && !snapshot.cancelled && !snapshot.carryTo && !stopped()) {
      const retry = Object.values(snapshot.items).find(item => item.gitRetry?.after <= Date.now());
      if (retry) this.mutate(runId, (run, actor, db) => {
        const item = run.items[retry.id];
        if (item.gitRetry?.after <= Date.now() && !run.paused && !run.cancelled) {
          const git = trackDelivery(run, db, actor, item, item.gitRetry.exclusions);
          const record = run.decisions.findLast(row => row.work === item.id && row.git?.pending);
          if (record) record.git = git;
        }
      });
      const head = Object.values(snapshot.members).find(m => m.role === 'zhongshu' && m.position === 'head' && m.dispatchId && !m.retired);
      const next = head && Object.values(snapshot.items).find(item => item.gitJob && !item.plan && !item.done && !item.cancelled && !item.paused &&
        !item.carryPending && !snapshot.messages.some(m => m.work === item.id && m.generation === item.generation && m.from === 'root'));
      if (next) this.message(runId, head.id, next.id, next.title + '。請讀 work show，依 gitJob 規劃工部提交，交門下審核。', undefined, next.generation, 'handoff', false, false, true);
    }
    return results;
  }
  recover(runId, operationId) {
    const run = this.run(runId), actor = memberFor(run, this.runtime.identity(runId)), op = run.operations[operationId];
    if (!mayRecover(run, actor, op) && !(actor.id === 'root' && startCheckable(op))) fail('只能以原呼叫身分查核此操作；原發起者已結束時由 root 查核；不猜測或改 ID 重送');
    const request = this.runtime.request(op.requestId);
    const message = run.messages.find(x => x.id === operationId);
    const legacyCommand = /^(.+) orchestration send：spawnSync \1 ENAMETOOLONG；沒有改用其他 Orca 入口，也沒有重試$/u.exec(op.error || '')?.[1];
    const legacyTarget = run.operations[op.supersedes]?.dispatchId;
    // Legacy runOrca errors discarded the structured spawn result. Require the exact wrapper,
    // an absent native request, and an argv exceeding the OS hard limit, not our safety margin.
    const legacyTooLong = process.platform === 'win32' && op.state === 'unknown' && op.operationKind === 'continuation' &&
      !op.receipt && !op.rawReceipt && request.state === 'absent' && message?.requestId === op.requestId &&
      message.body === op.spec && typeof message.body === 'string' &&
      legacyCommand && validId(legacyTarget) &&
      windowsCommandLength(legacyCommand, nativeArgs(sendArgs(runId, legacyTarget, message.body, op.requestId))) > 32767;
    const startEvidence = startCheckable(op) && !startWait(run, op) && !['completed', 'pending'].includes(request?.state) ? this.startEvidence(runId, op) : null;
    const refusal = transaction(db => {
      const saved = getRun(db, this.session, runId), operation = saved.operations[operationId]; operation.recovery = request;
      const record = saved.messages.find(x => x.id === operationId);
      const raw = operation.rawReceipt, effects = raw?.error?.data?.effectsApplied;
      // Orca's runtime_error for a missing continuation worker has no structured no-effect field.
      // Its exact sentence is usable only with an absent request and no conflicting acceptance receipts.
      // Keep the original raw receipt intact; effectsApplied on the operation records this recovery conclusion.
      const textRefusal = operation.operationKind === 'continuation' && effects === undefined &&
        raw?.error?.message?.includes('No effects were applied.');
      const receipts = [operation.receipt, record?.receipt, raw?.result, raw?.receipt, record?.rawReceipt?.result,
        record?.rawReceipt?.receipt, request.receipt, request.response, request.result, request.accepted, request.request?.accepted];
      const accepted = receipts.some(Boolean) || operation.receiptHistory?.length || record?.receiptHistory?.length ||
        [raw, record?.rawReceipt].some(receipt => receipt?.ok === true || receipt?.accepted || receipt?.dispatchId ||
          receipt?.taskId || receipt?.messageId || receipt?.message?.id);
      const textProven = raw?.ok === false && textRefusal && request.state === 'absent' && !accepted &&
        ['submitted', 'unknown', 'refused'].includes(operation.state);
      // Structured no-effect proof retains its native semantics regardless of request lookup state.
      if (raw?.ok === false && effects === false || textProven || legacyTooLong) {
        operation.state = 'refused'; operation.effectsApplied = false;
        if (legacyTooLong) operation.rawReceipt = { ok: false, error: { code: 'ENAMETOOLONG', data: { effectsApplied: false, proof: 'legacy-spawn-error-and-argv-over-hard-limit' } } };
        if (operation.operationKind === 'continuation') {
          if (record) {
            if (record.state !== 'dismissed') record.state = 'refused';
            record.effectsApplied = false; record.rawReceipt = operation.rawReceipt;
            if (record.forwardOf) reopenForward(saved, record.forwardOf);
          }
          restoreAfterRefusal(saved, operation);
        } else saved.members[operation.memberId].retired = true;
        return { operationId, state: 'refused', effectsApplied: false, request };
      }
      return null;
    });
    if (refusal) return refusal;
    let receipt = request.receipt || request.response?.result || request.result || request.accepted || request.request?.accepted;
    if (receipt?.ok === true && receipt.result) receipt = receipt.result;
    if (receipt?.accepted) receipt = receipt.accepted;
    if (receipt?.dispatchId && receipt?.taskId && receipt.runId === undefined) {
      const dispatch = this.runtime.dispatch(receipt.dispatchId);
      if (dispatch.id !== receipt.dispatchId || dispatch.taskId !== receipt.taskId || dispatch.runId !== runId) fail('原生接受 checkpoint 與 Dispatch 的 Run 或 Task 不符');
      receipt = { ...receipt, runId: dispatch.runId };
    }
    // A message-only receipt was already saved as unknown; re-finalize it so a delivery target that resolves now
    // (the follow-up Dispatch Orca delivered to) can bind the member without resending anything.
    if (!receipt && op.state === 'unknown' && op.receipt) receipt = op.receipt;
    if (receipt) return this.recordReceipt(runId, operationId, receipt);
    if (startCheckable(op)) return this.recoverStart(runId, op, request, startEvidence);
    if (op.operationKind !== 'continuation' || !['unknown', 'submitted'].includes(op.state)) return { request, operationId, state: op.state, next: '原生結果尚未核對；保留占用，不重新派工' };
    // Orca binds a retried request to the caller's terminal pane, so after a restart or coordinator handoff the same
    // request ID is refused as request_mismatch. The Run mailbox is the native record of whether the send landed.
    const delivery = this.deliveryEvidence(runId, op);
    if (!delivery.error && delivery.matches.length === 1) return { ...this.bindDelivery(runId, operationId, delivery), delivery };
    transaction(db => { getRun(db, this.session, runId).operations[operationId].deliveryCheck = delivery; });
    const next = delivery.error ? `無法讀取 Orca 收件紀錄：${delivery.error}；保留占用，不重新派工`
      : delivery.matches.length > 1 ? '收件紀錄有多則相同訊息；核對後以 recover --resolve delivered --message <訊息ID> 指定'
      : !delivery.complete ? '收件紀錄可能不完整，未找到這則訊息不代表未送出；保留占用，不重新派工'
      : op.state !== 'unknown' ? '收件紀錄沒有這則訊息，但操作仍在送出中；稍後再 recover'
      : '收件紀錄完整且沒有這則訊息；確認後以 recover --resolve not-delivered --reason <依據> 解除占用';
    return { request, operationId, state: op.state, delivery, next };
  }
  // Orca's tasks that belong to the start's member, read before anything is written so a failed read changes nothing.
  // The title tag is checked first in the concise list. Unless exactly one title matches, the full list is read before
  // anything is judged: the member line Edict writes after the delegation text names the member exactly (quoted
  // delegations only come before it), so a repeated tag, a cut title or a title Orca changed cannot mislead.
  startEvidence(runId, op) {
    const tag = memberTag(op.memberId);
    let found = this.runtime.tasks(runId).filter(task => typeof task.title === 'string' && task.title.endsWith(tag));
    if (found.length !== 1) found = this.runtime.tasks(runId, { full: true }).filter(task => specMember(task.spec, runId) === op.memberId);
    const row = found.length === 1 ? this.runtime.workers(runId).find(x => x.taskId === found[0].id) : null;
    return { found, row, tag };
  }
  // A start whose answer was lost: Orca's request record only answers its original caller, so Orca's task list decides.
  // One matching task with a Dispatch means the start landed and that Dispatch is bound; no task, or a task without a
  // Dispatch once the wait in startWait is over, means nothing runs, so the start is refused and its slot freed.
  recoverStart(runId, op, request, evidence) {
    const base = { request, operationId: op.id }, wait = startWait(this.run(runId), op);
    if (wait) return { ...base, state: op.state, next: wait };
    // The caller's own lookup says the request landed or still runs: the receipt, not the task list, settles it.
    if (['completed', 'pending'].includes(request?.state)) return { ...base, state: op.state, next: `Orca 記錄此請求為 ${request.state}；保留占用，由原發起者 recover 核對收據` };
    const { found, row, tag } = evidence ?? this.startEvidence(runId, op);
    if (found.length > 1) return { ...base, state: op.state, next: `Orca 有 ${found.length} 個屬於此成員的任務；保留占用，請在原對話以 recover 核對` };
    // worker-list names the worktree the same way a start receipt's worktree effect does (worktree show accepts both).
    if (row) return this.recordReceipt(runId, op.id, { dispatchId: row.dispatchId, taskId: row.taskId, runId, source: 'orca-task-list',
      ...(row.resource?.worktreeId ? { effects: [{ kind: 'worktree', id: row.resource.worktreeId }] } : {}) });
    return transaction(db => {
      const saved = getRun(db, this.session, runId), operation = saved.operations[op.id];
      if (!['unknown', 'submitted'].includes(operation.state) || operation.dispatchId) fail('操作狀態已變更；重新 recover');
      const evidenceText = found.length ? `Orca 建立了任務 ${found[0].id} 但沒有 Dispatch` : `Orca 任務清單沒有屬於成員 ${op.memberId} 的任務（標題 ${tag}）`;
      const resolution = { outcome: 'not-started', by: 'edict', at: new Date().toISOString(), evidence: evidenceText, request };
      Object.assign(operation, { state: 'refused', effectsApplied: false, resolution });
      if (saved.members[operation.memberId]) saved.members[operation.memberId].retired = true;
      restoreAfterRefusal(saved, operation);
      return { ...base, state: 'refused', effectsApplied: false, resolution, notStarted: true, role: operation.role, position: operation.position,
        work: operation.work, queued: !!operation.queueId, kind: operation.operationKind,
        next: operation.queueId ? '沒有執行中的派工，已判定未啟動並釋放名額；排隊委派重新排隊' : '沒有執行中的派工，已判定未啟動並釋放名額；需要時由頭領重新委派' };
    });
  }
  // Native mailbox rows that carry exactly this continuation: same target Dispatch, subject and body, not bound to another operation.
  deliveryEvidence(runId, op) {
    const run = this.run(runId), member = run.members[op.memberId];
    const handles = new Set([...(member?.dispatches || []), member?.dispatchId, run.operations[op.supersedes]?.dispatchId]
      .filter(validId).map(id => `dispatch:${id}`));
    const bound = new Set(Object.values(run.operations).filter(x => x.id !== op.id)
      .flatMap(x => [x.receipt, ...(x.receiptHistory || []).map(row => row.receipt)])
      .map(receipt => receipt?.messageId || receipt?.message?.id).filter(Boolean));
    let mailbox;
    try {
      const boxes = [...handles].map(handle => this.runtime.inbox(runId, handle));
      mailbox = { messages: boxes.flatMap(x => x.messages), complete: boxes.every(x => x.complete === true) };
    } catch (error) { return { checkedAt: new Date().toISOString(), complete: false, scanned: 0, matches: [], error: error.message }; }
    const matches = mailbox.messages.filter(row => row && handles.has(row.to_handle) && row.subject === HANDOFF_SUBJECT &&
      row.body === op.spec && validId(row.id) && !bound.has(row.id))
      .map(row => ({ id: row.id, to: row.to_handle, createdAt: row.created_at ?? null, deliveredAt: row.delivered_at ?? null }));
    return { checkedAt: new Date().toISOString(), complete: mailbox.complete === true, scanned: mailbox.messages.length, matches };
  }
  bindDelivery(runId, operationId, delivery, chosen = delivery.matches[0]) {
    transaction(db => { getRun(db, this.session, runId).operations[operationId].deliveryCheck = delivery; });
    return this.recordReceipt(runId, operationId, { messageId: chosen.id, message: { id: chosen.id, run_id: runId, to_handle: chosen.to }, source: 'orca-inbox' });
  }
  // Human settlement of an unknown continuation after recover checked the Run mailbox. delivered binds a mailbox row;
  // not-delivered requires a complete mailbox without the message, marks the send effect-free and reopens its forward.
  resolve(runId, operationId, { outcome, message, reason } = {}) {
    const run = this.run(runId), actor = memberFor(run, this.runtime.identity(runId)), op = run.operations[operationId];
    if (!mayRecover(run, actor, op)) fail('只能以原呼叫身分裁決此操作；原發起者已結束時由 root 裁決');
    if (['start', 'replacement'].includes(op.operationKind)) fail('啟動操作由 recover 依 Orca 任務清單自動判定，不需人工裁決');
    if (!['delivered', 'not-delivered'].includes(outcome)) fail('--resolve 只接受 delivered 或 not-delivered');
    if (op.operationKind !== 'continuation' || op.state !== 'unknown') fail('只有結果未知的訊息傳送可以人工裁決；先執行 recover');
    const request = this.runtime.request(op.requestId);
    if (request.state === 'completed') fail('Orca 已記錄此請求完成；改用 recover 核對收據');
    const delivery = this.deliveryEvidence(runId, op);
    if (delivery.error) fail(`無法讀取 Orca 收件紀錄：${delivery.error}`);
    if (outcome === 'delivered') {
      const chosen = delivery.matches.find(x => x.id === message);
      if (!chosen) fail('--message 必須是收件紀錄中與此傳送相符的訊息 ID');
      return { ...this.bindDelivery(runId, operationId, delivery, chosen), delivery };
    }
    if (message) fail('not-delivered 不接受 --message');
    const why = text(reason, 'reason');
    if (delivery.matches.length) fail('收件紀錄已有相符訊息；改用 --resolve delivered --message <訊息ID>');
    if (!delivery.complete) fail('收件紀錄可能不完整，不能判定未送出');
    return transaction(db => {
      const saved = getRun(db, this.session, runId), operation = saved.operations[operationId];
      if (operation.state !== 'unknown') fail('操作狀態已變更；重新 recover');
      const resolution = { outcome, reason: why, by: actor.id, at: new Date().toISOString(), request, delivery };
      Object.assign(operation, { state: 'refused', effectsApplied: false, resolution, deliveryCheck: delivery });
      restoreAfterRefusal(saved, operation);
      const record = saved.messages.find(x => x.id === operationId);
      let reopened = false;
      if (record) {
        if (record.state !== 'dismissed') record.state = 'refused';
        record.effectsApplied = false; record.resolution = resolution;
        const original = record.forwardOf && saved.messages.find(x => x.id === record.forwardOf);
        if (original) {
          // This attempt produced nothing, so the forward may be relayed again under a new request ID.
          if (original.relayAttempt?.forwardedMessageId === record.id) { (original.relayHistory ??= []).push(original.relayAttempt); delete original.relayAttempt; }
          reopenForward(saved, original.id); reopened = original.state === 'owner-required';
        }
      }
      return { operationId, state: 'refused', effectsApplied: false, resolution,
        next: reopened ? '原訊息已改回待轉送；relay 或 team forward 會以新的請求 ID 送出' : '已標為未送出並解除占用；需要時重新傳送' };
    });
  }
  // Records native worker rows and settles operations whose execution natively ended. Returns the operations that
  // changed to settled in this call. Used by sync and by every relay round so finished executors free capacity.
  // onlyChanges (relay) skips the write transaction when no operation would change to settled.
  settle(runId, { onlyChanges = false } = {}) {
    const rows = this.runtime.workers(runId);
    // At most one read: each this.run() parses the whole state file, so reading it per message made a relay round take
    // minutes. An operation added after this read is settled by the next call.
    let snapshot;
    const read = () => (snapshot ??= this.run(runId));
    const followUps = followUpSettlements(rows, this.runtime, runId, () => new Set(Object.values(read().operations).filter(op => op.state !== 'settled').map(op => op.dispatchId)));
    const ends = row => executionSettled(row) || followUps.has(row.dispatchId || row.id);
    if (onlyChanges) {
      const operations = Object.values(read().operations);
      const waiting = new Set(snapshot.messages.filter(x => x.state === 'awaiting-start' || misrecorded(x, snapshot.operations[x.id])).map(x => x.id));
      if (!rows.some(row => operations.some(op => op.dispatchId === (row.dispatchId || row.id) && (ends(row) && op.state !== 'settled' || waiting.has(op.id) && startResolved(row))))) return [];
    }
    return this.mutate(runId, (run, actor, db) => {
      const settled = [];
      for (const row of rows) {
        const id = row.dispatchId || row.id;
        for (const op of Object.values(run.operations).filter(x => x.dispatchId === id)) {
          op.native = row;
          op.observedAt = new Date().toISOString();
          // A message whose recipient was still starting (for example on a hooks prompt) is delivered once Orca shows
          // the agent running, and was never sent if Orca failed that start.
          // Versions before 0.4.0-beta.17 recorded a message delivered whenever Orca returned a Task/Dispatch pair; an
          // operation still in flight is judged again by what Orca actually did with the input.
          const stale = run.messages.find(x => x.id === op.id && misrecorded(x, op));
          if (stale) {
            const outcome = inputOutcome(stale.receipt);
            if (outcome === 'not-sent') {
              applyDelivery(db, run, stale, 'not-sent', stale.receipt);
              settled.push({ operationId: op.id, dispatchId: id, memberId: op.memberId, role: op.role, position: op.position, previousState: op.state, nativeState: 'failed' });
              markSettled(op); op.interrupted ??= { state: 'failed', stage: stale.notSent.stage, at: new Date().toISOString() };
              continue;
            }
            stale.state = 'awaiting-start';
          }
          const waiting = run.messages.find(x => x.id === op.id && x.state === 'awaiting-start');
          const resolved = waiting && startResolved(row);
          if (resolved === 'not-sent') {
            applyDelivery(db, run, waiting, 'not-sent', { ...waiting.receipt, state: row.workerState || row.state || row.status, stage: row.stage || row.projection?.stage?.detail || null, lastError: row.lastError || null });
            if (op.state !== 'settled') settled.push({ operationId: op.id, dispatchId: id, memberId: op.memberId, role: op.role, position: op.position, previousState: op.state, nativeState: 'failed' });
            markSettled(op); op.interrupted ??= { state: 'failed', stage: waiting.notSent.stage, at: new Date().toISOString() };
            continue;
          }
          if (resolved === 'delivered') applyDelivery(db, run, waiting, 'delivered', waiting.receipt);
          if (ends(row)) {
            const nativeState = row.workerState || row.state || row.status || null;
            if (op.state !== 'settled') settled.push({ operationId: op.id, dispatchId: id, memberId: op.memberId, role: op.role, position: op.position, previousState: op.state, nativeState });
            // Ended without finishing (not a parent Orca failed in favour of its follow-up): revive wakes or replaces the member.
            if (op.state !== 'settled' && !followUps.has(id) && ['failed', 'abandoned'].includes(nativeState))
              op.interrupted ??= { state: nativeState, stage: row.stage || row.projection?.stage?.detail || null, at: new Date().toISOString() };
            markSettled(op); op.stopRequested = false;
            if (followUps.has(id)) op.settlementEvidence = followUps.get(id);
          }
        }
      }
      return settled;
    }, { active: false });
  }
  // Read-only unless unstick: finds in-flight Dispatches whose prompt is held unsent in the composer (draft), whose
  // terminal shows the agent's "Update available" prompt, or whose screen shows a selection or approval prompt.
  // With unstick, one bare CR is sent only for a live draft that matches this Dispatch's own prompt (full worker spec,
  // Orca wake-up notice, or the operation spec), with no prompt on screen, at most once per Dispatch and draft (Run-scoped mark).
  // `idle`: a live agent Orca reports idle with no terminal output for idleMinutes and no in-flight work it launched
  // (for example it waits on a command whose process already ended). Reported only; nothing is sent.
  stallReport(runId, options) {
    const run = this.run(runId);
    const rows = this.stalls(runId,options,run);
    const questions = pendingQuestions(run);
    const reviews = this.view(run,{checkFiles:false}).items.filter(x=>x.status==='Review');
    return {checked:rows.length, findings:rows.filter(row=>row.findings.length || row.unstick), errors:rows.filter(row=>row.error),
      failedReviews:failedReviews(run).slice(0,10).map(({id,text})=>({id,text})),
      dispatchOnly:rows.length ? '只檢查在途派工' : '沒有可檢查的在途派工，請核對未推進的工作',
      reviewPage:questions.length, questions:questions.slice(0,10).map(q=>({id:'Q'+q.number,blocks:q.blocks,
        next:q.withdrawalRequest || q.parts?.some(p=>p.waiting)?'太子處理':'審查頁'})),
      reviews:reviews.length, steps:reviews.slice(0,10).map(x=>({work:x.id,...reviewQueue(run,x)})),
      ...(!questions.length && reviews.length && {notice:'審查頁無待答題。核對退件並推進可並行工作，需要使用者決定時修正送審問題後登記，勿在聊天等待。'})};
  }
  stalls(runId, { unstick = false, idleMinutes = 10, now = Date.now(), deferNotice } = {}, snapshot = this.run(runId)) {
    if (!this.runtime.identity(runId).owner) fail('只有原對話 owner 可以檢查或解除卡住的派工');
    const targets = new Map();
    for (const op of Object.values(snapshot.operations)) {
      if (!['submitted', 'accepted'].includes(op.state) || !validId(op.dispatchId)) continue;
      const target = targets.get(op.dispatchId) || { dispatchId: op.dispatchId, operationIds: [], memberId: op.memberId, role: op.role, position: op.position, work: op.work || null };
      target.operationIds.push(op.id); targets.set(op.dispatchId, target);
    }
    return [...targets.values()].map(target => {
      let evidence;
      try { evidence = this.runtime.stallEvidence(runId, target.dispatchId); }
      catch (error) { return { ...target, findings: [], error: error.message }; }
      // hooks-review is a security decision for the human; approval means the agent waits for a human answer;
      // native-failed means Orca already gave up on the Dispatch while Edict still counts it as running.
      const wait = evidence.agentWait || {};
      const hooksReview = wait.reason === 'agent-hooks-review-prompt' || /Review hooks/i.test(evidence.menu || '');
      const approval = !hooksReview && (wait.source === 'hook' || /^\s*[›❯▶]?\s*\d+[.)]\s+Allow\b/u.test(evidence.menu || ''));
      const menu = !hooksReview && !approval && (evidence.menu && !evidence.updatePrompt || evidence.agentWait && wait.reason !== 'agent-update-prompt');
      // A working agent holds new input as a queued message (Claude Code marks it "Queued") and sends it when its turn
      // ends, so a draft is a stall only while Orca does not report the agent working.
      const held = evidence.draft && evidence.activity !== 'working' ? evidence.draft : null;
      const findings = [...(held ? ['draft'] : []), ...(evidence.updatePrompt || wait.reason === 'agent-update-prompt' ? ['update-prompt'] : []),
        ...(hooksReview ? ['hooks-review'] : []), ...(approval ? ['approval'] : []), ...(menu ? ['menu-prompt'] : []),
        ...(['failed', 'abandoned'].includes(evidence.state) ? ['native-failed'] : [])];
      // Give Orca one poll to submit its own notification before reporting or pressing Enter.
      if (deferNotice && held && findings.length === 1 && isWakeNotice(held) && deferNotice(target.dispatchId, evidence)) {
        return { ...target, findings: [] };
      }
      const waitingOnOwn = Object.values(snapshot.operations).some(op => op.actorId === target.memberId && ['submitted', 'accepted', 'unknown'].includes(op.state));
      // A replacement launched by the owner reports to Orca's caller, not necessarily its Edict supervisor.
      const delivery = target.position === 'head' && !waitingOnOwn && evidence.activity === 'idle' &&
        Object.values(snapshot.operations).find(op => op.operationKind === 'replacement' &&
          evidence.lastOutputAt < Date.parse(op.result?.at) && now - Date.parse(op.result.at) >= 60000 &&
          pendingReplacement(snapshot, op, target.memberId));
      const idleSince = !findings.length && !waitingOnOwn && evidence.liveness === 'live' && evidence.activity === 'idle'
        && Number.isFinite(evidence.lastOutputAt) && (delivery || now - evidence.lastOutputAt >= idleMinutes * 60000) ? new Date(evidence.lastOutputAt).toISOString() : null;
      if (idleSince) {
        findings.push('idle');
        if (delivery) {
          target.replacementResult = delivery.id;
          target.work = delivery.work;
        }
      }
      const specs = held && target.operationIds.map(id => snapshot.operations[id]).filter(op => op.operationKind !== 'continuation' && typeof op.spec === 'string')
        .flatMap(op => [op.spec, workerSpec(op.role, op.spec, snapshot.project, { position:op.position, session:this.session, runId, memberId:op.memberId, work:op.work || undefined, phase:op.phase, stateHome:home() })]);
      const draftMatches = !!held && dispatchDraft(held, specs, runId, evidence.handle);
      const row = { ...target, ...evidence, draft: draftMatches ? held.slice(0, 200) : null, draftId: held ? hash(held) : null, draftMatches, findings, idleSince, unstick: null };
      if (unstick && held) {
        const refuse = reason => { row.unstick = { sent: false, reason }; };
        if (evidence.liveness !== 'live') refuse(`liveness=${evidence.liveness}；未送出`);
        else if (!draftMatches) refuse('輸入框內容不符合本 Dispatch 的派工提示，可能是人工輸入；只回報，未送出');
        else if (evidence.updatePrompt || evidence.menu || evidence.agentWait) refuse('畫面有更新、選單或待人工回應的提示；先由人工處理，未送出');
        else if (target.work && !this.canResumeDispatch(runId, target.work)) refuse('工作暫停或有後續交辦待核對，未送出');
        else if (!this.claimMark(runId, `cr:${target.dispatchId}:${hash(evidence.draft)}`)) refuse('已對此 Dispatch 的同一派工提示送過一次 CR；不再送出');
        else {
          try { row.unstick = nativeWithReceipt({ kind: 'draft', session: this.session, runId, memberId: target.memberId, dispatchId: target.dispatchId },
            () => this.runtime.submitDraft(runId, target.dispatchId, evidence.draft)); }
          catch (error) {
            if (error.code === 'EDICT_DRAFT_NOT_SENT') this.mutate(runId, run => {
              delete run.relayMarks[`cr:${target.dispatchId}:${hash(evidence.draft)}`];
            }, {active:false});
            row.unstick = { sent:false, error:error.message };
          }
        }
      }
      return row;
    });
  }
  // 太監 (taijian): a rule-based reminder for the root. It only reads state; it never dispatches, decides or forwards.
  remindAdd(runId, value) {
    return this.mutate(runId, (run, actor, db) => {
      if (actor.id !== 'root') fail('只有目前協調此 Run 的對話可以設定太監提醒');
      const reminder = { id: randomUUID(), text: text(value, 'text'), addedAt: new Date().toISOString() };
      (run.reminders ??= []).push(reminder);
      run.history.push({ action: 'reminder-add', id: reminder.id, sequence: ++db.sequence, actor: actor.id, at: reminder.addedAt });
      return reminder;
    });
  }
  remindRemove(runId, id) {
    return this.mutate(runId, (run, actor, db) => {
      if (actor.id !== 'root') fail('只有目前協調此 Run 的對話可以設定太監提醒');
      const index = (run.reminders || []).findIndex(x => x.id === id);
      if (index < 0) fail('找不到此提醒');
      const [removed] = run.reminders.splice(index, 1);
      run.history.push({ action: 'reminder-remove', id, sequence: ++db.sequence, actor: actor.id, at: new Date().toISOString() });
      return removed;
    });
  }
  // The user stepped away: the 太監 sends nothing until the root records the user's next message with back.
  remindRest(runId, rest) {
    return this.mutate(runId, (run, actor, db) => {
      if (actor.id !== 'root') fail('只有目前協調此 Run 的對話可以設定太監提醒');
      const at = new Date().toISOString();
      const released = !rest && !!run.resting;
      run.resting = rest ? { at } : null;
      run.history.push({ action: rest ? 'reminder-rest' : 'reminder-back', sequence: ++db.sequence, actor: actor.id, at });
      return { resting: run.resting, ...(released ? { released: true, tellUser: '已解除休息模式，太監恢復提醒' } : {}) };
    });
  }
  // Keep the oldest pending question in userQuestion for existing readers. Any pending number can be answered.
  // blocks names the items the answer holds up; the 太監 leaves those alone and keeps chasing the rest.
  // Keep user text out of Run views, exports and agent handoffs. Only the owner can read it.
  receive(runId, prompt) {
    if (typeof prompt !== 'string') return null;
    prompt = prompt.replace(/^[ \t]*You have \d+ (?:new )?orchestration messages?[.!]?(?: Run \x60?orca orchestration check(?: --run [\w-]+)?(?: --terminal [\w-]+)?\x60?\.?)?[ \t]*(?:\r?\n|$)/gm, '');
    if (!prompt.trim()) return null;
    return this.mutate(runId, (run, actor, db) => {
      if (actor.id !== 'root') fail('只有太子可以收取使用者訊息');
      return { ...recordIntake(db, runId, prompt), resting: run.resting || null };
    });
  }
  requests(runId, id, page = 1) {
    const db = readDb(), run = getRun(db, this.session, runId);
    if (memberFor(run, this.runtime.identity(runId)).id !== 'root') fail('只有太子可以查看使用者訊息');
    const entries = db.intake?.[runId] || [];
    const rows = id ? entries.filter(x => x.id === id) : entries.slice((page - 1) * 10, page * 10);
    if (id && !rows.length) {
      const archive = db.resolvedIntake?.[runId];
      if (!archive || !Object.hasOwn(archive,id)) fail('找不到待核對訊息');
      return { total:entries.length, page, rows:[], resolved:archive[id] };
    }
    return { total: entries.length, page, rows: rows.map(row => ({ ...row, check:priorPermissions(db,run,row) })) };
  }
  routeRequest(runId, id, links, reason, finish, coverage = [], keep = [], supersede = []) {
    return this.mutate(runId, (run, actor, db) => {
      if (actor.id !== 'root') fail('只有太子可以核對使用者訊息');
      const entries = db.intake?.[runId] || [];
      const entry = entries.find(x => x.id === id);
      if (!entry) fail('找不到待核對訊息');
      if (!finish && !links.length && !coverage?.length) fail('請指定 --links 工作或問題編號，或提供 coverage');
      if (finish && !reason?.trim()) fail('請用 --reason 說明整則訊息的處理結果');
      const questions = [run.userQuestion, ...(run.laterQuestions || []), ...(run.answeredQuestions || []), ...(run.reviewArchive || [])];
      if (!Array.isArray(coverage)) fail('coverage 需為逐項核對清單');
      const pendingParts = () => (entry.parts || []).flatMap((p,i) => p.outcome ? [] : [i+1]);
      const hint = () => {
        const pending = pendingParts();
        if (!pending.length) return '無待核對項目，省略 coverage';
        return '待核對 ' + pending.slice(0,10).join('、') + '。spec.coverage 每項填 {"part":' + pending[0] + ',"result":"實際處理結果"} 或用 link 指定單一工作或題號。部分處理用 remind link';
      };
      for (const rowSpec of coverage) {
        const {part, link, result} = rowSpec || {};
        const row = entry.parts?.[part - 1];
        if (!Number.isInteger(part) || !row || row.outcome) fail('核對項次無效或已處理。' + hint());
        if (link) {
          links = [...links, text(link, 'link')];
          row.outcome = { link };
        } else row.outcome = { result:text(result, 'result') };
      }
      for (const ref of links) {
        if (!Object.hasOwn(run.items, ref) && !questions.some(q => q && 'Q' + q.number === ref)) fail('找不到工作或問題 ' + ref);
      }
      entry.links = [...new Set([...entry.links, ...links])];
      if (finish) {
        if (entry.parts?.length > 1 && entry.parts.some(p => !p.outcome))
          fail('仍有未核對項目。' + hint());
        const check = priorPermissions(db,run,entry);
        if (![keep,supersede].every(Array.isArray) || [...keep,...supersede].some(ref => !check.includes(ref)) ||
            supersede.some(ref => keep.includes(ref) || !entries.some(x => x.id === ref)))
          fail('核對範圍無效。keep 只列仍有效的編號，supersede 只列被取代的原始 R 編號');
        const paused=pausedWork(run,entry);
        if (paused && check.includes(paused)) fail('先執行 control pause 暫停 '+paused+'，其他獨立工作可繼續');
        const missing = check.filter(ref => !keep.includes(ref) && !supersede.includes(ref));
        if (missing.length) fail('先核對先前交辦 ' + missing.join('、') + '。未變更用 spec.keep，撤回 R 用 supersede、Q 用 remind withdraw、工作用 control');
        for (const ref of supersede) entries.find(x => x.id === ref).beforeReview = false;
        const archive = !entry.viaHanlin && entry.links.length > 0;
        if (archive) {
          const records = (db.resolvedIntake ??= {})[runId] ??= {};
          records[id] = {id, at:entry.at, text:entry.text, links:entry.links};
        }
        run.history.push({ action: 'request-resolved', id, links: entry.links, reason: reason.trim(), actor: actor.id, keep, supersede,
          ...(archive && {sourceId:id}),
          sequence: ++db.sequence, at: new Date().toISOString() });
        entries.splice(entries.indexOf(entry), 1);
      }
      const drafts=[];
      if (finish) for (const [work,draft] of Object.entries(run.handoffDrafts || {})) {
        const item=run.items[work];
        const paused=pausedWork(run,entry);
        if (paused && item && !affected(run,item,paused)) continue;
        if (!item || item.done || item.paused || item.cancelled || draft.generation!==item.generation ||
            draft.revision!==item.revision || supersede.length || !keep.includes(work)) delete run.handoffDrafts[work];
        else if (!newerIntake(db,run,permissionSequence(item),item)) drafts.push({work,target:draft.to,spec:{generation:draft.generation,resume:draft.id}});
      }
      return { id, links: entry.links, resolved: finish, pending: entries.length,
        ...(drafts.length && {drafts,next:'未送出。僅原交辦仍適用時，沿用所列 target、options.work 和 spec 執行 team send。'}) };
    });
  }
  inspectMedia(runId, file, describe=false) {
    const run = this.run(runId);
    requireActive(this.session);
    if (memberFor(run,this.runtime.identity(runId)).id!=='root') fail('只有太子可以查驗');
    const root = fs.realpathSync(run.project), real = fs.realpathSync(path.resolve(root,text(file,'file')));
    const relative = path.relative(root,real);
    if (relative.startsWith('..') || path.isAbsolute(relative) || !/\.(png|jpe?g|webp|gif|mp4|webm)$/i.test(real)) fail('限專案內圖片或影片');
    let image = mediaBytes(real), ext = path.extname(real).toLowerCase();
    const digest = createHash('sha256').update(image).digest('hex');
    const video = ['.gif','.mp4','.webm'].includes(ext);
    const prior = run.mediaChecks?.[hash(real)];
    const segment = video && prior?.digest===digest && prior.segment
      ? prior.segment + Number(prior.opened && prior.more) : 1;
    let more=false;
    if (video || image.length>2*1024*1024) {
      // Emit one contact sheet and look ahead one sheet. Never return the whole movie to the model.
      const temp=fs.mkdtempSync(path.join(home(),'frames-'));
      try {
        const offset=(segment-1)*4;
        const filter=video?'fps=4:round=up,trim=start_frame='+(offset*4)+',scale=320:-2,tile=4x4':'scale=1280:-2';
        const local = path.join(os.homedir(),'.local','share','edict','bin',process.platform==='win32'?'ffmpeg.exe':'ffmpeg');
        const result=spawnSync(fs.existsSync(local) ? local : 'ffmpeg',['-nostdin','-v','error','-protocol_whitelist','pipe','-f',({'.mp4':'mov','.webm':'matroska','.gif':'gif'})[ext]||'image2pipe','-i','pipe:0','-vf',filter,'-frames:v',video?'2':'1','-f','image2','-vcodec','mjpeg','%d.jpg'],{cwd:temp,input:image,windowsHide:true,timeout:30000});
        if (result.error?.code==='ENOENT') fail('缺少 FFmpeg，請安裝至 PATH 或 '+local+'。尚未送審，由太子處理。');
        if (result.status!==0 || !fs.existsSync(path.join(temp,'1.jpg'))) fail('無法產生預覽，尚未送審。FFmpeg '+(result.error?.code || result.stderr?.toString().trim().slice(0,180) || '未輸出影格'));
        image=fs.readFileSync(path.join(temp,'1.jpg'));
        more=video && fs.existsSync(path.join(temp,'2.jpg'));
        ext='.jpg';
      } finally {
        for (const name of ['1.jpg','2.jpg']) fs.rmSync(path.join(temp,name),{force:true});
        fs.rmdirSync(temp);
      }
    }
    const sig = image.subarray(0,12).toString('hex');
    if (!/^(89504e470d0a1a0a|ffd8ff|52494646........57454250)/.test(sig)) fail('圖片格式無效');
    const dir = path.join(home(),'media-preview');
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    if (fs.lstatSync(dir).isSymbolicLink()) fail('預覽目錄不可為連結');
    const preview = path.join(dir,randomUUID()+ext);
    fs.writeFileSync(preview,image,{flag:'wx',mode:0o600});
    return this.mutate(runId,(current,actor)=>{
      if (actor.id!=='root') fail('只有太子可以查驗');
      (current.mediaChecks??={})[hash(real)]={digest,preview,segment,more,checksum:createHash('sha256').update(image).digest('hex')};
      const notice=video?'第 '+segment+' 段，從 '+((segment-1)*4)+' 秒開始，每秒抽 4 幀。'+(more?'看完再對同檔執行 inspect，尚有後續。':'已到片尾。'):'圖片預覽';
      return describe ? {preview,notice} : preview;
    });
  }
  mediaPreview(runId, preview, opened=false, returnData=false) {
    return this.mutate(runId,(run,actor)=>{
      const entry=Object.values(run.mediaChecks||{}).find(r=>r.preview===preview);
      if (actor.id!=='root' || !entry || fs.lstatSync(path.dirname(preview)).isSymbolicLink() || fs.lstatSync(preview).isSymbolicLink()) fail('無效的查驗預覽');
      const image=mediaBytes(preview);
      if (entry.checksum!==createHash('sha256').update(image).digest('hex')) fail('查驗預覽已變更');
      if (opened) entry.opened=true;
      return returnData ? image.toString('base64') : true;
    });
  }
  // The failed question must roll back before recording a coordinator task.
  submitReview(runId, fn) {
    try { return this.mutate(runId,fn); }
    catch (error) {
      if (!error.submission) throw error;
      const {scope,files}=error.submission;
      this.mutate(runId,(run,actor)=>{
        if (actor.id!=='root') throw error;
        const pending=run.reminders ??= [];
        for (const {key,name} of files) {
          if (pending.some(r=>r.mediaKey===key)) continue;
          pending.push({id:randomUUID(),mediaKey:key,addedAt:new Date().toISOString(),
            text:[...scope,name,'送審失敗，待太子補送。先查驗再送審，勿在聊天等待，其他工作照常推進。'].join(' ')});
        }
      });
      throw error;
    }
  }
  remindAsk(runId, question, file, blocks = [], spec) {
    const guidance = spec?.kind === 'authorization' ? { next: '建立寫入授權題時，直接引導本人在審查頁核對範圍並按「授權執行」。文字只能討論，不要先要求回覆同意或再索取相同授權。' } : {};
    return this.submitReview(runId, (run, actor, db) => {
      if (actor.id !== 'root') fail('只有目前協調此 Run 的對話可以登記待答問題');
      if (file && !fs.existsSync(file)) fail(`找不到方案檔：${file}`);
      for (const id of blocks) if (!run.items[id]) fail(`找不到工作項目 ${id}`);
      const pending = pendingQuestions(run);
      const key = hash([question,file || null,sorted(blocks),spec]);
      const index = pending.findIndex(q => q.askKey === key);
      if (index >= 0) {
        const offset = run.answeredQuestions?.length || 0;
        return {...guidance,userQuestion:pending[index],position:offset+index+1,total:offset+pending.length,reused:true};
      }
      const prior = pendingRework(run).find(q => 'Q'+q.number === spec?.replaces);
      if (spec?.replaces !== undefined && (!prior || spec.kind !== 'proposal')) fail('請指定待重做的舊方案題號，並提供新版 proposal');
      if (prior) blocks = [...new Set([...blocks,...prior.blocks || []])];
      const result = enqueueQuestion(run, db, actor.id, text(question, 'text'), file, blocks);
      if (prior) { prior.replacedBy = 'Q'+result.userQuestion.number; result.userQuestion.replaces = spec.replaces; }
      result.userQuestion.askKey = key;
      if (spec?.kind === 'authorization') result.userQuestion.execution = executionScope(spec.execution);
      setupReview(result.userQuestion, spec);
      verifyMedia(run, db, result.userQuestion, spec);
      return { ...guidance, ...result };
    });
  }
  reviewFeedback(runId, epoch, request) {
    return this.mutate(runId, (run, actor, db) => {
      if (actor.id !== 'root' || coordinatorEpoch(run) !== epoch || run.movedTo || run.cancelled || run.enabled === false) fail('此協調者已失效');
      const receipt = hash([request.number,request.revision,request.requestWithdrawal,request.reason,request.changes]);
      if (request.messageId !== undefined && (typeof request.messageId !== 'string' || !request.messageId || request.messageId.length > 128)) fail('訊息編號無效');
      const prior = request.messageId && run.feedback?.find(e => e.messageId === request.messageId);
      if (prior) {
        if (prior.receipt !== receipt) fail('同一訊息編號不可變更內容');
        return prior.id;
      }
      const rest = pendingQuestions(run), index = rest.findIndex(q => (q.number || 1) === request.number);
      const note = Array.isArray(request.changes) ? request.changes.map(c => typeof c?.text === 'string' ? c.text.trim() : '').filter(Boolean).join('\n') : '';
      const capture = (event, body) => {
        event.receipt = receipt;
        if (request.messageId) event.messageId = request.messageId;
        if (body) event.intake = recordIntake(db, runId, body, {answerTo:'Q' + request.number, feedbackId:event.id}).id;
      };
      if (note && (request.messageId || request.changes.some(c => c.action === '回覆')) && Number.isInteger(request.number) && typeof request.revision === 'string' &&
          (index < 0 || request.revision !== reviewVersion(rest[index]) || rest[index].withdrawalRequest)) {
        const known = rest[index] || [...run.answeredQuestions || [], ...run.reviewArchive || []].find(q => q.number === request.number);
        if (known && note.length <= 16000) {
          const event = {id:randomUUID(), number:request.number, at:new Date().toISOString(), stale:true, lines:['舊版文字，未採用選項',note]};
          capture(event,note);
          (run.feedback ??= []).push(event);
          return event.id;
        }
      }
      if (index < 0) fail('問題已結束，請重新載入');
      const q = rest[index];
      if (q.withdrawalRequest) fail('已要求撤回，等待太子處理');
      if (request.requestWithdrawal === true) {
        if (request.changes !== undefined || request.revision !== reviewVersion(q)) fail('題目已變更或混入回答，請重新載入');
        const reason = request.reason ?? '';
        if (typeof reason !== 'string' || reason.length > 2000) fail('撤回理由限 2000 字');
        const at = new Date().toISOString();
        q.withdrawalRequest = { at, reason:reason.trim() };
        q.revision = randomUUID();
        const event = { id:randomUUID(), number:request.number, at, requestWithdrawal:true,
          lines:['要求撤回整題' + (reason.trim() ? '：' + reason.trim() : '')] };
        capture(event,reason.trim());
        (run.feedback ??= []).push(event);
        return event.id;
      }
      const { entry, answer } = applyFeedback(run, rest[index], request);
      capture(entry,note);
      if (answer) finishQuestion(run, db, actor, rest, index, 'A' + entry.number + ': ' + answer, answer);
      return entry.id;
    });
  }
  reviewReply(runId, id, body, spec) {
    return this.submitReview(runId, (run, actor, db) => {
      if (actor.id !== 'root') fail('只有原協調者可回覆審查');
      const q = pendingQuestions(run).find(x => 'Q' + (x.number || 1) === id);
      if (!q) fail('找不到待答問題');
      if (spec?.rework === true) {
        if (q.kind !== 'proposal' || q.gitJob || q.execution || q.parts?.some(p=>p.decision) || Object.keys(spec).some(k=>k!=='rework')) fail('整題退回重做只適用於尚未決定的完整方案');
        const reason = text(body, '重做原因');
        q.rework = true;
        return withdrawPending(run,db,actor,id,reason);
      }
      if (q.kind === 'proposal' && q.parts?.some(p=>p.waiting) && spec?.keepQuestion !== true && spec?.stillValid !== true && !['brief','files','content'].some(k=>spec?.[k] !== undefined))
        fail('請先核對原方案。整題退回且新版尚未完成用 spec.rework=true；仍有效可討論用 spec.stillValid=true；新版已完成請附新版內容');
      if (spec?.keepQuestion === true) {
        if (!q.withdrawalRequest) fail('此題沒有撤回要求');
        q.keepReason = text(body, '保留題目的原因');
        delete q.withdrawalRequest;
        q.revision = randomUUID();
      } else {
        replyReview(q, body, spec);
        if (spec?.kind || spec?.title || spec?.brief || spec?.files || spec?.content!==undefined) verifyMedia(run, db, q, spec);
        if (spec?.title || spec?.brief || spec?.files || spec?.content !== undefined) delete q.askKey;
      }
      return q;
    });
  }
  notifyFeedback(runId, epoch, id) {
    const run = this.run(runId);
    const event = run.feedback?.find(e => !e.sentAt && (!id || e.id === id));
    if (!event || run.archived || run.cancelled || run.movedTo || run.enabled === false || coordinatorEpoch(run) !== epoch || !this.runtime.identity(runId).owner) return false;
    const body = (event.intake ? '先核對 remind requests ' + event.intake + '，優先處理停止指示。' : '') + 'Q' + event.number + ' 網頁回覆（' + (event.requestWithdrawal ? '要求撤回，尚未撤題' : event.complete ? '本題已回答' : '尚有未決項目') + '）\n' +
      event.lines.join('\n').slice(0, 900) + (event.requestWithdrawal
        ? '\n核對 remind list 後用 remind withdraw 指定題號與原因。若須保留，用 remind reply 搭配 spec.keepQuestion=true 說明。不可代答。'
        : '\n請以 remind list 核對完整回覆。討論不代表授權。整份方案退回重做時立即用 remind reply 搭配 spec.rework=true，原案仍有效用 spec.stillValid=true。仍需決定時用 remind reply，改題帶 title 和完整 brief，補附件帶 files。若已有明確決定使整題失效，先用 remind withdraw 撤題並核對結果，不能只留言說不用回答。');
    if (!this.runtime.remind(runId, body, event.id, 'Edict 審查回覆')?.messageId) return false;
    this.mutate(runId, (current, actor) => {
      if (actor.id !== 'root' || coordinatorEpoch(current) !== epoch) fail('協調者已變更');
      const saved = current.feedback?.find(e => e.id === event.id);
      if (saved) saved.sentAt = new Date().toISOString();
    });
    return true;
  }
  // Match the persistent number, never the row on a page.
  remindAnswer(runId, quote) {
    return this.mutate(runId, (run, actor, db) => {
      if (actor.id !== 'root') fail('只有目前協調此 Run 的對話可以記錄使用者的回答');
      if (!run.userQuestion) fail('沒有等待使用者回答的問題');
      const rest = [run.userQuestion, ...(run.laterQuestions || [])];
      const userQuote = text(quote, 'user-quote').trim();
      const match = /^[Aa]([1-9]\d*)[:：](.+)$/su.exec(userQuote);
      const answer = match?.[2].trim();
      const index = rest.findIndex(q => String(q.number || 1) === match?.[1]);
      if (!answer || index < 0 || /(?:^|[\s\p{P}])[Aa]\d+[:：]/u.test(answer)) {
        const first = run.userQuestion.number || 1;
        const hint = rest.length === 1 ? `目前等待 Q${first}` : '請指定一題尚未回答的題號';
        fail(`${hint}，每則訊息只答一題，內容可換行，例如「A${first}: 答案」`);
      }
      const q = rest[index];
      if (q.withdrawalRequest) fail('已要求撤回，等待太子處理');
      if (q.parts?.length > 1) fail('請在審查頁逐項回覆或確認決定');
      const change = chatChange(q, answer);
      const result = applyFeedback(run, q, {revision:reviewVersion(q), changes:[change]});
      result.entry.sentAt = result.entry.at;
      const pendingRequest = captureRemainder(db, runId, userQuote, answer, q.number, !result.answer);
      if (!result.answer) return {number:q.number, discussion:true, deferred:change.action === '暫緩', left:rest.length, pendingRequest};
      return { ...finishQuestion(run, db, actor, rest, index, userQuote, result.answer), pendingRequest };
    });
  }
  remindWithdraw(runId, id, reason) {
    return this.mutate(runId, (run, actor, db) => {
      if (actor.id !== 'root') fail('只有太子可以撤回待答題目');
      if (typeof reason !== 'string' || !reason.trim()) fail('請用 --reason 說明撤題原因');
      const pending = pendingQuestions(run);
      const index = pending.findIndex(q => 'Q' + (q.number || 1) === id);
      if (index < 0) {
        const retired = pendingRework(run).find(q => 'Q'+q.number === id);
        if (retired) fail('此題已退回重做，仍待新版');
        const grant = [...run.answeredQuestions || [], ...run.reviewArchive || []]
          .find(q => 'Q' + q.number === id && unusedGrant(q));
        if (!grant) fail('找不到待答題號，請核對 remind list');
        grant.withdrawnAt = new Date().toISOString();
        grant.reason = reason.trim();
        run.history.push({action:'grant-withdrawn', number:grant.number, reason:grant.reason, actor:actor.id, at:grant.withdrawnAt, sequence:++db.sequence});
        return {withdrawn:id, reason:grant.reason, left:pending.length};
      }
      return withdrawPending(run,db,actor,id,reason);
    });
  }
  // Reopen the latest answer in this set, keeping its original question number.
  remindReopen(runId) {
    return this.mutate(runId, (run, actor, db) => {
      if (actor.id !== 'root') fail('只有目前協調此 Run 的對話可以撤回回答');
      const answered = run.answeredQuestions || [];
      if (!answered.length) fail('這一組問題沒有可撤回的回答');
      const { answer, userQuote, answeredAt, ...question } = answered.at(-1);
      if (question.withdrawnAt) fail('授權已撤回');
      if (question.usedBy) fail('已用於 ' + question.usedBy + '，請先核對該工作');
      question.revision = randomUUID();
      for (const row of question.parts || []) delete row.decision;
      if (question.gitJob) {
        const link = itemFor(run, question.gitJob.source).gitLinks.find(x => x.question === question.number);
        if (link.work) {
          const task = itemFor(run, link.work);
          if (task.done || task.plan || run.messages.some(m => m.work === link.work) || outstanding(run, task).length) fail('工部工作已交接，請先核對提交狀態，不能直接撤回');
          task.cancelled = true;
          task.gitRevoked = true;
          delete link.work;
        }
        delete link.local;
      }
      run.answeredQuestions = answered.slice(0, -1);
      const pending = [...(run.userQuestion ? [run.userQuestion] : []), ...(run.laterQuestions || []), question];
      pending.sort((a, b) => (a.number || 1) - (b.number || 1));
      run.userQuestion = pending[0];
      run.laterQuestions = pending.slice(1);
      stageEvent('question-reopened', { questionId: String(question.number || 1), blocks: question.blocks });
      run.history.push({ action: 'user-answer-void', number: question.number || 1, question: question.question, userQuote: userQuote ?? answer, sequence: ++db.sequence, actor: actor.id, at: new Date().toISOString() });
      return { userQuestion: question, voided: answer };
    });
  }
  taijian(runId) {
    const db = readDb(), run = getRun(db, this.session, runId);
    if (!this.runtime.identity(runId).owner) fail('只有原對話 owner 可以取得太監提醒');
    const previous = run.taijian || null, at = new Date().toISOString();
    const objective = objectiveOf(db, runId);
    const waiting = waitingOnUser(run);
    const items = this.view(run).items.map(x => ({ id: x.id, title: x.title, status: x.status, blockedReason: x.blockedReason }));
    const pending = handoffPending(run), running = pending.inFlight.filter(x => x.position === 'executor');
    const source = run.carriedFrom && db.runs[run.carriedFrom], held = source ? Object.values(source.items).filter(x => x.carryPending === runId).map(x => x.id) : [];
    const attention = [
      ...failedReviews(run).map(r=>({key:'review-failed:'+r.id,text:r.text})),
      ...pendingRework(run).map(q => ({key:'rework:'+q.number, text:'Q'+q.number+' 已退回，請追蹤重做進度，新版備妥用 remind ask 的 spec.replaces 指定原題號'})),
      ...unusedGrants(run).map(q => ({ key:'grant:' + q.authorization, text:q.authorization + ' 已授權，請核對 remind list 的 unusedGrants 並建立工作' })),
      ...held.flatMap(id => itemBlockers(source,id).filter(x => x.includes('unknown')).map(x => ({
        key: 'carry:' + source.id + ':' + id + ':' + x, text: '舊 Run ' + source.id + ' ' + id + ' ' + x + '，請原發起者核對後 recover，勿重派'
      }))),
      ...pendingQuestions(run).filter(q => q.withdrawalRequest || q.parts?.some(p => p.waiting)).map(q => ({
        key: 'reply:' + q.number + ':' + reviewVersion(q), text: 'Q' + q.number + ' 等待太子' + (q.withdrawalRequest ? '處理撤回要求' : '核對使用者回覆及修訂')
      })),
      ...items.filter(x => x.status === 'Review' && !waiting.has(x.id)).map(x => {
        const key = `review:${x.id}`, again = previous?.keys.includes(key);
        // Name who acts next; an item already listed last time also gets the way to drop it if it is no longer needed.
        // busy: someone (a reviewer, an acceptor) is still working on it, so waiting is not being stuck.
        return { key, busy: pending.inFlight.some(op => op.work === x.id), text: `${x.id}（${x.title}）等待${reviewStep(run, run.items[x.id])}${again ? `；上次提醒後仍未推進，若已不需要（例如被其他項目取代），執行 edict control cancel --work ${x.id} 結束它` : ''}` };
      }),
      ...items.filter(x => x.blockedReason && !waiting.has(x.id)).map(x => ({ key: `blocked:${x.id}`, text: `${x.id}（${x.title}）無法驗收：${x.blockedReason}` })),
      ...pending.ownerRequired.map(x => ({ key: `owner:${x.messageId}`, text: `訊息 ${x.messageId} 需要原對話轉送（relay 或 team forward）` })),
      ...pending.unknown.map(x => ({ key: `unknown:${x.operationId}`, text: `操作 ${x.operationId}（${x.role}/${x.position}）結果未知，待 recover` })),
    ];
    const stale = previous ? attention.filter(x => previous.keys.includes(x.key)) : [];
    const findings = [];
    if (attention.length) findings.push(`有 ${attention.length} 項等待太子處理`);
    if (stale.length) findings.push(`其中 ${stale.length} 項自上次提醒（${previous.at}）至今未處理`);
    // Ignore other Runs and the relay's own bookkeeping when comparing progress.
    const progress = hash({ ...run, taijian: undefined, relayMarks: undefined });
    if (previous?.progress === progress && (running.length || attention.length)) findings.push('自上次提醒以來狀態沒有任何變化；確認是否仍在檢查進度');
    if (!running.length && !attention.length && items.some(x => !['Done', 'Cancelled'].includes(x.status))) findings.push('沒有執行中的工作也沒有待處理事項，但仍有未完成項目；確認是否該推進下一步');
    if (held.length) findings.push(`舊 Run ${source.id} 仍有項目等待在途工作結束後搬入：${held.join('、')}`);
    const reminders = (run.reminders || []).filter(r=>!r.mediaKey);
    const body = [`太監提醒（${at}）`, `主軸：${objective || '（未記錄目標）'}`,
      `工作項目：${items.length ? items.map(x => `${x.id} ${x.title}［${x.status}］`).join('；') : '（尚無）'}`,
      '請核對目前動作是否仍服務上述主軸；偏離時回到 work add／amend 修訂需求，不代替下屬做事。',
      `進度檢查：${findings.length ? '' : '沒有待太子處理的事項'}`, ...findings.map(x => `- ${x}`),
      ...(attention.length ? ['太子須處理：', ...attention.map(x => `- ${x.text}`)] : []),
      ...(reminders.length ? ['額外提醒：', ...reminders.map(x => `- ${x.text}`)] : [])].join('\n');
    return { at, objective, items, attention, findings, reminders, keys: attention.map(x => x.key), inFlight: pending.inFlight.length, sequence: db.sequence, progress, previous, body };
  }
  // Run-scoped once-only marks for relay side effects, so --once loops and restarts do not repeat a CR or an alert.
  canResumeDispatch(runId, work) {
    const db = readDb(), run = getRun(db, this.session, runId);
    try {
      const item = itemFor(run,work);
      controlAllowed(run,item);
      checkIntake(db,run,permissionSequence(item),item);
      checkDependencies(run,item);
      return true;
    } catch { return false; }
  }
  claimMark(runId, key) {
    // Avoid a transaction for a mark already claimed.
    if (this.run(runId).relayMarks?.[key]) return false;
    return this.mutate(runId, run => {
      run.relayMarks ??= {};
      if (run.relayMarks[key]) return false;
      run.relayMarks[key] = new Date().toISOString(); return true;
    }, { active: false });
  }
  // Without a live relay nothing forwards refused peer messages, checks stalled Dispatches or reminds the root. A
  // member's action that notices this tells the root once per relay episode (the last heartbeat, or none).
  watchRelay(runId) {
    if (this.runtime.identity(runId).owner) return null;
    const relay = relayStatus(runId);
    if (relay.alive || !this.claimMark(runId, `relay-down:${relay.at || 'never'}`)) return null;
    return this.alert(runId, `relay 沒有在執行（${relay.reason}）。沒有 relay 時，頭領之間被 Orca 退回的訊息不會轉送，卡住的派工與待辦也不會被檢查或提醒。太子下一次執行任何帶 --run 的 edict 命令（例如 edict sync --run ${runId} --session <本對話ID>）時會在背景自動啟動 relay。`);
  }
  // Sends one notice to the coordinator inbox. Delivery failure is returned, not retried.
  alert(runId, body) {
    // Its own subject, so the root does not take a relay alert for a 太監 reminder.
    try { return { delivered: true, body, ...this.runtime.remind(runId, body, randomUUID(), 'relay 警示') }; }
    catch (error) { return { delivered: false, body, error: error.message, code: error.code ?? null }; }
  }
  // Each interval the 太監 checks the Run and logs the result (relay/<run>.taijian.jsonl). It writes to the coordinator
  // only when something is stuck: Orca wakes the root for every message, so routine status would make it answer again.
  // Stuck: a matter awaiting the root that was already there at the previous check and nobody is working on, or open
  // items with nothing in flight and no state change since the previous check. The same stuck set is sent once.
  // Retry failed deliveries at the regular interval with the same Orca request and body.
  remind(runId, { interval = 30, force = false } = {}) {
    const run = this.run(runId), items = Object.values(run.items), last = taijianChecks(runId, 1)[0] || null, now = Date.now();
    // Checked before taijian(), which inspects result files, so a relay round between checks stays cheap.
    if (!force && last && now - Date.parse(last.at) < interval * 60_000) return null;
    const log = entry => { try { logTaijianCheck(runId, entry); } catch { /* the log is for the user to read; a failed write must not stop the relay */ } };
    const muted = run.movedTo ? '工作已搬到新 Run' : run.paused || items.some(x => x.paused) && items.every(x => x.done || x.cancelled || x.paused) ? 'Run 或未結案項目暫停中'
      : run.resting ? '使用者休息中' : null;
    if (!force && muted) { log({ at: new Date(now).toISOString(), result: 'muted', reason: muted, sent: false }); return null; }
    const reminder = this.taijian(runId), seen = new Set(last?.keys || []);
    const since = Object.fromEntries(reminder.attention.map(x => [x.key, last?.since?.[x.key] || reminder.at]));
    const stale = reminder.attention.filter(x => seen.has(x.key) && !x.busy);
    const waiting = waitingOnUser(run);
    const idle = !reminder.inFlight && !reminder.attention.length && last?.progress === reminder.progress && items.some(x => !x.done && !x.cancelled && !waiting.has(x.id));
    const minutes = at => Math.round((Date.parse(reminder.at) - Date.parse(at)) / 60_000);
    const stuck = [...stale.map(x => ({ key: x.key, text: x.text, since: since[x.key] })),
      ...(idle ? [{ key: 'idle', text: '沒有執行中的工作也沒有待處理事項，但仍有未完成項目，狀態自上次檢查後沒有變化', since: last.idleSince || last.at }] : [])];
    const digest = hash(stuck.map(x => x.key));
    const entry = { at: reminder.at, result: stuck.length ? 'stuck' : 'quiet', stuck: stuck.map(x => ({ ...x, minutes: minutes(x.since) })), keys: reminder.keys, since, sequence: reminder.sequence, digest, sent: false,
      ...(idle ? { idleSince: last.idleSince || last.at } : {}) };
    entry.progress = reminder.progress;
    const repeated = !force && last?.result === 'stuck' && last.digest === digest;
    const failed = repeated && last.delivered === false;
    const attempts = failed ? last.attempts ?? 1 : 0;
    if (!force && (!stuck.length || repeated && (!failed || attempts >= maxReminderAttempts))) {
      log(failed ? { ...entry, attempts, delivered: false, exhausted: true } : entry);
      return null;
    }
    const retry = failed && reminder.previous?.digest === digest && reminder.previous.retry;
    const requestId = retry?.requestId ?? randomUUID();
    const body = retry?.body ?? [reminder.body, ...(stuck.length ? ['卡住（上次檢查至今沒有進展）：', ...stuck.map(x => `- ${x.text}（已 ${minutes(x.since)} 分鐘）`)] : [])].join('\n');
    let delivery;
    try { delivery = { delivered: true, ...this.runtime.remind(runId, body, requestId) }; }
    catch (error) { delivery = { delivered: false, error: error.message, code: error.code ?? null }; }
    // transaction() increments db.sequence after this callback, so the stored sequence is the value at rest.
    let sequence;
    const exhausted = !delivery.delivered && attempts + 1 >= maxReminderAttempts;
    this.mutate(runId, (run, actor, db) => {
      sequence = db.sequence + 1;
      run.taijian = { at: reminder.at, keys: reminder.keys, sequence, progress: reminder.progress, digest, delivered: delivery.delivered,
        ...(!delivery.delivered && !exhausted ? { retry: { requestId, body } } : {}) };
    }, { active: false });
    log({ ...entry, sequence, sent: true, delivered: delivery.delivered, attempts: attempts + 1, exhausted });
    const { previous, ...rest } = reminder;
    return { ...rest, body, stuck: entry.stuck, delivery };
  }
  checks(runId, limit = 10) {
    if (!this.runtime.identity(runId).owner) fail('只有原對話 owner 可以讀取太監檢查紀錄');
    return taijianChecks(runId, limit);
  }
  sync(runId) {
    // Restore first: any earlier write would commit (and, under test, reject) the inconsistent state.
    const restored = this.restoreResults(runId);
    const settled = this.settle(runId);
    const stops = this.drainStops(runId);
    const snapshot = this.run(runId);
    this.archive(runId, snapshot);
    if (settled.some(row => row.role === 'shangshu' && row.position === 'head' &&
        snapshot.operations[row.operationId]?.interrupted?.stage === 'terminal_missing')) {
      try { kickRelay(runId); } catch { /* The regular relay round still handles recovery. */ }
    }
    const presentations = Object.values(snapshot.members).filter(member => member.dispatchId).map(member =>
      member.presentation?.state === 'applied' && member.presentation.dispatchId === member.dispatchId && member.presentation.label === memberSummary(snapshot, member).label
        ? member.presentation : this.present(runId, member.id));
    return { ...this.show(runId), stops, ...(restored.length ? { restored } : {}), presentations, relay: relayStatus(runId),
      ...(snapshot.resting ? { resting: { ...snapshot.resting, note: '使用者休息中。內部喚醒或空信箱若不需要使用者處理且尚無成果，處理後直接結束該輪，不輸出進度、已查收或等待訊息。休息期間照常處理內部喚醒、協作及修正。例行進度、收到派工、內部審核與重複狀態都不向使用者發訊息。只在有可交付成果、確實缺少使用者決定或發生無法自行處理的阻礙時通知一次。收到使用者本人訊息時先執行 remind back，並告知已解除休息模式' } } : {}) };
  }
  // Moves the bulky payloads of closed-item records to EDICT_HOME/archive/<RunID>.jsonl (full records, appended and
  // flushed before the state changes) and keeps in the state file what later steps read: IDs, states, results, the
  // native row and the receipt digests that recognize a replayed receipt. A record written to the archive by a call
  // whose state commit then failed is written again next time; the line with the latest archivedAt is the copy kept.
  archive(runId, snapshot = this.run(runId)) {
    const found = archivable(snapshot);
    if (!found.operations.length && !found.messages.length) return { operations: 0, messages: 0 };
    const at = new Date().toISOString(), file = archiveFile(runId);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const lines = [...found.operations.map(record => ({ kind: 'operation', id: record.id, archivedAt: at, record })),
      ...found.messages.map(record => ({ kind: 'message', id: record.id, archivedAt: at, record }))].map(x => `${JSON.stringify(x)}\n`).join('');
    const fd = fs.openSync(file, 'a+', 0o600);
    try {
      // A line cut short by an earlier failed write (for example a full disk) is closed first, so this batch parses.
      const size = fs.fstatSync(fd).size, last = Buffer.alloc(1);
      const cut = size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
      fs.writeSync(fd, (cut ? '\n' : '') + lines); fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    // Keyed per kind: a send operation and its message share one ID.
    const copies = list => new Map(list.map(x => [x.id, JSON.stringify(x)]));
    const writtenOperations = copies(found.operations), writtenMessages = copies(found.messages);
    return this.mutate(runId, run => {
      // Re-checked inside the transaction: only records still archivable and unchanged since the copy written above,
      // so a receipt recorded in between is never stripped without being archived (the next call archives it).
      const current = archivable(run), same = written => x => written.get(x.id) === JSON.stringify(x);
      const operations = current.operations.filter(same(writtenOperations)), messages = current.messages.filter(same(writtenMessages));
      for (const op of operations) {
        delete op.spec;
        if (op.receipt !== undefined) op.receipt = receiptIds(op.receipt);
        if (op.receiptHistory) op.receiptHistory = op.receiptHistory.map(x => ({ digest: x.digest, receipt: receiptIds(x.receipt) }));
        op.archived = at;
      }
      for (const message of messages) {
        delete message.body;
        if (message.receipt !== undefined) message.receipt = receiptIds(message.receipt);
        message.archived = at;
      }
      return { operations: operations.length, messages: messages.length, file };
    }, { active: false });
  }
  restoreResults(runId) {
    // Read first so a sync with nothing to restore does not bump the state sequence.
    const snapshot = this.run(runId);
    if (!Object.values(snapshot.items).some(item => restorableResult(snapshot, item))) return [];
    return this.mutate(runId, (run, actor, db) => {
      const restored = [];
      for (const item of Object.values(run.items).filter(item => restorableResult(run, item))) {
        item.result = resultBundle(run, item);
        run.history.push({ action: 'result-restore', id: item.id, digest: item.result.digest, sequence: ++db.sequence, actor: actor.id, at: new Date().toISOString() });
        restored.push({ work: item.id, files: item.result.files.length, digest: item.result.digest });
      }
      return restored;
    }, { active: false });
  }
  // Orca already failed this Dispatch (for example at agent_readiness while a launch prompt waited), yet Edict counts
  // it as running, so neither sync nor replace can move on. Stop it natively; a confirmed stop settles it, and the
  // relay can then revive the member without two workers on the same assignment. Once per Dispatch; when the stop is
  // not confirmed the relay asks a human to end the agent, after which Orca reports it ended and settle picks it up.
  stopFailed(runId, dispatchId, { state = 'failed', stage = null } = {}) {
    if (!this.claimMark(runId, `stop-failed:${dispatchId}`)) return null;
    const marked = this.mutate(runId, run => {
      const ops = Object.values(run.operations).filter(op => op.dispatchId === dispatchId && ['submitted', 'accepted'].includes(op.state));
      for (const op of ops) { op.stopRequested = true; op.interrupted ??= { state, stage, at: new Date().toISOString() }; }
      return ops.map(op => op.id);
    }, { active: false });
    const stops = marked.length ? this.drainStops(runId).filter(x => marked.includes(x.operationId)) : [];
    // Orca refusing to stop a Dispatch it already failed because it is not active means nothing runs there: settle it
    // so the member counts as interrupted, instead of leaving it "running" with no way on.
    const inactive = stops.filter(x => !x.executionSettled && x.stop?.code === 'dispatch_inactive').map(x => x.operationId);
    if (inactive.length) this.mutate(runId, run => { for (const id of inactive) { markSettled(run.operations[id]); run.operations[id].stopRequested = false; } }, { active: false });
    return { dispatchId, operations: marked, stops, settled: stops.length > 0 && stops.every(x => x.executionSettled || inactive.includes(x.operationId)) };
  }
  // Messages whose recipient Orca still reports as starting after the readyBy it promised: nobody else looks again.
  overdueStarts(runId, now = Date.now()) {
    const run = this.run(runId);
    return run.messages.filter(x => x.state === 'awaiting-start' && Date.parse(x.receipt?.readyBy) < now).map(x => ({ messageId: x.id, to: x.to,
      role: run.members[x.to]?.role || null, work: x.work, dispatchId: x.receipt?.dispatchId || null, blockedReason: x.receipt?.blockedReason || null, readyBy: x.receipt.readyBy }));
  }
  interrupted(runId) {
    return interruptedMembers(this.run(runId)).map(({ member, operation, wakeFailed }) => ({ memberId: member.id, role: member.role, position: member.position,
      title: member.title || null, work: operation.work || null, dispatchId: operation.dispatchId, nativeState: operation.interrupted.state, stage: operation.interrupted.stage, wakeFailed }));
  }
  // After an Orca restart (or any Dispatch Orca failed mid-turn) the members whose turn was cut off are woken by the
  // root, which Orca lets reopen any Dispatch; a member whose wake-up already failed is replaced by the root instead.
  // Heads go first. Members already woken or replaced are no longer interrupted, so running it again is safe.
  // only limits it to these member IDs (the relay's automatic revive skips members it already tried).
  revive(runId, { only } = {}) {
    if (!this.runtime.identity(runId).owner) fail('只有原對話 owner 可以叫回派工中斷的成員');
    this.sync(runId);
    // Dispatches Orca failed while Edict still counts them as running are stopped first, so they settle as interrupted.
    for (const op of Object.values(this.run(runId).operations)) {
      const state = op.native?.workerState || op.native?.state || op.native?.status;
      if (['submitted', 'accepted'].includes(op.state) && validId(op.dispatchId) && ['failed', 'abandoned'].includes(state))
        this.stopFailed(runId, op.dispatchId, { state, stage: op.native.stage || op.native.projection?.stage?.detail || null });
    }
    const run = this.run(runId);
    const order = x => x.member.position === 'head' ? 0 : 1;
    const members = interruptedMembers(run).filter(x => !only || only.includes(x.member.id)).sort((a, b) => order(a) - order(b)).map(({ member, operation, wakeFailed }) => {
      // A head serves the whole Run: an item closed or paused since it was cut off no longer frames its wake-up, and
      // naming it would make the wake-up refused, leaving the head asleep with messages waiting for it.
      const closed = x => x && (x.done || x.cancelled || x.paused);
      const work = operation.work && !(member.position === 'head' && closed(run.items[operation.work])) ? operation.work : undefined;
      const item = work ? run.items[work] : null;
      const row = { memberId: member.id, role: member.role, position: member.position, work: work || null, dispatchId: operation.dispatchId,
        nativeState: operation.interrupted.state, stage: operation.interrupted.stage };
      const replace = () => {
        const started = this.replace(runId, member.id, { spec: reviveNotice(this.run(runId), member, operation, true), generation: item?.generation }, { revive: true });
        return { ...row, action: 'replace', state: started.confirmed === false ? 'unknown' : 'started', replacement: started.member?.id || null, carrier: started.operation?.id || null };
      };
      const carried = undelivered(run, member).map(x => x.id);
      // The carrying operation is recorded; whether the text arrived is read from it later (see undelivered).
      const markCarried = ({ carrier, ...result }) => {
        if (carried.length && carrier) this.mutate(runId, saved => { for (const x of saved.messages) if (carried.includes(x.id)) x.notSent.carriedBy = carrier; }, { active: false });
        return result;
      };
      try {
        if (wakeFailed) return markCarried(replace());
        const sent = this.message(runId, member.id, work, reviveNotice(run, member, operation, false), undefined, item?.generation, 'revive');
        return markCarried({ ...row, action: 'wake', state: sent.state, carrier: sent.id || null, ...(sent.startUnverified ? { startUnverified: sent.startUnverified } : {}) });
      } catch (error) {
        // Orca refused the wake-up with no effect: the same member cannot be reopened, so hand its duty to a new one now.
        const refused = !wakeFailed && Object.values(this.run(runId).operations).some(op => op.revive && op.memberId === member.id && op.state === 'refused' && op.sequence > operation.sequence);
        if (refused) { try { return markCarried({ ...replace(), wakeError: error.message }); } catch (failure) { return { ...row, action: 'replace', state: 'failed', error: failure.message, wakeError: error.message }; } }
        return { ...row, action: wakeFailed ? 'replace' : 'wake', state: 'failed', error: error.message };
      }
    });
    const unknown = handoffPending(this.run(runId)).unknown;
    return { members, unknown,
      next: !members.length && !unknown.length ? '沒有派工中斷的成員'
        : [members.some(x => x.state === 'failed') ? 'state=failed 的成員依 error 處理（例如先 recover 或處理待轉送訊息）後再執行 edict revive' : null,
          members.some(x => x.state === 'unknown' || x.startUnverified) ? '結果未確認的叫回或替換由 relay 追蹤；不要重送，必要時 recover' : null,
          unknown.length ? 'unknown 列出的操作結果未知，由原發起者 recover；它們的對象恢復後再執行 edict revive' : null].filter(Boolean).join('；') || '已叫回或替換；relay 會追蹤後續' };
  }
  enqueue(runId, role, work, data, reason) {
    const entry = this.mutate(runId, (run, actor, db) => {
      if (!mayDelegate(actor, role)) fail('只能建立自己省部的執行代理；尚書可直接派六部執行代理');
      run.queue ??= [];
      const entry = { id: randomUUID(), actorId: actor.id, role, work: work || null, phase: executorPhase(role, data), data, state: 'queued',
        queuedAt: new Date().toISOString(), sequence: ++db.sequence, reason };
      run.queue.push(entry);
      queueEvent(entry);
      return entry;
    });
    const run = this.run(runId);
    const ahead = (run.queue || []).filter(q => q.state === 'queued' && !queuePaused(run, q) && q.sequence < entry.sequence).length;
    return { queued: true, queueId: entry.id, ahead, reason,
      next: `執行者名額已滿，此委派已排入佇列（前面 ${ahead} 筆）。名額保留給你時會收到通知，屆時執行 edict queue start ${entry.id} --run ${runId} --session <ID>；不要重送同一委派。` };
  }
  // The head that queued a delegation starts it from its own conversation, so Orca records that head as its creator.
  startQueued(runId, queueId) {
    const entry = (this.run(runId).queue || []).find(q => q.id === queueId);
    if (!entry) fail('佇列中沒有此委派');
    const notStarted = Object.values(this.run(runId).operations).findLast(x => x.queueId === queueId && x.state === 'refused' && x.resolution?.outcome === 'not-started' && !x.supersededBy);
    try { return this.launch(runId, entry.role, 'executor', entry.work || undefined, { ...entry.data, queueId, ...(notStarted ? { replaces: notStarted.id } : {}) }); }
    catch (error) {
      const op = Object.values(this.run(runId).operations).findLast(x => x.queueId === queueId);
      if (op?.state === 'refused' && op.effectsApplied === false) this.mutate(runId, run => {
        const saved = run.queue.find(q => q.id === queueId);
        if (saved.state === 'started') {
          Object.assign(saved, { state: 'offered', offeredAt: new Date().toISOString() });
          queueEvent(saved);
        }
      }, { active: false });
      throw error;
    }
  }
  // The head holding the duty (or the root) removes a delegation it no longer wants, freeing any slot kept for it.
  cancelQueued(runId, queueId) {
    return this.mutate(runId, (run, actor) => {
      const entry = (run.queue || []).find(q => q.id === queueId);
      if (!entry || !['queued', 'offered'].includes(entry.state)) fail('佇列中沒有等待中的此委派');
      if (actor.id !== 'root' && currentHolder(run, entry.actorId)?.id !== actor.id) fail('只有送出此委派的頭領或原對話可以取消');
      Object.assign(entry, { state: 'cancelled', cancelledAt: new Date().toISOString(), cancelledBy: actor.id });
      queueEvent(entry);
      return entry;
    }, { active: false });
  }
  // Removes queued delegations nobody can start any more, returns expired offers to the queue, then keeps free
  // executor slots for the most urgent waiting delegations and tells their heads. Reviews go first, then planning,
  // then the item with the fewest executors at work, then the oldest.
  offerSlots(runId) {
    // Read first and write only when something changes: a write bumps the state sequence, which the taijian reads as progress.
    const waiting = run => (run.queue || []).some(q => ['queued', 'offered'].includes(q.state) ||
      q.state === 'started' && Object.values(run.operations).findLast(x => x.queueId === q.id)?.state === 'refused');
    if (!waiting(this.run(runId))) return [];
    const evidence = prepareCapacityEvidence(readDb(), runId, this.runtime), now = Date.now();
    const plan = db => {
      const run = getRun(db, this.session, runId), queue = run.queue || [];
      let changed = false;
      const dropped = [];
      for (const q of queue) {
        // A start whose result was unknown and later turned out refused gave its entry nothing: it waits again.
        if (q.state === 'started' && Object.values(run.operations).findLast(x => x.queueId === q.id)?.state === 'refused') { Object.assign(q, { state: 'queued', order: ++db.sequence }); changed = true; queueEvent(q); }
        if (!['queued', 'offered'].includes(q.state)) continue;
        const head = currentHolder(run, q.actorId), item = q.work ? run.items[q.work] : null;
        const before = q.state;
        if (head && head.id !== q.actorId && !head.retired) { q.actorId = head.id; changed = true; }
        if (!head || head.retired || run.cancelled || item && (item.done || item.cancelled)) { Object.assign(q, { state: 'dropped', droppedAt: new Date(now).toISOString(), droppedReason: '頭領已停用、Run 已取消或工作已結案' }); changed = true; }
        else if (q.state === 'offered' && queuePaused(run, q)) {
          releaseOffer(q);
          changed = true;
        } else if (q.state === 'offered' && !offerValid(q, now)) {
          q.expiredOffers = (q.expiredOffers || 0) + 1; changed = true;
          if (q.expiredOffers >= MAX_EXPIRED) { Object.assign(q, { state: 'dropped', droppedAt: new Date(now).toISOString(), droppedReason: `連續 ${MAX_EXPIRED} 次保留名額未啟動` }); dropped.push({ id: q.id, actorId: q.actorId, role: q.role, work: q.work, phase: q.phase, dropped: q.droppedReason }); }
          else Object.assign(q, { state: 'queued', order: ++db.sequence });
        }
        if (q.state !== before) queueEvent(q);
      }
      const active = capacityOperations(db, runId, evidence).active;
      const executors = new Set(active.filter(x => x.position === 'executor').map(x => x.memberId));
      const reserved = reservedSlots(db, now);
      let free = executorLimit(db) - executors.size - reserved;
      const working = work => active.filter(x => x.position === 'executor' && x.runId === runId && x.work === work).length;
      const rank = q => [q.expiredOffers ? 1 : 0, ['plan-review', 'verification'].includes(q.phase) ? 0 : q.phase === 'planning' ? 1 : 2, working(q.work), q.order ?? q.sequence];
      const order = (a, b) => { const x = rank(a), y = rank(b); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || x[3] - y[3]; };
      const chosen = [];
      for (const q of queue.filter(q => q.state === 'queued' && !queuePaused(run, q) && !(run.members[q.actorId]?.swap && !run.members[q.actorId].swap.finishedAt)).sort(order)) {
        if (free <= 0) break;
        q.state = 'offered'; q.offeredAt = new Date(now).toISOString(); free--; changed = true;
        queueEvent(q);
        chosen.push({ id: q.id, actorId: q.actorId, role: q.role, work: q.work, phase: q.phase });
      }
      return { changed, chosen, dropped };
    };
    if (!plan(readDb()).changed) return [];
    const { chosen: offered, dropped } = transaction(db => { const { chosen, dropped } = plan(db); return { chosen, dropped }; });
    return [...dropped, ...offered.map(q => {
      const body = `執行者名額已保留給你的排隊委派 ${q.id}（${q.role}${q.work ? ` ${q.work}` : ''}，${q.phase}），保留 ${OFFER_MS / 60000} 分鐘。請執行 edict queue start ${q.id} --run ${runId} --session <ID> 啟動；不再需要時執行 edict queue cancel ${q.id} --run ${runId} --session <ID>。逾時未啟動時名額讓給下一筆、此委派排到隊尾，連續 ${MAX_EXPIRED} 次逾時即移出佇列。`;
      try { const sent = this.message(runId, q.actorId, undefined, body, undefined, undefined, 'slot'); return { ...q, notice: sent.state }; }
      catch (error) { return { ...q, notice: 'failed', error: error.message }; }
    })];
  }
  // Members named by ID or role key (a role key means its current head); heads: every current head below the root.
  swapTargets(runId, names = [], { heads = false } = {}) {
    const run = this.run(runId), live = Object.values(run.members).filter(m => m.id !== 'root' && !m.retired && ['head', 'executor'].includes(m.position));
    const found = new Map();
    if (heads) for (const m of live.filter(m => m.position === 'head')) found.set(m.id, m);
    for (const name of names) {
      const matches = live.filter(m => m.id === name || m.position === 'head' && m.role === name);
      if (!matches.length) fail(`找不到可換手的成員或角色頭領：${name}`);
      for (const m of matches) found.set(m.id, m);
    }
    if (!found.size) fail('請指定要換手的成員 ID、角色，或 --heads');
    return [...found.values()];
  }
  // The root arranges swaps in one step: each member is marked, a running head is asked for its handover (directly,
  // with --interrupt when now), and the relay replaces each one with the current settings once it has ended.
  // force (only on the user's explicit request) stops running members with Orca's guarded stop instead of waiting:
  // the member is replaced once Orca confirms it stopped, never on an unconfirmed stop.
  swap(runId, memberIds, { interrupt = false, force = false, cancel = false } = {}) {
    if (!this.runtime.identity(runId).owner) fail('只有原對話 owner 可以安排換手');
    if (cancel) return { members: this.mutate(runId, run => memberIds.map(id => {
      const m = run.members[id];
      if (!m?.swap || m.swap.finishedAt || m.retired) return { memberId: id, state: 'none' };
      if (Object.values(run.operations).some(op => op.memberId === id && op.stopRequested && op.state !== 'settled')) fail(`成員 ${id} 的停止已送出 Orca，不能取消換手；等停止確認後由 relay 換手`);
      delete m.swap; return { memberId: id, state: 'cancelled' };
    })), next: '已取消尚未完成的換手安排；已啟動的新成員不受影響' };
    this.mutate(runId, run => {
      for (const id of memberIds) {
        const m = run.members[id];
        if (!m || m.retired) fail(`成員 ${id} 不存在或已停用`);
        let stopped = false;
        if (force) for (const op of Object.values(run.operations)) if (op.memberId === id && op.state === 'accepted' && op.dispatchId) { op.stopRequested = true; stopped = true; }
        // force means "a stop cut this member's work short"; a member with nothing running had nothing cut short.
        m.swap = { requestedAt: new Date().toISOString(), interrupt, force: stopped };
      }
    });
    const stops = force ? this.drainStops(runId) : [];
    const notices = memberIds.map(id => {
      const run = this.run(runId), member = run.members[id];
      if (force) return { memberId: id, notice: 'stop' };
      // An executor is never told to stop early: it finishes its delegated work and is replaced afterwards.
      if (member.position !== 'head' || !busy(run, member)) return { memberId: id, notice: 'none' };
      try {
        const sent = this.message(runId, id, undefined, SWAP_NOTICE, undefined, undefined, 'swap', false, interrupt);
        return { memberId: id, notice: sent.state, message: sent.id || null };
      } catch (error) { return { memberId: id, notice: 'failed', error: error.message }; }
    });
    const replaced = this.swapDue(runId, { only: memberIds });
    const members = notices.map(row => ({ ...row, ...(replaced.find(x => x.memberId === row.memberId) || {}) }));
    return { members, ...(force ? { stops } : {}), next: members.every(x => x.state === 'started') ? '已全部由新成員接手'
      : 'relay 會在各成員結束後自動換手並通知你；state=blocked 的成員依 error 處理' };
  }
  // Replaces every member with a pending swap that has ended. A member still running is left for a later round.
  swapDue(runId, { only } = {}) {
    const rows = [];
    const candidates = Object.values(this.run(runId).members).filter(m => m.swap && !m.swap.finishedAt && !m.retired);
    for (const { id } of candidates) {
      if (only && !only.includes(id)) continue;
      const run = this.run(runId), member = run.members[id];
      if (!member.swap || member.swap.finishedAt || member.retired) continue;
      const row = { memberId: id, role: member.role, position: member.position };
      if (member.swap.refused) { rows.push({ ...row, state: 'blocked', error: `Orca 拒絕啟動新成員：${member.swap.refused}；修正設定後再執行 team swap` }); continue; }
      // A replacement already started (or with an unknown start) must not be started twice.
      const pending = Object.values(run.operations).find(x => x.replacesMember === id && x.state !== 'refused');
      if (pending) { rows.push({ ...row, state: pending.state === 'unknown' ? 'unknown' : 'started', replacement: pending.memberId }); continue; }
      if (busy(run, member)) {
        const unconfirmed = Object.values(run.operations).find(x => x.memberId === id && x.stopRequested && x.stopAttempt?.state === 'unconfirmed');
        rows.push(unconfirmed ? { ...row, state: 'blocked', error: `Orca 無法確認已停止：${unconfirmed.stopAttempt.error || '未知原因'}；確認該終端後再處理，不在未確認時換手` } : { ...row, state: 'waiting' });
        continue;
      }
      // An executor that ended on its own finished its delegation; later delegations use the new settings, and
      // redoing this one would discard its delivery. Only a force-stopped executor has work left for a successor.
      const last = Object.values(run.operations).filter(x => x.memberId === id && x.dispatchId).sort((a, b) => a.sequence - b.sequence).at(-1);
      if (member.position === 'executor' && !member.swap.force && !(last?.interrupted && !last.result)) {
        this.mutate(runId, saved => { saved.members[id].swap.finishedAt = new Date().toISOString(); }, { active: false });
        rows.push({ ...row, state: 'finished' });
        continue;
      }
      const previous = Object.values(run.operations).findLast(x => x.memberId === id && x.state === 'settled');
      const generation = previous?.work ? run.items[previous.work]?.generation : undefined;
      try {
        const started = this.replace(runId, id, { spec: SWAP_SPEC, generation }, { swap: true });
        rows.push({ ...row, state: started.confirmed === false ? 'unknown' : 'started', replacement: started.member?.id || null });
      } catch (error) {
        const ops = Object.values(this.run(runId).operations), started = ops.find(x => x.replacesMember === id && x.state !== 'refused');
        if (!started && ops.some(x => x.replacesMember === id && x.state === 'refused')) this.mutate(runId, saved => { saved.members[id].swap.refused = error.message; }, { active: false });
        rows.push({ ...row, state: started ? 'unknown' : 'blocked', error: error.message, ...(started ? { replacement: started.memberId } : {}) });
      }
    }
    return rows;
  }
  // Unknown operations whose caller has ended block replacement and sends to their target, and nobody else would check
  // them. recover only reads Orca's records by request ID and the mailbox, so the root runs it once for each.
  orphans(runId) {
    const run = this.run(runId);
    return Object.values(run.operations).filter(op => startCheckable(op) ? !startWait(run, op)
      : op.state === 'unknown' && op.actorId && op.actorId !== 'root' && mayRecover(run, run.members.root, op));
  }
  // Tells the head whose delegation was judged not started to delegate it again; false when it cannot be reached.
  notifyLost(runId, row) {
    if (row.actorId === 'root' || row.kind !== 'start') return false;
    const body = `你的委派 ${row.operationId}（${row.role}${row.work ? ` ${row.work}` : ''}）啟動回應遺失，依 Orca 任務清單判定未啟動，已釋放名額。仍需要時以相同範圍 delegate 並加上 "replaces":"${row.operationId}"；工作項目在補派前無法驗收。`;
    try { return this.message(runId, row.actorId, undefined, body, undefined, undefined, 'lost').state !== 'refused'; } catch { return false; }
  }
  recoverOrphans(runId, { skip = () => false } = {}) {
    return this.orphans(runId).filter(op => !skip(op.id)).map(op => {
      const row = { operationId: op.id, actorId: op.actorId, kind: op.operationKind, role: op.role, work: op.work || null, queued: !!op.queueId };
      try { const result = this.recover(runId, op.id); return { ...row, state: result.state ?? this.run(runId).operations[op.id].state, next: result.next || null, notStarted: !!result.notStarted }; }
      catch (error) { return { ...row, state: 'error', error: error.message, nativeFailure: !!error.nativeFailure || error.code === 'EDICT_LOCK_BUSY' }; }
    });
  }
  drainStops(runId) {
    if (!Object.values(this.run(runId).operations).some(op => op.stopRequested && op.state !== 'settled' && op.dispatchId &&
        (!op.stopAttempt || op.stopAttempt.code === 'dispatch_inactive' && op.stopAttempt.nativeState !== (op.native?.state || op.native?.status || 'unobserved') && ['ready', 'start_unknown'].includes(op.native?.state || op.native?.status)))) return [];
    const pending = transaction(db => {
      const run = getRun(db, this.session, runId), ready = [];
      for (const op of Object.values(run.operations)) {
        if (!op.stopRequested || op.state === 'settled' || !op.dispatchId) continue;
        const nativeState = op.native?.state || op.native?.status || 'unobserved';
        if (op.stopAttempt && !(op.stopAttempt.code === 'dispatch_inactive' && op.stopAttempt.nativeState !== nativeState && ['ready', 'start_unknown'].includes(nativeState))) continue;
        op.stopAttempt = { id: randomUUID(), nativeState, state: 'submitted' };
        ready.push({ operationId: op.id, dispatchId: op.dispatchId, requestId: op.stopAttempt.id });
      }
      return ready;
    });
    return pending.map(entry => {
      let receipt, error;
      try { receipt = nativeWithReceipt({ kind: 'stop', session: this.session, runId, operationId: entry.operationId, requestId: entry.requestId },
        () => this.runtime.stop(entry.dispatchId, entry.requestId)); } catch (failure) { error = failure; }
      return transaction(db => {
        const op = getRun(db, this.session, runId).operations[entry.operationId];
        op.stopAttempt.state = error ? 'unconfirmed' : 'accepted';
        if (error) { op.stopAttempt.error = error.message; op.stopAttempt.code = error.code; }
        else {
          op.stopAttempt.receipt = receipt;
          const state = receipt.worker?.state || receipt.state;
          if (executionSettled({ ...receipt, ...receipt.worker, state })) { markSettled(op); op.native = { ...op.native, state }; op.stopRequested = false; }
        }
        return { operationId: op.id, stop: op.stopAttempt, executionSettled: op.state === 'settled' };
      });
    });
  }
  view(run, { checkFiles = true, work } = {}) {
    const items = (work === undefined ? Object.values(run.items) : [itemFor(run, work)]).map(item => { const blockers = acceptanceBlockers(run, item, checkFiles); return { ...item, ...amendedTitle(run, item),
      ...(item.gitRetry && { gitStatus: '待重新查證 Git 版本', gitPending: true }),
      ...(item.gitLinks && { gitPending:item.gitLinks.some(link => link.work && !run.items[link.work]?.commit), gitStatus: item.gitLinks.map(link => {
        if (link.withdrawn) return 'Q' + link.question + ' 已撤題，未授權提交';
        if (!link.work) return link.local ? '僅留本機' : '待決定 Q' + link.question;
        const job = run.items[link.work];
        return job?.commit ? '已提交 ' + job.commit.slice(0, 10) : link.work + (job?.cancelled ? ' 已取消' : ' 等待工部提交');
      }).join('、') }),
      // A result that can never pass acceptance as it stands is Blocked, with the reason, rather than awaiting review.
      // A cancelled generation is closed like Done: nothing waits on it, so it is not shown as Blocked.
      status: item.done ? 'Done' : item.cancelled ? 'Cancelled' : item.paused || run.paused || run.cancelled || blockers.length ? 'Blocked' : item.plan && !approval(run, item) ? 'Review' : implementing(run, item).length ? 'WIP' : item.result ? 'Review' : outstanding(run, item).length ? 'WIP' : 'Todo',
      ...(blockers.length ? { blockers, blockedReason: blockerText(item, blockers) } : {}),
      controlResult: item.cancelled || run.cancelled ? outstanding(run, item).some(x => x.position === 'executor') || run.messages.some(x => x.work === item.id && ['submitted', 'unknown', 'forwarding'].includes(x.state)) ? '取消已受理，仍有在途或未確認工作' : '取消已完成' : null }; });
    return { ...run, items, hierarchy: hierarchy(run, work === undefined ? undefined : [work]) };
  }
  // work narrows the output to one item the caller may already see; it never widens a member's scopes.
  // Without full the output is compact (see compactView); full prints the stored records.
  show(runId, work, { full = false, page } = {}) {
    const run = this.run(runId), actor = memberFor(run, this.runtime.identity(runId));
    const all = actor.scopes.includes('*');
    if (work !== undefined) {
      itemFor(run, work);
      if (!all && !actor.scopes.includes(work)) fail('此工作項目不在呼叫者的範圍內');
    }
    const pageSize = 50;
    if (page !== undefined) {
      if (!work || full || !Number.isSafeInteger(page) || page < 1) fail('檔案分頁需要 --work 與正整數 --page，不能搭配 --full');
      const result = itemFor(run,work).result;
      const files = result?.files || [];
      const start = (page - 1) * pageSize;
      if (page > 1 && start >= files.length) fail('超出交付檔案頁數');
      return {work, digest:result?.digest, fileDigestFormat:'SHA-256(JSON.stringify(Buffer))', page, pages:Math.ceil(files.length/pageSize), total:files.length,
        files:files.slice(start,start+pageSize)};
    }
    const raw = this.view(run, { work });
    if (work !== undefined && !full) {
      const {version,id,project,enabled,paused,cancelled,items,hierarchy} = raw;
      const relevant = x => x.work === work;
      const current = x => (x.generation == null || x.generation === items[0].generation) && (x.revision == null || x.revision === items[0].revision);
      const ops = Object.entries(run.operations).filter(([,op]) => relevant(op));
      const operations = Object.fromEntries(ops.filter(([,op]) => current(op) || !ARCHIVED_OPERATION_STATES.includes(op.state) || op.stopRequested));
      const messages = run.messages.filter(relevant);
      const visible = messages.filter(m => current(m) || !['delivered','dismissed'].includes(m.state));
      const amendment = run.history.findLast(x => x.action === 'objective-amend');
      const selected = compactView({version,id,project,objective:run.objective,objectiveUpdatedAt:amendment?.at,
        enabled,paused,cancelled,items,hierarchy,operations,
        messages:visible, decisions:run.decisions.filter(relevant),
        omitted:{ operations:ops.length-Object.keys(operations).length, messages:messages.length-visible.length },
        ...workContext(run,items[0],actor.id === 'root'), pendingRework:pendingRework(run).filter(q=>q.blocks?.includes(work)).map(q=>q.number), questions:pendingQuestions(run).filter(q=>q.blocks?.includes(work)).map(q=>q.number),
        detail:'--full 可查看完整記錄與長訊息；太子可用 remind requests --id 指定 sourceId 核對原話'}, { files:true });
      // Keep one consistent file manifest. Page reads include the delivery digest for change detection.
      const currentItem = items[0];
      selected.items[0] = {
        id:work, status:currentItem.status,
        ...(currentItem.status === 'Review' && {reviewStep:reviewStep(run,currentItem)}),
        ...(currentItem.acceptanceUpdated && {acceptanceUpdated:currentItem.acceptanceUpdated}),
        acceptance:currentItem.acceptance, ...currentItem
      };
      const result = currentItem.result;
      if (result?.files?.length > pageSize) {
        const { files, ...summary } = result;
        selected.items[0] = {...items[0],result:{...summary,fileCount:files.length,
          filePages:Math.ceil(files.length/pageSize), lookup:'work show --work '+work+' --page 1'}};
      }
      for (const op of Object.values(selected.operations)) {
        if (op.result?.files?.length > pageSize) {
          const {files,...summary} = op.result;
          op.result = {...summary,fileCount:files.length,lookup:'--full'};
        }
        if (ARCHIVED_OPERATION_STATES.includes(op.state) && op.spec?.length > 1024) { op.specLength = op.spec.length; delete op.spec; }
      }
      for (const msg of selected.messages) {
        if (['delivered','dismissed'].includes(msg.state) && msg.body?.length > 1024) { msg.bodyLength = msg.body.length; delete msg.body; }
      }
      return selected;
    }
    const view = full ? raw : compactView(raw, { files:false });
    if (work === undefined && all) return view;
    const scopes = work !== undefined ? [work] : actor.scopes;
    const scoped = { ...view, hierarchy: hierarchy(run, scopes), items: view.items.filter(x => scopes.includes(x.id)), operations: Object.fromEntries(Object.entries(view.operations).filter(([, x]) => scopes.includes(x.work))) };
    if (work === undefined) return scoped;
    return { ...scoped, messages: view.messages.filter(x => x.work === work), decisions: view.decisions.filter(x => x.work === work) };
  }
  // The root takes an owner-required message out of the relay queue when it can no longer be forwarded (for example
  // its target was replaced). The message is kept with the reason; nothing is sent.
  dismiss(runId, messageId, note) {
    return this.mutate(runId, (run, actor, db) => {
      if (actor.id !== 'root') fail('只有目前協調此 Run 的對話可以結案待轉送訊息');
      const message = run.messages.find(x => x.id === messageId);
      if (!message) fail('找不到交接');
      if (message.state !== 'owner-required') fail(`此訊息狀態為 ${message.state}，不是待轉送；未變更`);
      // Admitting an implementation continuation cleared the item's delivered result, and only a refusal restores it.
      if (run.members[message.to]?.position === 'executor' && run.operations[message.id]?.phase === 'implementation') fail('此訊息是對執行代理的續辦，送出時已清空該工作項目的成果；結案無法還原成果。改由原對話 team forward，或由其頭領重新委派');
      message.state = 'dismissed';
      message.dismissed = { note: text(note, 'note'), actor: actor.id, at: new Date().toISOString() };
      run.history.push({ action: 'message-dismiss', id: messageId, sequence: ++db.sequence, actor: actor.id, at: message.dismissed.at });
      return { messageId, state: message.state, dismissed: message.dismissed };
    }, { active: false });
  }
}

// Read-only data for the text status board. Like status, it reads stored state and makes no native call.
export function workflowBoard(session, runId, { brief = false } = {}) {
  const db = readDb(), views = new Workflow(session, null);
  const runs = Object.values(db.runs).filter(x => x.session === session && (runId ? x.id === runId : !x.archived));
  if (runId && !runs.length) fail('Run 不屬於本對話');
  return runs.map(run => {
    const view = views.view(run, { checkFiles: !brief });
    // hierarchy reports the operation bound to a member's current Dispatch; a later continuation that is still
    // submitted or unknown has none, so carry every outstanding state for the board to keep that member visible.
    const open = outstanding(run);
    const mark = node => {
      node.outstanding = open.filter(op => op.memberId === node.memberId).map(op => op.state);
      node.children.forEach(mark);
    };
    view.hierarchy.forEach(mark);
    return { runId: run.id, objective: objectiveOf(db, run.id),
      failedReviewCount: failedReviews(run).length,
      requestCount: db.intake?.[run.id]?.length || 0,
      enabled: run.enabled, paused: run.paused, cancelled: run.cancelled, archived: run.archived || null,
      hierarchy: view.hierarchy, items: view.items.map(x => ({ id: x.id, title: x.gitStatus ? x.title + '（Git：' + x.gitStatus + '）' : x.title, ...(x.gitPending && { gitPending: true }), status: x.status, generation: x.generation, ...(x.status==='Review' && {reviewStep:reviewQueue(run,x).next}) })),
      pending: handoffPending(run), reminders: (run.reminders || []).length, taijian: run.taijian || null, check: taijianChecks(run.id, 1)[0] || null,
      resting: run.resting || null, userQuestion: run.userQuestion || null, laterQuestions: run.laterQuestions || [], answeredQuestions: run.answeredQuestions || [],
      lastRootAction: run.history.findLast(x => x.actor === 'root') || null };
  });
}

export function assertWorkflowOwner(session, runtime = new NativeRuntime()) {
  // Runs archived by a handoff stay bound to the previous conversation in Orca and accept no changes.
  const runs = Object.values(readDb().runs).filter(x => x.session === session && !x.archived);
  for (const run of runs) if (!runtime.identity(run.id).owner) fail('只有此 Run 原協調者可以啟用或停用');
  return runs;
}

export function setWorkflowEnabled(session, enabled, runtime = new NativeRuntime()) {
  const runs = assertWorkflowOwner(session, runtime);
  if (!runs.length) return;
  transaction(db => { for (const run of Object.values(db.runs)) if (run.session === session && !run.archived) { run.enabled = enabled; } });
}

export function workflowStatus(session) {
  return Object.values(readDb().runs).filter(x => x.session === session).map(x => ({ runId: x.id, paused: x.paused, cancelled: x.cancelled,
    archived: x.archived || null, handoff: x.handoff ? { id: x.handoff.id, state: x.handoff.state, createdAt: x.handoff.createdAt, acceptedAt: x.handoff.acceptedAt || null } : null,
    teams: Object.values(x.members).filter(m => m.position === 'head').map(m => ({ role: m.role, memberId: m.id, dispatchId: m.dispatchId })),
    hierarchy: hierarchy(x),
    items: Object.values(x.items).map(i => ({ id: i.id, title: amendedTitle(x, i)?.title || i.title, done: i.done, paused: i.paused, cancelled: i.cancelled, generation: i.generation })) }));
}

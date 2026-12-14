import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { home, atomicJSON, ROOT } from './session.mjs';

// A relay round leaves a heartbeat outside workflow.json (a state write would read as progress to the 太監).
const file = runId => path.join(home(), 'relay', `${encodeURIComponent(runId)}.json`);

export function beat(runId, interval, { once = false, now = Date.now(), pid = process.pid, session = null, epoch = null } = {}) {
  fs.mkdirSync(path.dirname(file(runId)), { recursive: true, mode: 0o700 });
  atomicJSON(file(runId), { pid, host: os.hostname(), at: new Date(now).toISOString(), interval, once, session, epoch });
}

// A sender whose message became owner-required asks the relay for a round now instead of after its interval, so
// the forward lands before the coordinator, woken by the same head, forwards it by hand.
const kickFile = runId => path.join(home(), 'relay', `${encodeURIComponent(runId)}.kick`);
export function kickRelay(runId) {
  fs.mkdirSync(path.dirname(kickFile(runId)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(kickFile(runId), new Date().toISOString(), { mode: 0o600 });
}
// Consumes a pending kick; true when one was waiting.
export function takeKick(runId) {
  try { fs.unlinkSync(kickFile(runId)); return true; } catch { return false; }
}

// Every 太監 check, sent or not, goes to its own log beside the heartbeat, for the same reason.
const checkLog = runId => path.join(home(), 'relay', `${encodeURIComponent(runId)}.taijian.jsonl`);
export function logTaijianCheck(runId, entry) {
  fs.mkdirSync(path.dirname(checkLog(runId)), { recursive: true, mode: 0o700 });
  fs.appendFileSync(checkLog(runId), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}
// Newest last. shortcut: reads the whole log (about 48 lines a day); trim it if Runs ever last months.
export function taijianChecks(runId, limit = 10) {
  let text;
  try { text = fs.readFileSync(checkLog(runId), 'utf8'); } catch { return []; }
  return text.split('\n').filter(Boolean).slice(-limit).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
}

// After a handoff the previous coordinator's relay may still run until its next round finds it no longer owns the
// Run; it must not stop the new coordinator from starting its own. The new coordinator keeps the session ID, so the
// accepted handoff a relay started under (its epoch, see coordinatorEpoch) tells the two apart. Records without a
// session or an epoch predate those fields and still block.
export function relayBlocks(status, session, epoch = null) {
  return status.running && (status.session == null || status.session === session && (status.epoch === undefined || status.epoch === epoch));
}

// A polling relay is alive while its process runs and it completed a round within three intervals (min 2 min).
// `--once` rounds are started by an outside schedule whose cadence Edict does not know (a live Run used about
// every 2.5 minutes), so they count as alive for 10 minutes after the last round; their process has always ended.
// `running` says whether a polling relay process still exists, even when its rounds are late (for example while
// Orca is unreachable), so nothing starts a second one beside it.
export function relayStatus(runId, now = Date.now()) {
  let data;
  try { data = JSON.parse(fs.readFileSync(file(runId), 'utf8')); } catch { return { alive: false, running: false, reason: '沒有 relay 執行紀錄' }; }
  const age = now - Date.parse(data.at);
  const limit = data.once ? 10 * 60_000 : Math.max(3 * (Number(data.interval) || 30), 120) * 1000;
  let running = data.once || data.host !== os.hostname();
  if (!running) try { process.kill(data.pid, 0); running = true; } catch (error) { running = error.code === 'EPERM'; }
  if (!running) return { alive: false, running: false, at: data.at, reason: `relay 程序 ${data.pid} 已結束` };
  // Another host's process cannot be checked, so its late record no longer counts as running.
  const session = data.session ?? null;
  if (!(age <= limit)) return { alive: false, running: !data.once && data.host === os.hostname(), at: data.at, pid: data.pid, session, epoch: data.epoch, reason: `relay 自 ${data.at} 起沒有完成新的一輪` };
  return { alive: true, running: !data.once, at: data.at, pid: data.pid, session, epoch: data.epoch };
}

// The installed code this process may have loaded: `edict update` rewrites changed files, so a different stamp means
// a running relay is still executing the previous version.
export function codeStamp(root = ROOT) {
  const dir = path.join(root, 'src');
  return [path.join(root, 'package.json'), ...fs.readdirSync(dir).sort().map(name => path.join(dir, name))].map(file => `${file}:${fs.statSync(file).mtimeMs}`).join('|');
}
// Starts the same relay command again in a new process, which loads the installed code; the caller then ends. The
// record names the new process at once, so its startup check finds its own pid.
export function respawnRelay(runId, { session, epoch = null, interval = 30, env = process.env } = {}) {
  const child = spawn(process.execPath, process.argv.slice(1), { detached: true, stdio: 'ignore', windowsHide: true, env });
  child.unref();
  beat(runId, interval, { pid: child.pid, session, epoch });
  return child.pid;
}

// The relay is required for messages between heads, so the owner's own Edict commands start it in the background
// when no relay process runs for the Run. Callers have already confirmed the caller owns the Run. The child
// inherits this process's environment, which is how Orca recognizes it as the same coordinator.
// EDICT_AUTO_RELAY=0 turns this off (tests, or a user who runs the relay by hand).
export function startRelay(runId, session, { env = process.env, epoch = null } = {}) {
  if (env.EDICT_AUTO_RELAY === '0') return { started: false, reason: '已以 EDICT_AUTO_RELAY=0 停用自動啟動' };
  const status = relayStatus(runId);
  if (relayBlocks(status, session, epoch)) return { started: false, reason: 'relay 已在執行', ...status };
  const log = path.join(home(), 'relay', `${encodeURIComponent(runId)}.log`);
  fs.mkdirSync(path.dirname(log), { recursive: true, mode: 0o700 });
  const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'edict.mjs'), 'relay', '--run', runId, '--session', session, '--log', log],
    { detached: true, stdio: 'ignore', windowsHide: true, env });
  child.unref();
  // Record the child at once so a second command started before its first round does not spawn another.
  beat(runId, 30, { pid: child.pid, session, epoch });
  return { started: true, pid: child.pid, log };
}

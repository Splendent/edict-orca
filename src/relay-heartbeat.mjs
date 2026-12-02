import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { home, atomicJSON } from './session.mjs';

// A relay round leaves a heartbeat outside workflow.json (a state write would read as progress to the 太監).
const file = runId => path.join(home(), 'relay', `${encodeURIComponent(runId)}.json`);

export function beat(runId, interval, { once = false, now = Date.now() } = {}) {
  fs.mkdirSync(path.dirname(file(runId)), { recursive: true, mode: 0o700 });
  atomicJSON(file(runId), { pid: process.pid, host: os.hostname(), at: new Date(now).toISOString(), interval, once });
}

// A polling relay is alive while its process runs and it completed a round within three intervals (min 2 min).
// `--once` rounds are started by an outside schedule whose cadence Edict does not know (a live Run used about
// every 2.5 minutes), so they count as alive for 10 minutes after the last round; their process has always ended.
export function relayStatus(runId, now = Date.now()) {
  let data;
  try { data = JSON.parse(fs.readFileSync(file(runId), 'utf8')); } catch { return { alive: false, reason: '沒有 relay 執行紀錄' }; }
  const age = now - Date.parse(data.at);
  const limit = data.once ? 10 * 60_000 : Math.max(3 * (Number(data.interval) || 30), 120) * 1000;
  let running = data.once || data.host !== os.hostname();
  if (!running) try { process.kill(data.pid, 0); running = true; } catch (error) { running = error.code === 'EPERM'; }
  if (!running) return { alive: false, at: data.at, reason: `relay 程序 ${data.pid} 已結束` };
  if (!(age <= limit)) return { alive: false, at: data.at, reason: `relay 自 ${data.at} 起沒有完成新的一輪` };
  return { alive: true, at: data.at, pid: data.pid };
}

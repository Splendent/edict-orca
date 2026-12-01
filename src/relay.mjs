import fs from 'node:fs';
import { setTimeout } from 'node:timers/promises';

const message = error => String(error?.message ?? error);
const UNREACHABLE_CODES = ['ENOENT', 'EACCES', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE'];
// Only failures to reach or call Orca are retried on the next round; workflow refusals (for example lost ownership)
// and programming errors end the relay.
// Lock contention with another Edict command is transient, so the round is retried like an Orca outage.
const orcaUnavailable = error => error?.nativeFailure === true || UNREACHABLE_CODES.includes(error?.code) || error?.code === 'EDICT_LOCK_BUSY';

// Each round: settle natively ended operations, forward owner-required messages, check in-flight Dispatches for
// stalls, then let the 太監 remind the root when its interval has elapsed. A round in which Orca cannot be reached (for example spawnSync orca ENOENT after an Orca restart) is logged
// and polling continues, unless a forward was already attempted in that round: then the relay ends so nothing is resent.
export async function runRelay(workflow, runId, { once = false, interval = 30, remindInterval = 30, log, unstick = true, output = row => console.log(JSON.stringify(row)), signal } = {}) {
  interval = Number(interval); remindInterval = Number(remindInterval);
  if (!Number.isFinite(interval) || interval <= 0 || interval * 1000 > 2147483647) throw new Error('--interval 必須是正數秒，且不超過 2147483.647');
  if (!Number.isFinite(remindInterval) || remindInterval < 0) throw new Error('--remind-interval 必須是 0（停用）或正數分鐘');
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  let fd, manualRequired = false, roundFailed = false;
  const reportedStallErrors = new Set(), reportedStalls = new Set(), reportedForwards = new Set();
  const emit = row => {
    const entry = { at: new Date().toISOString(), runId, ...row };
    if (fd !== undefined) fs.writeSync(fd, JSON.stringify(entry) + '\n');
    output(entry);
  };
  // A forward left for a human is re-read every round. The attempt and its first "skipped" row are logged; later
  // rounds with the same message, state and error are not, so new events are not buried under repeats.
  // Something the coordinator must act on goes to its inbox once per Run (a log line alone goes unseen), even across
  // --once invocations and restarts; the mark is stored before sending, so a failed send is not retried.
  const alert = (kind, key, body) => {
    if (workflow.claimMark(runId, `alert:${kind}:${key}`)) emit({ type: 'alert', kind, ...workflow.alert(runId, body) });
  };
  const forwardResult = row => {
    const key = `${row.messageId}\n${row.state}\n${row.error ?? ''}`;
    if (row.skipped) {
      if (reportedForwards.has(key)) return;
      reportedForwards.add(key);
    }
    emit(row);
    if (row.manualRequired) alert('forward', key,
      `轉送需要人工處理：訊息 ${row.messageId} 狀態 ${row.state}${row.error ? `：${row.error}` : ''}。refused 依原因改送新成員或 team dismiss 結案；unknown 先由原發起者 recover。`);
  };
  const roundError = (phase, error) => {
    if (!orcaUnavailable(error)) throw error;
    roundFailed = true;
    emit({ type: 'round-error', phase, error: message(error), code: error?.code ?? null, note: '本輪未完成；下一輪依間隔重試，不重送已嘗試的轉送' });
  };
  try {
    // Authenticate before opening a user-selected log file.
    if (workflow.run(runId).archived) throw new Error('此 Run 已封存，不能執行 relay');
    if (!workflow.runtime.identity(runId).owner) throw new Error('只有原對話 owner 可以執行 relay');
    if (log) fd = fs.openSync(log, 'a', 0o600);
    do {
      if (controller.signal.aborted) break;
      try {
        const settled = workflow.settle(runId, { onlyChanges: true });
        if (settled.length) emit({ type: 'settle', settled, note: '原生已結束的操作已標記 settled，釋放派工占用' });
      } catch (error) { roundError('settle', error); }
      if (controller.signal.aborted) break;
      try {
        const rows = workflow.relay(runId, { stopped: () => controller.signal.aborted, onResult: forwardResult });
        manualRequired ||= rows.some(row => row.manualRequired);
      } catch (error) {
        if (error?.relayForwardAttempted) throw error;
        roundError('relay', error);
      }
      if (controller.signal.aborted) break;
      try {
        for (const row of workflow.stalls(runId, { unstick })) {
          const who = `${row.role || ''} ${row.work || ''} Dispatch ${row.dispatchId}（終端 ${row.handle || '未知'}）`;
          if (row.error) {
            const key = `${row.dispatchId}\n${row.error}`;
            if (reportedStallErrors.has(key)) continue;
            reportedStallErrors.add(key);
            emit({ type: 'stall', ...row });
            alert('stall-error', key, `無法檢查派工狀態：${who}：${row.error}。代理終端可能已關閉；執行 edict sync 核對。`);
            continue;
          }
          if (!row.findings.length && !row.unstick) continue;
          // An unchanged stall (same findings, draft and CR outcome) is logged once per process.
          const outcome = row.unstick?.sent === true ? 'sent' : row.unstick?.reason || row.unstick?.error || '';
          const episode = `${row.dispatchId}\n${row.findings.join(',')}\n${row.draft ?? ''}${row.idleSince ? `\n${row.idleSince}` : ''}`;
          if (reportedStalls.has(`${episode}\n${outcome}`)) continue;
          reportedStalls.add(`${episode}\n${outcome}`);
          emit({ type: 'stall', ...row });
          if (!row.findings.length || row.unstick?.sent === true) continue;
          if (row.findings.includes('idle')) {
            alert('stall', episode, `派工閒置：${who} 自 ${row.idleSince} 起沒有輸出，派工未結束，也沒有它發出且仍在進行的下屬派工。常見原因是它在等一個已結束的指令；請讀該終端，必要時請它重新執行該指令或回報。`);
            continue;
          }
          const reason = row.unstick?.reason || row.unstick?.error || '需要人工處理畫面上的提示';
          alert('stall', episode,
            `派工卡住：${who}：${row.findings.join('、')}。${reason}。請檢查該終端；派工提示停在輸入框時可執行 edict stalls --run ${runId} --session <ID> --unstick。`);
        }
      } catch (error) { roundError('stalls', error); }
      if (controller.signal.aborted) break;
      // 太監: remind the root on its own cadence; the last reminder is stored in the Run, so restarts and --once keep it.
      if (remindInterval > 0) {
        try { const reminder = workflow.remind(runId, { interval: remindInterval }); if (reminder) emit({ type: 'reminder', ...reminder }); }
        catch (error) { roundError('remind', error); }
      }
      if (once || controller.signal.aborted) break;
      try { await setTimeout(interval * 1000, undefined, { signal: controller.signal }); }
      catch (error) { if (error.name !== 'AbortError') throw error; }
    } while (!controller.signal.aborted);
    return manualRequired || roundFailed ? 1 : 0;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    signal?.removeEventListener('abort', stop);
  }
}

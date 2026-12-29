import fs from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { beat, takeKick } from './relay-heartbeat.mjs';
import { coordinatorEpoch } from './workflow.mjs';
import { beginRound, finishRound } from './performance.mjs';

const message = error => String(error?.message ?? error);
const UNREACHABLE_CODES = ['ENOENT', 'EACCES', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE'];
// Failures to reach or call Orca are retried quietly on the next round; other failures are retried too and reported
// to the root once. The relay ends only when the Run is archived or this conversation no longer owns it.
// Lock contention with another Edict command is transient, so the round is retried like an Orca outage.
const orcaUnavailable = error => error?.nativeFailure === true || UNREACHABLE_CODES.includes(error?.code) || error?.code === 'EDICT_LOCK_BUSY';

// Each round: settle natively ended operations, forward owner-required messages, check in-flight Dispatches for
// stalls, then let the 太監 remind the root when its interval has elapsed. A round in which Orca cannot be reached (for example spawnSync orca ENOENT after an Orca restart) is logged
// and polling continues; a forward already attempted is never resent.
import { startReviewServer, startReviewWorker } from './review-server.mjs';
export async function runRelay(workflow, runId, { review = false, once = false, interval = 30, remindInterval = 30, log, unstick = true, output = row => console.log(JSON.stringify(row)), signal, stamp, restart } = {}) {
  let closeReview;
  interval = Number(interval); remindInterval = Number(remindInterval);
  if (!Number.isFinite(interval) || interval <= 0 || interval * 1000 > 2147483647) throw new Error('--interval 必須是正數秒，且不超過 2147483.647');
  if (!Number.isFinite(remindInterval) || remindInterval < 0) throw new Error('--remind-interval 必須是 0（停用）或正數分鐘');
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  let fd, manualRequired = false, roundFailed = false, roundBroken = false, failedThisRound = false;
  const reportedStallErrors = new Set(), reportedStalls = new Set(), reportedForwards = new Set();
  let pendingNotices = new Map();
  const emit = row => {
    if (row.type === 'round-error') failedThisRound = true;
    const entry = { at: new Date().toISOString(), runId, ...row };
    if (fd !== undefined) fs.writeSync(fd, JSON.stringify(entry) + '\n');
    output(entry);
  };
  // A forward left for a human is re-read every round. The attempt and its first "skipped" row are logged; later
  // rounds with the same message, state and error are not, so new events are not buried under repeats.
  // Something the coordinator must act on goes to its inbox once per Run (a log line alone goes unseen), even across
  // --once invocations and restarts.
  // The mark is stored only once the coordinator's inbox accepted the alert, so one lost while Orca restarts is sent
  // again next round instead of never.
  // forget removes the in-process "already reported" key of a failed alert, so the next round reports it again.
  const alert = (kind, key, body, forget) => {
    const mark = `alert:${kind}:${key}`;
    if (workflow.run(runId).relayMarks?.[mark]) return true;
    const sent = workflow.alert(runId, body);
    emit({ type: 'alert', kind, ...sent });
    if (sent?.delivered === false) { forget?.(); return false; }
    workflow.claimMark(runId, mark);
    return true;
  };
  const forwardResult = row => {
    const key = `${row.messageId}\n${row.state}\n${row.error ?? ''}`;
    if (row.skipped) {
      if (reportedForwards.has(key)) return;
      reportedForwards.add(key);
    }
    emit(row);
    if (row.manualRequired) alert('forward', key,
      `轉送需要人工處理：訊息 ${row.messageId} 狀態 ${row.state}${row.error ? `：${row.error}` : ''}。refused 依原因改送新成員或 team dismiss 結案；unknown 先由原發起者 recover。`, () => reportedForwards.delete(key));
  };
  // Any failure ends only this round: a relay that exits stops forwarding, stall checks, revive and reminders at once,
  // and nobody notices. Already attempted forwards keep their durable relayAttempt, so later rounds never resend them.
  // A failure that is not an Orca outage is also sent to the root once, since retrying may not fix it.
  // After a handoff Orca no longer recognizes this conversation in the Run; the new coordinator runs its own relay.
  const lostRun = error => {
    if (error?.code !== 'EDICT_NOT_RUN_CALLER') return false;
    if (!controller.signal.aborted) emit({ type: 'stopped', note: '本對話已不屬於此 Run（多半已交棒）；relay 結束' });
    stop();
    return true;
  };
  const roundError = (phase, error) => {
    if (lostRun(error)) return;
    roundFailed = true; roundBroken ||= orcaUnavailable(error);
    emit({ type: 'round-error', phase, error: message(error), code: error?.code ?? null, note: '本輪未完成；下一輪依間隔重試，不重送已嘗試的轉送' });
    if (!orcaUnavailable(error)) {
      try { alert('round-error', `${phase}
${message(error)}`, `relay 的 ${phase} 步驟出錯：${message(error)}。relay 仍在執行並會重試；同一錯誤持續時請回報給維護者。`); } catch {}
    }
  };
  try {
    // Authenticate before opening a user-selected log file.
    if (workflow.run(runId).archived) throw new Error('此 Run 已封存，不能執行 relay');
    if (!workflow.runtime.identity(runId).owner) throw new Error('只有原對話 owner 可以執行 relay');
    const epoch = coordinatorEpoch(workflow.run(runId));
    if (review && !once) {
      try {
        closeReview = review === 'worker'
          ? await startReviewWorker(workflow.session, runId, epoch, error => emit({ type:'review-error', error:message(error) }))
          : await startReviewServer(workflow, runId, epoch);
      }
      catch (error) { emit({ type: 'review-error', error: message(error) }); }
    }
    // A polling relay outlives `edict update`; when the installed code changes it hands over to a fresh process.
    const loaded = !once && stamp && restart ? stamp() : null;
    if (log) fd = fs.openSync(log, 'a', 0o600);
    do {
      beginRound();
      failedThisRound = roundBroken = false;
      if (controller.signal.aborted) break;
      try {
        const snapshot = workflow.run(runId);
        if (snapshot.archived || !workflow.runtime.identity(runId).owner) { emit({ type: 'stopped', note: 'Run 已封存或本對話不再是 owner；relay 結束' }); break; }
        if (snapshot.feedback?.some(event => !event.sentAt)) {
          try { workflow.notifyFeedback(runId, epoch); }
          catch (error) { roundError('review-notify', error); }
        }
      } catch (error) { if (lostRun(error)) break; if (!orcaUnavailable(error)) throw error; }
      try {
        const settled = workflow.settle(runId, { onlyChanges: true });
        if (settled.length) emit({ type: 'settle', settled, note: '原生已結束的操作已標記 settled，釋放派工占用' });
      } catch (error) { roundError('settle', error); }
      // Items held in this Run until their in-flight work ended move to the new Run as soon as they are quiet.
      try {
        if (workflow.run(runId).carryTo) { const carried = workflow.carry(runId); if (carried.items.length) emit({ type: 'carry', ...carried }); }
      } catch (error) { roundError('carry', error); }
      try {
        const archived = workflow.archive(runId);
        if (archived.operations || archived.messages) emit({ type: 'archive', ...archived, note: '已結案項目的派工說明、訊息內文與 Orca 收據已移到封存檔' });
      } catch (error) { roundError('archive', error); }
      if (controller.signal.aborted) break;
      try {
        const rows = workflow.relay(runId, { stopped: () => controller.signal.aborted, onResult: forwardResult });
        manualRequired ||= rows.some(row => row.manualRequired);
      } catch (error) { roundError('relay', error); }
      if (controller.signal.aborted) break;
      try {
        for (const row of workflow.preReview(runId)) {
          emit({ type: 'pre-review', ...row });
          if (row.state !== 'delivered') alert('pre-review', row.work + ':' + row.state,
            row.work + ' 門下提前核對尚未確認。刑部驗收繼續，尚書整合後照常交門下。' + (row.error || row.state));
        }
      } catch (error) { roundError('pre-review', error); }
      try {
        const previous = pendingNotices;
        pendingNotices = new Map();
        const deferNotice = (dispatchId, { handle, draft, lastOutputAt }) => {
          const observation = JSON.stringify([handle, draft, lastOutputAt]);
          pendingNotices.set(dispatchId, observation);
          return previous.get(dispatchId) !== observation;
        };
        for (const row of workflow.stalls(runId, { unstick, deferNotice })) {
          const who = `${row.role || ''} ${row.work || ''} Dispatch ${row.dispatchId}（終端 ${row.handle || '未知'}）`;
          if (row.error) {
            const key = `${row.dispatchId}\n${row.error}`;
            if (reportedStallErrors.has(key)) continue;
            reportedStallErrors.add(key);
            emit({ type: 'stall', ...row });
            alert('stall-error', key, `無法檢查派工狀態：${who}：${row.error}。代理終端可能已關閉；執行 edict sync 核對。`, () => reportedStallErrors.delete(key));
            continue;
          }
          if (!row.findings.length && !row.unstick) continue;
          // An unchanged stall (same findings, draft and CR outcome) is logged once per process.
          const outcome = row.unstick?.sent === true ? 'sent' : row.unstick?.reason || row.unstick?.error || '';
          const episode = `${row.dispatchId}\n${row.findings.join(',')}\n${row.draftId ?? row.draft ?? ''}${row.idleSince ? `\n${row.idleSince}` : ''}`;
          const seen = `${episode}\n${row.replacementResult ?? ''}\n${outcome}`, forget = () => reportedStalls.delete(seen);
          if (reportedStalls.has(seen)) continue;
          reportedStalls.add(seen);
          emit({ type: 'stall', ...row });
          if (!row.findings.length || row.unstick?.sent === true) continue;
          if (row.replacementResult) {
            try {
              if (workflow.notifyReplacement(runId, row)) {
                emit({ type: 'replacement-delivered', work: row.work, operationId: row.replacementResult });
                continue;
              }
            } catch (error) {
              emit({ type: 'replacement-notice-failed', work: row.work, error: error.message });
            }
            alert('stall', episode, `接替成員已交付 ${row.work} 成果 ${row.replacementResult}，但主管 ${who} 尚未輸出。請核對 work show 與主管收件狀態，依原交接路徑接續驗收，勿重派或重做。`, forget);
            continue;
          }
          if (row.findings.includes('idle')) {
            alert('stall', episode, `派工閒置：${who} 自 ${row.idleSince} 起沒有輸出，派工未結束，也沒有它發出且仍在進行的下屬派工。常見原因是它在等一個已結束的指令；請讀該終端，必要時請它重新執行該指令或回報。`, forget);
            continue;
          }
          // A Dispatch Orca already failed is stopped so it settles and its supervisor can replace or re-delegate it.
          const stopped = row.findings.includes('native-failed') ? workflow.stopFailed(runId, row.dispatchId) : null;
          if (stopped) emit({ type: 'stop-failed', ...stopped });
          const after = stopped?.settled ? `Edict 已停止這個 Orca 判定失敗（${row.stage || '未知階段'}）的派工並結算；處理後在原對話執行 edict revive --run ${runId} --session <ID> 叫回或替換此成員。`
            : row.findings.includes('native-failed') ? `Orca 已判定此派工失敗（${row.stage || '未知階段'}），但 Edict 停止它未確認，派工仍算在執行。請到該終端結束代理或關閉終端；Orca 回報結束後 relay 會自動恢復此成員。` : '';
          if (row.findings.includes('hooks-review')) {
            // Every new Codex agent stops on this prompt until a human decides, so reviving automatically cannot help.
            workflow.claimMark(runId, `revive:human:${row.dispatchId}`);
            alert('stall', episode, `需要你決定：${who} 停在 Codex 的 hooks 審查提示（Review hooks）。信任 hooks 是安全決定，Edict 不代為選擇。請到該終端或任一 Codex 執行 /hooks 檢視後選擇信任或停用；未處理前，新啟動的 Codex 代理都會停在這個提示。${after}`, forget);
            continue;
          }
          if (row.findings.includes('approval')) {
            alert('stall', episode, `需要你回應：${who} 停在工具核准或提問畫面，等待人工選擇。Edict 不代為核准。請到該終端處理。`, forget);
            continue;
          }
          if (row.findings.includes('native-failed')) {
            // A settled stop makes the member interrupted; the interrupted notice below names it with the next step.
            if (!stopped?.settled) alert('stall', episode, `派工失敗：${who}。${after}`, forget);
            continue;
          }
          const reason = row.unstick?.reason || row.unstick?.error || '需要人工處理畫面上的提示';
          alert('stall', episode,
            `派工卡住：${who}：${row.findings.join('、')}。${reason}。請檢查該終端；派工提示停在輸入框時可執行 edict stalls --run ${runId} --session <ID> --unstick。`, forget);
        }
      } catch (error) { roundError('stalls', error); }
      if (controller.signal.aborted) break;
      // Members cut off mid-turn (typically everyone at once after an Orca restart): nobody else wakes them, so the
      // relay revives them itself. Each original member gets one automatic wake-up and one automatic replacement (a
      // replacement inherits what is left, so a Dispatch Orca keeps failing cannot spawn members without end); a member
      // whose Dispatch waits for a human decision is never revived automatically. The rest are left to the root.
      try {
        const marks = () => workflow.run(runId).relayMarks || {};
        const action = x => x.wakeFailed ? 'replace' : 'wake';
        const auto = workflow.interrupted(runId).filter(x => !marks()[`revive:human:${x.dispatchId}`] && !marks()[`revive:${action(x)}:${x.memberId}`]);
        if (auto.length) {
          // Marks are claimed once revive ran, so an Orca outage during it does not use up the one automatic attempt.
          const result = workflow.revive(runId, { only: auto.map(x => x.memberId) });
          for (const x of auto) workflow.claimMark(runId, `revive:${action(x)}:${x.memberId}`);
          for (const row of result.members) if (row.replacement) {
            for (const key of ['wake', 'replace']) workflow.claimMark(runId, `revive:${key}:${row.replacement}`);
          }
          emit({ type: 'revive', automatic: true, ...result });
          const done = result.members.filter(x => x.state !== 'failed');
          if (done.length) emit({ type: 'alert', kind: 'revived', ...workflow.alert(runId, `已自動恢復派工中斷的成員：${done.map(x => `${x.role}${x.work ? ` ${x.work}` : ''}（Dispatch ${x.dispatchId}，Orca ${x.nativeState}${x.stage ? `／${x.stage}` : ''}）${x.action === 'wake' ? '叫回原成員' : '由新成員接手'}`).join('、')}。成員會先核對現況再繼續；同一成員再次中斷時不再自動恢復，會改為通知你。`) });
        }
        const fresh = workflow.interrupted(runId).filter(x => !workflow.run(runId).relayMarks?.[`alert:interrupted:${x.dispatchId}`]);
        if (fresh.length) {
          emit({ type: 'interrupted', members: fresh });
          const sent = workflow.alert(runId, `派工中斷：${fresh.map(x => `${x.role}${x.work ? ` ${x.work}` : ''}（Dispatch ${x.dispatchId}，Orca ${x.nativeState}${x.stage ? `／${x.stage}` : ''}）`).join('、')}。這些成員的回合沒有完成就結束了，自動恢復已用過或需要人決定，沒有人會再叫醒他們。處理原因後請在原對話執行 edict revive --run ${runId} --session <ID>：先叫回原成員，叫回失敗的改由新成員接手。`);
          emit({ type: 'alert', kind: 'interrupted', ...sent });
          // Marked only once delivered: this is the main notice after an Orca restart, exactly when a send may fail.
          if (sent?.delivered !== false) for (const x of fresh) workflow.claimMark(runId, `alert:interrupted:${x.dispatchId}`);
        }
      } catch (error) { roundError('interrupted', error); }
      if (controller.signal.aborted) break;
      // An unknown operation whose caller has ended blocks its target and nobody else checks it: the root recovers it
      // once (recover only reads Orca records, never resends) and is told when that could not settle it.
      try {
        const marks = () => workflow.run(runId).relayMarks || {};
        for (const row of workflow.recoverOrphans(runId, { skip: id => marks()[`orphan:${id}`] })) {
          if (row.state !== 'error') workflow.claimMark(runId, `orphan:${row.operationId}`);
          emit({ type: 'orphan-recover', ...row });
          if (row.notStarted && !row.queued && workflow.notifyLost(runId, row)) continue;
          if (row.notStarted && !row.queued) alert('not-started', row.operationId, row.kind === 'replacement'
            ? `接替 ${row.role} 的新成員（操作 ${row.operationId}）啟動回應遺失；依 Orca 任務清單判定未啟動，已釋放名額。換手會由 relay 重試；其他接替需要時重新執行。`
            : `派工 ${row.operationId}（${row.role}${row.work ? ` ${row.work}` : ''}）的啟動回應遺失；依 Orca 任務清單判定未啟動，已釋放名額，但無法通知發出它的頭領；工作項目在補派前無法驗收，請轉告該頭領以相同範圍 delegate 並加上 "replaces":"${row.operationId}"。`);
          else if (row.state === 'error' && row.nativeFailure && ['start', 'replacement'].includes(row.kind)) continue;
          else if (['unknown', 'submitted', 'error'].includes(row.state)) alert('orphan', row.operationId,
            `結果未知的操作 ${row.operationId} 的發起者已結束，relay 以 root 查核後仍無法判定${row.error ? `：${row.error}` : row.next ? `：${row.next}` : ''}。請在原對話以 edict recover --run ${runId} --operation ${row.operationId} --session <ID> 處理（訊息傳送可加 --resolve）。`);
        }
      } catch (error) { roundError('orphan', error); }
      if (controller.signal.aborted) break;
      // Queued delegations: keep free executor slots for the most urgent ones and tell their heads to start them.
      try {
        for (const row of workflow.offerSlots(runId)) {
          emit({ type: 'slot', ...row });
          if (row.dropped) alert('slot-dropped', row.id, `排隊委派 ${row.id}（${row.role}${row.work ? ` ${row.work}` : ''}，${row.phase}）已移出佇列：${row.dropped}。仍需要時請該頭領重新 delegate。`);
          else if (row.notice === 'failed') alert('slot', `${row.id}\n${row.error}`, `排隊委派 ${row.id}（${row.role}${row.work ? ` ${row.work}` : ''}）已保留名額，但通知頭領失敗：${row.error}。名額保留 15 分鐘後會讓給下一筆。`);
        }
      } catch (error) { roundError('slot', error); }
      if (controller.signal.aborted) break;
      // Swaps the root arranged: each member is replaced with the current settings once it has ended.
      try {
        for (const row of workflow.swapDue(runId)) {
          if (row.state === 'waiting') continue;
          emit({ type: 'swap', ...row });
          if (row.state === 'started') alert('swap', row.memberId, `換手完成：${row.role}（${row.position}）由新成員 ${row.replacement} 以目前設定接手。`);
          else if (row.state === 'finished') alert('swap', row.memberId, `換手完成：${row.role} 執行代理已完成原委派；之後的委派使用新設定。`);
          else if (row.state !== 'finished') alert('swap-blocked', `${row.memberId}\n${row.state}`,
            `換手未完成：${row.role}（${row.position}）成員 ${row.memberId}，狀態 ${row.state}${row.error ? `：${row.error}` : ''}。${row.state === 'unknown' ? '新成員的啟動結果未知；由 root recover 該啟動操作，不重新換手。' : '處理原因後 relay 會在下一輪重試換手。'}`);
        }
      } catch (error) { roundError('swap', error); }
      if (controller.signal.aborted) break;
      try {
        for (const x of workflow.overdueStarts(runId)) alert('awaiting-start', x.messageId,
          `訊息未送達：${x.role || x.to}${x.work ? ` ${x.work}` : ''}（Dispatch ${x.dispatchId}）超過 ${x.readyBy} 仍在啟動${x.blockedReason ? `，停在 ${x.blockedReason}` : ''}，訊息 ${x.messageId} 還沒送進去。請到該終端處理啟動提示；啟動後會自動送達，啟動失敗時 relay 會恢復此成員。`);
      } catch (error) { roundError('awaiting-start', error); }
      // 太監: remind the root on its own cadence; the last reminder is stored in the Run, so restarts and --once keep it.
      if (remindInterval > 0) {
        try { const reminder = workflow.remind(runId, { interval: remindInterval }); if (reminder) emit({ type: 'reminder', ...reminder }); }
        catch (error) { roundError('remind', error); }
      }
      // Heartbeat after a full round, so senders can tell whether owner-required messages will be forwarded.
      // A round that could not reach Orca does not count, so senders are told when the relay cannot forward anything.
      // A relay that just lost the Run must not overwrite the new coordinator's record.
      if (!controller.signal.aborted && coordinatorEpoch(workflow.run(runId)) !== epoch) { emit({ type: 'stopped', note: '此 Run 已由新的協調者接手；relay 結束' }); break; }
      if (!roundBroken && !controller.signal.aborted) try { beat(runId, interval, { once, session: workflow.session, epoch }); } catch (error) { emit({ type: 'round-error', phase: 'heartbeat', error: message(error), code: error?.code ?? null }); }
      finishRound(!failedThisRound && !roundBroken);
      if (once || controller.signal.aborted) break;
      if (loaded !== null) try {
        if (stamp() !== loaded) { emit({ type: 'restarted', pid: restart({ session: workflow.session, epoch, interval }), note: 'Edict 已更新；relay 以新版程式重新啟動' }); break; }
      } catch (error) { emit({ type: 'round-error', phase: 'restart', error: message(error), code: error?.code ?? null }); }
      // Wait in steps of at most a second so a sender's kick starts the next round early.
      try { for (let left = interval * 1000; left > 0 && !takeKick(runId); left -= 1000) await setTimeout(Math.min(left, 1000), undefined, { signal: controller.signal }); }
      catch (error) { if (error.name !== 'AbortError') throw error; }
    } while (!controller.signal.aborted);
    return manualRequired || roundFailed ? 1 : 0;
  } finally {
    await closeReview?.();
    if (fd !== undefined) fs.closeSync(fd);
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    signal?.removeEventListener('abort', stop);
  }
}
